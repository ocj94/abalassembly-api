# Les 7 portes — audit du 1er décembre 2026

Une check-list de sécurité qui circule pour les applis codées avec de l'IA liste sept portes
qu'un attaquant ouvre en quelques minutes. Elle est écrite pour une pile Supabase + Stripe.
Ce dépôt n'est ni l'un ni l'autre : voici l'état réel des sept, avec la preuve, et les tests
à relancer avant chaque mise en ligne.

Ce projet, c'est deux choses très différentes. Le **site** (`ocj94/Abalassembly`) est un seul
fichier HTML servi par GitHub Pages : pas de serveur, pas de base, pas de compte, pas de
téléversement, et l'IA d'Abalone tourne dans le navigateur. L'**API** (ce dépôt) est du
Fastify sur Node avec PostgreSQL et Redis : 9 fichiers de routes, 12 tables, comptes en
argon2id, JWT, MFA par TOTP, et un ordonnanceur de calcul distribué.

## État des sept portes

| # | Porte | État | Preuve |
|---|---|---|---|
| 1 | Ce que le navigateur reçoit | **Fermée** | 0 secret sur 12 motifs, 0 adresse interne sur 34 hôtes cités, CSP stricte à hash par script |
| 2 | La clé d'IA | **Fermée** | Aucun appel à une IA distante : le moteur est local (`src/moteurIA.js`). Aucune variable publique de bundler |
| 3 | Sécurité ligne par ligne (RLS) | **Sans objet** | Aucun client ne parle à PostgreSQL, aucun `GRANT` à un rôle anonyme. L'isolation est dans l'API |
| 4 | À qui appartient chaque donnée | **Fermée** | `src/routes/ordo.js:179` filtre `WHERE e.id = $1 AND e.user_id = $2` ; `:265` vérifie le propriétaire **et** un jeton en `timingSafeEqual` |
| 5 | L'espace admin | **Fermée** | `src/routes/ordo.js:343-345` : `requireAuth` + `requireRole('admin')` + `requireMfa`. Zéro route non publique sans garde héritée |
| 6 | Les limites à l'inscription | **Entrouverte** | Pas de vérification d'e-mail — voir ci-dessous |
| 7 | Le webhook de paiement | **Sans objet** | Aucune mention de paiement, d'abonnement ou de crédits dans les 31 fichiers source |

Deux détails qui comptent : les gardes renvoient **404 et non 403**, donc elles ne révèlent
même pas qu'un objet existe ; et sur 178 requêtes SQL, 177 sont paramétrées — la dernière
(`src/routes/ordo.js:385`) concatène des *placeholders* `$1, $2…`, pas des valeurs.

## Ce que cet audit a trouvé et corrigé

`src/auth.js` et `src/secretTotp.js` refusaient déjà de démarrer sur l'ancien secret par
défaut et sur la valeur d'exemple de `.env.example`. Mais **chacun tenait sa propre liste**,
et ni l'un ni l'autre ne connaissait les valeurs de `.env.test` — lui aussi commité, avec un
`JWT_SECRET` de 49 caractères et une `TOTP_CLE` de 45, donc au-dessus du minimum de 32. Une
production lancée par erreur sur ce fichier (une copie, une variable oubliée, un conteneur mal
monté) démarrait sans broncher avec un secret de signature que tout le monde peut lire sur
GitHub : n'importe qui fabriquait alors un jeton valide pour n'importe quel compte, admin
compris.

Deux verrous :

- `src/secretsPublics.js` tient **une seule liste** pour les deux gardes, pour qu'elles ne
  divergent plus. Elle garde la mémoire des valeurs qui ont figuré dans le dépôt, car
  l'historique Git, lui, ne s'efface pas.
- `.env.test` ne contient plus de `JWT_SECRET` ni de `TOTP_CLE` :
  `scripts/avec-secrets.js` les tire au sort à chaque `npm test`, en local comme en CI.

## Porte 6 : pourquoi elle reste entrouverte, et quand ça comptera

Le scénario de la check-list — 10 000 faux comptes qui siphonnent des crédits d'IA — ne peut
pas arriver ici : il n'y a ni crédits, ni facture d'IA. Ce qui existe déjà : 100 requêtes par
minute et par IP (par bloc /64 en IPv6, `src/protection.js`), une preuve de travail
(`src/preuve.js`), un refus des mots de passe courants, un journal d'audit, et un plafond
d'exécutants par compte.

Ça suffit aujourd'hui. **Ça ne suffira plus le jour où un compte coûtera quelque chose** —
une dépense serveur par compte, un envoi d'e-mail, un quota de calcul offert. Ce jour-là, la
vérification d'e-mail devient nécessaire, et elle demande d'abord de choisir un fournisseur
d'envoi : ce dépôt n'en a aucun aujourd'hui.

## Relancer la vérification

```bash
npm test                 # dont les deux tests de secrets de test/securite.test.js
node scripts/check-engine-sync.js
npm audit --omit=dev     # 0 vulnérabilité au 01/12/2026
```

Les deux tests à surveiller dans `test/securite.test.js` :

- « aucun fichier d'environnement commité ne contient de secret utilisable »
- « toute valeur ayant figuré dans le dépôt est refusée au démarrage »

Écrire un `JWT_SECRET` ou une `TOTP_CLE` dans un fichier commité sans l'ajouter à
`SECRETS_PUBLICS` fait échouer le premier. C'est voulu.
