# Surveillance technique

*16 décembre 2026 — `src/surveillance.js`, `test/surveillance.test.js`*

## Pourquoi

Le test de charge du 15 décembre 2026 a envoyé 100 inscriptions dans la même
seconde. **Seize sont parties en erreur 500** — le pool de connexions
PostgreSQL était épuisé. Rien, nulle part, ne l'aurait signalé :

- `audit_log` ne garde que les évènements de sécurité (connexions ratées, codes
  MFA faux, suppressions). Une panne n'y laisse aucune trace.
- `npm run alertes` relit `audit_log` chaque heure : il surveille les **abus**,
  pas les **pannes**.
- `/health` répondait `{ok: true}` tant que le processus Node tournait, même la
  base débranchée. Un répartiteur de charge aurait continué d'envoyer du trafic
  à une instance incapable de répondre.
- Le nombre de requêtes en échec n'était compté nulle part.

Autrement dit : le service pouvait tomber en silence. Ce document décrit ce qui
le dit maintenant.

## Les deux sondes

| Route | Ce qu'elle prouve | À interroger |
|---|---|---|
| `GET /health` | le processus répond | toutes les 10 s (vivacité) |
| `GET /pret` | la base **et** Redis répondent | toutes les 30 s (disponibilité) |

`/pret` fait un vrai `SELECT 1` et un vrai `PING`, avec deux secondes de
patience au maximum, et renvoie **503** si l'un des deux manque — en nommant
lequel :

```json
{ "pret": false,
  "base": "base : pas de réponse en 2 s",
  "redis": "ok",
  "pool": { "total": 20, "libres": 0, "enAttente": 14, "max": 20 } }
```

C'est `/pret` qu'il faut donner au répartiteur de charge de l'hébergeur et à la
sonde externe (UptimeRobot, Better Stack, Healthchecks.io : tous savent appeler
une URL et alerter sur un code ≠ 200). `/health` sert à l'orchestrateur, pour
savoir s'il faut redémarrer le conteneur.

## Les métriques

`GET /metrics` rend le format texte de Prometheus — celui que lisent Grafana
Cloud, un Prometheus auto-hébergé, Netdata et la plupart des sondes. Aucune
bibliothèque n'a été ajoutée pour ça : le format tient en trente lignes, et une
dépendance de plus est une surface d'attaque de plus.

```
aba_debout_secondes            secondes depuis le démarrage
aba_requetes_total{classe=}    réponses envoyées, par classe (2xx, 3xx, 4xx, 5xx)
aba_limitees_total             réponses 429 (limite de débit atteinte)
aba_latence_ms_bucket{le=}     histogramme du temps de réponse
aba_pool_connexions{etat=}     pool PostgreSQL : total, libres, attente, max
aba_echecs_route_total{route=} réponses 5xx, par route
```

Les compteurs vivent **en mémoire** et repartent de zéro à chaque redémarrage :
ce sont des chiffres à gratter régulièrement par un collecteur, pas un
historique. L'historique, c'est le collecteur qui le tient.

**`aba_pool_connexions{etat="attente"}` est le chiffre à surveiller en
premier.** C'est le nombre de requêtes qui attendent une connexion libre. Tant
qu'il reste à 0, le pool suit. Dès qu'il monte, les requêtes suivantes partiront
en 500 au bout de `connectionTimeoutMillis` (5 s, `src/db.js`) — c'est
exactement ce qui s'est passé pendant le test de charge.

La route est **invisible sans jeton** : sans `METRICS_TOKEN`, ou avec le mauvais
jeton, elle répond **404** et non 403, comme les autres gardes de l'API — un 403
confirmerait qu'il y a quelque chose à cette adresse. Le jeton est comparé à
durée constante.

```
curl -H "Authorization: Bearer $METRICS_TOKEN" https://api.exemple.fr/metrics
```

## Les alertes

Une alerte part dans deux cas :

| Type | Déclencheur |
|---|---|
| `erreur_interne` | une requête est partie en 5xx |
| `pool_sature` | `ALERTE_POOL_ATTENTE` requêtes attendent une connexion (5 par défaut) |

Chacune est écrite dans le journal (ligne `[alerte]`) et, si `ALERTE_URL` est
réglée, envoyée en JSON par POST à cette adresse — **la même que les alertes
d'abus** : un seul webhook à régler, pas deux.

```json
{ "source": "abalassembly-api",
  "quand": "2026-12-16T09:12:44.102Z",
  "alertes": [ { "type": "pool_sature", "total": 20, "libres": 0,
                 "enAttente": 14, "max": 20, "route": "/auth/signup" } ] }
```

**Les alertes sont espacées** : au plus une par type toutes les
`ALERTE_REPOS_MIN` minutes (15 par défaut). Sans ce repos, la panne du test de
charge aurait produit seize messages en une seconde — et une alerte qu'on
n'arrive plus à lire est une alerte qu'on finit par couper.

## Ce que ne fuite plus une erreur 500

Une 5xx ne sort plus avec son message d'origine. `Connection terminated due to
connection timeout` renseigne un attaquant sur l'intérieur du service. Le client
reçoit désormais :

```json
{ "error": "internal", "id": "req-42" }
```

Le message complet reste dans le journal, rattaché à ce même identifiant : on
retrouve la ligne exacte à partir du numéro que l'utilisateur rapporte. Les
**4xx passent telles quelles** — ce sont des réponses utiles au client.

## À brancher chez l'hébergeur

1. Sonde externe sur `GET /pret`, toutes les 30 s, alerte sur ≠ 200.
2. Répartiteur de charge sur `GET /pret` ; orchestrateur sur `GET /health`.
3. `METRICS_TOKEN` réglé (`openssl rand -hex 32`), et un collecteur qui gratte
   `/metrics` toutes les 15 s.
4. `ALERTE_URL` réglée sur le webhook de son choix.
5. Cron horaire : `npm run alertes`. Cron nocturne : `npm run purge`.

## Réglages

| Variable | Défaut | Effet |
|---|---|---|
| `METRICS_TOKEN` | *(vide)* | vide : `/metrics` répond 404 |
| `ALERTE_URL` | *(vide)* | destination des alertes (abus **et** pannes) |
| `ALERTE_REPOS_MIN` | `15` | repos minimal entre deux alertes du même type |
| `ALERTE_POOL_ATTENTE` | `5` | requêtes en attente avant l'alerte `pool_sature` |
| `ARGON2_SIMULTANES` | *(nb de cœurs, 2 min.)* | mots de passe hachés en parallèle |
| `ARGON2_FILE_MAX` | `200` | au-delà, refus immédiat en 503 |
| `RETRY_APRES_S` | `2` | secondes annoncées dans `Retry-After` |

## La saturation du pool, réparée

*Arbitrée et corrigée le 16 décembre 2026 — les deux remèdes ont été retenus.*

**La cause.** argon2 est volontairement lent et gourmand (64 Mio, ~200 ms par mot
de passe) : c'est ce qui protège les mots de passe volés. Le calcul ne bloque pas
la boucle d'évènements — il part sur le vivier de fils de libuv, **quatre places
par défaut**. Mais ce vivier n'est pas réservé à argon2 : `dns.lookup`, que `pg`
appelle pour joindre la base, y passe aussi. Cent hachages en file dessus, et
l'ouverture d'une connexion attend son tour derrière eux, jusqu'à dépasser les 5 s
de `connectionTimeoutMillis`. Le pool rendait les armes alors que PostgreSQL
allait parfaitement bien.

**Remède 1 — une file d'attente devant argon2** (`src/fileArgon2.js`). Au plus
`ARGON2_SIMULTANES` mots de passe calculés à la fois (le nombre de cœurs, 2 au
minimum). Les autres patientent **avant** de demander quoi que ce soit à la base,
et les places libres du vivier restent disponibles pour joindre PostgreSQL.
Au-delà de `ARGON2_FILE_MAX` en attente, refus immédiat plutôt qu'une file que
personne ne videra.

**Remède 2 — un 503 plutôt qu'une 500.** Quand la surcharge arrive tout de même,
la réponse porte `Retry-After: 2` : « reviens dans deux secondes », ce que
navigateurs, sondes et clients HTTP savent respecter, là où une 500 disait « le
serveur est cassé » et faisait abandonner. Ces réponses sont comptées à part
(`aba_surcharges_total`) et alertent sous le type `surcharge`.

**La preuve**, en rejouant `node scripts/charge.js` :

| Scénario (100 requêtes dans la même seconde) | Avant | Après |
|---|---|---|
| 100 adresses différentes | 84 créées, **16 × 500** | **100 × 200**, aucune erreur |
| 100 fois la même adresse | 1 créée, 52 × 409, **47 × 500** | **1 × 200, 99 × 409**, aucune erreur |
| limites réelles, une seule IP | 5 passent, 95 × 429 | 5 passent, 95 × 429 *(inchangé)* |

Mémoire au pic : **366 Mo → 214 Mo** (moins de contextes argon2 de 64 Mio à la
fois). Le prix payé : sous une rafale de 100 inscriptions, la latence médiane
monte à ~4,8 s, parce que les requêtes font la queue au lieu d'échouer. C'est le
marché qui a été choisi : **plus lent sous rafale, plus jamais en échec.**
