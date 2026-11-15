import fs from 'node:fs';

/* Règles des mots de passe et des pseudos (audit de sécurité du 15/11/2026).
   Avant : 8 caractères suffisaient, « 12345678 » passait ; un pseudo pouvait contenir du
   HTML (« <img src=x> ») et la route publique /lab/contributors le republiait tel quel.

   Mot de passe, à l'inscription et au changement (pas à la connexion : un compte créé
   avec l'ancienne règle se connecte toujours) :
   - de 10 à 128 caractères (au-delà, argon2 travaillerait pour rien : porte à la saturation) ;
   - absent de la liste des mots de passe les plus courants (src/data/mots-de-passe-courants.txt,
     tirée de SecLists ; elle reste sur le serveur : aucun mot de passe n'est envoyé ailleurs) ;
   - pas un seul caractère répété, ni le pseudo ou le début de l'adresse e-mail. */
export const MDP_MIN = 10;
export const MDP_MAX = 128;

let courants = null;
function listeCourants() {
  if (!courants) {
    const texte = fs.readFileSync(new URL('./data/mots-de-passe-courants.txt', import.meta.url), 'utf8');
    courants = new Set(texte.split('\n').filter(l => l && l[0] !== '#'));
  }
  return courants;
}

// Renvoie null si le mot de passe convient, sinon la raison, à montrer au joueur.
export function raisonMotDePasseRefuse(mdp, { email = '', username = '' } = {}) {
  if (typeof mdp !== 'string' || mdp.length < MDP_MIN) return 'mot de passe trop court : ' + MDP_MIN + ' caractères au moins';
  if (mdp.length > MDP_MAX) return 'mot de passe trop long : ' + MDP_MAX + ' caractères au plus';
  const bas = mdp.toLowerCase();
  if (/^(.)\1+$/.test(mdp)) return 'mot de passe trop simple : un seul caractère répété';
  if (listeCourants().has(bas)) return 'mot de passe trop courant : il figure parmi les plus utilisés, en choisir un autre';
  const local = String(email).split('@')[0].toLowerCase();
  if (local.length >= 4 && bas.includes(local)) return 'le mot de passe ne doit pas contenir l\'adresse e-mail';
  const pseudo = String(username).toLowerCase();
  if (pseudo.length >= 4 && bas.includes(pseudo)) return 'le mot de passe ne doit pas contenir le pseudo';
  return null;
}

/* Pseudo : 3 à 24 lettres (accents compris), chiffres, « _ », « . » ou « - ».
   Ni espace, ni chevron, ni guillemet : rien qui puisse devenir du HTML. */
export const MOTIF_PSEUDO = '^[\\p{L}\\p{N}_.-]{3,24}$';
const RE_PSEUDO = new RegExp(MOTIF_PSEUDO, 'u');
export const schemaPseudo = { type: 'string', minLength: 3, maxLength: 24, pattern: MOTIF_PSEUDO };
export function pseudoValide(p) { return typeof p === 'string' && RE_PSEUDO.test(p); }

// Pseudo par défaut, tiré de l'adresse e-mail quand le joueur n'en donne pas : on ne garde
// que les caractères permis (« jean+abalone@… » donnait « jean+abalone »).
export function pseudoParDefaut(email, alea = Math.random) {
  let p = Array.from(String(email).split('@')[0]).filter(c => /[\p{L}\p{N}_.-]/u.test(c)).join('').slice(0, 24);
  if (p.length < 3) p = 'joueur' + String(Math.floor(alea() * 1e6)).padStart(6, '0');
  return p;
}
