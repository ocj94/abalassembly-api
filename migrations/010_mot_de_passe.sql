-- ═══════════════════════════════════════════════════════════════════════
-- 010 — Changement de mot de passe (audit de sécurité du 15/11/2026)
--
-- POST /account/password change le mot de passe et coupe toutes les autres
-- sessions : chaque jeton porte le numéro de version des sessions du compte
-- (champ sv), et requireAuth (src/auth.js) refuse un jeton d'une version
-- ancienne. Un numéro plutôt qu'une heure : deux jetons émis dans la même
-- seconde que le changement ne se distingueraient pas par l'heure.
-- password_changed_at garde la date du dernier changement (NULL = jamais).
-- ═══════════════════════════════════════════════════════════════════════
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS sessions_version INTEGER NOT NULL DEFAULT 0;
