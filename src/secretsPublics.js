/* Les secrets écrits en clair dans ce dépôt, et donc lisibles par tout le monde.

   Pourquoi ce fichier (audit des 7 portes, 01/12/2026) : src/auth.js et src/secretTotp.js
   refusaient déjà de démarrer sur l’ancien secret par défaut et sur la valeur d’exemple de
   .env.example. Mais chacun tenait sa propre liste, et ni l’un ni l’autre ne connaissait les
   valeurs de .env.test — lui aussi commité, et assez long pour passer le minimum de 32
   caractères. Une production lancée par erreur sur ce fichier (une copie, une variable
   oubliée, un conteneur mal monté) démarrait donc avec un secret de signature public :
   n’importe qui pouvait fabriquer un jeton valide pour n’importe quel compte, admin compris.

   Une seule liste, pour les deux gardes, pour qu’elles ne divergent plus. Ces valeurs ne sont
   pas des secrets : elles sont dans le dépôt, c’est précisément pourquoi elles sont refusées.
   En ajouter une à un fichier d’environnement commité sans l’ajouter ici fait échouer le test
   « aucune valeur de secret commitée dans le dépôt ne fait démarrer le serveur ». */
export const SECRETS_PUBLICS = [
  "dev-only-insecure-secret-change-me",   // l’ancien secret par défaut, longtemps écrit dans ce dépôt public
  "CHANGE_ME_32_bytes_hex_minimum",   // la valeur d’exemple de .env.example (JWT_SECRET et TOTP_CLE)
  "test-secret-do-not-use-in-production-min-32-chars",   // le JWT_SECRET de .env.test, commité pour que npm test tourne sans réglage
  "test-totp-key-do-not-use-in-production-min-32",   // la TOTP_CLE de .env.test, commitée pour la même raison
];

export const estSecretPublic = (s) => SECRETS_PUBLICS.includes(String(s || ""));
