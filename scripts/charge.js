/* Test de charge de l'inscription : N requêtes lâchées dans la même seconde.

   Pourquoi (décembre 2026) : avant d'ouvrir les comptes au public, savoir ce qui
   se passe quand 100 personnes — ou 100 robots — appuient sur « s'inscrire » en
   même temps. Trois questions, trois scénarios :

     distinct  N adresses différentes. Mesure la capacité réelle : chaque
               inscription coûte un calcul argon2id, volontairement lent. C'est
               la question « combien de temps, et est-ce que ça tient ».
     meme      N fois LA MÊME adresse. La colonne email est UNIQUE : une seule
               doit passer, les autres doivent recevoir un 409 propre, jamais un
               500. C'est la question de la course entre requêtes simultanées.
     limite    N requêtes avec les limites réelles. Doit s'arrêter à
               LIMITE_INSCRIPTION (5 par heure et par adresse) et refuser le
               reste en 429.

   La preuve de travail est résolue côté client avant le tir, comme le ferait un
   navigateur — sinon on mesurerait ma propre machine, pas le serveur. Le coût de
   cette résolution est mesuré à part : c'est lui qui dit ce qu'un attaquant doit
   dépenser pour chaque compte créé.

     node scripts/charge.js                          # les trois, N=100
     node scripts/charge.js --n 500 --scenario meme
     node scripts/charge.js --url https://api.abalassembly.fr   # contre un vrai serveur

   Contre un serveur déjà lancé, passer --url ; sinon le script en démarre un.
   Les limites se lèvent par RATE_LIMIT_MAX_TEST_OVERRIDE et
   RATE_LIMIT_AUTH_MAX_TEST_OVERRIDE (voir src/protection.js).                */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resoudreDefi } from '../src/preuveClient.js';

const arg = (nom, defaut) => {
  const i = process.argv.indexOf('--' + nom);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : defaut;
};
const N         = Number(arg('n', 100));
const SCENARIOS = arg('scenario', 'distinct,meme,limite').split(',');
const URL_EXT   = arg('url', '');

// ─── mesures ───
const pct = (tri, p) => tri.length ? tri[Math.min(tri.length - 1, Math.floor(tri.length * p))] : 0;

function rendu(nom, resultats, msTotal, memoire) {
  const lat = resultats.map(r => r.ms).sort((a, b) => a - b);
  const codes = {};
  for (const r of resultats) codes[r.code] = (codes[r.code] || 0) + 1;
  console.log('\n── ' + nom + ' ──');
  console.log('  reponses      : ' + Object.keys(codes).sort().map(c => c + ' x' + codes[c]).join('  '));
  console.log('  duree totale  : ' + msTotal + ' ms   (' + (N / (msTotal / 1000)).toFixed(1) + ' req/s)');
  console.log('  latence       : p50 ' + pct(lat, 0.5) + ' ms   p95 ' + pct(lat, 0.95) + ' ms   max ' + lat[lat.length - 1] + ' ms');
  if (memoire) console.log('  memoire       : ' + memoire);
  const err = resultats.filter(r => r.code >= 500);
  if (err.length) {
    console.log('  !! ' + err.length + ' erreur(s) serveur — ' + String(err[0].corps).slice(0, 120));
    return false;
  }
  return codes;
}

// ─── un tir ───
async function tir(base, nom, fabriquer, pid) {
  // 1. récupérer et résoudre N défis AVANT le tir : on mesure le serveur, pas le client
  const t0 = Date.now();
  const preuves = [];
  for (let i = 0; i < N; i++) {
    const d = await (await fetch(base + '/auth/defi')).json();
    if (!d.defi) throw new Error('defi indisponible : ' + JSON.stringify(d).slice(0, 120));
    preuves.push(resoudreDefi(d.defi));   // -> { defi, nonce }
  }
  const msPreuves = Date.now() - t0;

  // 2. tout partir en même temps
  let pic = 0;
  const montre = pid ? setInterval(() => { const m = memoireMo(pid); if (m > pic) pic = m; }, 100) : null;
  const debut = Date.now();
  const resultats = await Promise.all(preuves.map(async (preuve, i) => {
    const t = Date.now();
    try {
      const r = await fetch(base + '/auth/signup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...fabriquer(i), preuve })
      });
      const corps = await r.text();
      return { code: r.status, ms: Date.now() - t, corps };
    } catch (e) {
      return { code: 0, ms: Date.now() - t, corps: e.message };
    }
  }));
  const msTotal = Date.now() - debut;
  if (montre) clearInterval(montre);

  const codes = rendu(nom, resultats, msTotal, pic ? pic + ' Mo au pic' : null);
  console.log('  cout attaquant: ' + (msPreuves / N).toFixed(0) + ' ms de calcul par compte (preuve de travail)');
  return codes;
}

// ─── serveur ───
async function attendre(base, essais = 60) {
  for (let i = 0; i < essais; i++) {
    try { if ((await fetch(base + '/auth/defi')).ok) return true; } catch (e) { /* pas encore la */ }
    await new Promise(r => setTimeout(r, 500));
  }
  return false;
}

// RSS du serveur, en Mo : argon2id reserve 64 Mo par calcul, la question est combien en meme temps
function memoireMo(pid) {
  try { return Math.round(Number(readFileSync('/proc/' + pid + '/statm', 'utf8').split(' ')[1]) * 4096 / 1048576); }
  catch (e) { return null; }
}

async function lancerServeur(port, env) {
  const p = spawn(process.execPath, ['--env-file=.env.test', 'src/server.js'], {
    env: { ...process.env, ...env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let journal = '';
  p.stdout.on('data', d => journal += d);
  p.stderr.on('data', d => journal += d);
  if (!await attendre('http://127.0.0.1:' + port)) {
    p.kill('SIGKILL');
    throw new Error('le serveur n a pas demarre :\n' + journal.slice(-600));
  }
  return { p, journal: () => journal };
}

// ─── programme ───
let pidServeur = null;
const tir2 = (base, nom, f) => tir(base, nom, f, pidServeur);
const alea = () => crypto.randomBytes(6).toString('hex');
const MDP = 'Marguerite-Belge-2026!';
let souci = false;

for (const scenario of SCENARIOS) {
  const port = 3100 + Math.floor(Math.random() * 300);
  // 'limite' garde les limites réelles ; les deux autres les lèvent pour mesurer le serveur lui-même
  // 'limite' ne leve QUE la limite globale, pour que la recuperation des N defis ne la
  // consomme pas : la question posee est celle de LIMITE_INSCRIPTION, pas du plafond global.
  const env = scenario === 'limite'
    ? { RATE_LIMIT_MAX_TEST_OVERRIDE: String(N * 4) }
    : { RATE_LIMIT_MAX_TEST_OVERRIDE: String(N * 4), RATE_LIMIT_AUTH_MAX_TEST_OVERRIDE: String(N * 4) };

  // Les compteurs de debit vivent dans Redis et survivent au redemarrage du serveur :
  // sans ce nettoyage, le scenario 'limite' heriterait de l'heure deja consommee par les
  // deux precedents et refuserait tout, ce qui ne prouverait rien.
  // Un client jetable, et non le client partage de src/redis.js : le fermer coupait la
  // connexion pour les scenarios suivants (« Connection is closed » au deuxieme tir).
  if (!URL_EXT) {
    const { default: Redis } = await import('ioredis');
    const r = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', { maxRetriesPerRequest: 3 });
    try {
      const cles = await r.keys('*rate*');
      if (cles.length) await r.del(...cles);
    } finally { r.disconnect(); }
  }

  let srv = null, base = URL_EXT;
  if (!URL_EXT) { srv = await lancerServeur(port, env); base = 'http://127.0.0.1:' + port; pidServeur = srv.p.pid; } else pidServeur = null;

  try {
    const marque = alea();
    if (scenario === 'distinct') {
      const codes = await tir2(base, N + ' inscriptions, ' + N + ' adresses differentes (limites levees)',
        (i) => ({ email: 'charge-' + marque + '-' + i + '@exemple.test', password: MDP, username: 'joueur_' + marque + '_' + i }));
      if (!codes) souci = true;
      else if ((codes[200] || 0) + (codes[201] || 0) !== N) { console.log('  !! toutes ne sont pas passees alors que les limites sont levees'); souci = true; }

    } else if (scenario === 'meme') {
      const un = 'course-' + marque + '@exemple.test';
      const codes = await tir2(base, N + ' inscriptions sur LA MEME adresse (course sur la contrainte UNIQUE)',
        () => ({ email: un, password: MDP, username: 'joueur_' + marque }));
      if (!codes) souci = true;
      else {
        const ok = (codes[200] || 0) + (codes[201] || 0), conflit = codes[409] || 0;
        console.log('  attendu       : 1 creation, ' + (N - 1) + ' conflits 409, aucun 500');
        console.log('  obtenu        : ' + ok + ' creation(s), ' + conflit + ' conflit(s)');
        if (ok !== 1 || conflit !== N - 1) { console.log('  !! la contrainte UNIQUE ne protege pas la course'); souci = true; }
      }

    } else if (scenario === 'limite') {
      const codes = await tir2(base, N + ' inscriptions depuis UNE adresse IP (limites reelles)',
        (i) => ({ email: 'limite-' + marque + '-' + i + '@exemple.test', password: MDP, username: 'joueur_' + marque + '_' + i }));
      if (!codes) souci = true;
      else {
        const ok = (codes[200] || 0) + (codes[201] || 0), refus = codes[429] || 0;
        console.log('  attendu       : au plus 5 passent (LIMITE_INSCRIPTION), le reste en 429');
        console.log('  obtenu        : ' + ok + ' passee(s), ' + refus + ' refusee(s)');
        if (ok > 5) { console.log('  !! la limite laisse passer plus que son plafond sous rafale'); souci = true; }
      }
    }
  } catch (e) {
    console.log('\n── ' + scenario + ' ── ECHEC : ' + e.message);
    souci = true;
  } finally {
    if (srv) srv.p.kill('SIGKILL');
  }
}

console.log('\n' + (souci ? 'DES CHOSES A REGARDER (voir les !! ci-dessus)' : 'Rien d anormal.'));
process.exit(souci ? 1 : 0);
