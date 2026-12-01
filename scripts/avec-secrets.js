/* Lance une commande node avec des secrets fraîchement tirés au sort.

   Pourquoi (audit des 7 portes, 01/12/2026) : .env.test était commité avec un JWT_SECRET et
   une TOTP_CLE bien formés. Ces valeurs étaient lisibles par tout le monde sur GitHub, et une
   production lancée par erreur sur ce fichier démarrait avec elles. Elles sont maintenant
   refusées au démarrage (src/secretsPublics.js) et retirées du dépôt : les essais tirent les
   leurs à chaque lancement, et le dépôt ne contient plus aucun secret utilisable.

   Node ne remplace pas une variable déjà présente dans l'environnement par celle d'un
   --env-file : les valeurs posées ici gagnent, et .env.test ne sert plus qu'aux adresses de la
   base et de Redis. Un JWT_SECRET ou une TOTP_CLE déjà posés dans l'environnement sont
   respectés, pour pouvoir rejouer un essai avec les mêmes.

     node scripts/avec-secrets.js --env-file=.env.test --test test/*.test.js        */

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';

const tire = () => crypto.randomBytes(32).toString('hex');   // 64 caractères, bien au-dessus du minimum de 32

const env = { ...process.env };
if (!env.JWT_SECRET) env.JWT_SECRET = tire();
if (!env.TOTP_CLE || env.TOTP_CLE === env.JWT_SECRET) env.TOTP_CLE = tire();

const r = spawnSync(process.execPath, process.argv.slice(2), { stdio: 'inherit', env });
if (r.error) { console.error(r.error.message); process.exit(1); }
process.exit(r.status === null ? 1 : r.status);
