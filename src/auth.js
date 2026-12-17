'use strict';
// Phase 2 public registration auth primitives. Zero dependencies:
// scrypt password hashing, opaque session tokens hashed at rest.
// NOTE (honest): email verification is NOT implemented — this service has
// no SMTP/mail sender. Registration only validates email format and blocks
// known disposable domains; ownership of the address is not proven.
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const scrypt = promisify(crypto.scrypt);

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = await scrypt(String(password), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), derived.toString('base64')].join('$');
}

async function verifyPassword(password, stored) {
  try {
    const parts = String(stored || '').split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const [, n, r, p, saltB64, hashB64] = parts;
    const expected = Buffer.from(hashB64, 'base64');
    if (!expected.length) return false;
    const derived = await scrypt(String(password), Buffer.from(saltB64, 'base64'), expected.length,
      { N: Number(n), r: Number(r), p: Number(p) });
    return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
  } catch { return false; }
}

// Well-formed dummy hash so login for a non-existent user costs the same
// scrypt work as a real one (timing side-channel mitigation). Lazily built.
let dummyHashPromise = null;
function dummyHash() {
  if (!dummyHashPromise) dummyHashPromise = hashPassword(crypto.randomBytes(24).toString('base64'));
  return dummyHashPromise;
}

function generateSessionToken() {
  return crypto.randomBytes(32).toString('base64url');
}
function hashSessionToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}
function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a)); const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

const RESERVED_USERNAMES = new Set([
  'taker', 'admin', 'administrator', 'root', 'system', 'api', 'support',
  'owner', 'moderator', 'takerhost', 'taker_router', 'takerrouter', 'null', 'undefined',
]);

// Common disposable / throwaway email domains (not exhaustive).
const DISPOSABLE_DOMAINS = new Set([
  'mailinator.com', 'mailinator.net', 'guerrillamail.com', 'guerrillamail.net',
  'sharklasers.com', '10minutemail.com', '10minutemail.net', 'tempmail.com',
  'temp-mail.org', 'temp-mail.com', 'throwawaymail.com', 'yopmail.com',
  'yopmail.net', 'fakeinbox.com', 'getnada.com', 'maildrop.cc',
  'disposablemail.com', 'mohmal.com', 'tempinbox.com', 'mailnesia.com',
  'trashmail.com', 'trashmail.net', 'mytemp.email', 'tempmailo.com',
  'emailondeck.com', 'burnermail.io', 'inboxkitten.com', 'mailcatch.com',
  'spamgourmet.com', 'mintemail.com', 'discard.email', 'dispostable.com',
  'fake-mail.net', 'fakemailgenerator.com', 'getairmail.com', 'harakirimail.com',
  'incognitomail.org', 'jetable.org', 'mail-temporaire.fr', 'mailforspam.com',
  'mailin8r.com', 'mailinater.com', 'mailsac.com', 'mailtemp.info',
  'mailtrash.net', 'mytrashmail.com', 'nobulk.com', 'nomail2me.com',
  'nospamfor.us', 'nowmymail.com', 'objectmail.com', 'oneoffemail.com',
  'opayq.com', 'otherinbox.com', 'pookmail.com', 'quickinbox.com',
  'rcpt.at', 'recode.me', 'rejectmail.com', 'rhyta.com', 'safe-mail.net',
  'safetymail.info', 'schrott-email.de', 'secretemail.de',
  'selfdestructingmail.com', 'sendspamhere.com', 'shitmail.de', 'shitmail.me',
  'sneakemail.com', 'sofort-mail.de', 'spam4.me', 'spambob.com',
  'spambox.us', 'spamex.com', 'spamfree24.com', 'spamfree24.de',
  'spamfree24.eu', 'spamfree24.info', 'spamfree24.net', 'spamfree24.org',
  'spamgoes.in', 'spamhole.com', 'spaml.com', 'spammotel.com',
  'spamoff.de', 'spamspot.com', 'spamthis.co.uk', 'spamtroll.net',
  'spoofmail.de', 'tempail.com', 'tempalias.com', 'tempemail.biz',
  'tempemail.com', 'tempemail.net', 'tempinbox.co.uk', 'tempmail.biz',
  'tempmail.de', 'tempmail.eu', 'tempmail.it', 'tempmail.net',
  'tempmail.org', 'tempmail2.com', 'tempmailer.com', 'tempmailer.de',
  'tempmails.net', 'tempmails.org', 'throwaway.email', 'tmail.ws',
  'trash-mail.com', 'trashmail.at', 'trashmail.de', 'trashmail.io',
  'trashmail.me', 'trashmail.org', 'wegwerfmail.de', 'wegwerfmail.net',
  'whyspam.me', 'willhackforfood.biz', 'willselfdestruct.com',
  'wwwnew.eu', 'xagloo.com', 'xemaps.com', 'xents.com', 'xmaily.com',
  'yopmail.net', 'yopmail.org', 'yopmail.pp.ua', 'yopmail.pro',
  'zehnminuten.de', 'zehnminutenmail.de', 'zippymail.info', 'zoemail.com',
  'zoemail.net', 'zoemail.org', 'zomg.info', 'zsero.com',
]);

function validateUsername(raw) {
  const username = String(raw ?? '').trim().toLowerCase();
  if (!/^[a-z0-9_]{3,24}$/.test(username)) {
    return { error: 'اسم المستخدم 3-24 حرف: حروف إنجليزية صغيرة وأرقام و_ فقط' };
  }
  if (RESERVED_USERNAMES.has(username)) return { error: 'اسم المستخدم ده محجوز، اختار غيرو' };
  return { value: username };
}
function validateEmail(raw) {
  const email = String(raw ?? '').trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    return { error: 'صيغة الإيميل غير صالحة' };
  }
  const domain = email.split('@')[1];
  if (DISPOSABLE_DOMAINS.has(domain)) return { error: 'الإيميلات المؤقتة ممنوعة، استخدم إيميل حقيقي' };
  return { value: email };
}
function validatePassword(raw) {
  const password = String(raw ?? '');
  if (password.length < 8) return { error: 'كلمة السر لازم 8 حروف على الأقل' };
  if (password.length > 256) return { error: 'كلمة السر طويلة شديد' };
  return { value: password };
}

// Returns { errors: {field: msg} } or { values: {username, email, password, displayName} }
function validateRegistration(body = {}) {
  const errors = {};
  const u = validateUsername(body.username);
  if (u.error) errors.username = u.error;
  const e = validateEmail(body.email);
  if (e.error) errors.email = e.error;
  const p = validatePassword(body.password);
  if (p.error) errors.password = p.error;
  if (body.terms !== true && body.terms !== 'true' && body.terms !== 1) {
    errors.terms = 'لازم توافق على شروط الاستخدام';
  }
  let displayName = String(body.display_name ?? body.displayName ?? body.name ?? '').trim().slice(0, 60) || null;
  if (Object.keys(errors).length) return { errors };
  return { values: { username: u.value, email: e.value, password: p.value, displayName } };
}

module.exports = {
  hashPassword, verifyPassword, dummyHash,
  generateSessionToken, hashSessionToken, timingSafeEqualStr,
  validateUsername, validateEmail, validatePassword, validateRegistration,
  DISPOSABLE_DOMAINS, RESERVED_USERNAMES,
};
