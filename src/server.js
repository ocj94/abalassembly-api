import Fastify from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { cleIp } from './protection.js';
import { redis } from './redis.js';
import { jwtSecret, hashIp } from './auth.js';
import { totpCle } from './secretTotp.js';
import { brancher as brancherSurveillance } from './surveillance.js';

import authRoutes from './routes/auth.js';
import profileRoutes from './routes/profile.js';
import progressRoutes from './routes/progress.js';
import gameRoutes from './routes/game.js';
import labRoutes from './routes/lab.js';
import ordoRoutes from './routes/ordo.js';
import { arreter as arreterVerificateur } from './verificateur.js';
import tournamentRoutes from './routes/tournament.js';
import accountRoutes from './routes/account.js';
import mfaRoutes from './routes/mfa.js';

/* Quels relais croire pour l'adresse du client (en-tête X-Forwarded-For).
   Avant : trustProxy: true, c'est-à-dire croire N'IMPORTE QUI. Chaque requête
   pouvait annoncer sa propre adresse, et la limite de débit (comptée par
   adresse) ne limitait plus rien. Désormais, rien n'est cru par défaut ;
   derrière un relais, TRUST_PROXY donne son adresse (ou ses plages) ou le
   nombre de relais — voir docs-fr/DEPLOY.fr.md. « true » est refusé. */
export function trustProxyDe(v) {
  v = String(v || '').trim();
  if (!v || v === 'false' || v === '0') return false;
  if (v === 'true') throw new Error('TRUST_PROXY=true ferait croire l\'adresse annoncée par n\'importe quel client : donner l\'adresse du relais (ex. 127.0.0.1) ou le nombre de relais (ex. 1)');
  if (/^\d+$/.test(v)) return Number(v);
  return v.split(',').map(x => x.trim()).filter(Boolean);
}

export async function build() {
  jwtSecret(); // pas de secret de signature valable : on s'arrête ici, avant d'écouter
  totpCle();   // pas de clé de chiffrement des secrets MFA : idem (src/secretTotp.js)
  // Journal : l'adresse IP n'y est jamais en clair, seulement son condensé (hashIp, comme dans
  // audit_log) — audit de sécurité du 15/11/2026, RGPD : minimisation. Conservation : 30 jours
  // chez l'hébergeur (docs-fr/DEPLOY.fr.md) ; dans la pile docker-compose, rotation par taille.
  const logger = { serializers: { req: (r) => ({ method: r.method, url: r.url, ip: hashIp(r.ip) }) } };
  const app = Fastify({ logger, trustProxy: trustProxyDe(process.env.TRUST_PROXY), bodyLimit: 256 * 1024 });

  // En-têtes de sécurité HTTP
  await app.register(helmet, { contentSecurityPolicy: false });

  // CORS : uniquement les origines du jeu
  const origins = (process.env.CORS_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  await app.register(cors, {
    origin: origins.length ? origins : false,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS']
  });

  // Rate-limiting global (anti-abus / anti-bruteforce), backend Redis.
  // Seuil configurable (utile pour les tests, qui envoient beaucoup de requêtes
  // depuis une seule IP en quelques secondes) ; 100/min par défaut en production.
  await app.register(rateLimit, {
    max: Number(process.env.RATE_LIMIT_MAX_TEST_OVERRIDE) || 100,
    timeWindow: '1 minute',
    redis,
    keyGenerator: (req) => cleIp(req.ip)     // IPv6 : par bloc /64 (src/protection.js)
  });

  // Sonde de vie : le processus repond. Elle ne dit RIEN de la base ni de Redis —
  // c'est /pret qui les interroge vraiment (src/surveillance.js).
  app.get('/health', async () => ({ ok: true, ts: Date.now() }));

  // Surveillance technique : compteurs, /pret, /metrics, alerte sur panne et sur
  // saturation du pool. Branchee avant les routes metier pour que le gestionnaire
  // d'erreur couvre tout le monde (docs-fr/Surveillance.fr.md).
  brancherSurveillance(app);

  // Routes métier
  await app.register(authRoutes, { prefix: '/auth' });
  await app.register(profileRoutes, { prefix: '/profile' });
  await app.register(progressRoutes, { prefix: '/progress' });
  await app.register(gameRoutes, { prefix: '/game' });
  await app.register(labRoutes, { prefix: '/lab' });
  await app.register(ordoRoutes, { prefix: '/ordo' });
  app.addHook('onClose', async () => { await arreterVerificateur(); });
  await app.register(tournamentRoutes, { prefix: '/tournament' });
  await app.register(accountRoutes, { prefix: '/account' });
  await app.register(mfaRoutes, { prefix: '/mfa' });

  return app;
}

// Démarrage direct (node src/server.js)
if (import.meta.url === `file://${process.argv[1]}`) {
  build()
    .then((app) => app.listen({ port: Number(process.env.PORT) || 3000, host: '0.0.0.0' }))
    .catch((err) => { console.error(err); process.exit(1); });
}
