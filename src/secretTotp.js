import crypto from 'node:crypto';
import { estSecretPublic } from './secretsPublics.js';

/* Secrets de double authentification chiffrés dans la base (audit de sécurité du 15/11/2026).
   Avant, users.totp_secret était en clair : une fuite de la base donnait les codes de tous
   les comptes. Maintenant AES-256-GCM, avec une clé qui n'est PAS dans la base : la variable
   d'environnement TOTP_CLE (obligatoire, comme JWT_SECRET : le serveur refuse de démarrer
   sans elle). Format stocké : « v1: » + base64(iv 12 octets | étiquette 16 | chiffré).
   Un secret ancien, encore en clair, reste lisible ; il est rechiffré au premier code juste
   (src/mfaCode.js). Changer TOTP_CLE rend illisibles les secrets chiffrés : la MFA des comptes
   concernés est alors à refaire (/mfa/disable n'est plus possible : un admin remet
   totp_secret à NULL et totp_enabled à false). */
export const TOTP_CLE_MIN = 32;

export function totpCle() {
  const s = process.env.TOTP_CLE || '';
  if (s.length < TOTP_CLE_MIN || estSecretPublic(s) || s === process.env.JWT_SECRET) {
    throw new Error('TOTP_CLE absente, trop courte (moins de ' + TOTP_CLE_MIN +
      ' caractères), écrite en clair dans le dépôt (voir src/secretsPublics.js) ou identique à JWT_SECRET : le serveur refuse de démarrer. ' +
      'Générer une clé avec : openssl rand -hex 32');
  }
  return crypto.createHash('sha256').update('abalassembly:totp:' + s).digest();
}

const PREFIXE = 'v1:';
export const estChiffre = (stocke) => typeof stocke === 'string' && stocke.startsWith(PREFIXE);

export function chiffrerTotp(secret) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', totpCle(), iv);
  const chiffre = Buffer.concat([c.update(String(secret), 'utf8'), c.final()]);
  return PREFIXE + Buffer.concat([iv, c.getAuthTag(), chiffre]).toString('base64');
}

// Renvoie le secret en clair, ou null s'il est illisible (clé changée, valeur abîmée).
export function dechiffrerTotp(stocke) {
  if (!stocke) return null;
  if (!estChiffre(stocke)) return stocke;   // ancien secret en clair
  try {
    const b = Buffer.from(stocke.slice(PREFIXE.length), 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', totpCle(), b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  } catch (e) { return null; }
}
