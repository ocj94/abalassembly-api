import { requireAuth, hashIp, tokenTtlSeconds, hashPassword, verifyPassword, issueToken } from '../auth.js';
import { revokeToken } from '../redis.js';
import { db } from '../db.js';
import { verifierCodeMfa } from '../mfaCode.js';
import { raisonMotDePasseRefuse, MDP_MAX } from '../motsDePasse.js';
import { limiteRoute, LIMITE_CONNEXION, echecsConnexion, noterEchecConnexion, effacerEchecsConnexion, ECHECS_AVANT_BLOCAGE } from '../protection.js';

async function tracer(uid, action, req) {
  try { await db.query(`INSERT INTO audit_log (user_id, action, ip_hash) VALUES ($1, $2, $3)`, [uid, action, hashIp(req.ip)]); } catch (e) {}
}

/* Confirmation d'identité avant une action grave (changer le mot de passe, supprimer le
   compte) : le mot de passe actuel, et le code MFA s'il est actif. Avant, le seul jeton
   suffisait : un jeton volé effaçait le compte. Les mots de passe faux comptent avec ceux
   de la connexion (même adresse, src/protection.js) : 10 échecs bloquent 15 minutes.
   Renvoie null si c'est bon, sinon { code, corps } à renvoyer. */
async function confirmerIdentite(uid, motDePasse, otp, req) {
  const { rows } = await db.query(
    `SELECT email, username, password_hash, totp_secret, totp_enabled FROM users WHERE id = $1 AND deleted_at IS NULL`, [uid]);
  const u = rows[0];
  if (!u) return { code: 401, corps: { error: 'compte supprimé' } };
  if ((await echecsConnexion(u.email)) >= ECHECS_AVANT_BLOCAGE)
    return { code: 429, corps: { error: 'trop de mots de passe faux pour ce compte : réessayer dans 15 minutes' } };
  if (!(await verifyPassword(u.password_hash, motDePasse))) {
    await noterEchecConnexion(u.email);
    await tracer(uid, 'confirm_fail', req);
    return { code: 401, corps: { error: 'mot de passe actuel incorrect' } };
  }
  if (u.totp_enabled) {
    if (!otp) return { code: 401, corps: { error: 'code MFA requis', mfaRequired: true } };
    const v = await verifierCodeMfa(uid, u.totp_secret, otp);
    if (!v.ok) { await tracer(uid, 'confirm_mfa_fail', req); return { code: v.code, corps: { error: v.error, mfaRequired: true } }; }
  }
  await effacerEchecsConnexion(u.email);
  return { u };
}

export default async function (app) {
  // onRequest et non preHandler : l'authentification passe avant la validation du corps, sinon
  // un appel sans jeton recevrait « 400 corps invalide » au lieu de « 401 non authentifié ».
  app.addHook('onRequest', requireAuth);

  // ─── Changer son mot de passe (audit de sécurité du 15/11/2026) ───
  // L'ancien mot de passe (et le code MFA s'il est actif) est exigé. Le nouveau suit la
  // règle de l'inscription (src/motsDePasse.js). Toutes les autres sessions tombent
  // (users.password_changed_at, lu par requireAuth) ; celle-ci reçoit un nouveau jeton.
  app.post('/password', {
    config: { rateLimit: limiteRoute(LIMITE_CONNEXION, '1 minute') },
    schema: { body: { type: 'object', required: ['current', 'nouveau'], additionalProperties: false, properties: {
      current: { type: 'string', minLength: 1, maxLength: 200 },
      nouveau: { type: 'string', minLength: 1, maxLength: MDP_MAX + 1 },
      otp:     { type: 'string', maxLength: 10 } } } }
  }, async (req, reply) => {
    const uid = req.user.sub;
    const c = await confirmerIdentite(uid, req.body.current, req.body.otp, req);
    if (!c.u) return reply.code(c.code).send(c.corps);
    const raison = raisonMotDePasseRefuse(req.body.nouveau, { email: c.u.email, username: c.u.username });
    if (raison) return reply.code(400).send({ error: raison, motDePasseRefuse: true });
    if (await verifyPassword(c.u.password_hash, req.body.nouveau))
      return reply.code(400).send({ error: 'le nouveau mot de passe est identique à l\'ancien', motDePasseRefuse: true });
    const hash = await hashPassword(req.body.nouveau);
    // L'heure du changement vient de ce serveur, arrondie à la seconde : le nouveau jeton,
    // émis juste après, a un iat au moins égal (une horloge de base en avance le refuserait).
    const change = new Date(Math.floor(Date.now() / 1000) * 1000);
    const { rows } = await db.query(
      `UPDATE users SET password_hash = $2, password_changed_at = $3
        WHERE id = $1 AND deleted_at IS NULL RETURNING id, username, role`, [uid, hash, change]);
    if (req.user.jti) await revokeToken(req.user.jti, tokenTtlSeconds());
    await tracer(uid, 'password_change', req);
    return { ok: true, token: issueToken(rows[0]) };
  });

  // ─── Droit à la portabilité (RGPD art. 20) : export JSON de TOUTES ses données ───
  app.get('/export', async (req, reply) => {
    const uid = req.user.sub;
    const [user, progress, games, tournaments] = await Promise.all([
      db.query(`SELECT id, username, email, country, role, created_at FROM users WHERE id = $1`, [uid]),
      db.query(`SELECT xp, level, streak, elo, updated_at FROM progress WHERE user_id = $1`, [uid]),
      db.query(`SELECT result, mode, played_at FROM game_results WHERE user_id = $1 ORDER BY played_at DESC`, [uid]),
      db.query(`SELECT tournament_id, stage, result, xp_awarded FROM tournament_entries WHERE user_id = $1`, [uid])
    ]);
    const bundle = {
      exportedAt: new Date().toISOString(),
      format: 'abalassembly-user-export-v1',
      user: user.rows[0] || null,
      progress: progress.rows[0] || null,
      gameResults: games.rows,
      tournaments: tournaments.rows
    };
    reply.header('Content-Disposition', 'attachment; filename="mes-donnees-abalassembly.json"');
    return bundle;
  });

  // ─── Droit à l'effacement (RGPD art. 17) : suppression RÉELLE en cascade ───
  // Le mot de passe (et le code MFA s'il est actif) est redemandé : un jeton seul ne suffit plus.
  app.delete('/', {
    config: { rateLimit: limiteRoute(LIMITE_CONNEXION, '1 minute') },
    schema: { body: { type: 'object', required: ['password'], additionalProperties: false, properties: {
      password: { type: 'string', minLength: 1, maxLength: 200 },
      otp:      { type: 'string', maxLength: 10 } } } }
  }, async (req, reply) => {
    const uid = req.user.sub;
    const c = await confirmerIdentite(uid, req.body.password, req.body.otp, req);
    if (!c.u) return reply.code(c.code).send(c.corps);
    // On supprime les données liées, puis on anonymise le compte (soft-delete daté
    // pour la purge finale par le job, tout en libérant l'email immédiatement).
    await db.query(`DELETE FROM game_results WHERE user_id = $1`, [uid]);
    await db.query(`DELETE FROM tournament_entries WHERE user_id = $1`, [uid]);
    await db.query(`DELETE FROM progress WHERE user_id = $1`, [uid]);
    await db.query(
      `UPDATE users
         SET email = NULL, username = 'Anonymisé', password_hash = '',
             bio = NULL, country = NULL, deleted_at = now()
       WHERE id = $1`,
      [uid]
    );
    // Les sessions de ce compte tombent toutes : requireAuth relit le compte à
    // chaque requête et refuse un compte supprimé. Avant, le jeton restait valable
    // sept jours et recréait des données au nom du compte effacé. Le jeton courant
    // est en plus révoqué explicitement.
    if (req.user.jti) await revokeToken(req.user.jti, tokenTtlSeconds());
    // Trace l'action (sans données personnelles)
    try {
      await db.query(`INSERT INTO audit_log (user_id, action, ip_hash) VALUES ($1, 'account_delete', $2)`,
        [uid, hashIp(req.ip)]);
    } catch (e) {}
    return { ok: true };
  });
}
