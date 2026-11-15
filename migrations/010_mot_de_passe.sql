-- ═══════════════════════════════════════════════════════════════════════
-- 010 — Changement de mot de passe (audit de sécurité du 15/11/2026)
--
-- POST /account/password change le mot de passe et coupe toutes les autres
-- sessions : un jeton émis avant password_changed_at est refusé par requireAuth
-- (src/auth.js). NULL = jamais changé depuis l'inscription.
-- ═══════════════════════════════════════════════════════════════════════
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ;
