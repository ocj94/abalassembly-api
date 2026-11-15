import { requireAuth } from '../auth.js';
import { generateSecret, otpauthUri } from '../totp.js';
import { verifierCodeMfa } from '../mfaCode.js';
import { db } from '../db.js';
import { chiffrerTotp } from '../secretTotp.js';

// Gestion du MFA (TOTP). Toutes les routes exigent d'être authentifié.
// Recommandé pour tous les comptes, obligatoire en pratique pour les admins.
export default async function (app) {
  app.addHook('preHandler', requireAuth);

  // Étape 1 : générer un secret et l'URI otpauth (à scanner dans l'app d'authentification).
  // Le secret est stocké mais MFA reste désactivée tant que /enable n'a pas validé un code.
  // Refusé quand la MFA est déjà active : avant, cet appel remplaçait le secret et
  // DÉSACTIVAIT la MFA sans demander de code — un jeton volé suffisait à la retirer.
  // Pour changer d'appareil : /disable (avec un code), puis /setup.
  app.post('/setup', async (req, reply) => {
    const { rows: cur } = await db.query(`SELECT totp_enabled FROM users WHERE id = $1`, [req.user.sub]);
    if (cur[0] && cur[0].totp_enabled) {
      return reply.code(409).send({ error: 'MFA déjà active : la désactiver d\'abord avec un code (/mfa/disable)' });
    }
    const secret = generateSecret();
    // stocké chiffré (src/secretTotp.js) ; le joueur reçoit le secret en clair, une seule fois
    await db.query(`UPDATE users SET totp_secret = $2, totp_enabled = false, totp_last_step = NULL WHERE id = $1`,
      [req.user.sub, chiffrerTotp(secret)]);
    const { rows } = await db.query(`SELECT email FROM users WHERE id = $1`, [req.user.sub]);
    const account = (rows[0] && rows[0].email) || req.user.name || 'compte';
    return { secret, otpauth: otpauthUri(secret, account) };
  });

  // Étape 2 : confirmer avec un premier code → active la MFA.
  app.post('/enable', {
    schema: { body: { type: 'object', required: ['otp'], properties: { otp: { type: 'string', maxLength: 10 } } } }
  }, async (req, reply) => {
    const { rows } = await db.query(`SELECT totp_secret FROM users WHERE id = $1`, [req.user.sub]);
    const secret = rows[0] && rows[0].totp_secret;
    if (!secret) return reply.code(400).send({ error: 'aucun secret : appeler /mfa/setup d\'abord' });
    const v = await verifierCodeMfa(req.user.sub, secret, req.body.otp);
    if (!v.ok) return reply.code(v.code).send({ error: v.error });
    await db.query(`UPDATE users SET totp_enabled = true WHERE id = $1`, [req.user.sub]);
    return { ok: true, enabled: true };
  });

  // Désactiver la MFA (exige un code valide pour éviter un désactivation abusive).
  app.post('/disable', {
    schema: { body: { type: 'object', required: ['otp'], properties: { otp: { type: 'string', maxLength: 10 } } } }
  }, async (req, reply) => {
    const { rows } = await db.query(`SELECT totp_secret, totp_enabled FROM users WHERE id = $1`, [req.user.sub]);
    const u = rows[0];
    if (!u || !u.totp_enabled) return { ok: true, enabled: false };
    const v = await verifierCodeMfa(req.user.sub, u.totp_secret, req.body.otp);
    if (!v.ok) return reply.code(v.code).send({ error: v.error });
    await db.query(`UPDATE users SET totp_secret = NULL, totp_enabled = false, totp_last_step = NULL WHERE id = $1`, [req.user.sub]);
    return { ok: true, enabled: false };
  });

  // État MFA du compte courant
  app.get('/status', async (req) => {
    const { rows } = await db.query(`SELECT totp_enabled FROM users WHERE id = $1`, [req.user.sub]);
    return { enabled: !!(rows[0] && rows[0].totp_enabled) };
  });
}
