// Tests des routes RGPD : export (portabilité, art. 20) et suppression réelle
// en cascade (droit à l'oubli, art. 17). C'est le point le plus sensible du
// backend — une régression ici est un manquement légal, pas juste un bug.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeApp, teardown, signupUser, STRONG_PASSWORD, uniqueEmail, preuve } from './helpers.js';
import { totpCode, generateSecret } from '../src/totp.js';
import { db } from '../src/db.js';
import { tournoiDuMois } from '../src/routes/tournament.js';

let app;
before(async () => { app = await makeApp(); });
after(async () => { await teardown(app); });

function authed(token) { return { authorization: 'Bearer ' + token }; }

test('export : sans authentification → 401', async () => {
  const res = await app.inject({ method: 'GET', url: '/account/export' });
  assert.equal(res.statusCode, 401);
});

test('export : structure complète et exacte pour un compte tout juste créé', async () => {
  const { token, email } = await signupUser(app);
  const res = await app.inject({ method: 'GET', url: '/account/export', headers: authed(token) });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-disposition'] || '', /attachment/, 'doit se télécharger, pas s\'afficher inline');

  const body = res.json();
  assert.equal(body.format, 'abalassembly-user-export-v1');
  assert.equal(body.user.email, email.toLowerCase());
  assert.equal(body.progress, null, 'aucune progression enregistrée pour l\'instant');
  assert.deepEqual(body.gameResults, []);
  assert.deepEqual(body.tournaments, []);
  assert.ok(!Number.isNaN(Date.parse(body.exportedAt)));
});

test('export : reflète la progression et les tournois réellement enregistrés', async () => {
  const { token } = await signupUser(app);
  const mois = tournoiDuMois(); // le tournoi du mois en cours
  await app.inject({ method: 'PUT', url: '/progress', headers: authed(token),
    payload: { xp: 4200, level: 7, streak: 3 } });
  await app.inject({ method: 'POST', url: '/tournament/result', headers: authed(token),
    payload: { tournamentId: mois, result: 'finaliste' } });

  const res = await app.inject({ method: 'GET', url: '/account/export', headers: authed(token) });
  const body = res.json();
  assert.equal(body.progress.xp, 4200);
  assert.equal(body.progress.elo, 1200, 'l\'Elo appartient au serveur');
  assert.equal(body.tournaments.length, 1);
  assert.equal(body.tournaments[0].tournament_id, mois);
  assert.equal(body.tournaments[0].result, 'finaliste');
  assert.equal(body.tournaments[0].xp_awarded, 500, 'XP fixée par le serveur (barème du jeu)');
});

test('export : n\'expose jamais le hash de mot de passe ni le secret TOTP', async () => {
  const { token } = await signupUser(app);
  const res = await app.inject({ method: 'GET', url: '/account/export', headers: authed(token) });
  const flat = JSON.stringify(res.json());
  assert.ok(!flat.includes('password_hash'));
  assert.ok(!flat.includes('totp_secret'));
});

test('suppression : sans authentification → 401, aucune donnée touchée', async () => {
  const res = await app.inject({ method: 'DELETE', url: '/account' });
  assert.equal(res.statusCode, 401);
});

test('suppression : purge réellement en cascade (progress, tournois, parties) et anonymise le compte', async () => {
  const { token, user } = await signupUser(app);
  const uid = user.id;

  // Fixture : une partie jouée, une progression, une entrée de tournoi — via
  // les vraies routes de l'API (POST /game/result existe désormais), pas une
  // insertion SQL directe : le test vérifie ainsi la cascade de bout en bout,
  // exactement comme un vrai client le vivrait.
  await app.inject({ method: 'POST', url: '/game/result', headers: authed(token),
    payload: { result: 'win', mode: 'ai' } });
  await app.inject({ method: 'PUT', url: '/progress', headers: authed(token), payload: { xp: 100 } });
  await app.inject({ method: 'POST', url: '/tournament/result', headers: authed(token),
    payload: { tournamentId: tournoiDuMois(), result: 'participant' } });

  const del = await app.inject({ method: 'DELETE', url: '/account', headers: authed(token), payload: { password: STRONG_PASSWORD } });
  assert.equal(del.statusCode, 200);
  assert.equal(del.json().ok, true);

  // Vérification en base directe (pas seulement via l'API) : la suppression est réelle.
  const games = await db.query(`SELECT * FROM game_results WHERE user_id=$1`, [uid]);
  const progress = await db.query(`SELECT * FROM progress WHERE user_id=$1`, [uid]);
  const tourneys = await db.query(`SELECT * FROM tournament_entries WHERE user_id=$1`, [uid]);
  const acct = await db.query(`SELECT * FROM users WHERE id=$1`, [uid]);
  assert.equal(games.rowCount, 0, 'game_results doit être vidé (droit à l\'oubli)');
  assert.equal(progress.rowCount, 0, 'progress doit être vidé');
  assert.equal(tourneys.rowCount, 0, 'tournament_entries doit être vidé');
  assert.equal(acct.rowCount, 1, 'la ligne users subsiste (soft-delete pour purge différée par le cron)');
  assert.equal(acct.rows[0].email, null, 'email anonymisé immédiatement');
  assert.equal(acct.rows[0].username, 'Anonymisé');
  assert.equal(acct.rows[0].password_hash, '', 'le hash est effacé, pas juste le username');
  assert.ok(acct.rows[0].deleted_at, 'deleted_at doit être daté (déclenche la purge finale à J+30)');

  // Une trace d'audit existe, mais sans donnée personnelle
  const audit = await db.query(
    `SELECT * FROM audit_log WHERE user_id=$1 AND action='account_delete'`, [uid]);
  assert.equal(audit.rowCount, 1);
  assert.ok(audit.rows[0].ip_hash, 'IP hachée, jamais en clair');
});

test('suppression : le job de purge respecte le délai de 30 jours (ne purge pas un compte tout juste supprimé)', async () => {
  const { token, user } = await signupUser(app);
  await app.inject({ method: 'DELETE', url: '/account', headers: authed(token), payload: { password: STRONG_PASSWORD } });

  const { runPurge } = await import('../src/jobs/purge.js');
  await runPurge();

  const still = await db.query(`SELECT id FROM users WHERE id=$1`, [user.id]);
  assert.equal(still.rowCount, 1, 'la ligne doit survivre : deleted_at a moins de 30 jours');
});

test('purge : un compte soft-supprimé depuis plus de 30 jours est réellement effacé', async () => {
  const { token, user } = await signupUser(app);
  await app.inject({ method: 'DELETE', url: '/account', headers: authed(token), payload: { password: STRONG_PASSWORD } });
  // Recule artificiellement la date de suppression (le job compare à `now()`)
  await db.query(`UPDATE users SET deleted_at = now() - interval '31 days' WHERE id=$1`, [user.id]);

  const { runPurge } = await import('../src/jobs/purge.js');
  const result = await runPurge();
  assert.ok(result.deletedUsers >= 1);

  const gone = await db.query(`SELECT id FROM users WHERE id=$1`, [user.id]);
  assert.equal(gone.rowCount, 0, 'purge définitive après le délai légal');
});

// ─── Audit de sécurité du 15/11/2026 : mot de passe redemandé, changement de mot de passe ───

test('suppression : le jeton seul ne suffit plus, le mot de passe est redemandé', async () => {
  const { token, user } = await signupUser(app);
  let r = await app.inject({ method: 'DELETE', url: '/account', headers: authed(token) });
  assert.equal(r.statusCode, 400, 'sans mot de passe');
  r = await app.inject({ method: 'DELETE', url: '/account', headers: authed(token), payload: { password: 'PasLeBonMotDePasse9' } });
  assert.equal(r.statusCode, 401, 'mauvais mot de passe');
  const acct = await db.query(`SELECT deleted_at FROM users WHERE id=$1`, [user.id]);
  assert.equal(acct.rows[0].deleted_at, null, 'le compte est intact');
  const audit = await db.query(`SELECT 1 FROM audit_log WHERE user_id=$1 AND action='confirm_fail'`, [user.id]);
  assert.equal(audit.rowCount, 1, 'l echec est trace');
});

test('suppression : avec la MFA active, le code est redemandé aussi', async () => {
  const { token, user } = await signupUser(app);
  const secret = generateSecret();
  await db.query(`UPDATE users SET totp_secret=$2, totp_enabled=true WHERE id=$1`, [user.id, secret]);
  let r = await app.inject({ method: 'DELETE', url: '/account', headers: authed(token), payload: { password: STRONG_PASSWORD } });
  assert.equal(r.statusCode, 401); assert.equal(r.json().mfaRequired, true);
  r = await app.inject({ method: 'DELETE', url: '/account', headers: authed(token), payload: { password: STRONG_PASSWORD, otp: totpCode(secret) } });
  assert.equal(r.statusCode, 200);
});

test('mot de passe : le changer exige l ancien, refuse un nouveau faible, et coupe les autres sessions', async () => {
  const u = await signupUser(app);
  const autre = (await app.inject({ method: 'POST', url: '/auth/login', payload: { email: u.email, password: u.password } })).json().token;
  const NOUVEAU = 'Sumito-Pac-Marguerite-2026';
  let r = await app.inject({ method: 'POST', url: '/account/password', headers: authed(u.token), payload: { current: 'PasLeBonMotDePasse9', nouveau: NOUVEAU } });
  assert.equal(r.statusCode, 401, 'ancien mot de passe faux');
  for (const faible of ['12345678', '1234567890', 'azertyuiop', 'aaaaaaaaaaaa', u.password]) {
    r = await app.inject({ method: 'POST', url: '/account/password', headers: authed(u.token), payload: { current: u.password, nouveau: faible } });
    assert.equal(r.statusCode, 400, 'refusé : ' + faible); assert.equal(r.json().motDePasseRefuse, true);
  }
  r = await app.inject({ method: 'POST', url: '/account/password', headers: authed(u.token), payload: { current: u.password, nouveau: NOUVEAU } });
  assert.equal(r.statusCode, 200); const neuf = r.json().token; assert.ok(neuf);
  // les anciennes sessions tombent, la nouvelle marche
  for (const tok of [u.token, autre]) assert.equal((await app.inject({ method: 'GET', url: '/profile', headers: authed(tok) })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: '/profile', headers: authed(neuf) })).statusCode, 200);
  // l'ancien mot de passe ne connecte plus, le nouveau oui
  assert.equal((await app.inject({ method: 'POST', url: '/auth/login', payload: { email: u.email, password: u.password } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/auth/login', payload: { email: u.email, password: NOUVEAU } })).statusCode, 200);
  const audit = await db.query(`SELECT 1 FROM audit_log WHERE user_id=$1 AND action='password_change'`, [u.user.id]);
  assert.equal(audit.rowCount, 1);
});

test('mot de passe : un compte créé avec l ancienne règle (8 caractères) se connecte toujours', async () => {
  const email = uniqueEmail('ancien');
  const { hashPassword } = await import('../src/auth.js');
  await db.query(`INSERT INTO users (email, password_hash, username, role) VALUES ($1, $2, 'ancien', 'player')`, [email, await hashPassword('12345678')]);
  const r = await app.inject({ method: 'POST', url: '/auth/login', payload: { email, password: '12345678' } });
  assert.equal(r.statusCode, 200);
});
