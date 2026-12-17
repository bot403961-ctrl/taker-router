'use strict';
/**
 * connect.js — Universal CONNECT-LINK system for TAKER Router.
 *
 * One self-contained module (Node >= 22, zero dependencies) that lets a user
 * connect ANY external service to their router account through a short,
 * signed, expiring link/code:
 *
 *   oauth       Google / GitHub authorization-code flow (tokens encrypted)
 *   api_key     user pastes an API key on the connect page (AES-256-GCM)
 *   webhook     inbound hook URL + HMAC secret (shown once)
 *   mcp         outbound MCP endpoint for this user (bearer token, shown
 *               once) + JSON-RPC client for external MCP servers
 *   channel     Telegram deep-link pairing; WhatsApp = documented
 *               owner-only manual warning (no fake connection, ban risk)
 *   rest        user-defined REST connector turned into callable tools
 *
 * Persistence (storeDir, atomic tmp+rename writes, mode 0600):
 *   connections.json  links.json  audit.json  (.connect-secret only when
 *   no CONNECT_SECRET / SESSION_SECRET env is provided)
 *
 * Secrets are NEVER returned after creation (masked only), never audited,
 * never logged. Webhook secrets and MCP tokens are returned exactly once,
 * to the owner, at creation time.
 *
 * ---------------------------------------------------------------------------
 * WORKER PORT NOTES (Cloudflare):
 *   - node:fs JSON files  -> KV (links/connections) or D1; audit -> D1/Queue.
 *     Atomic rename is unnecessary there; use per-record keys.
 *   - node:crypto HMAC / AES-256-GCM / randomBytes -> WebCrypto
 *     crypto.subtle.sign('HMAC'), subtle.importKey('raw', ..., 'AES-GCM'),
 *     crypto.getRandomValues. All async there, so make createLink/redeem/
 *     encrypt/decrypt async in the port (they are sync here for Node).
 *   - crypto.timingSafeEqual -> constant-time compare loop over bytes.
 *   - node:dns SSRF resolution check is unavailable in Workers; keep the
 *     literal-IP/hostname blocklist and rely on fetch() egress rules, or
 *     resolve via DNS-over-HTTPS before fetching (still TOCTOU-prone).
 *   - Buffer base64url -> btoa/atob with URL-safe alphabet swap.
 * ---------------------------------------------------------------------------
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const dns = require('node:dns').promises;

const LINK_TYPES = ['oauth', 'api_key', 'webhook', 'mcp', 'channel', 'rest'];
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O/1/I/L
const MAX_AUDIT = 5000;
const MAX_EVENTS_PER_HOOK = 50;
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_RESPONSE_CAP = 1024 * 1024; // 1 MiB

/** Service catalog: Arabic display name, connect type, setup/signup note. */
const SERVICE_CATALOG = {
  github: {
    name_ar: 'جيت هب', type: 'oauth',
    aliases: ['github', 'جيت هب', 'قيت هب', 'جيتهب'],
    note: 'تسجيل دخول OAuth بحساب GitHub — لا يحتاج مفتاحاً. تطبيق OAuth موجود في TAKER HOST؛ أضف رابط الرجوع (redirect URI) الخاص بالراوتر في إعدادات التطبيق.',
  },
  google: {
    name_ar: 'جوجل', type: 'oauth',
    aliases: ['google', 'جوجل', 'قوقل', 'جيميل', 'gmail'],
    note: 'تسجيل دخول OAuth بحساب Google — لا يحتاج مفتاحاً. تطبيق OAuth موجود في TAKER HOST؛ أضف رابط الرجوع (redirect URI) الخاص بالراوتر في Google Cloud Console.',
  },
  openrouter: {
    name_ar: 'أوبن راوتر', type: 'api_key',
    aliases: ['openrouter', 'اوبن راوتر', 'أوبن راوتر'],
    note: 'أنشئ مفتاحاً مجانياً من openrouter.ai ثم الصقه في صفحة الربط.',
  },
  groq: {
    name_ar: 'جروك', type: 'api_key',
    aliases: ['groq', 'جروك', 'قروك'],
    note: 'أنشئ مفتاحاً مجانياً من console.groq.com ثم الصقه في صفحة الربط.',
  },
  tavily: {
    name_ar: 'تافيلي', type: 'api_key',
    aliases: ['tavily', 'تافيلي'],
    note: 'بحث ويب للذكاء الاصطناعي — أنشئ مفتاحاً من app.tavily.com ثم الصقه في صفحة الربط.',
  },
  firecrawl: {
    name_ar: 'فاير كرول', type: 'api_key',
    aliases: ['firecrawl', 'فاير كرول', 'فايركرول'],
    note: 'زحف واستخراج صفحات الويب — أنشئ مفتاحاً من firecrawl.dev ثم الصقه في صفحة الربط.',
  },
  telegram: {
    name_ar: 'تيليجرام', type: 'channel',
    aliases: ['telegram', 'تيليجرام', 'تليغرام', 'تلغرام'],
    note: 'افتح رابط البوت واضغط Start — يتم الربط تلقائياً برمز الاقتران.',
  },
  whatsapp: {
    name_ar: 'واتساب', type: 'channel',
    aliases: ['whatsapp', 'واتساب', 'وتساب'],
    note: 'ربط يدوي للمالك فقط من الأجهزة المرتبطة الرسمية — الأتمتة غير الرسمية تعرّض الرقم للحظر.',
  },
  webhook: {
    name_ar: 'ويبهوك', type: 'webhook',
    aliases: ['webhook', 'ويبهوك', 'ويب هوك'],
    note: 'رابط استقبال أحداث من أي خدمة خارجية، موقّع بـ HMAC-SHA256.',
  },
  mcp: {
    name_ar: 'MCP', type: 'mcp',
    aliases: ['mcp', 'ام سي بي', 'إم سي بي'],
    note: 'نقطة MCP خاصة بك تربطها بأدوات خارجية (Claude Desktop وغيرها) بتوكن خاص.',
  },
  'custom-rest': {
    name_ar: 'خدمة REST مخصصة', type: 'rest',
    aliases: ['custom-rest', 'custom rest', 'rest', 'ريست', 'خدمة مخصصة', 'api مخصص'],
    note: 'عرّف أي خدمة REST برابطها ونقاطها وتتحول إلى أدوات يستدعيها الراوتر.',
  },
};

const OAUTH_PROVIDERS = {
  google: {
    name_ar: 'جوجل',
    clientIdEnv: 'GOOGLE_CLIENT_ID',
    clientSecretEnv: 'GOOGLE_CLIENT_SECRET',
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    defaultScopes: ['openid', 'email', 'profile'],
    setupStep: 'من Google Cloud Console افتح تطبيق OAuth الموجود لـ TAKER HOST وأضف رابط الرجوع (Authorized redirect URI) الخاص بالراوتر، ثم ضع GOOGLE_CLIENT_ID وGOOGLE_CLIENT_SECRET في بيئة الراوتر.',
    extraAuthParams: { access_type: 'offline', prompt: 'consent' },
  },
  github: {
    name_ar: 'جيت هب',
    clientIdEnv: 'GITHUB_CLIENT_ID',
    clientSecretEnv: 'GITHUB_CLIENT_SECRET',
    authorizeUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    defaultScopes: ['read:user', 'user:email'],
    setupStep: 'من GitHub Settings ثم Developer settings ثم OAuth Apps افتح تطبيق TAKER HOST وحدّث Authorization callback URL ليشمل رابط رجوع الراوتر، ثم ضع GITHUB_CLIENT_ID وGITHUB_CLIENT_SECRET في بيئة الراوتر.',
    extraAuthParams: {},
  },
};

// ---------------------------------------------------------------- helpers

function b64url(buf) { return Buffer.from(buf).toString('base64url'); }
function sha256hex(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function maskKey(k) { return k ? `••••${String(k).slice(-4)}` : null; }
function nowIso() { return new Date().toISOString(); }
function timingSafeEqStr(a, b) {
  const ba = Buffer.from(String(a)); const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}
function randomCode(len = 8) {
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}
function normalizeArabic(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[ً-ٰٟ]/g, '') // diacritics
    .replace(/ـ/g, '') // tatweel
    .replace(/[إأآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parse an Arabic (or mixed) connect command.
 *   «اصنع لي رابط ربط GitHub» -> { type:'oauth', service:'github' }
 *   «رابط ربط ويبهوك»         -> { type:'webhook', service:'webhook' }
 *   «اربطني بي Tavily»        -> { type:'api_key', service:'tavily' }
 * Returns null when there is no connect intent or no known service.
 */
function parseConnectCommand(prompt) {
  const text = normalizeArabic(prompt);
  if (!text) return null;
  const intent = /(رابط\s*ربط|اربطني|اربط|ربط|وصلني|وصل|وصّل|connect|link)/.test(text);
  if (!intent) return null;
  // Longest alias first so «خدمة مخصصة» beats «rest» fragments etc.
  const entries = [];
  for (const [service, info] of Object.entries(SERVICE_CATALOG)) {
    for (const alias of info.aliases) entries.push([normalizeArabic(alias), service, info.type]);
  }
  entries.sort((a, b) => b[0].length - a[0].length);
  for (const [alias, service, type] of entries) {
    if (alias && text.includes(alias)) return { type, service };
  }
  return null;
}

// ------------------------------------------------------------- SSRF guard

function isPrivateIp(ip) {
  if (!ip) return true;
  const v4 = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 0 || a === 10 || a === 127) return true;              // this-host, private, loopback
    if (a === 169 && b === 254) return true;                        // link-local + cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;               // private
    if (a === 192 && b === 168) return true;                        // private
    if (a === 100 && b >= 64 && b <= 127) return true;              // CGNAT
    if (a === 192 && b === 0) return true;                          // IETF special / TEST-NET-1-ish
    if (a === 198 && (b === 18 || b === 19 || b === 51)) return true; // benchmarking / TEST-NET-2
    if (a === 203 && b === 0) return true;                          // TEST-NET-3
    if (a >= 240) return true;                                      // reserved + broadcast
    return false;
  }
  const lower = ip.toLowerCase().replace(/^\[|\]$/g, '');
  if (lower === '::1' || lower === '::') return true;
  if (lower.startsWith('fe8') || lower.startsWith('fe9') ||
      lower.startsWith('fea') || lower.startsWith('feb')) return true; // fe80::/10
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true;   // fc00::/7 ULA
  if (lower.startsWith('2001:db8')) return true;                        // documentation
  const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIp(mapped[1]);
  if (lower.includes(':')) return false; // other public IPv6
  return true; // unparseable -> block
}

function isIpLiteral(host) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
}

/**
 * Validate a user-supplied outbound URL: http/https public only.
 * Blocks localhost, *.local/*.internal, private/reserved IP literals, and
 * hostnames resolving (via dnsLookup) to any private address.
 * Residual risk: DNS-rebinding TOCTOU between check and fetch — documented;
 * fetchImpl redirect handling should stay 'manual'/re-validated by caller.
 */
async function assertPublicUrl(rawUrl, dnsLookup) {
  let u;
  try { u = new URL(String(rawUrl)); } catch { throw new Error('الرابط غير صالح'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Error('مسموح فقط بروابط http و https العامة');
  }
  if (u.username || u.password) throw new Error('لا تضع بيانات دخول داخل الرابط');
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') ||
      host.endsWith('.local') || host.endsWith('.internal') ||
      host === 'metadata.google.internal') {
    throw new Error('هذا الرابط محلي/داخلي ومحظور لأسباب أمنية');
  }
  if (isIpLiteral(host)) {
    if (isPrivateIp(host)) throw new Error('هذا العنوان خاص/محلي ومحظور لأسباب أمنية');
    return u;
  }
  const lookup = dnsLookup || (async (h) => dns.lookup(h, { all: true }));
  let records;
  try { records = await lookup(host); } catch { throw new Error(`تعذّر حل اسم النطاق ${host}`); }
  const addrs = (Array.isArray(records) ? records : [records])
    .map((r) => (typeof r === 'string' ? r : r && r.address)).filter(Boolean);
  if (!addrs.length) throw new Error(`تعذّر حل اسم النطاق ${host}`);
  for (const addr of addrs) {
    if (isPrivateIp(addr)) throw new Error('هذا النطاق يشير إلى عنوان خاص/محلي ومحظور لأسباب أمنية');
  }
  return u;
}

// ------------------------------------------------------------------ class

class ConnectSystem {
  /**
   * @param {object} opts
   * @param {object} [opts.env]        env map (default process.env)
   * @param {Function} [opts.fetchImpl] fetch implementation (tests inject)
   * @param {string} [opts.storeDir]   persistence directory
   * @param {string} [opts.baseUrl]    public base URL of the router
   * @param {Function} [opts.dnsLookup] injectable DNS resolver (tests)
   */
  constructor({ env = process.env, fetchImpl, storeDir, baseUrl, dnsLookup } = {}) {
    this.env = env || {};
    this.fetchImpl = fetchImpl || globalThis.fetch;
    this.storeDir = storeDir || path.join(__dirname, '..', 'data', 'connect');
    this.baseUrl = String(baseUrl || this.env.CONNECT_BASE_URL || this.env.PUBLIC_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');
    this.dnsLookup = dnsLookup || null;
    fs.mkdirSync(this.storeDir, { recursive: true, mode: 0o700 });
    this.secret = this._resolveSecret();
    this.connections = this._load('connections.json', []);
    this.links = this._load('links.json', []);
    this.audit = this._load('audit.json', []);
  }

  // ---------------------------------------------------------- persistence

  _file(name) { return path.join(this.storeDir, name); }

  _load(name, fallback) {
    try {
      const raw = fs.readFileSync(this._file(name), 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : fallback;
    } catch { return fallback; }
  }

  _save(name, data) {
    const target = this._file(name);
    const tmp = `${target}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, target); // atomic on same filesystem
    try { fs.chmodSync(target, 0o600); } catch { /* best effort */ }
  }

  _saveAll() {
    this._save('connections.json', this.connections);
    this._save('links.json', this.links);
    this._save('audit.json', this.audit);
  }

  _resolveSecret() {
    const fromEnv = this.env.CONNECT_SECRET || this.env.SESSION_SECRET;
    if (fromEnv) return String(fromEnv);
    const file = this._file('.connect-secret');
    try {
      const existing = fs.readFileSync(file, 'utf8').trim();
      if (existing) return existing;
    } catch { /* generate below */ }
    const generated = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(file, generated, { mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
    return generated; // never printed/logged
  }

  _audit(userId, event, detail = {}) {
    // detail must never contain secrets — callers pass ids/names only.
    this.audit.push({ id: crypto.randomUUID(), ts: nowIso(), userId, event, ...detail });
    if (this.audit.length > MAX_AUDIT) this.audit = this.audit.slice(-MAX_AUDIT);
    this._save('audit.json', this.audit);
  }

  // ------------------------------------------------------------ crypto

  _sign(payloadObj) {
    const payload = b64url(JSON.stringify(payloadObj));
    const sig = crypto.createHmac('sha256', this.secret).update(payload).digest();
    return `${payload}.${b64url(sig)}`;
  }

  _verifySigned(token) {
    const parts = String(token || '').split('.');
    if (parts.length !== 2) return null;
    const [payload, sig] = parts;
    const expected = b64url(crypto.createHmac('sha256', this.secret).update(payload).digest());
    if (!timingSafeEqStr(sig, expected)) return null;
    try { return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); }
    catch { return null; }
  }

  _encryptionKey() {
    const raw = this.env.BYOK_ENCRYPTION_KEY;
    if (raw) {
      const decoded = Buffer.from(String(raw), 'base64');
      if (decoded.length === 32) return decoded;
      return crypto.createHash('sha256').update(String(raw)).digest();
    }
    return crypto.createHash('sha256').update(this.secret).digest();
  }

  _encrypt(obj) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this._encryptionKey(), iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
    return {
      alg: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64'),
    };
  }

  _decrypt(stored) {
    if (!stored) return null;
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm', this._encryptionKey(), Buffer.from(stored.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(stored.tag, 'base64'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(stored.data, 'base64')), decipher.final()]);
    return JSON.parse(plain.toString('utf8'));
  }

  // --------------------------------------------------------------- links

  /**
   * Create a signed connect link + short human code.
   * Single-use for credential-entry types (api_key, oauth) and channel
   * pairing; webhook/mcp/rest links are informational entry points.
   */
  createLink({ userId, type, service, scopes = [], ttlMinutes = 15 } = {}) {
    if (!userId) throw new Error('userId مطلوب');
    if (!LINK_TYPES.includes(type)) throw new Error(`نوع ربط غير معروف: ${type}`);
    const svc = service || (type === 'webhook' ? 'webhook' : type === 'mcp' ? 'mcp' : type === 'rest' ? 'custom-rest' : null);
    if (!svc) throw new Error('service مطلوب لهذا النوع');
    let code = randomCode(8);
    while (this.links.some((l) => l.code === code && !l.revoked_at)) code = randomCode(8);
    const expiresAt = new Date(Date.now() + ttlMinutes * 60 * 1000);
    const link = {
      id: crypto.randomUUID(),
      code,
      userId,
      type,
      service: svc,
      scopes: Array.isArray(scopes) ? scopes : [scopes],
      single_use: ['api_key', 'oauth', 'channel'].includes(type),
      created_at: nowIso(),
      expires_at: expiresAt.toISOString(),
      used_at: null,
      revoked_at: null,
    };
    const token = this._sign({
      lid: link.id, uid: userId, type, service: svc,
      exp: Math.floor(expiresAt.getTime() / 1000),
      nonce: crypto.randomBytes(8).toString('hex'),
    });
    link.token_hash = sha256hex(token);
    this.links.push(link);
    this._save('links.json', this.links);
    this._audit(userId, 'create', { linkId: link.id, type, service: svc });
    const url = `${this.baseUrl}/connect/${code}`;
    return { url, code, token, expires_at: link.expires_at, qr_payload: url };
  }

  _findLink(tokenOrCode) {
    const input = String(tokenOrCode || '').trim();
    if (!input) return null;
    if (input.includes('.')) {
      const payload = this._verifySigned(input);
      if (!payload || !payload.lid) return null;
      const link = this.links.find((l) => l.id === payload.lid);
      if (!link || !timingSafeEqStr(link.token_hash || '', sha256hex(input))) return null;
      return link;
    }
    return this.links.find((l) => l.code === input.toUpperCase()) || null;
  }

  _validateLink(tokenOrCode) {
    const link = this._findLink(tokenOrCode);
    if (!link) throw new Error('رابط الربط غير موجود أو غير صالح');
    if (link.revoked_at) throw new Error('تم إلغاء رابط الربط هذا');
    if (link.used_at) throw new Error('رابط الربط هذا مستخدم من قبل — اطلب رابطاً جديداً');
    if (Date.now() > Date.parse(link.expires_at)) throw new Error('انتهت صلاحية رابط الربط — اطلب رابطاً جديداً');
    return link;
  }

  /**
   * Resolve a link token/code to its info (for rendering the connect page).
   * Does NOT consume single-use links — completion does. Throws Arabic
   * errors for expired / used / revoked / unknown links.
   */
  redeemLink(tokenOrCode) {
    const link = this._validateLink(tokenOrCode);
    this._audit(link.userId, 'redeem', { linkId: link.id, type: link.type, service: link.service });
    const info = SERVICE_CATALOG[link.service] || {};
    return {
      id: link.id, code: link.code, userId: link.userId, type: link.type,
      service: link.service, service_ar: info.name_ar || link.service,
      note: info.note || null, scopes: link.scopes,
      single_use: link.single_use, expires_at: link.expires_at,
    };
  }

  revokeLink(code, userId) {
    const link = this.links.find((l) => l.code === String(code || '').toUpperCase());
    if (!link || (userId && link.userId !== userId)) throw new Error('رابط الربط غير موجود');
    link.revoked_at = nowIso();
    this._save('links.json', this.links);
    this._audit(link.userId, 'revoke', { linkId: link.id, type: link.type, service: link.service });
    return { ok: true, code: link.code };
  }

  _consumeLink(link) {
    if (link.single_use) {
      link.used_at = nowIso();
      this._save('links.json', this.links);
    }
  }

  // --------------------------------------------------------- connections

  _addConnection(conn) {
    this.connections.push(conn);
    this._save('connections.json', this.connections);
    return conn;
  }

  _publicConnection(c) {
    const out = {
      id: c.id, userId: c.userId, type: c.type, service: c.service,
      name: c.name || null, status: c.status, scopes: c.scopes || [],
      masked_key: c.masked_key || null,
      base_url: c.base_url || null, model: c.model || null,
      created_at: c.created_at, updated_at: c.updated_at,
      last_event_at: c.last_event_at || null,
    };
    if (c.type === 'webhook') out.url = `${this.baseUrl}/hooks/${c.id}`;
    if (c.type === 'mcp') out.url = `${this.baseUrl}/mcp`;
    if (c.type === 'rest') {
      out.endpoints = (c.endpoints || []).map((e) => ({
        name: e.name, method: e.method, path: e.path, description: e.description || null,
      }));
    }
    if (c.type === 'channel') {
      out.channel = c.service;
      out.external_id = c.external_id ? maskKey(c.external_id) : null;
    }
    return out;
  }

  listConnections(userId) {
    return this.connections.filter((c) => c.userId === userId).map((c) => this._publicConnection(c));
  }

  disconnect(userId, connectionId) {
    const idx = this.connections.findIndex((c) => c.id === connectionId && c.userId === userId);
    if (idx === -1) throw new Error('الاتصال غير موجود');
    const [removed] = this.connections.splice(idx, 1);
    this._save('connections.json', this.connections);
    this._audit(userId, 'disconnect', { connectionId, type: removed.type, service: removed.service });
    return { ok: true, id: connectionId };
  }

  auditLog(userId) {
    return this.audit.filter((a) => a.userId === userId).map((a) => ({ ...a }));
  }

  // ------------------------------------------------------------ api keys

  /** Complete an api_key connect link: encrypt + store, return masked only. */
  completeApiKeyConnect(token, { apiKey, baseUrl, model } = {}) {
    const link = this._validateLink(token);
    if (link.type !== 'api_key') throw new Error('هذا الرابط ليس رابط إدخال مفتاح API');
    if (!apiKey || !String(apiKey).trim()) throw new Error('مفتاح API مطلوب');
    const key = String(apiKey).trim();
    const conn = this._addConnection({
      id: crypto.randomUUID(),
      userId: link.userId, type: 'api_key', service: link.service,
      name: null, status: 'connected', scopes: link.scopes,
      masked_key: maskKey(key),
      base_url: baseUrl || null, model: model || null,
      encrypted: this._encrypt({ apiKey: key }),
      created_at: nowIso(), updated_at: nowIso(), last_event_at: null,
    });
    this._consumeLink(link);
    this._audit(link.userId, 'connect', { connectionId: conn.id, type: 'api_key', service: link.service });
    return this._publicConnection(conn);
  }

  // --------------------------------------------------------------- oauth

  _oauthProvider(service) {
    const p = OAUTH_PROVIDERS[service];
    if (!p) throw new Error(`خدمة OAuth غير مدعومة: ${service} (المدعوم: google, github)`);
    return p;
  }

  _requireOAuthEnv(service, { secret = false } = {}) {
    const p = this._oauthProvider(service);
    const missing = [];
    if (!this.env[p.clientIdEnv]) missing.push(p.clientIdEnv);
    if (secret && !this.env[p.clientSecretEnv]) missing.push(p.clientSecretEnv);
    if (missing.length) {
      throw new Error(
        `ربط ${p.name_ar} غير مفعّل بعد: ناقص ${missing.join(' و ')} في بيئة الراوتر. ` +
        `خطوة الإعداد: ${p.setupStep}`);
    }
    return p;
  }

  /**
   * Build the provider authorize URL. `state` is a signed, expiring token;
   * pass it back to oauthCallback via opts.state to verify.
   * opts: { scopes, userId }
   */
  oauthStart(service, redirectUri, opts = {}) {
    const p = this._requireOAuthEnv(service);
    if (!redirectUri) throw new Error('redirectUri مطلوب');
    const scopes = opts.scopes && opts.scopes.length ? opts.scopes : p.defaultScopes;
    const state = this._sign({
      svc: service, uid: opts.userId || null,
      exp: Math.floor(Date.now() / 1000) + 15 * 60,
      nonce: crypto.randomBytes(8).toString('hex'),
    });
    const params = new URLSearchParams({
      client_id: this.env[p.clientIdEnv],
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: scopes.join(' '),
      state,
      ...p.extraAuthParams,
    });
    return `${p.authorizeUrl}?${params.toString()}`;
  }

  /**
   * Exchange an authorization code for tokens and store them encrypted.
   * opts: { state, scopes }
   */
  async oauthCallback(service, code, redirectUri, userId, opts = {}) {
    const p = this._requireOAuthEnv(service, { secret: true });
    if (!code) throw new Error('رمز التفويض (code) مطلوب');
    if (!userId) throw new Error('userId مطلوب');
    if (opts.state) {
      const st = this._verifySigned(opts.state);
      if (!st || st.svc !== service || (st.exp && st.exp * 1000 < Date.now())) {
        throw new Error('حالة OAuth (state) غير صالحة أو منتهية — أعد بدء الربط');
      }
    }
    const body = new URLSearchParams({
      client_id: this.env[p.clientIdEnv],
      client_secret: this.env[p.clientSecretEnv],
      code, redirect_uri: redirectUri, grant_type: 'authorization_code',
    });
    const res = await this._fetchWithTimeout(p.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: body.toString(),
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = Object.fromEntries(new URLSearchParams(text)); }
    if (!res.ok || data.error || !data.access_token) {
      throw new Error(`فشل تبادل رمز ${p.name_ar}: ${data.error_description || data.error || `HTTP ${res.status}`}`);
    }
    const scopes = data.scope
      ? String(data.scope).split(/[ ,]+/).filter(Boolean)
      : (opts.scopes && opts.scopes.length ? opts.scopes : p.defaultScopes);
    const conn = this._addConnection({
      id: crypto.randomUUID(),
      userId, type: 'oauth', service, name: null, status: 'connected',
      scopes, masked_key: maskKey(data.access_token),
      base_url: null, model: null,
      encrypted: this._encrypt({
        access_token: data.access_token,
        refresh_token: data.refresh_token || null,
        token_type: data.token_type || 'Bearer',
        expires_in: data.expires_in || null,
        obtained_at: nowIso(),
      }),
      created_at: nowIso(), updated_at: nowIso(), last_event_at: null,
    });
    this._audit(userId, 'connect', { connectionId: conn.id, type: 'oauth', service });
    return this._publicConnection(conn);
  }

  // ------------------------------------------------------------- webhook

  createWebhook({ userId, name } = {}) {
    if (!userId) throw new Error('userId مطلوب');
    const secret = `whsec_${crypto.randomBytes(24).toString('base64url')}`;
    const conn = this._addConnection({
      id: crypto.randomUUID(),
      userId, type: 'webhook', service: 'webhook',
      name: name || 'ويبهوك', status: 'connected', scopes: [],
      masked_key: maskKey(secret), base_url: null, model: null,
      encrypted: this._encrypt({ secret }),
      events: [],
      created_at: nowIso(), updated_at: nowIso(), last_event_at: null,
    });
    this._audit(userId, 'connect', { connectionId: conn.id, type: 'webhook', service: 'webhook', name: conn.name });
    // secret is returned ONCE here, to the owner; only masked afterwards.
    return { id: conn.id, url: `${this.baseUrl}/hooks/${conn.id}`, secret, name: conn.name };
  }

  /** Verify an inbound webhook HMAC-SHA256 signature (timing-safe). */
  verifyWebhook(id, rawBody, signatureHeader) {
    const conn = this.connections.find((c) => c.id === id && c.type === 'webhook');
    if (!conn || !signatureHeader) return false;
    let secret;
    try { secret = this._decrypt(conn.encrypted).secret; } catch { return false; }
    const provided = String(signatureHeader).trim().replace(/^sha256=/i, '').toLowerCase();
    const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ''), 'utf8');
    const expected = crypto.createHmac('sha256', secret).update(body).digest('hex');
    return timingSafeEqStr(provided, expected);
  }

  recordEvent(id, event) {
    const conn = this.connections.find((c) => c.id === id && c.type === 'webhook');
    if (!conn) throw new Error('الويبهوك غير موجود');
    conn.events = conn.events || [];
    conn.events.push({ ts: nowIso(), event: event ?? null });
    if (conn.events.length > MAX_EVENTS_PER_HOOK) conn.events = conn.events.slice(-MAX_EVENTS_PER_HOOK);
    conn.last_event_at = nowIso();
    conn.updated_at = nowIso();
    this._save('connections.json', this.connections);
    this._audit(conn.userId, 'webhook_event', { connectionId: id, type: 'webhook', service: 'webhook' });
    return { ok: true, events: conn.events.length };
  }

  // ----------------------------------------------------------------- mcp

  createMcpEndpoint({ userId } = {}) {
    if (!userId) throw new Error('userId مطلوب');
    const token = `tkmcp_${crypto.randomBytes(24).toString('base64url')}`;
    const conn = this._addConnection({
      id: crypto.randomUUID(),
      userId, type: 'mcp', service: 'mcp', name: 'MCP', status: 'connected',
      scopes: [], masked_key: maskKey(token), base_url: null, model: null,
      token_hash: sha256hex(token), // hash only — token shown once below
      created_at: nowIso(), updated_at: nowIso(), last_event_at: null,
    });
    this._audit(userId, 'connect', { connectionId: conn.id, type: 'mcp', service: 'mcp' });
    const url = `${this.baseUrl}/mcp`;
    return {
      id: conn.id, url, token, // token shown ONCE, to the owner
      manifest: {
        name: 'TAKER Router MCP',
        version: '1.0.0',
        protocolVersion: '2025-03-26',
        transport: 'streamable-http',
        url,
        auth: { type: 'bearer', header: 'Authorization: Bearer <token>' },
        capabilities: { tools: {} },
        tools: [
          { name: 'chat', description: 'إرسال رسالة إلى راوتر TAKER والحصول على رد النموذج' },
          { name: 'list_connections', description: 'عرض خدمات المستخدم المرتبطة (مقنّعة)' },
          { name: 'call_rest_tool', description: 'استدعاء نقطة من موصّل REST عرّفه المستخدم' },
        ],
      },
    };
  }

  /** Returns { userId, connectionId } for a valid MCP token, else null. */
  verifyMcpToken(token) {
    if (!token) return null;
    const hash = sha256hex(String(token).trim());
    const conn = this.connections.find(
      (c) => c.type === 'mcp' && c.token_hash && timingSafeEqStr(c.token_hash, hash));
    return conn ? { userId: conn.userId, connectionId: conn.id } : null;
  }

  /** JSON-RPC 2.0 call to an external MCP server (SSRF-guarded). */
  async callExternalMcp(url, method, params = {}, token) {
    await assertPublicUrl(url, this.dnsLookup);
    const headers = { 'content-type': 'application/json', accept: 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await this._fetchWithTimeout(url, {
      method: 'POST', headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: crypto.randomUUID(), method, params }),
    });
    const { text } = await this._readCapped(res);
    let data;
    try { data = JSON.parse(text); } catch { throw new Error(`رد MCP غير صالح (HTTP ${res.status})`); }
    if (data.error) throw new Error(`خطأ MCP: ${data.error.message || JSON.stringify(data.error)}`);
    if (!res.ok) throw new Error(`فشل استدعاء MCP: HTTP ${res.status}`);
    return data.result !== undefined ? data.result : data;
  }

  // -------------------------------------------------------------- channel

  channelPairing({ userId, channel } = {}) {
    if (!userId) throw new Error('userId مطلوب');
    if (channel === 'telegram') {
      const username = this.env.TELEGRAM_BOT_USERNAME;
      if (!username) {
        throw new Error('ربط تيليجرام غير مفعّل: ضع TELEGRAM_BOT_USERNAME في بيئة الراوتر (اسم مستخدم البوت بدون @).');
      }
      const link = this.createLink({ userId, type: 'channel', service: 'telegram', ttlMinutes: 15 });
      return {
        channel: 'telegram', status: 'pending',
        url: `https://t.me/${String(username).replace(/^@/, '')}?start=${link.code}`,
        pairing_code: link.code, expires_at: link.expires_at,
        instructions: 'افتح الرابط واضغط Start في البوت ليتم الربط.',
      };
    }
    if (channel === 'whatsapp') {
      const link = this.createLink({ userId, type: 'channel', service: 'whatsapp', ttlMinutes: 15 });
      return {
        channel: 'whatsapp', status: 'manual_only', owner_only: true,
        pairing_code: link.code, expires_at: link.expires_at,
        warning: 'تحذير: ربط واتساب بأدوات غير رسمية أو أتمتة قد يعرّض رقمك للحظر الدائم. لا يوجد ربط تلقائي هنا.',
        instructions: [
          'الربط للمالك فقط ومن جهازه هو.',
          'استخدم «الأجهزة المرتبطة» الرسمية داخل تطبيق واتساب فقط.',
          'لا تشارك رمز الاقتران مع أي شخص.',
        ],
      };
    }
    throw new Error(`قناة غير مدعومة: ${channel} (المدعوم: telegram, whatsapp)`);
  }

  /** Confirm a channel pairing code with the external account id. */
  confirmPairing(code, externalId) {
    const link = this._validateLink(code);
    if (link.type !== 'channel') throw new Error('هذا الرمز ليس رمز اقتران قناة');
    if (link.service === 'whatsapp') {
      throw new Error('واتساب ربط يدوي للمالك فقط من الأجهزة المرتبطة الرسمية — لا تأكيد تلقائي (خطر حظر).');
    }
    if (!externalId) throw new Error('externalId مطلوب');
    const conn = this._addConnection({
      id: crypto.randomUUID(),
      userId: link.userId, type: 'channel', service: link.service,
      name: null, status: 'connected', scopes: link.scopes,
      masked_key: null, base_url: null, model: null,
      external_id: String(externalId),
      created_at: nowIso(), updated_at: nowIso(), last_event_at: null,
    });
    this._consumeLink(link);
    this._audit(link.userId, 'connect', { connectionId: conn.id, type: 'channel', service: link.service });
    return this._publicConnection(conn);
  }

  // ----------------------------------------------------------------- rest

  async createRestConnector({ userId, name, baseUrl, authType = 'none', authValue, authHeaderName, headers = {}, endpoints = [] } = {}) {
    if (!userId) throw new Error('userId مطلوب');
    if (!name) throw new Error('اسم الموصّل مطلوب');
    if (!['none', 'api_key', 'bearer', 'basic'].includes(authType)) {
      throw new Error(`نوع مصادقة غير مدعوم: ${authType}`);
    }
    await assertPublicUrl(baseUrl, this.dnsLookup);
    if (!Array.isArray(endpoints) || !endpoints.length) throw new Error('عرّف نقطة واحدة على الأقل');
    for (const e of endpoints) {
      if (!e.name || !e.method || !e.path) throw new Error('كل نقطة تحتاج name و method و path');
    }
    const conn = this._addConnection({
      id: crypto.randomUUID(),
      userId, type: 'rest', service: 'custom-rest', name, status: 'connected',
      scopes: [], masked_key: authValue ? maskKey(typeof authValue === 'string' ? authValue : '••••') : null,
      base_url: String(baseUrl).replace(/\/+$/, ''), model: null,
      auth_type: authType,
      endpoints: endpoints.map((e) => ({
        name: e.name, method: String(e.method).toUpperCase(),
        path: e.path.startsWith('/') ? e.path : `/${e.path}`,
        description: e.description || null,
      })),
      encrypted: this._encrypt({ authValue: authValue ?? null, authHeaderName: authHeaderName || null, headers }),
      created_at: nowIso(), updated_at: nowIso(), last_event_at: null,
    });
    this._audit(userId, 'connect', { connectionId: conn.id, type: 'rest', service: 'custom-rest', name });
    return this._publicConnection(conn);
  }

  async callRestTool(userId, connectorName, endpointName, params = {}) {
    const conn = this.connections.find(
      (c) => c.userId === userId && c.type === 'rest' && (c.name === connectorName || c.id === connectorName));
    if (!conn) throw new Error('موصّل REST غير موجود');
    const endpoint = (conn.endpoints || []).find((e) => e.name === endpointName);
    if (!endpoint) throw new Error(`النقطة غير موجودة: ${endpointName}`);
    const rest = { ...params };
    const pathPart = endpoint.path.replace(/\{(\w+)\}/g, (_, k) => {
      if (rest[k] === undefined) throw new Error(`معامل المسار مفقود: ${k}`);
      const v = encodeURIComponent(String(rest[k]));
      delete rest[k];
      return v;
    });
    const url = new URL(conn.base_url + pathPart);
    await assertPublicUrl(url.toString(), this.dnsLookup); // re-check at call time
    const secret = this._decrypt(conn.encrypted) || {};
    const headers = { accept: 'application/json', ...(secret.headers || {}) };
    if (conn.auth_type === 'api_key' && secret.authValue) {
      headers[secret.authHeaderName || 'x-api-key'] = secret.authValue;
    } else if (conn.auth_type === 'bearer' && secret.authValue) {
      headers.authorization = `Bearer ${secret.authValue}`;
    } else if (conn.auth_type === 'basic' && secret.authValue) {
      const raw = typeof secret.authValue === 'string'
        ? secret.authValue
        : `${secret.authValue.username || ''}:${secret.authValue.password || ''}`;
      headers.authorization = `Basic ${Buffer.from(raw).toString('base64')}`;
    }
    const method = endpoint.method;
    const init = { method, headers };
    if (method === 'GET' || method === 'DELETE') {
      for (const [k, v] of Object.entries(rest)) url.searchParams.set(k, String(v));
    } else if (Object.keys(rest).length) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(rest);
    }
    const res = await this._fetchWithTimeout(url.toString(), init);
    const { text, truncated } = await this._readCapped(res);
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    conn.last_event_at = nowIso();
    conn.updated_at = nowIso();
    this._save('connections.json', this.connections);
    this._audit(userId, 'call', { connectionId: conn.id, type: 'rest', service: 'custom-rest', endpoint: endpointName, status: res.status });
    return { status: res.status, ok: res.ok, data, truncated };
  }

  /** Live probe where possible; honest status-only result otherwise. */
  async testConnection(userId, connectionId) {
    const conn = this.connections.find((c) => c.id === connectionId && c.userId === userId);
    if (!conn) throw new Error('الاتصال غير موجود');
    let result;
    const probeUrl = conn.type === 'rest' ? conn.base_url
      : (conn.type === 'api_key' && conn.base_url ? conn.base_url : null);
    if (probeUrl) {
      const started = Date.now();
      try {
        await assertPublicUrl(probeUrl, this.dnsLookup);
        const res = await this._fetchWithTimeout(probeUrl, { method: 'GET' }, 8000);
        result = { ok: res.status < 500, status: res.status, latency_ms: Date.now() - started, live: true };
      } catch (err) {
        result = { ok: false, status: null, latency_ms: Date.now() - started, live: true, error: err.message };
      }
    } else {
      result = {
        ok: conn.status === 'connected', status: null, live: false,
        detail: 'لا يوجد فحص حي لهذا النوع — الحالة من السجل فقط.',
      };
    }
    this._audit(userId, 'test', { connectionId, type: conn.type, service: conn.service, ok: result.ok });
    return { connectionId, type: conn.type, service: conn.service, ...result };
  }

  // ------------------------------------------------------------- fetching

  async _fetchWithTimeout(url, init = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
    if (!this.fetchImpl) throw new Error('fetch غير متاح');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal, redirect: 'manual' });
    } catch (err) {
      if (err && err.name === 'AbortError') throw new Error('انتهت مهلة الطلب');
      throw err;
    } finally { clearTimeout(timer); }
  }

  async _readCapped(res, cap = DEFAULT_RESPONSE_CAP) {
    const text = await res.text();
    if (text.length > cap) return { text: text.slice(0, cap), truncated: true };
    return { text, truncated: false };
  }

  // ------------------------------------------------------------ utilities

  parseConnectCommand(prompt) { return parseConnectCommand(prompt); }
  serviceCatalog() { return SERVICE_CATALOG; }
}

module.exports = {
  ConnectSystem,
  SERVICE_CATALOG,
  OAUTH_PROVIDERS,
  LINK_TYPES,
  parseConnectCommand,
  assertPublicUrl,
  isPrivateIp,
};
