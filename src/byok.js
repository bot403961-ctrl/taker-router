'use strict';
// Per-user BYOK (bring your own key), AES-256-GCM encrypted at rest.
// Key material from BYOK_ENCRYPTION_KEY env only; never logged/returned.
const crypto = require('node:crypto');
function keyFrom(env) {
  const raw = env.BYOK_ENCRYPTION_KEY;
  if (!raw) return null;
  return crypto.createHash('sha256').update(raw).digest();
}
function encryptByok(env, obj) {
  const key = keyFrom(env);
  if (!key) throw new Error('BYOK_ENCRYPTION_KEY ما مضبوط في .env');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  return JSON.stringify({ iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: enc.toString('base64') });
}
function decryptByok(env, stored) {
  const key = keyFrom(env);
  if (!key || !stored) return null;
  const { iv, tag, data } = JSON.parse(stored);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8'));
}
function maskKey(k) { return k ? `••••${String(k).slice(-4)}` : null; }
module.exports = { encryptByok, decryptByok, maskKey };
