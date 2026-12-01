🇬🇧 [English version](../docs-en/SECURITY.en.md)

# Politique de sécurité

Backend RGPD-ready pour Abalassembly (Node + Fastify + PostgreSQL + Redis).
**Actuellement dormant** : non déployé, aucune donnée réelle n'y transite tant
que le jeu n'a pas `BACKEND.enabled = true`.

## Signaler une vulnérabilité

Utilisez l'onglet **[Security → Report a vulnerability](https://github.com/ocj94/abalassembly-api/security/advisories/new)**
de ce dépôt (rapport privé) plutôt qu'une issue publique.

Merci d'inclure :
- Une description claire du problème
- Les étapes pour le reproduire
- L'impact potentiel

## Bonnes pratiques déjà en place

- Mots de passe **argon2id**, jamais en clair
- Mot de passe à l'inscription et au changement : 10 caractères au moins, et refusé s'il figure parmi les plus courants (liste locale tirée de SecLists, `src/data/mots-de-passe-courants.txt` : aucun mot de passe n'est envoyé ailleurs), s'il répète un seul caractère ou contient le pseudo ou l'adresse e-mail (audit du 15/11/2026). Un compte créé avant se connecte toujours
- Pseudos limités aux lettres (accents compris), chiffres, `_`, `.` et `-` : jamais de HTML
- Changer son mot de passe (`POST /account/password`) et supprimer son compte (`DELETE /account`) redemandent le mot de passe, et le code MFA s'il est actif ; un changement coupe toutes les autres sessions
- Secrets MFA **chiffrés** dans la base (AES-256-GCM, clé `TOTP_CLE` hors de la base) ; jeton refusé si Redis ne répond pas (échec fermé)
- Journal du serveur sans IP en clair (condensé), conservé 30 jours ; `npm run alertes` chaque heure signale les vagues d'échecs, d'inscriptions ou de suppressions
- Pile docker-compose : mots de passe de la base et de Redis obligatoires
- **JWT** avec `jti` révocable (logout via Redis)
- **MFA TOTP** (RFC 6238, sans dépendance externe)
- **Rate-limiting** Redis (anti-bruteforce)
- Requêtes SQL **paramétrées** (injection impossible)
- **Audit log** avec IP **hachée**, jamais en clair
- Pas de démarrage sans `JWT_SECRET` solide ; compte relu en base à chaque requête (un compte supprimé n'a plus de session, le rôle du jeton n'est jamais cru)
- MFA : un code ne sert qu'une fois, 5 codes faux bloquent 15 minutes, impossible de la retirer sans code ; actions d'administration réservées aux admins avec MFA, nommés sur le serveur (`scripts/admin.js`)
- Limite de débit comptée sur la vraie adresse : `X-Forwarded-For` n'est cru que d'un relais déclaré (`TRUST_PROXY`)
- Elo, victoires en ligne et XP des tournois jamais déclarés par le client
- Labo distribué : une partie par envoi, rejouée et conclue, seul son résultat compte ; 3 contributeurs au moins ; validation d'un admin avant tout nouveau champion — voir le README
- Chaque attaque de l'audit de novembre 2026 est rejouée par la suite de tests (`test/securite.test.js`, tests 🛡️ de `test/lab.test.js` et `test/ratelimit.test.js`)
- Dependabot activé (alertes + mises à jour de sécurité automatiques sur les dépendances npm)

## Audits

- [Les 7 portes](Les-7-portes.fr.md) — audit du 01/12/2026 : état des sept portes, ce qui a été corrigé, et les tests à relancer avant chaque mise en ligne.
