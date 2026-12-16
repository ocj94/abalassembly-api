import os from 'node:os';

/* File d'attente devant argon2 (16/12/2026, suite au test de charge du 15/12).

   Le problème mesuré : 100 inscriptions dans la même seconde, 16 réponses 500, toutes
   « Connection terminated due to connection timeout » — le pool PostgreSQL rendait les
   armes alors que la base, elle, allait très bien.

   Le mécanisme. argon2 est VOLONTAIREMENT lent et gourmand (64 Mio, ~200 ms par mot de
   passe) : c'est ce qui protège les mots de passe volés. Le calcul lui-même ne bloque pas
   la boucle d'évènements — il part sur le vivier de fils de libuv, quatre places par
   défaut. Mais ce vivier n'est pas réservé à argon2 : `dns.lookup`, que `pg` appelle pour
   joindre la base, y passe aussi. Cent hachages en file dessus, et l'ouverture d'une
   connexion attend son tour derrière eux — jusqu'à dépasser connectionTimeoutMillis (5 s,
   src/db.js). D'où un pool « saturé » sans que la base soit en cause.

   Le remède : ne laisser calculer que quelques mots de passe à la fois. Les autres
   patientent ICI, avant de demander quoi que ce soit à la base, et les places libres du
   vivier restent disponibles pour joindre PostgreSQL. Sous rafale, une inscription est
   plus lente ; elle n'échoue plus.

   Au-delà de FILE_MAX en attente, on refuse tout de suite plutôt que de faire patienter
   une file que personne ne videra : l'appelant reçoit un 503 avec Retry-After, pas un
   délai de trente secondes suivi d'une erreur (src/surveillance.js). */

const nombre = (nom, defaut) => { const n = Number(process.env[nom]); return Number.isFinite(n) && n > 0 ? n : defaut; };

// Par défaut : autant de calculs simultanés que de cœurs, deux au minimum. Toujours en
// dessous des quatre places du vivier de libuv, pour qu'il en reste pour le reste.
export const SIMULTANES = nombre('ARGON2_SIMULTANES', Math.max(2, os.availableParallelism ? os.availableParallelism() : os.cpus().length));
export const FILE_MAX = nombre('ARGON2_FILE_MAX', 200);

export class Surcharge extends Error {
  constructor() {
    super('trop de monde en même temps : réessayer dans quelques secondes');
    this.name = 'Surcharge';
    this.surcharge = true;      // lu par src/surveillance.js, qui en fait un 503
    this.statusCode = 503;
  }
}

let actifs = 0;
const attente = [];
let pointe = 0;      // plus longue file observée, pour /metrics

export function etatFile() {
  return { actifs, enAttente: attente.length, max: SIMULTANES, fileMax: FILE_MAX, pointe };
}

export function razFile() { pointe = 0; }

/* Exécute `travail` en laissant au plus SIMULTANES exécutions en parallèle.
   Attention à l'ordre de libération : on réveille le suivant AVANT de décrémenter,
   sinon deux attentes réveillées ensemble pourraient dépasser le quota. */
export async function avecFile(travail) {
  if (actifs >= SIMULTANES) {
    if (attente.length >= FILE_MAX) throw new Surcharge();
    if (attente.length + 1 > pointe) pointe = attente.length + 1;
    await new Promise((ok) => attente.push(ok));
  } else {
    actifs++;
  }
  try {
    return await travail();
  } finally {
    const suivant = attente.shift();
    if (suivant) suivant();     // la place reste prise, elle change de locataire
    else actifs--;
  }
}
