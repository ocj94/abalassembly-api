import { db } from '../db.js';

/* Alerte sur activité suspecte (audit de sécurité du 15/11/2026). Avant, connexions ratées,
   codes MFA faux et suppressions étaient tracés dans audit_log, mais rien ne prévenait :
   il fallait aller regarder. À lancer chaque heure (cron), comme la purge de chaque nuit :
     npm run alertes
   Regarde la dernière heure et signale ce qui dépasse un seuil :
   - trop d'échecs en tout (attaque par dictionnaire répartie) ;
   - trop d'échecs depuis une même adresse (condensée : l'IP n'est jamais en clair) ;
   - trop d'échecs sur un même compte (quelqu'un vise ce compte) ;
   - trop d'inscriptions ou de suppressions de comptes (robots, compte volé qui efface).
   Chaque alerte est écrite dans le journal (ligne « [alerte] »), et envoyée en JSON par
   POST à ALERTE_URL si elle est réglée (un service de notification au choix de l'admin).
   Seuils réglables par variables d'environnement. Renvoie la liste des alertes. */
export const ECHECS = ['login_fail', 'login_mfa_fail', 'confirm_fail', 'confirm_mfa_fail'];
const seuil = (nom, defaut) => { const n = Number(process.env[nom]); return Number.isFinite(n) && n > 0 ? n : defaut; };

export async function runAlertes({ envoyer = globalThis.fetch } = {}) {
  const S = {
    total: seuil('ALERTE_ECHECS_TOTAL', 100),
    adresse: seuil('ALERTE_ECHECS_ADRESSE', 20),
    compte: seuil('ALERTE_ECHECS_COMPTE', 10),
    inscriptions: seuil('ALERTE_INSCRIPTIONS', 200),
    suppressions: seuil('ALERTE_SUPPRESSIONS', 20)
  };
  const alertes = [];
  const q = (sql) => db.query(sql, [ECHECS]);
  const tot = await q(`SELECT COUNT(*)::int AS n FROM audit_log WHERE action = ANY($1) AND at > now() - interval '1 hour'`);
  if (tot.rows[0].n >= S.total) alertes.push({ type: 'echecs', n: tot.rows[0].n, seuil: S.total });
  const adr = await q(`SELECT ip_hash, COUNT(*)::int AS n FROM audit_log WHERE action = ANY($1) AND at > now() - interval '1 hour'
                         AND ip_hash IS NOT NULL GROUP BY ip_hash HAVING COUNT(*) >= ${S.adresse} ORDER BY n DESC LIMIT 20`);
  adr.rows.forEach(r => alertes.push({ type: 'echecs_adresse', adresse: r.ip_hash, n: r.n, seuil: S.adresse }));
  const cpt = await q(`SELECT user_id, COUNT(*)::int AS n FROM audit_log WHERE action = ANY($1) AND at > now() - interval '1 hour'
                         AND user_id IS NOT NULL GROUP BY user_id HAVING COUNT(*) >= ${S.compte} ORDER BY n DESC LIMIT 20`);
  cpt.rows.forEach(r => alertes.push({ type: 'echecs_compte', compte: r.user_id, n: r.n, seuil: S.compte }));
  const evt = await db.query(`SELECT action, COUNT(*)::int AS n FROM audit_log WHERE action IN ('signup', 'account_delete')
                                AND at > now() - interval '1 hour' GROUP BY action`);
  evt.rows.forEach(r => {
    if (r.action === 'signup' && r.n >= S.inscriptions) alertes.push({ type: 'inscriptions', n: r.n, seuil: S.inscriptions });
    if (r.action === 'account_delete' && r.n >= S.suppressions) alertes.push({ type: 'suppressions', n: r.n, seuil: S.suppressions });
  });
  const quand = new Date().toISOString();
  alertes.forEach(a => console.warn('[alerte]', quand, JSON.stringify(a)));
  if (alertes.length && process.env.ALERTE_URL && envoyer) {
    try {
      await envoyer(process.env.ALERTE_URL, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: 'abalassembly-api', quand, alertes }) });
    } catch (e) { console.error('[alerte] envoi impossible :', e.message); }
  }
  if (!alertes.length) console.log('[alerte]', quand, 'rien à signaler');
  return alertes;
}
