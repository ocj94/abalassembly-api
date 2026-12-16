import crypto from 'node:crypto';
import { db } from './db.js';
import { redis } from './redis.js';
import { etatFile } from './fileArgon2.js';

/* Surveillance technique (16/12/2026).

   src/jobs/alertes.js surveille les ABUS (connexions ratées, inscriptions en masse) en
   relisant audit_log chaque heure. Il ne voit rien des PANNES : le test de charge du
   15/12/2026 a renvoyé 16 réponses 500 sur 100 inscriptions — épuisement du pool de
   connexions — et rien, nulle part, ne l'aurait signalé. audit_log ne garde que les
   évènements de sécurité, /health répondait « ok » même la base débranchée, et le nombre
   de requêtes en échec n'était compté nulle part.

   Ce module tient trois choses, toutes en mémoire (remises à zéro au redémarrage : ce
   sont des compteurs à gratter par un collecteur, pas un historique) :
   - des compteurs par classe de réponse, les routes qui échouent, et la latence ;
   - un instantané du pool PostgreSQL, parce que c'est précisément ce qui a cédé ;
   - l'envoi des alertes, espacées : une rafale de 500 ne doit pas produire 500 messages.

   Exposé par /metrics au format texte de Prometheus (jeton METRICS_TOKEN), et par /pret,
   qui interroge vraiment la base et Redis. Voir docs-fr/Surveillance.fr.md. */

const DEBUT = Date.now();

// Bornes cumulatives de latence, en millisecondes (histogramme Prometheus).
export const BORNES = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000];

const c = {
  requetes: 0, c2xx: 0, c3xx: 0, c4xx: 0, c429: 0, c5xx: 0, c503: 0,
  sommeMs: 0, seaux: BORNES.map(() => 0), depassements: 0
};
const routes = new Map();   // 'POST /auth/signup' -> { n, dernier }
const envois = new Map();   // type d'alerte -> instant du dernier envoi

export function etat() {
  return {
    ...c, seaux: c.seaux.slice(), debutMs: DEBUT, deboutS: Math.round((Date.now() - DEBUT) / 1000),
    routes: [...routes.entries()].map(([r, v]) => ({ route: r, n: v.n, dernier: v.dernier }))
  };
}

export function raz() {
  c.requetes = c.c2xx = c.c3xx = c.c4xx = c.c429 = c.c5xx = c.c503 = c.sommeMs = c.depassements = 0;
  c.seaux = BORNES.map(() => 0);
  routes.clear(); envois.clear();
}

/* Une réponse vient de partir : on la range. `route` est le gabarit de la route
   (/game/:id), pas l'URL reçue : sinon chaque identifiant créerait sa propre ligne
   de métrique, et le collecteur exploserait (cardinalité). */
export function noter(route, methode, code, ms) {
  c.requetes++;
  if (code === 503) { c.c503++; c.c5xx++; }
  else if (code >= 500) c.c5xx++;
  else if (code === 429) { c.c429++; c.c4xx++; }
  else if (code >= 400) c.c4xx++;
  else if (code >= 300) c.c3xx++;
  else c.c2xx++;
  c.sommeMs += ms;
  let place = false;
  for (let i = 0; i < BORNES.length; i++) if (ms <= BORNES[i]) { c.seaux[i]++; place = true; break; }
  if (!place) c.depassements++;
  if (code >= 500) {
    const cle = methode + ' ' + (route || 'inconnue');
    const v = routes.get(cle) || { n: 0, dernier: null };
    v.n++; v.dernier = new Date().toISOString();
    routes.set(cle, v);
  }
}

/* Instantané du pool PostgreSQL. `waiting` est le chiffre qui compte : c'est le nombre de
   requêtes qui attendent une connexion libre. Tant qu'il reste à 0, le pool suit ; dès
   qu'il monte, les suivantes partiront en 500 au bout de connectionTimeoutMillis. */
export function pool() {
  return { total: db.totalCount | 0, libres: db.idleCount | 0, enAttente: db.waitingCount | 0, max: 20 };
}

const nombre = (nom, defaut) => { const n = Number(process.env[nom]); return Number.isFinite(n) && n >= 0 ? n : defaut; };

/* Envoi d'une alerte, au plus une fois par `ALERTE_REPOS_MIN` minutes et par type (15 par
   défaut). Même destination que les alertes d'abus : ALERTE_URL, un seul webhook à régler.
   Renvoie true si l'alerte est partie, false si elle a été tue par le repos. */
export async function alerter(type, detail, { envoyer = globalThis.fetch, maintenant = Date.now() } = {}) {
  const repos = nombre('ALERTE_REPOS_MIN', 15) * 60000;
  const vu = envois.get(type);
  if (vu !== undefined && maintenant - vu < repos) return false;
  envois.set(type, maintenant);
  const quand = new Date(maintenant).toISOString();
  console.warn('[alerte]', quand, JSON.stringify({ type, ...detail }));
  if (process.env.ALERTE_URL && envoyer) {
    try {
      await envoyer(process.env.ALERTE_URL, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: 'abalassembly-api', quand, alertes: [{ type, ...detail }] })
      });
    } catch (e) { console.error('[alerte] envoi impossible :', e.message); }
  }
  return true;
}

/* Est-ce que le service peut vraiment servir ? /health dit seulement que le processus
   répond ; ici on demande à la base et à Redis de prouver qu'ils sont là. Sans ça, un
   répartiteur de charge continue d'envoyer du trafic à une instance dont la base est
   tombée, et chaque requête part en 500. Deux secondes de patience au maximum. */
export async function pret() {
  const delai = (p, nom) => Promise.race([
    p, new Promise((_, ko) => setTimeout(() => ko(new Error(nom + ' : pas de réponse en 2 s')), 2000))
  ]);
  const r = { pret: true, base: 'ok', redis: 'ok', pool: pool() };
  try { await delai(db.query('SELECT 1'), 'base'); }
  catch (e) { r.pret = false; r.base = e.message; }
  try { await delai(redis.ping(), 'redis'); }
  catch (e) { r.pret = false; r.redis = e.message; }
  return r;
}

/* Deux causes, une même réalité : on est débordé une seconde, et rien n'est cassé.
   - `surcharge` : notre propre file devant argon2 a refusé d'allonger (src/fileArgon2.js) ;
   - le pool PostgreSQL n'a pas rendu de connexion dans le délai imparti — le message vient
     de `pg`, qui n'attache ni code ni classe à cette erreur-là : il faut le lire. */
export const RETRY_APRES_S = Number(process.env.RETRY_APRES_S) || 2;
export function estSurcharge(err) {
  if (!err) return false;
  if (err.surcharge === true) return true;
  const m = String(err.message || '');
  return /Connection terminated due to connection timeout|timeout exceeded when trying to connect|Connection terminated unexpectedly/i.test(m);
}

/* Comparaison à durée constante, comme pour les jetons de confirmation (src/routes/account.js) :
   un « === » renvoie dès le premier caractère faux et laisse deviner le jeton lettre à lettre. */
export function memeJeton(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const echappe = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ');

/* Format texte de Prometheus : c'est ce que savent lire Grafana Cloud, un Prometheus
   auto-hébergé, Netdata, et la plupart des sondes. Pas de dépendance ajoutée pour ça —
   le format tient en trente lignes et une bibliothèque de plus, c'est une surface de plus. */
export function metriques() {
  const p = pool(), e = etat(), l = [];
  const m = (nom, aide, type, lignes) => { l.push('# HELP ' + nom + ' ' + aide, '# TYPE ' + nom + ' ' + type, ...lignes); };
  m('aba_debout_secondes', 'Secondes depuis le demarrage du processus.', 'gauge', ['aba_debout_secondes ' + e.deboutS]);
  m('aba_requetes_total', 'Reponses envoyees, par classe de code.', 'counter', [
    'aba_requetes_total{classe="2xx"} ' + e.c2xx, 'aba_requetes_total{classe="3xx"} ' + e.c3xx,
    'aba_requetes_total{classe="4xx"} ' + e.c4xx, 'aba_requetes_total{classe="5xx"} ' + e.c5xx]);
  m('aba_limitees_total', 'Reponses 429 (limite de debit atteinte).', 'counter', ['aba_limitees_total ' + e.c429]);
  let cumul = 0;
  const seaux = BORNES.map((b, i) => { cumul += e.seaux[i]; return 'aba_latence_ms_bucket{le="' + b + '"} ' + cumul; });
  seaux.push('aba_latence_ms_bucket{le="+Inf"} ' + e.requetes,
    'aba_latence_ms_sum ' + Math.round(e.sommeMs), 'aba_latence_ms_count ' + e.requetes);
  m('aba_latence_ms', 'Temps de reponse, en millisecondes.', 'histogram', seaux);
  m('aba_pool_connexions', 'Pool PostgreSQL : connexions ouvertes, libres, et requetes en attente.', 'gauge', [
    'aba_pool_connexions{etat="total"} ' + p.total, 'aba_pool_connexions{etat="libres"} ' + p.libres,
    'aba_pool_connexions{etat="attente"} ' + p.enAttente, 'aba_pool_connexions{etat="max"} ' + p.max]);
  const f = etatFile();
  m('aba_surcharges_total', 'Reponses 503 : surcharge passagere, rien de casse.', 'counter', ['aba_surcharges_total ' + e.c503]);
  m('aba_argon2', 'File d attente devant argon2 : calculs en cours, en attente, quota, plus longue file vue.', 'gauge', [
    'aba_argon2{etat="actifs"} ' + f.actifs, 'aba_argon2{etat="attente"} ' + f.enAttente,
    'aba_argon2{etat="max"} ' + f.max, 'aba_argon2{etat="pointe"} ' + f.pointe]);
  m('aba_echecs_route_total', 'Reponses 5xx, par route.', 'counter',
    e.routes.map(r => 'aba_echecs_route_total{route="' + echappe(r.route) + '"} ' + r.n));
  return l.join('\n') + '\n';
}

/* Branche la surveillance sur le serveur : compteurs à chaque réponse, alerte sur les
   pannes, et les deux routes de lecture. Appelé depuis src/server.js. */
export function brancher(app) {
  const seuilAttente = nombre('ALERTE_POOL_ATTENTE', 5);

  app.addHook('onResponse', async (req, reply) => {
    const route = (req.routeOptions && req.routeOptions.url) || req.url;
    noter(route, req.method, reply.statusCode, reply.elapsedTime || 0);
    const p = pool();
    if (p.enAttente >= seuilAttente) await alerter('pool_sature', { ...p, route });
  });

  /* Une 5xx ne sort jamais avec son message d'origine : « Connection terminated due to
     connection timeout » renseigne un attaquant sur l'intérieur. Le message complet est
     dans le journal, rattaché à l'identifiant que reçoit le client. Les 4xx, elles,
     passent telles quelles : ce sont les réponses utiles au client. */
  app.setErrorHandler(async (err, req, reply) => {
    const code = err.statusCode || 500;

    /* Surcharge passagère : la base va bien, c'est nous qui sommes débordés une seconde.
       Une 500 dirait « le serveur est cassé » et le client abandonnerait ; un 503 avec
       Retry-After dit « reviens dans deux secondes », ce que navigateurs, sondes et
       clients HTTP savent respecter. */
    if (estSurcharge(err)) {
      const route = (req.routeOptions && req.routeOptions.url) || req.url;
      req.log.warn({ id: req.id, route, message: err.message }, 'surcharge passagere');
      await alerter('surcharge', { route, methode: req.method, message: err.message, pool: pool(), file: etatFile() });
      return reply.code(503).header('retry-after', String(RETRY_APRES_S)).send({
        error: 'unavailable', retryAfter: RETRY_APRES_S, id: req.id,
        message: 'trop de monde en même temps : réessayer dans quelques secondes'
      });
    }

    if (code < 500) return reply.code(code).send({ error: err.error || err.name, message: err.message });
    req.log.error({ err, id: req.id, route: req.routeOptions && req.routeOptions.url }, 'erreur interne');
    await alerter('erreur_interne', {
      route: (req.routeOptions && req.routeOptions.url) || req.url, methode: req.method,
      message: err.message, id: req.id
    });
    return reply.code(500).send({ error: 'internal', id: req.id });
  });

  app.get('/pret', async (req, reply) => {
    const r = await pret();
    return reply.code(r.pret ? 200 : 503).send(r);
  });

  /* Sans METRICS_TOKEN réglé, la route n'existe pas (404, comme les gardes de sécurité
     de l'API) : les métriques racontent le trafic, les routes et la santé interne. */
  app.get('/metrics', async (req, reply) => {
    const jeton = process.env.METRICS_TOKEN;
    const donne = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!jeton || !memeJeton(donne, jeton)) return reply.code(404).send({ error: 'not_found' });
    return reply.type('text/plain; version=0.0.4; charset=utf-8').send(metriques());
  });
}
