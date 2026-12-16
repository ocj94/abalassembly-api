// La surveillance technique : compteurs, /pret, /metrics, alertes espacées.
// Ce que ces tests gardent, c'est la leçon du test de charge du 15/12/2026 : des réponses
// 500 étaient parties sans que rien ne les compte ni ne les signale.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';

// helpers.js desserre la limite de debit pour la suite (sinon les dizaines de requetes
// envoyees depuis 127.0.0.1 partent en 429 avant d'atteindre ce qu'on veut mesurer) :
// il doit etre charge AVANT build(), qui enregistre le limiteur.
import './helpers.js';

process.env.METRICS_TOKEN = 'jeton-de-test-des-metriques';
process.env.ALERTE_REPOS_MIN = '15';

const S = await import('../src/surveillance.js');
const { build } = await import('../src/server.js');
const { db } = await import('../src/db.js');
const { redis } = await import('../src/redis.js');

const app = await build();
await app.ready();
after(async () => { await app.close(); await db.end().catch(() => {}); redis.disconnect(); });

test('les compteurs rangent chaque reponse dans sa classe, et 429 compte aussi comme 4xx', () => {
  S.raz();
  S.noter('/health', 'GET', 200, 3);
  S.noter('/auth/login', 'POST', 401, 40);
  S.noter('/auth/signup', 'POST', 429, 1);
  S.noter('/auth/signup', 'POST', 500, 5200);
  const e = S.etat();
  assert.strictEqual(e.requetes, 4);
  assert.strictEqual(e.c2xx, 1);
  assert.strictEqual(e.c4xx, 2, '401 et 429');
  assert.strictEqual(e.c429, 1);
  assert.strictEqual(e.c5xx, 1);
  assert.strictEqual(e.depassements, 1, '5 200 ms depasse la derniere borne');
  assert.deepStrictEqual(e.routes, [{ route: 'POST /auth/signup', n: 1, dernier: e.routes[0].dernier }],
    'seules les 5xx sont rangees par route');
});

test('les metriques sortent au format de Prometheus, avec des seaux cumulatifs', () => {
  S.raz();
  [2, 8, 8, 300].forEach(ms => S.noter('/health', 'GET', 200, ms));
  const m = S.metriques();
  assert.match(m, /# TYPE aba_requetes_total counter/);
  assert.match(m, /aba_requetes_total\{classe="2xx"\} 4/);
  assert.match(m, /aba_latence_ms_bucket\{le="5"\} 1/);
  assert.match(m, /aba_latence_ms_bucket\{le="10"\} 3/, 'cumulatif : 2 ms + deux fois 8 ms');
  assert.match(m, /aba_latence_ms_bucket\{le="\+Inf"\} 4/);
  assert.match(m, /aba_latence_ms_count 4/);
  assert.match(m, /aba_pool_connexions\{etat="attente"\} \d+/);
  assert.ok(m.endsWith('\n'), 'le format exige une ligne vide finale');
});

test('/metrics est invisible sans le bon jeton, et le compare a duree constante', async () => {
  const sans = await app.inject({ method: 'GET', url: '/metrics' });
  assert.strictEqual(sans.statusCode, 404, 'sans jeton : la route n\'existe pas');
  const faux = await app.inject({ method: 'GET', url: '/metrics', headers: { authorization: 'Bearer faux' } });
  assert.strictEqual(faux.statusCode, 404);
  const bon = await app.inject({ method: 'GET', url: '/metrics', headers: { authorization: 'Bearer ' + process.env.METRICS_TOKEN } });
  assert.strictEqual(bon.statusCode, 200);
  assert.match(bon.headers['content-type'], /text\/plain/);
  assert.match(bon.body, /aba_debout_secondes/);
  assert.ok(S.memeJeton('abc', 'abc') && !S.memeJeton('abc', 'abd') && !S.memeJeton('abc', 'abcd'),
    'comparaison a duree constante, longueurs comprises');
});

test('/pret interroge vraiment la base et Redis, la ou /health ne dit que « je reponds »', async () => {
  const vie = await app.inject({ method: 'GET', url: '/health' });
  assert.strictEqual(vie.statusCode, 200);
  assert.strictEqual(JSON.parse(vie.body).ok, true);

  const r = await app.inject({ method: 'GET', url: '/pret' });
  assert.strictEqual(r.statusCode, 200);
  const j = JSON.parse(r.body);
  assert.strictEqual(j.pret, true);
  assert.strictEqual(j.base, 'ok');
  assert.strictEqual(j.redis, 'ok');
  assert.ok(j.pool && typeof j.pool.enAttente === 'number', 'l\'etat du pool est rendu');
});

test('/pret repond 503 quand la base ne repond pas', async () => {
  const vraie = db.query;
  db.query = () => new Promise(() => {});          // une requete qui ne revient jamais
  try {
    const r = await app.inject({ method: 'GET', url: '/pret' });
    assert.strictEqual(r.statusCode, 503, 'base muette : le repartiteur doit cesser d\'envoyer du trafic');
    const j = JSON.parse(r.body);
    assert.strictEqual(j.pret, false);
    assert.match(j.base, /pas de reponse|pas de réponse/);
    assert.strictEqual(j.redis, 'ok', 'Redis repond toujours : on dit lequel des deux a lache');
  } finally { db.query = vraie; }
});

test('une rafale de pannes ne produit qu\'une alerte par periode de repos', async () => {
  S.raz();
  const envoyes = [];
  const envoyer = async (url, opts) => { envoyes.push(JSON.parse(opts.body)); return { ok: true }; };
  const url = process.env.ALERTE_URL;
  process.env.ALERTE_URL = 'https://exemple.invalide/alerte';
  try {
    const t = 1_000_000;
    assert.strictEqual(await S.alerter('erreur_interne', { n: 1 }, { envoyer, maintenant: t }), true, 'la premiere part');
    for (let i = 2; i <= 50; i++) {
      assert.strictEqual(await S.alerter('erreur_interne', { n: i }, { envoyer, maintenant: t + i * 1000 }), false);
    }
    assert.strictEqual(await S.alerter('pool_sature', { enAttente: 9 }, { envoyer, maintenant: t + 1000 }), true,
      'un autre type d\'alerte a son propre repos');
    assert.strictEqual(await S.alerter('erreur_interne', { n: 99 }, { envoyer, maintenant: t + 16 * 60000 }), true,
      'apres le repos, elle repart');
    assert.strictEqual(envoyes.length, 3, '50 pannes + 1 pool : 3 messages, pas 51');
    assert.strictEqual(envoyes[0].source, 'abalassembly-api');
    assert.strictEqual(envoyes[0].alertes[0].type, 'erreur_interne');
  } finally { if (url === undefined) delete process.env.ALERTE_URL; else process.env.ALERTE_URL = url; }
});

test('une erreur interne ne fuite pas son message, mais laisse un identifiant a suivre', async () => {
  const a = await build();
  // Une vraie panne, pas une surcharge passagere : celle-la reste une 500 (le message
  // « Connection terminated... » est desormais lu comme une surcharge et rend un 503).
  a.get('/casse-exprès', async () => { throw new Error('relation "users" does not exist'); });
  await a.ready();
  try {
    const r = await a.inject({ method: 'GET', url: '/casse-exprès' });
    assert.strictEqual(r.statusCode, 500);
    const j = JSON.parse(r.body);
    assert.strictEqual(j.error, 'internal');
    assert.ok(j.id, 'un identifiant de requete, pour retrouver la ligne dans le journal');
    assert.ok(!/relation|does not exist/i.test(r.body), 'l\'interieur ne sort pas');
  } finally { await a.close(); }
});

test('une erreur 4xx garde son message : c\'est une reponse utile au client', async () => {
  const r = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'pas-un-email' } });
  assert.ok(r.statusCode >= 400 && r.statusCode < 500, 'attendu une 4xx, obtenu ' + r.statusCode);
  assert.ok(r.body.length > 2, 'le corps n\'est pas vide');
});

// ─── La file devant argon2 et le 503 de surcharge (16/12/2026) ───

test('la file ne laisse jamais plus de calculs en parallele que son quota', async () => {
  const F = await import('../src/fileArgon2.js');
  F.razFile();
  let enCours = 0, pointe = 0;
  const faux = () => F.avecFile(async () => {
    enCours++; if (enCours > pointe) pointe = enCours;
    await new Promise(r => setTimeout(r, 15));
    enCours--;
  });
  await Promise.all(Array.from({ length: 30 }, faux));
  assert.ok(pointe <= F.SIMULTANES, 'jusqu\'a ' + pointe + ' calculs en parallele pour un quota de ' + F.SIMULTANES);
  assert.ok(pointe >= 1, 'la file laisse bien passer');
  assert.strictEqual(F.etatFile().actifs, 0, 'toutes les places sont rendues a la fin');
  assert.strictEqual(F.etatFile().enAttente, 0);
});

test('au-dela de la file maximale, on refuse tout de suite plutot que de faire patienter', async () => {
  const F = await import('../src/fileArgon2.js');
  const avant = process.env.ARGON2_FILE_MAX;
  process.env.ARGON2_FILE_MAX = '3';
  try {
    // Le module lit FILE_MAX au chargement : on verifie ici l'erreur elle-meme, qui est
    // ce que src/surveillance.js traduit en 503.
    const e = new F.Surcharge();
    assert.strictEqual(e.statusCode, 503);
    assert.strictEqual(e.surcharge, true);
    assert.match(e.message, /trop de monde/);
  } finally { if (avant === undefined) delete process.env.ARGON2_FILE_MAX; else process.env.ARGON2_FILE_MAX = avant; }
});

test('une saturation du pool devient un 503 avec Retry-After, pas une 500', async () => {
  const a = await build();
  a.get('/pool-sature-exprès', async () => { throw new Error('Connection terminated due to connection timeout'); });
  a.get('/file-pleine-exprès', async () => { const F = await import('../src/fileArgon2.js'); throw new F.Surcharge(); });
  await a.ready();
  try {
    for (const url of ['/pool-sature-exprès', '/file-pleine-exprès']) {
      const r = await a.inject({ method: 'GET', url });
      assert.strictEqual(r.statusCode, 503, url);
      assert.strictEqual(r.headers['retry-after'], '2', url + ' : le client doit savoir quand revenir');
      const j = JSON.parse(r.body);
      assert.strictEqual(j.error, 'unavailable');
      assert.ok(j.id, 'un identifiant pour retrouver la ligne du journal');
      assert.ok(!/Connection terminated/i.test(r.body), 'l\'interieur ne sort pas davantage qu\'avec une 500');
    }
  } finally { await a.close(); }
});

test('estSurcharge reconnait les pannes passageres, et seulement elles', () => {
  assert.ok(S.estSurcharge({ surcharge: true }));
  assert.ok(S.estSurcharge(new Error('Connection terminated due to connection timeout')));
  assert.ok(S.estSurcharge(new Error('timeout exceeded when trying to connect')));
  assert.ok(!S.estSurcharge(new Error('relation "users" does not exist')), 'une vraie panne reste une 500');
  assert.ok(!S.estSurcharge(null));
});

test('les 503 sont comptes a part, et la file est lisible dans les metriques', () => {
  S.raz();
  S.noter('/auth/signup', 'POST', 503, 12);
  S.noter('/auth/signup', 'POST', 500, 5000);
  const e = S.etat();
  assert.strictEqual(e.c503, 1);
  assert.strictEqual(e.c5xx, 2, 'un 503 reste une 5xx');
  const m = S.metriques();
  assert.match(m, /aba_surcharges_total 1/);
  assert.match(m, /aba_argon2\{etat="max"\} \d+/);
  assert.match(m, /aba_argon2\{etat="attente"\} \d+/);
});
