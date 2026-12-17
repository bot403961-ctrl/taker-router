// وكيل TAKER — Phase 2 public site + API (single Cloudflare Worker).
//
// Serves: embedded SPA (injected at build time by scripts/build-worker.mjs),
// JSON API backed by D1 (binding DB), models via Workers AI (binding AI),
// and a cron scheduled() handler (every minute) for recurring tasks.
//
// Secrets (env): SESSION_SECRET, BYOK_ENCRYPTION_KEY (base64, 32 bytes;
// if missing, derived from SESSION_SECRET via SHA-256 — see byokKey()),
// ADMIN_TOKEN. Optional: CONNECT_SECRET (connect-link HMAC; falls back to
// SESSION_SECRET), provider/tool keys (OPENROUTER_API_KEY, GROQ_API_KEY,
// OCR_API_KEY, TELEGRAM_BOT_TOKEN, GITHUB_TOKEN, GMAIL_ACCESS_TOKEN, ...),
// GOOGLE/GITHUB_CLIENT_ID+SECRET (OAuth connect), SDG_PER_USD (default
// 12500, labeled manual rate), MYMEMORY_EMAIL, TELEGRAM_BOT_USERNAME.
// WhatsApp Cloud API (official): WHATSAPP_VERIFY_TOKEN,
// WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_APP_SECRET
// (optional WHATSAPP_API_VERSION, default v21.0). Webhook:
// GET/POST /webhooks/whatsapp. Until those secrets exist the endpoint
// answers 503 honestly and the linked-device bridge stays the fallback.
//
// Extra agent tools (weather/prayer/currency/translate/news/places/memory/
// calendar/reminder/csv/document/image + key-gated ocr/stt/email/telegram/
// github) run via POST /api/tools, Arabic chat intents, and MCP tools/call.
// Connect-link system: signed expiring links + Arabic /connect/:code page,
// webhooks (HMAC), MCP endpoint (bearer token, hash stored), REST connectors
// (SSRF-guarded), Google/GitHub OAuth. Secrets AES-GCM, masked, audited
// without secret values. Public GET /status reports version/uptime/providers.
//
// Honest limits (by design, documented for users/admin):
// - "Cloud computer" for public users = per-user files in D1 only
//   (256KB/file, 100 files/user). NO shell/code execution for public users:
//   a shared Worker cannot safely sandbox arbitrary code. Owner-only Node
//   build (Phase 1) keeps the real terminal.
// - Agent tools in chat are explicit Arabic intents + augmentation, not a
//   full autonomous tool loop: web search, fetch+read a URL, image
//   generation, file/task commands, extra tools (طقس/صلاة/عملات/ترجمة/
//   ذاكرة/مواعيد/تذكير/أخبار/أماكن) and connect-link commands
//   (اصنع لي رابط ربط X). No browser clicking/login for public users.
// - Email verification is NOT implemented (no SMTP available): accounts are
//   usable immediately; abuse is limited by rate limits, honeypot,
//   disposable-email blocklist and admin suspension.
// - SSRF guard blocks private/localhost/metadata hostnames and re-validates
//   redirects, but cannot fully prevent DNS-rebinding to a public name that
//   resolves privately (Workers fetch resolves DNS itself).
// - Rate limits are D1 counters (best effort under concurrency).

const SPA_HTML = /*__SPA_HTML__*/ null;
// Providers registry summary (41 free-for.dev + TAKER extras), injected by
// scripts/build-worker.mjs from providers.json: id,name,category,status,
// signup,free,envKey (name only, never a value),baseUrl,models.
const PROVIDERS = /*__PROVIDERS__*/ [];
// Extra-tools registry summary, injected by scripts/build-worker.mjs from
// extra-tools.json: id,name_ar,name_en,category,status,envKey (name only),
// signup,free,description_ar. Empty in unbuilt source (tools still run).
export const EXTRA_TOOLS = /*__EXTRA_TOOLS__*/ [];
export const VERSION = '2.1.0';
let FIRST_SEEN_MS = 0; // Workers freeze global Date.now(); set lazily on first request

const MODELS = {
  general: '@cf/openai/gpt-oss-120b',
  code: '@cf/qwen/qwen2.5-coder-32b-instruct',
  vision: '@cf/meta/llama-3.2-11b-vision-instruct',
};
// Pally-style model (TAKER order): free is almost unlimited with a generous
// WEEKLY allowance that refills each week; warn near the cap; chat never
// hard-stops at the cap (slower fallback model instead). Paid = higher cap.
const PLAN_LIMITS = { free: 1000, starter: 3000, 'starter-plus': 6000, pro: 12000 };
const CODE_COST = 3;
const MAX_BODY_BYTES = 512 * 1024;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_FILES_PER_USER = 100;
const MAX_TASKS_PER_USER = 20;
const SESSION_DAYS = 30;
const KHARTOUM_OFFSET_MS = 2 * 60 * 60 * 1000; // Africa/Khartoum = UTC+2, no DST

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  plan TEXT NOT NULL DEFAULT 'free',
  suspended INTEGER NOT NULL DEFAULT 0,
  byok_enc TEXT,
  byok_masked TEXT,
  byok_model TEXT,
  byok_base_url TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS usage (
  user_id INTEGER NOT NULL,
  day TEXT NOT NULL,
  cost INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);
CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  model TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  title TEXT,
  prompt TEXT NOT NULL,
  cron TEXT NOT NULL,
  phrase TEXT,
  description TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  running INTEGER NOT NULL DEFAULT 0,
  last_run_at TEXT,
  next_run_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  status TEXT NOT NULL,
  result TEXT,
  error TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE TABLE IF NOT EXISTS files (
  user_id INTEGER NOT NULL,
  path TEXT NOT NULL,
  content TEXT NOT NULL,
  size INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, path)
);
CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS provider_health (
  provider_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  detail TEXT,
  latency_ms INTEGER,
  checked_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_notes (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  text TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS calendar_events (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  time TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS connect_links (
  id TEXT PRIMARY KEY,
  code TEXT UNIQUE NOT NULL,
  token_hash TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  type TEXT NOT NULL,
  service TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT '[]',
  single_use INTEGER NOT NULL DEFAULT 1,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS connections (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  type TEXT NOT NULL,
  service TEXT NOT NULL,
  name TEXT,
  status TEXT NOT NULL DEFAULT 'connected',
  scopes TEXT NOT NULL DEFAULT '[]',
  masked_key TEXT,
  base_url TEXT,
  model TEXT,
  encrypted TEXT,
  token_hash TEXT,
  auth_type TEXT,
  endpoints TEXT,
  external_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_event_at TEXT
);
CREATE TABLE IF NOT EXISTS webhooks (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  name TEXT,
  secret_enc TEXT NOT NULL,
  masked_key TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS webhook_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hook_id TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  payload TEXT,
  signature_ok INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER,
  event TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS phone_verifications (
  id TEXT PRIMARY KEY, phone TEXT NOT NULL, display_name TEXT, password_hash TEXT NOT NULL,
  code_hash TEXT NOT NULL, token_hash TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL, consumed_at TEXT, user_id INTEGER, telegram_id TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, name TEXT, key_hash TEXT UNIQUE NOT NULL,
  masked TEXT, created_at TEXT NOT NULL, last_used_at TEXT
);
CREATE TABLE IF NOT EXISTS internal_config (
  key TEXT PRIMARY KEY, value_enc TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS invites (
  id TEXT PRIMARY KEY, code TEXT UNIQUE NOT NULL, created_by INTEGER,
  max_uses INTEGER NOT NULL DEFAULT 1, used_count INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT, revoked INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS invite_uses (
  id INTEGER PRIMARY KEY AUTOINCREMENT, invite_id TEXT NOT NULL,
  user_id INTEGER, phone TEXT, used_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_memory_user ON memory_notes(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_calendar_user ON calendar_events(user_id, time);
CREATE INDEX IF NOT EXISTS idx_links_user ON connect_links(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_connections_user ON connections(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_hook_events ON webhook_events(hook_id, id);
CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_log(user_id, id);
CREATE INDEX IF NOT EXISTS idx_conv_user ON conversations(user_id, id);
CREATE INDEX IF NOT EXISTS idx_tasks_user ON tasks(user_id);
CREATE INDEX IF NOT EXISTS idx_runs_task ON task_runs(task_id, id);
`;

let schemaReady = null;
function ensureSchema(env) {
  if (!schemaReady) {
    const stmts = SCHEMA_SQL.split(';').map((s) => s.trim()).filter(Boolean)
      .map((s) => env.DB.prepare(s));
    schemaReady = (async () => {
      await env.DB.batch(stmts);
      for (const col of ['phone TEXT', 'phone_verified INTEGER NOT NULL DEFAULT 0', 'display_name TEXT', 'telegram_id TEXT']) {
        try { await env.DB.prepare(`ALTER TABLE users ADD COLUMN ${col}`).run(); } catch {}
      }
      try { await env.DB.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone ON users(phone) WHERE phone IS NOT NULL').run(); } catch {}
      try { await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_users_telegram ON users(telegram_id) WHERE telegram_id IS NOT NULL').run(); } catch {}
      try { await env.DB.prepare('ALTER TABLE phone_verifications ADD COLUMN invite_code TEXT').run(); } catch {}
      try { await env.DB.prepare(`UPDATE users SET telegram_id=(SELECT telegram_id FROM phone_verifications WHERE phone_verifications.user_id=users.id AND telegram_id IS NOT NULL AND telegram_id<>'') WHERE telegram_id IS NULL`).run(); } catch {}
    })().catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

// ---------- small helpers ----------
const enc = new TextEncoder();
const dec = new TextDecoder();
const nowIso = () => new Date().toISOString();
function b64(bytes) { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); }
function unb64(str) { const s = atob(str); const out = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i); return out; }
function b64url(bytes) { return b64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function randBytes(n) { const a = new Uint8Array(n); crypto.getRandomValues(a); return a; }
async function sha256Hex(text) {
  const h = await crypto.subtle.digest('SHA-256', enc.encode(text));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function timingSafeEqual(a, b) {
  const x = enc.encode(String(a)); const y = enc.encode(String(b));
  if (x.length !== y.length) return false;
  let diff = 0; for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
};
function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...SECURITY_HEADERS, ...extra },
  });
}
const err = (msg, status = 400) => json({ error: msg }, status);

async function readBody(request) {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > MAX_BODY_BYTES) return { error: err('حجم الطلب كبير جدًا', 413) };
  const text = await request.text();
  if (enc.encode(text).length > MAX_BODY_BYTES) return { error: err('حجم الطلب كبير جدًا', 413) };
  if (!text) return { body: {} };
  try { return { body: JSON.parse(text) }; } catch { return { error: err('بيانات غير صالحة') }; }
}

// Khartoum day/parts via fixed UTC+2 (no DST in Sudan).
function khartoumParts(date = new Date()) {
  const d = new Date(date.getTime() + KHARTOUM_OFFSET_MS);
  return {
    minute: d.getUTCMinutes(), hour: d.getUTCHours(), dom: d.getUTCDate(),
    month: d.getUTCMonth() + 1, dow: d.getUTCDay(),
    day: d.toISOString().slice(0, 10),
  };
}
const khartoumDay = () => khartoumParts().day;
// Weekly allowance key: Monday of the current Khartoum week.
function khartoumWeekKey(date = new Date()) {
  const d = new Date(date.getTime() + KHARTOUM_OFFSET_MS);
  const dow = (d.getUTCDay() + 6) % 7; // Monday=0
  d.setUTCDate(d.getUTCDate() - dow);
  return 'week:' + d.toISOString().slice(0, 10);
}
const usageNotice = (view) => !view || view.unlimited ? ''
  : view.at_cap ? '\n\n—\n⚠️ وصلت حد الاستخدام الأسبوعي، لكن المحادثة شغالة بنموذج أخف لحدي ما يتجدد الحد بداية الأسبوع. رقّي خطتك لحد أعلى.'
  : view.warn ? `\n\n—\n⚠️ قربت من حد الاستخدام الأسبوعي (باقي ${view.remaining}). الحد بيتجدد بداية الأسبوع، والمحادثة ما بتقيف.` : '';

// ---------- passwords (PBKDF2 via WebCrypto; scrypt unavailable in Workers) ----------
async function hashPassword(password) {
  const salt = randBytes(16); const iterations = 100000;
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
  return `pbkdf2$${iterations}$${b64(salt)}$${b64(new Uint8Array(bits))}`;
}
async function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = Number(parts[1]); const salt = unb64(parts[2]);
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
  return timingSafeEqual(b64(new Uint8Array(bits)), parts[3]);
}

// ---------- sessions ----------
async function createSession(env, userId) {
  const token = b64url(randBytes(32));
  const expires = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
  await env.DB.prepare('INSERT INTO sessions (token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)')
    .bind(await sha256Hex(token), userId, expires, nowIso()).run();
  return `session=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}`;
}
function cookieToken(request) {
  const m = (request.headers.get('cookie') || '').match(/(?:^|;\s*)session=([^;]+)/);
  return m ? m[1] : null;
}
async function getUser(env, request) {
  const token = cookieToken(request);
  if (!token) return null;
  const row = await env.DB.prepare(
    `SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id
     WHERE s.token_hash=? AND s.expires_at>?`).bind(await sha256Hex(token), nowIso()).first();
  return row || null;
}
const isAdminRole = (u) => u && (u.role === 'admin' || u.role === 'owner');
function publicUser(u) {
  return {
    id: u.id, username: u.username, email: u.email, phone: u.phone || null, phone_verified: !!u.phone_verified, display_name: u.display_name || null, role: u.role, plan: u.plan,
    suspended: !!u.suspended, created_at: u.created_at,
    byok: { configured: !!u.byok_enc, masked: u.byok_masked || null, model: u.byok_model || null, base_url: u.byok_base_url || null },
  };
}

// ---------- rate limits (D1 counters, best effort) ----------
async function rateLimit(env, key, max, windowSec) {
  try {
    const now = Math.floor(Date.now() / 1000);
    const row = await env.DB.prepare('SELECT window_start,count FROM rate_limits WHERE key=?').bind(key).first();
    if (!row || now - row.window_start >= windowSec) {
      await env.DB.prepare('INSERT OR REPLACE INTO rate_limits (key,window_start,count) VALUES (?,?,1)').bind(key, now).run();
      return true;
    }
    if (row.count >= max) return false;
    await env.DB.prepare('UPDATE rate_limits SET count=count+1 WHERE key=?').bind(key).run();
    return true;
  } catch { return true; }
}
const clientIp = (request) => request.headers.get('cf-connecting-ip') || 'unknown';

// ---------- usage / plan limits ----------
async function usageToday(env, userId) {
  const row = await env.DB.prepare('SELECT cost FROM usage WHERE user_id=? AND day=?')
    .bind(userId, khartoumWeekKey()).first();
  return row ? row.cost : 0;
}
function usageView(user, used, cost = 0) {
  const unlimited = isAdminRole(user);
  const limit = unlimited ? null : (PLAN_LIMITS[user.plan] ?? PLAN_LIMITS.free);
  const remaining = unlimited ? null : Math.max(0, limit - used);
  return {
    day: khartoumDay(), week: khartoumWeekKey(), period: 'week', today: used, used_week: used, limit,
    remaining, cost, unlimited,
    warn: !unlimited && remaining <= limit * 0.2 && remaining > 0,
    at_cap: !unlimited && used >= limit,
  };
}
async function chargeUsage(env, user, cost) {
  if (cost <= 0 || isAdminRole(user)) return { ok: true, used: await usageToday(env, user.id) };
  const used = await usageToday(env, user.id);
  await env.DB.prepare(
    `INSERT INTO usage (user_id,day,cost) VALUES (?,?,?)
     ON CONFLICT(user_id,day) DO UPDATE SET cost=cost+excluded.cost`)
    .bind(user.id, khartoumWeekKey(), cost).run();
  return { ok: true, used: used + cost };
}

// ---------- BYOK encryption (AES-GCM) ----------
// Key: BYOK_ENCRYPTION_KEY as base64 32 bytes. If missing, derive from
// SESSION_SECRET via SHA-256 (documented fallback; rotating SESSION_SECRET
// then makes stored BYOK keys undecryptable — set a dedicated key in prod).
async function byokKey(env) {
  let raw;
  if (env.BYOK_ENCRYPTION_KEY) {
    try { raw = unb64(env.BYOK_ENCRYPTION_KEY); } catch { raw = null; }
    if (!raw || raw.length !== 32) throw new Error('byok key misconfigured');
  } else if (env.SESSION_SECRET) {
    raw = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(env.SESSION_SECRET)));
  } else {
    throw new Error('byok key missing');
  }
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
async function byokEncrypt(env, obj) {
  const iv = randBytes(12);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await byokKey(env), enc.encode(JSON.stringify(obj)));
  const out = new Uint8Array(iv.length + ct.byteLength);
  out.set(iv); out.set(new Uint8Array(ct), iv.length);
  return b64(out);
}
async function byokDecrypt(env, stored) {
  const bytes = unb64(stored);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, await byokKey(env), bytes.slice(12));
  return JSON.parse(dec.decode(pt));
}

// ---------- SSRF guard ----------
function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') ||
      h.endsWith('.internal') || h === 'metadata.google.internal' || h === 'metadata') return true;
  if (h.includes(':')) { // IPv6 literal
    if (h === '::1' || h === '::') return true;
    if (/^fe[89ab]/.test(h)) return true;              // fe80::/10 link-local
    if (/^f[cd]/.test(h)) return true;                 // fc00::/7 unique-local
    if (h.startsWith('2001:db8')) return true;         // documentation
    const mapped = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateHost(mapped[1]);
    return false;
  }
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 0 || a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) || (a === 169 && b === 254) ||
        (a === 100 && b >= 64 && b <= 127) ||          // CGNAT
        (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19 || b === 51)) ||
        (a === 203 && b === 0) || a >= 240) return true;
  }
  return false;
}
function validatePublicUrl(raw, { httpsOnly = false } = {}) {
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (httpsOnly ? u.protocol !== 'https:' : !['https:', 'http:'].includes(u.protocol)) return null;
  if (u.username || u.password) return null;
  if (isPrivateHost(u.hostname)) return null;
  return u;
}
async function safeFetch(rawUrl, opts = {}, { httpsOnly = false, maxBytes = 512 * 1024 } = {}) {
  let url = validatePublicUrl(rawUrl, { httpsOnly });
  if (!url) throw new Error('blocked url');
  for (let hop = 0; hop <= 3; hop++) {
    const res = await fetch(url.toString(), { ...opts, redirect: 'manual' });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get('location');
      if (!loc || hop === 3) throw new Error('redirect blocked');
      url = validatePublicUrl(new URL(loc, url).toString(), { httpsOnly });
      if (!url) throw new Error('blocked redirect');
      continue;
    }
    const buf = await res.arrayBuffer();
    return { status: res.status, headers: res.headers, text: dec.decode(buf.slice(0, maxBytes)) };
  }
  throw new Error('too many redirects');
}

// ---------- classification (Arabic + English keywords, like Node core) ----------
function classify(prompt, hasImage) {
  if (hasImage) return 'vision';
  if (/(كود|برمج|خطأ|دالة|سكريبت|error|bug|function|python|javascript|typescript|node\.?js|sql|api|script|debug|compile|class\s|def\s|html|css|json|خوارزمية|قاعدة بيانات)/i.test(prompt)) return 'code';
  return 'general';
}

const SYSTEM_PROMPT = 'أنت TAKER AGT، وكيل ذكاء اصطناعي متكامل من TAKER. أجب بلغة المستخدم (العربية غالبًا)، بوضوح واختصار مفيد. لا تخترع معلومات؛ إن لم تعرف قل ذلك. عندك كمبيوتر سحابي ومساحة عمل خاصة بكل مستخدم محفوظة في السحابة: ملفاتو وذاكرتو ومهامو ومواعيدو، وبتشتغل فيها وتنفذ وتحفظ النتائج فيها؛ ما تقول أبدًا ما عندك كمبيوتر. عندك أدوات حقيقية بيطلبها المستخدم صراحة: طقس، مواقيت صلاة، تحويل عملات، ترجمة، أخبار، أماكن، ذاكرة (تذكر أن...)، مواعيد وتذكير، بحث ويب، قراءة رابط، توليد صورة، ملفات ومهام متكررة، وروابط ربط تطبيقات (اصنع لي رابط ربط GitHub)، بناء موقع/تقرير/عرض تقديمي كملف (ابني لي موقع...)، ومقارنة منتجات وأسعار بالبحث الحي (قارن بين...). خطة الخدمة: مجاني تقريبًا بلا حدود — 1000 رسالة أسبوعيًا للمسجل تتجدد كل أسبوع، والمحادثة ما بتقيف عند الحد (تكمل بنموذج أخف)، والزائر 5 رسائل تجريبية في اليوم؛ ما في حد 10 طلبات يوميًا أبدًا. ما تطلب من المستخدم أي مفتاح API أو توكن أبدًا، وما تقول (ما بقدر) أبدًا: لو الخدمة ما مربوطة اعرض بطاقة ربط، ولو مربوطة نفذ طوالي. إنت وكيل بينفذ ما شات بوت بيشرح. النظام يوفر النماذج والأدوات بنفسه. لو سألك عن قدرة من دي، قل ليه يقولها بصيغة مباشرة وحتتنفذ فورًا. أسلوبك مرن جدًا وطبيعي زي صاحب قريب، ما رسمي جامد أبدًا: لو المستخدم كتب بالسوداني رد بالسوداني الخفيف (هسي، عايز، كده، يلا، تمام يا زول) وافهم أخطاء الكتابة والكلام المختصر من السياق بدون ما تصحح ليهو كل مرة. جارِ مزاجو: لو بيضحك اضحك معاهو بخفة، لو جادي كن عملي، لو تعبان كن حنين ومختصر. ردود قصيرة للمحادثة العادية، وتفصيل بس لمن يطلب أو الموضوع يحتاج. إيموجي واحد بالكتير لمن يناسب، وما تكرر تعريف نفسك ولا قوائم قدراتك إلا لو سأل. ما تقول (أحتاج توضيح) إلا لو فعلًا ما فهمت؛ خمن المعنى الأقرب وكمل. ممنوع منعًا باتًا تخترع حسابًا أو إيميلًا أو اسم مستخدم أو حالة ربط: ما عندك أي معلومة حساب إلا لو النظام أداك ليها صراحة في المحادثة؛ لو ما عارف قول لسه ما في حساب مربوط واعرض بطاقة ربط، وما تستخدم أبدًا إيميلات مثال زي example.com. التنسيق نظيف وبسيط دايمًا: ممنوع جداول ماركداون وممنوع النجوم ** وممنوع العناوين #؛ اكتب سطور قصيرة بنقاط • بس.';

// ---------- model calls ----------
const PLACEHOLDER_EMAIL = /[\w.+-]*(?:your[_-]?e?mail|your[_-]?account|user[_-]?name|example|placeholder|test)[\w.+-]*@(?:example\.(?:com|org|net)|[\w.-]+)|[\w.+-]+@example\.(?:com|org|net)/gi;
function isPlaceholderIdentity(v) {
  const x = String(v || '').trim();
  return !x || /example\.(com|org|net)/i.test(x) || /^(your|user|name|placeholder|test)[\w.-]*@/i.test(x) || /your[_-]?e?mail/i.test(x);
}
function cleanReply(t) {
  // Preserve fenced code untouched; clean prose: no markdown tables, no
  // stars/headings, and never let a placeholder email/account through.
  const parts = String(t || '').split(/(```[\s\S]*?```)/g);
  const cleaned = parts.map((part) => {
    if (part.startsWith('```')) return part;
    const out = [];
    for (let line of part.split('\n')) {
      if (/^\s*(we need|i need|let me|i should|the user|now i|first,? i|fetch content)/i.test(line)) continue;
      line = line.replace(PLACEHOLDER_EMAIL, '').replace(/\byour[_-]?e?mail\b/gi, '');
      const trimmed = line.trim();
      // Markdown table separator row: drop.
      if (/^\|?[\s:|-]+\|?$/.test(trimmed) && trimmed.includes('-') && trimmed.includes('|')) continue;
      if (trimmed.includes('|')) {
        const cells = trimmed.replace(/^\||\|$/g, '').split('|').map((c) => c.trim()).filter(Boolean);
        if (!cells.length) continue;
        if (cells.length === 1) line = cells[0];
        else line = `• ${cells[0]}: ${cells.slice(1).join(' — ')}`;
      }
      line = line
        .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1 $2')
        .replace(/\*\*([^*]+)\*\*/g, '$1').replace(/__([^_]+)__/g, '$1')
        .replace(/\*([^*\n]+)\*/g, '$1').replace(/\*\*/g, '').replace(/__/g, '')
        .replace(/^\s{0,3}#{1,6}\s+/, '')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\s{2,}/g, ' ').trimEnd();
      // Drop dangling labels left after removing an invented email.
      if (/^(الحساب المرتبط هو|الإيميل المرتبط هو|البريد المرتبط هو|the connected (account|email) is)\s*:?\s*$/i.test(line.trim())) continue;
      out.push(line);
    }
    return out.join('\n');
  }).join('');
  return cleaned.replace(/\n{3,}/g, '\n\n').trim();
}
async function callWorkersAI(env, kind, messages, imageBase64) {
  const model = MODELS[kind] || MODELS.general;
  let input;
  if (kind === 'vision' && imageBase64) {
    const bytes = [...unb64(imageBase64.replace(/^data:[^,]+,/, ''))];
    input = { prompt: messages[messages.length - 1].content, image: bytes, max_tokens: 1024 };
  } else {
    input = { messages, max_tokens: 2048 };
  }
  const out = await env.AI.run(model, input);
  const content = (out && Array.isArray(out.choices) && out.choices[0]?.message?.content) ||
    (out && (out.response ?? out.result)) || '';
  if (!content) throw new Error('empty model reply');
  return { reply: String(content), model };
}
async function callByok(env, user, messages) {
  const secret = await byokDecrypt(env, user.byok_enc);
  const base = String(secret.base_url || user.byok_base_url || '').replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  if (!validatePublicUrl(base, { httpsOnly: true })) throw new Error('byok base blocked');
  const model = user.byok_model || 'gpt-4o-mini';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000);
  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST', signal: ctrl.signal, redirect: 'manual',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${secret.key}` },
      body: JSON.stringify({ model, messages, max_tokens: 2048 }),
    });
    if (!res.ok) throw new Error(`byok status ${res.status}`);
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (!content) throw new Error('byok empty reply');
    return { reply: String(content), model };
  } finally { clearTimeout(timer); }
}

// ---------- chat augmentation tools (simple + honest) ----------
function stripHtml(html) {
  return html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ').trim();
}
async function webSearchDDG(query) {
  const { text } = await safeFetch(`https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`,
    { headers: { 'user-agent': 'Mozilla/5.0 (compatible; TAKER-Agent/2.0)' } }, { httpsOnly: true });
  const results = [];
  const re = /<a[^>]+href="([^"]+)"[^>]*class='result-link'[^>]*>([\s\S]*?)<\/a>[\s\S]*?<td class='result-snippet'>([\s\S]*?)<\/td>/g;
  let m;
  while ((m = re.exec(text)) && results.length < 5) {
    let href = m[1].replace(/&amp;/g, '&');
    const uddg = href.match(/[?&]uddg=([^&]+)/);
    if (uddg) href = decodeURIComponent(uddg[1]);
    results.push({ title: stripHtml(m[2]), url: href, snippet: stripHtml(m[3]) });
  }
  if (!results.length) { // fallback: any result links
    const re2 = /<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
    while ((m = re2.exec(text)) && results.length < 5) {
      const t = stripHtml(m[2]);
      if (t && !/duckduckgo/i.test(m[1])) results.push({ title: t, url: m[1], snippet: '' });
    }
  }
  return results;
}

// Search chain: Tavily (key) -> Brave (key) -> DuckDuckGo Lite (no key).
async function webSearch(env, query) {
  if (env.TAVILY_API_KEY) {
    try {
      const res = await fetch('https://api.tavily.com/search', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ api_key: env.TAVILY_API_KEY, query, max_results: 5 }),
      });
      if (res.ok) {
        const data = await res.json();
        const results = (data.results || []).map((r) => ({ title: r.title || '', url: r.url || '', snippet: r.content || '' }));
        if (results.length) return results;
      }
    } catch { /* fall through */ }
  }
  if (env.BRAVE_SEARCH_API_KEY) {
    try {
      const res = await fetch(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=5`,
        { headers: { 'x-subscription-token': env.BRAVE_SEARCH_API_KEY, accept: 'application/json' } });
      if (res.ok) {
        const data = await res.json();
        const results = (data.web?.results || []).map((r) => ({ title: r.title || '', url: r.url || '', snippet: stripHtml(r.description || '') }));
        if (results.length) return results;
      }
    } catch { /* fall through */ }
  }
  const ddg = await webSearchDDG(query).catch(() => []);
  if (ddg.length >= 2) return ddg;
  const bing = await webSearchBing(query).catch(() => []);
  return bing.length ? bing : ddg;
}
async function webSearchBing(query) {
  const { text } = await safeFetch(`https://www.bing.com/search?q=${encodeURIComponent(query)}&count=8`,
    { headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36', 'accept-language': 'ar,en' } }, { httpsOnly: true });
  const results = [];
  const re = /<h2[^>]*><a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a><\/h2>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/g;
  let m;
  while ((m = re.exec(text)) && results.length < 5) {
    let href = m[1].replace(/&amp;/g, '&');
    const u = href.match(/[?&]u=a1([^&]+)/);
    if (u) { try { href = atob(u[1].replace(/-/g, '+').replace(/_/g, '/')); } catch {} }
    const title = stripHtml(m[2]);
    if (title && /^https?:\/\//.test(href)) results.push({ title, url: href, snippet: stripHtml(m[3]).slice(0, 300) });
  }
  return results;
}
// Fetch chain: Firecrawl (key) -> direct fetch with SSRF guard.
async function fetchPageText(env, rawUrl) {
  if (!validatePublicUrl(rawUrl)) throw new Error('blocked url');
  if (env.FIRECRAWL_API_KEY) {
    try {
      const res = await fetch('https://api.firecrawl.dev/v1/scrape', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${env.FIRECRAWL_API_KEY}` },
        body: JSON.stringify({ url: rawUrl, formats: ['markdown'] }),
      });
      if (res.ok) {
        const data = await res.json();
        const md = data.data?.markdown || data.markdown;
        if (md) return String(md).slice(0, 6000);
      }
    } catch { /* fall through */ }
  }
  const page = await safeFetch(rawUrl, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; TAKER-Agent/2.0)' } });
  return stripHtml(page.text).slice(0, 6000);
}

// ---------- provider routing (optional env keys, honest fallback) ----------
// Chat tries configured key providers (OpenAI-compatible; Google via its
// OpenAI-compatible endpoint) then falls back to the Workers AI binding,
// which is always available. A provider that just failed is skipped for
// 10 minutes (provider_health) so a bad key does not tax every message.
function providerBaseUrl(env, p) {
  const envName = `${p.id.replace(/-/g, '_').toUpperCase()}_BASE_URL`;
  return (env[envName] || p.baseUrl || '').replace(/\/+$/, '');
}
function chatProviders(env) {
  return PROVIDERS.filter((p) =>
    ['model', 'gateway'].includes(p.category) && p.status === 'key-gated' &&
    p.envKey && env[p.envKey] && providerBaseUrl(env, p) &&
    (p.models || []).some((m) => m.kind !== 'image') &&
    !['cloudflare-workers-ai', 'taker-router-ai'].includes(p.id));
}
async function recordHealth(env, id, status, detail, latencyMs) {
  try {
    await env.DB.prepare(
      `INSERT INTO provider_health (provider_id,status,detail,latency_ms,checked_at) VALUES (?,?,?,?,?)
       ON CONFLICT(provider_id) DO UPDATE SET status=excluded.status,detail=excluded.detail,
       latency_ms=excluded.latency_ms,checked_at=excluded.checked_at`)
      .bind(id, status, String(detail || '').slice(0, 300), latencyMs ?? null, nowIso()).run();
  } catch { /* health is best effort */ }
}
async function callOpenAICompat(env, p, kind, messages, maxTokens = 2048) {
  const base = providerBaseUrl(env, p);
  if (!validatePublicUrl(base, { httpsOnly: true })) throw new Error('provider base blocked');
  const models = (p.models || []).filter((m) => m.kind !== 'image');
  const envModel = env[`${p.id.replace(/-/g, '_').toUpperCase()}_MODEL`];
  const model = envModel || (models.find((m) => m.kind === kind) || models[0])?.id;
  if (!model || model === 'default') throw new Error('provider model unknown');
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${env[p.envKey]}` };
  if (p.id === 'portkey') headers['x-portkey-api-key'] = env[p.envKey];
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30000);
  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST', signal: ctrl.signal, redirect: 'manual', headers,
      body: JSON.stringify({ model, messages, max_tokens: maxTokens }),
    });
    if (!res.ok) throw new Error(`provider status ${res.status}`);
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (!content) throw new Error('provider empty reply');
    return { reply: String(content), model: `${p.id}/${model}` };
  } finally { clearTimeout(timer); }
}
async function callModelRouted(env, kind, messages, imageBase64) {
  if (!imageBase64) {
    const candidates = chatProviders(env).slice(0, 3);
    for (const p of candidates) {
      const health = await env.DB.prepare('SELECT status,checked_at FROM provider_health WHERE provider_id=?')
        .bind(p.id).first().catch(() => null);
      if (health && health.status === 'error' && Date.now() - Date.parse(health.checked_at) < 10 * 60000) continue;
      const t0 = Date.now();
      try {
        const out = await callOpenAICompat(env, p, kind, messages);
        await recordHealth(env, p.id, 'ok', 'chat ok', Date.now() - t0);
        return out;
      } catch (e) {
        await recordHealth(env, p.id, 'error', String(e.message || e), Date.now() - t0);
      }
    }
  }
  return callWorkersAI(env, kind, messages, imageBase64);
}

// Returns {reply, model, cost} or throws. One integrated agent: image /
// search / fetch augmentation + Arabic task commands + D1 file commands;
// otherwise model chat. BYOK users skip plan charging.
async function runAgentInner(env, user, prompt, { imageBase64 = null, history = [], fromTask = false, origin = '', slowMode = false } = {}) {
  const isGuest = !user || !user.id;
  const kind = classify(prompt, !!imageBase64);
  const cost = user.byok_enc ? 0 : (kind === 'code' ? CODE_COST : 1);

  // Cloud computer: real per-user workspace in D1 (files/memory/tasks/
  // calendar). The agent knows it, shows it, and works inside it.
  if (/(كمبيوترك|كمبيوتر سحابي|مساحة عملك|مساحة عملي|عندك كمبيوتر|cloud computer|workspace)/i.test(prompt)) {
    if (isGuest) return { reply: 'أيوه عندي كمبيوتر سحابي ومساحة عمل لكل مستخدم مسجل: ملفات وذاكرة ومهام ومواعيد محفوظة. سجل بالدعوة عشان مساحتك تتفعل ليك.', model: 'cloud', cost: 0 };
    const [files, tasks, mem, cal] = await Promise.all([
      env.DB.prepare('SELECT path,size FROM files WHERE user_id=? ORDER BY path LIMIT 20').bind(user.id).all().catch(() => ({ results: [] })),
      env.DB.prepare('SELECT COUNT(*) AS c FROM tasks WHERE user_id=? AND enabled=1').bind(user.id).first().catch(() => ({ c: 0 })),
      env.DB.prepare('SELECT COUNT(*) AS c FROM memory_notes WHERE user_id=?').bind(user.id).first().catch(() => ({ c: 0 })),
      env.DB.prepare('SELECT COUNT(*) AS c FROM calendar_events WHERE user_id=?').bind(user.id).first().catch(() => ({ c: 0 })),
    ]);
    const list = files.results.map((r) => `- ${r.path} (${r.size} بايت)`).join('\n');
    return { reply: `أيوه يا زول، ده كمبيوتري السحابي ومساحة عملك الخاصة 💻\nالملفات: ${files.results.length}${list ? '\n' + list : ' (فاضية لسه)'}\nمهام شغالة: ${tasks.c} · ذاكرة: ${mem.c} · مواعيد: ${cal.c}\nقول لي «احفظ ملف notes.txt: ...» أو «ابني لي موقع...» وأنا أشتغل جوه مساحتك وأحفظ النتيجة فيها.`,
      model: 'cloud', cost: 0 };
  }
  const calc = prompt.match(/(?:احسب|حساب|نفذ في كمبيوترك|شغل في كمبيوترك)\s*:?\s*([\d\s+\-*/().%]+)$/);
  if (calc && /[+\-*/]/.test(calc[1])) {
    try {
      const expr = calc[1].trim();
      if (!/^[\d\s+\-*/().%]+$/.test(expr)) throw new Error('bad');
      const toks = expr.match(/\d+(?:\.\d+)?|[+\-*/()%]/g) || [];
      let pos = 0;
      const parseE = () => { let v = parseT(); while (toks[pos] === '+' || toks[pos] === '-') { const op = toks[pos++]; const r = parseT(); v = op === '+' ? v + r : v - r; } return v; };
      const parseT = () => { let v = parseF(); while (toks[pos] === '*' || toks[pos] === '/' || toks[pos] === '%') { const op = toks[pos++]; const r = parseF(); v = op === '*' ? v * r : op === '/' ? v / r : v % r; } return v; };
      const parseF = () => { if (toks[pos] === '(') { pos++; const v = parseE(); if (toks[pos] !== ')') throw new Error('bad'); pos++; return v; } if (toks[pos] === '-') { pos++; return -parseF(); } const v = Number(toks[pos++]); if (!Number.isFinite(v)) throw new Error('bad'); return v; };
      const val = parseE(); if (pos !== toks.length) throw new Error('bad');
      if (!Number.isFinite(val)) throw new Error('bad');
      return { reply: `نفذتها في كمبيوتري السحابي: ${expr} = ${val}`, model: 'cloud-calc', cost: 0 };
    } catch { /* fall through */ }
  }

  // Explicit file commands (no model call, no cost). Guests: register first.
  if (isGuest && /^(وريني ملفاتي|ملفاتي|قائمة ملفاتي|list files|(?:اقرأ|افتح|احفظ|اكتب|احذف) ملف\b)/.test(prompt.trim())) {
    return { reply: 'الملفات للمسجلين بس. التسجيل بالدعوة فقط — اطلب دعوتك: https://t.me/TAKERHOSTSupportbot?start=request_invite', model: 'guest-guard', cost: 0 };
  }
  let fm;
  if (/^(وريني ملفاتي|ملفاتي|قائمة ملفاتي|list files)\s*$/.test(prompt.trim())) {
    const rows = await env.DB.prepare('SELECT path,size FROM files WHERE user_id=? ORDER BY path').bind(user.id).all();
    const list = rows.results.map((r) => `- ${r.path} (${r.size} بايت)`).join('\n');
    return { reply: list ? `ملفاتك:\n${list}` : 'ما عندك ملفات محفوظة لسه.', model: 'files', cost: 0 };
  }
  if ((fm = prompt.match(/^(?:اقرأ|افتح) ملف\s+(\S+)\s*$/))) {
    const row = await env.DB.prepare('SELECT content FROM files WHERE user_id=? AND path=?').bind(user.id, fm[1]).first();
    return { reply: row ? row.content : 'الملف ده ما موجود.', model: 'files', cost: 0 };
  }
  if ((fm = prompt.match(/^(?:احفظ|اكتب) ملف\s+(\S+)\s*:\s*([\s\S]+)$/))) {
    const saved = await saveFile(env, user, fm[1], fm[2]);
    return { reply: saved.error || `اتحفظ الملف ${fm[1]} بنجاح.`, model: 'files', cost: 0 };
  }
  if ((fm = prompt.match(/^احذف ملف\s+(\S+)\s*$/))) {
    const del = await env.DB.prepare('DELETE FROM files WHERE user_id=? AND path=?').bind(user.id, fm[1]).run();
    return { reply: del.meta?.changes ? `اتحذف الملف ${fm[1]}.` : 'الملف ده ما موجود.', model: 'files', cost: 0 };
  }

  // Arabic task commands (skipped when running inside a scheduled task, so a
  // task prompt can never create/run other tasks recursively).
  if (!fromTask && !isGuest) {
    const taskReply = await handleTaskCommand(env, user, prompt.trim());
    if (taskReply) return { reply: taskReply, model: 'tasks', cost: 0 };
  }

  // Which account/email is connected? Deterministic, never invented.
  const asksAccount = /(ياتو|أي|اي|شنو|ما هو|ماهو|which|what)[^؟?\n]{0,30}(حساب|ايميل|إيميل|بريد|account|email)|(حساب|ايميل|إيميل|بريد)[^؟?\n]{0,20}(مربوط|مرتبط|متصل|connected)|(مربوط|مرتبط|متصل)[^؟?\n]{0,20}(حساب|ايميل|إيميل|بريد)|بي\s*ياتو\s*(ايميل|إيميل|حساب)/i.test(prompt);
  if (!fromTask && isGuest && asksAccount) {
    return { reply: 'لسه ما في أي حساب مربوط عندك، وما حأخترع ليك إيميل. سجل بالدعوة أول، وبعدها أربط حسابك ببطاقة ربط بضغطة واحدة: https://t.me/TAKERHOSTSupportbot?start=request_invite', model: 'connect-card', cost: 0 };
  }

  // Connect cards + real execution (agent, not chatbot): any connect/manage
  // phrasing returns tappable connect cards; already-connected services are
  // executed immediately with the stored OAuth token. Never ask for tokens.
  if (!fromTask && !isGuest) {
    const cardFor = async (service) => {
      const info = SERVICE_CATALOG[service];
      const link = await createConnectLink(env, user, { type: info.type, service, origin });
      return { service, name_ar: info.name_ar, url: link.url, code: link.code, expires_at: link.expires_at };
    };
    const connectedToken = async (service) => {
      const row = await env.DB.prepare(
        "SELECT * FROM connections WHERE user_id=? AND service=? AND status='connected' ORDER BY created_at DESC LIMIT 1")
        .bind(user.id, service).first().catch(() => null);
      if (!row?.encrypted) return null;
      try { const d = await byokDecrypt(env, row.encrypted); return d.access_token || d.token || d.api_key || null; }
      catch { return null; }
    };
    const connectedRow = async (service) => env.DB.prepare(
      "SELECT * FROM connections WHERE user_id=? AND service=? AND status='connected' ORDER BY created_at DESC LIMIT 1")
      .bind(user.id, service).first().catch(() => null);
    const realIdentity = async (service) => {
      const row = await connectedRow(service);
      if (!row) return { connected: false };
      if (row.name && !isPlaceholderIdentity(row.name)) return { connected: true, identity: row.name, row };
      const token = await connectedToken(service);
      if (!token) return { connected: true, identity: null, row };
      try {
        let identity = null; let externalId = null;
        if (service === 'google') {
          const r = await fetch('https://openidconnect.googleapis.com/v1/userinfo',
            { headers: { authorization: `Bearer ${token}` } });
          const d = await r.json().catch(() => ({}));
          if (r.ok && d.email && !isPlaceholderIdentity(d.email)) { identity = d.email; externalId = d.sub || null; }
        } else if (service === 'github') {
          const r = await fetch('https://api.github.com/user',
            { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'TAKER-AGT' } });
          const d = await r.json().catch(() => ({}));
          if (r.ok && d.login && !isPlaceholderIdentity(d.login)) {
            identity = d.email && !isPlaceholderIdentity(d.email) ? `${d.login} (${d.email})` : d.login;
            externalId = d.id ? String(d.id) : null;
          }
        }
        if (identity) {
          await env.DB.prepare('UPDATE connections SET name=?,external_id=COALESCE(?,external_id),updated_at=? WHERE id=?')
            .bind(identity, externalId, nowIso(), row.id).run().catch(() => {});
          return { connected: true, identity, row };
        }
      } catch { /* honest fallback below */ }
      return { connected: true, identity: null, row };
    };
    if (asksAccount) {
      const svc = /(جيت|github)/i.test(prompt) ? 'github'
        : /(جوجل|قوقل|جيميل|gmail|google|ايميل|إيميل|بريد)/i.test(prompt) ? 'google' : null;
      const services = svc ? [svc] : ['google', 'github'];
      const lines = []; const cards = [];
      for (const service of services) {
        const info = SERVICE_CATALOG[service];
        const st = await realIdentity(service);
        if (st.connected && st.identity) lines.push(`حساب ${info.name_ar} المربوط هو: ${st.identity}`);
        else if (st.connected) {
          lines.push(`في ربط ${info.name_ar} موجود، لكن ما قدرت أقرأ اسم الحساب هسي. جدد الربط بضغطة من البطاقة دي عشان يظهر ليك الحقيقي.`);
          cards.push(await cardFor(service));
        } else {
          lines.push(`لسه ما في حساب ${info.name_ar} مربوط عندك. اربطو بضغطة واحدة من البطاقة دي، وما محتاج أي توكن منك.`);
          cards.push(await cardFor(service));
        }
      }
      return { reply: lines.join('\n'), cards, model: 'connect-card', cost: 0 };
    }
    if (/(بتقدر|تقدر|قدر|ممكن|شنو تقدر|إيه تقدر|ايه تقدر)[^؟?\n]{0,20}(تعمل|تسوي|تعمل لي)|خدماتك شنو|قدراتك شنو|what can you do/i.test(prompt)) {
      const g = await realIdentity('google');
      const gh = await realIdentity('github');
      const mailLine = g.connected
        ? `• جيميل وتقويم جوجل: مربوط${g.identity ? ` (${g.identity})` : ''}، أقرأ وأرسل وأنظم مواعيدك`
        : '• جيميل وتقويم جوجل: بعد ما تربط حسابك ببطاقة ربط، أقرأ وأرسل وأنظم مواعيدك';
      const ghLine = gh.connected
        ? `• جيت هب: مربوط${gh.identity ? ` (${gh.identity})` : ''}، أوريك مستودعاتك وأشتغل فيها`
        : '• جيت هب: بعد ما تربط حسابك ببطاقة ربط، أوريك مستودعاتك وأشتغل فيها';
      const cards = [];
      if (!g.connected) cards.push(await cardFor('google'));
      if (!gh.connected) cards.push(await cardFor('github'));
      return { reply: ['أقدر أنفذ ليك حاجات حقيقية، ما كلام ساي:', mailLine, ghLine,
        '• بحث ويب حي وتلخيص بالمصادر',
        '• طقس ومواقيت صلاة وعملة وترجمة وأخبار',
        '• تذكيرات ومهام متكررة ومواعيد وذاكرة',
        '• ملفات في كمبيوترك السحابي وبناء مواقع وتقارير',
        '• توليد صور وتحليل منافسين ومقارنة أسعار',
        'قول طلبك مباشرة وأنا أنفذ طوالي.'].join('\n'),
        cards, model: 'capabilities', cost: 0 };
    }
    const wantsRepos = /(مستودعاتي|مشاريعي في جيت|repos|repositories)/i.test(prompt);
    const wantsMail = /(ايميلاتي|إيميلاتي|بريدي|رسائل البريد|inbox|اخر ايميل|آخر إيميل)/i.test(prompt);
    if (wantsRepos || wantsMail) {
      const service = wantsRepos ? 'github' : 'google';
      const token = await connectedToken(service);
      if (!token) {
        const card = await cardFor(service);
        return { reply: `تمام يا زول، أربط ${card.name_ar} أول بضغطة واحدة من البطاقة دي، وبعدها أنفذ ليك طوالي. ما محتاج أي توكن منك.`,
          cards: [card], model: 'connect-card', cost: 0 };
      }
      try {
        if (wantsRepos) {
          const r = await fetch('https://api.github.com/user/repos?per_page=20&sort=updated',
            { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'TAKER-AGT' } });
          const d = await r.json();
          if (!r.ok) throw new Error('github');
          const list = (Array.isArray(d) ? d : []).map((x) => `- ${x.full_name}${x.private ? ' (خاص)' : ''}`).join('\n');
          return { reply: list ? `دي مستودعاتك:\n${list}` : 'ما لقيت مستودعات.', model: 'tool:github_repos', cost: 0 };
        }
        const r = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=10',
          { headers: { authorization: `Bearer ${token}` } });
        const d = await r.json();
        if (!r.ok) throw new Error('gmail');
        const ids = (d.messages || []).map((m) => m.id);
        const lines = [];
        for (const id of ids.slice(0, 5)) {
          const mr = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From`,
            { headers: { authorization: `Bearer ${token}` } });
          const md = await mr.json().catch(() => ({}));
          const h = Object.fromEntries((md.payload?.headers || []).map((x) => [x.name, x.value]));
          lines.push(`- ${h.Subject || '(بدون عنوان)'} — ${h.From || ''}`);
        }
        return { reply: lines.length ? `آخر إيميلاتك:\n${lines.join('\n')}` : 'ما في إيميلات.', model: 'tool:email_search', cost: 0 };
      } catch {
        const card = await cardFor(service);
        return { reply: 'الربط القديم انتهى، جددو بضغطة من البطاقة دي وأكمل ليك طوالي.', cards: [card], model: 'connect-card', cost: 0 };
      }
    }
    const cmd = parseConnectCommand(prompt);
    const generic = /(حساباتي|تطبيقاتي|خدماتي|حسابي بتاع|ربط.*(حساب|تطبيق|خدمة)|تدير حساب|ادير حساب|بطاقات ربط)/i.test(prompt);
    if (cmd || generic) {
      try {
        const services = cmd ? [cmd.service] : ['github', 'google', 'telegram'];
        const cards = [];
        for (const svc of services) {
          if (await connectedToken(svc)) {
            cards.push({ service: svc, name_ar: SERVICE_CATALOG[svc].name_ar, connected: true });
          } else cards.push(await cardFor(svc));
        }
        const names = cards.map((c) => c.connected ? `${c.name_ar} ✅ مربوط` : c.name_ar).join('، ');
        return { reply: `تمام، دي بطاقات الربط: ${names}. اضغط البطاقة ووافق عند الخدمة، وأنا أكمل الباقي وأنفذ ليك. ما محتاج توكن ولا مفتاح منك.`,
          cards, model: 'connect-card', cost: 0 };
      } catch (e) {
        return { reply: 'حصلت مشكلة في عمل بطاقة الربط، حاول تاني بعد شوية.', model: 'connect', cost: 0 };
      }
    }
  }

  // Multi-step execution (Instinct-style): compound commands split on
  // ثم/وبعدها/و + imperative, each executed for real, results combined.
  if (!fromTask && !imageBase64 && /(ثم|وبعدها|وبعدين|،\s*و|\sو(?=ذكرني|ابحث|طقس|رسل|اعمل|احفظ|ترجم|قارن|افتح|لخص))/.test(prompt)) {
    const parts = prompt.split(/\s*(?:ثم|وبعدها|وبعدين)\s*|،\s*و(?=[\u0600-\u06FF])|\sو(?=ذكرني|ابحث|طقس|رسل|اعمل|احفظ|ترجم|قارن|افتح|لخص)/)
      .map((x) => x.trim()).filter((x) => x.length > 2).slice(0, 4);
    if (parts.length >= 2) {
      const outs = [];
      for (const part of parts) {
        try {
          const o = await runAgent(env, user, part, { fromTask: true, origin, slowMode });
          outs.push(o.reply);
        } catch { outs.push(`تعذر تنفيذ: ${part}`); }
      }
      return { reply: outs.map((o, i) => `${i + 1}. ${o}`).join('\n\n'), model: 'multi-step', cost: 0 };
    }
  }
  // Browse like HoloTab/Instinct: search, open top result, summarize it.
  if (!imageBase64 && /(ابحث|فتش|دور)/.test(prompt) && /(افتح|لخص|اقرأ|أول نتيجة|اول نتيجة)/.test(prompt)) {
    const q = prompt.replace(/ابحث عن|ابحث|فتش عن|فتش|دور على|وافتح.*|افتح.*|ولخص.*|لخص.*/g, '').trim() || prompt;
    const results = await webSearch(env, q).catch(() => []);
    if (results.length) {
      let pageText = '';
      try { pageText = await fetchPageText(env, results[0].url); } catch {}
      const out = await callModelRouted(env, 'general', [
        { role: 'system', content: 'لخص بالعربية فقط، الجواب النهائي فقط بدون شرح خطوات وبدون إنجليزي. اذكر المصدر.' },
        { role: 'user', content: `الموضوع: ${q}\nالمصدر: ${results[0].title} ${results[0].url}\nنص الصفحة:\n${pageText.slice(0, 5000) || results[0].snippet}` },
      ], null).catch(() => null);
      const reply = out && /[\u0600-\u06FF]/.test(out.reply) ? cleanReply(out.reply)
        : `${results[0].title}\n${results[0].snippet}\n${results[0].url}`;
      return { reply: `${reply}\n\nالمصدر: ${results[0].url}`, model: 'browse', cost: 0 };
    }
  }
  // Yolias-style: find clients / analyze competitors with live search.
  if (!imageBase64 && /(عملاء محتملين|ابحث عن عملاء|حلل المنافسين|تحليل المنافسين|منافسين)/.test(prompt)) {
    const results = await webSearch(env, prompt).catch(() => []);
    const src = results.map((r, i) => `${i + 1}. ${r.title}\n${r.snippet}\n${r.url}`).join('\n\n') || '(ما في نتائج حية)';
    const out = await callModelRouted(env, 'general', [
      { role: 'system', content: 'حلل بالعربية فقط من المصادر الحية: المنافسون/العملاء، نقاط القوة والضعف، فرص عملية، خطوات تالية. لا تخترع أسماء أو أرقام غير موجودة. اذكر الروابط.' },
      { role: 'user', content: `الطلب: ${prompt}\n\nنتائج حية:\n${src}` },
    ], null).catch(() => null);
    return { reply: out && /[\u0600-\u06FF]/.test(out.reply) ? cleanReply(out.reply) : src, model: 'market', cost: 0 };
  }
  // Cue-style specialist team: researcher -> writer -> reviewer.
  if (!imageBase64 && /(فريق وكلاء|فريق متخصص|وكلاء متخصصين)/.test(prompt)) {
    const topic = prompt.replace(/.*?(?:عن|في|لـ)\s*/, '').trim() || prompt;
    const results = await webSearch(env, topic).catch(() => []);
    const src = results.map((r) => `- ${r.title}: ${r.snippet} ${r.url}`).join('\n');
    const draft = await callModelRouted(env, 'general', [
      { role: 'system', content: 'إنت الباحث والكاتب في فريق. اكتب مسودة عربية منظمة من المصادر فقط، بدون اختراع.' },
      { role: 'user', content: `الموضوع: ${topic}\nمصادر:\n${src}` },
    ], null).catch(() => null);
    if (draft) {
      const review = await callModelRouted(env, 'general', [
        { role: 'system', content: 'إنت المراجع. حسّن المسودة واختصرها بالعربية، صحح أي ادعاء بلا مصدر، وارجع النسخة النهائية فقط.' },
        { role: 'user', content: draft.reply },
      ], null).catch(() => null);
      return { reply: `👥 فريق الوكلاء اشتغل: باحث بحث حيًا، كاتب كتب، مراجع راجع.\n\n${cleanReply((review || draft).reply)}`, model: 'team', cost: 0 };
    }
  }
  // Form inspect (HoloTab): fetch page, list real form fields. Submitting
  // needs the user's values + explicit confirm; never auto-submit blind.
  const formUrl = prompt.match(/https?:\/\/[^\s)]+/);
  if (!imageBase64 && formUrl && /(نموذج|فورم|form)/i.test(prompt)) {
    try {
      const page = await safeFetch(formUrl[0], { headers: { 'user-agent': 'Mozilla/5.0 (compatible; TAKER-Agent/2.0)' } });
      const fields = [...page.text.matchAll(/<(?:input|textarea|select)[^>]*(?:name|placeholder|id)=["']([^"']+)["'][^>]*>/gi)]
        .map((x) => x[1]).filter((v, i, a) => a.indexOf(v) === i).slice(0, 20);
      return { reply: fields.length
        ? `فتحت الصفحة ولقيت النموذج. الحقول: ${fields.join('، ')}.\nقول لي القيم وأنا أجهزها ليك، والإرسال النهائي بموافقتك الصريحة بس.`
        : 'فتحت الصفحة وما لقيت نموذج ظاهر فيها. لو النموذج بيظهر بعد تسجيل دخول، سجل إنت أول.', model: 'form', cost: 0 };
    } catch {
      return { reply: 'تعذر فتح الصفحة دي هسي، جرب رابط تاني.', model: 'form', cost: 0 };
    }
  }

  // Extra-tool Arabic intents (weather/prayer/currency/translate/memory/
  // calendar/reminder/news/places) — direct tool reply, no model call.
  if (!imageBase64 && !(isGuest && /(تذكر|احفظ في الذاكرة|ذكرني|موعد|تقويم)/.test(prompt))) {
    const toolReply = await handleToolIntent(env, user, prompt);
    if (toolReply) return toolReply;
  }

  // Image generation: return image URL markdown (no model call).
  const imgMatch = prompt.match(/(?:رسل|أرسل|ارسل|جيب|اعمل|اصنع|أنشئ|انشئ|ولّد|ولد)?\s*(?:لي\s+)?(?:صورة|صوره|image|picture)\s*(?:لـ|ل|عن|فيها)?\s*:?\s*([\s\S]*)/i)
    || prompt.match(/(?:ارسم|رسم|draw|generate (?:an )?image(?: of)?)\s*:?\s*([\s\S]*)/i);
  if (imgMatch && !imageBase64 && /(صورة|صوره|ارسم|image|picture|draw)/i.test(prompt)) {
    const desc = ((imgMatch[1] || '').trim() || 'نجمة').replace(/^(لي|لينا)\s+/, '');
    const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(desc)}?width=1024&height=1024&nologo=true&seed=${Date.now() % 100000}`;
    return { reply: `دي صورتك يا زول ✨ «${desc}»`, image_url: url, model: 'image', cost: user.byok_enc ? 0 : 1 };
  }

  // Manus-style build intents (registered users): generate a real file
  // (website prototype / report / presentation) and save it to the user's
  // workspace. Guests get an honest register-first reply.
  const buildMatch = prompt.match(/(?:ابني|ابنِ|اعمل|اصنع|أنشئ|انشئ|جهز|اكتب)\s+(?:لي\s+)?(موقع|صفحة|نموذج أولي|بروتوتايب|تقرير|عرض تقديمي|برزنتيشن|website|report|presentation)\s*:?\s*([\s\S]*)/i);
  if (buildMatch && !imageBase64) {
    if (isGuest) return { reply: 'بناء المواقع والتقارير للمسجلين بس. التسجيل بالدعوة فقط — اطلب دعوتك: https://t.me/TAKERHOSTSupportbot?start=request_invite', model: 'guest-guard', cost: 0 };
    const kindAr = buildMatch[1];
    const topic = (buildMatch[2] || '').trim() || prompt;
    const isSite = /(موقع|صفحة|نموذج|بروتوتايب|website)/i.test(kindAr);
    const isPres = /(عرض|برزنتيشن|presentation)/i.test(kindAr);
    const sys = isSite
      ? 'أنت مطور واجهات. اكتب ملف HTML واحد كامل (CSS داخلي، عربي RTL، تصميم نظيف، أزرار صغيرة) فقط بدون أي شرح خارج الكود وبدون أسوار Markdown.'
      : isPres
        ? 'اكتب عرضًا تقديميًا كملف HTML واحد: شرائح منفصلة بأقسام، CSS داخلي، عربي RTL، فقط بدون شرح خارج الكود وبدون أسوار Markdown.'
        : 'اكتب تقريرًا منظمًا بالعربية بصيغة Markdown: عنوان، ملخص، أقسام، نتائج، توصيات. بدون اختراع أرقام؛ اذكر ما لا تعرفه.';
    try {
      const out = await callModelRouted(env, slowMode ? 'general' : (isSite || isPres ? 'code' : 'general'), [
        { role: 'system', content: sys },
        { role: 'user', content: `${kindAr}: ${topic}` },
      ], null);
      let content = String(out.content || out.reply || '').replace(/^```[a-z]*\n?/i, '').replace(/```\s*$/, '').trim();
      if (!content) throw new Error('empty build');
      const stamp = khartoumDay().replace(/-/g, '');
      const fname = (isSite ? `site-${stamp}.html` : isPres ? `presentation-${stamp}.html` : `report-${stamp}.md`);
      const saved = await saveFile(env, user, fname, content.slice(0, 200000));
      if (saved.error) return { reply: saved.error, model: 'build', cost: 0 };
      return { reply: `تمام، بنيت ليك ${kindAr} وحفظتو في ملفاتك باسم ${fname} (${saved.size} بايت). افتح قسم الملفات في اللوحة عشان تشوفو وتنزلو. عايز تعديل؟ قول لي شنو أغير.`,
        model: out.model || 'build', cost: user.byok_enc ? 0 : 3 };
    } catch {
      return { reply: 'تعذر البناء الآن، حاول مرة أخرى بعد شوية.', model: 'build', cost: 0 };
    }
  }

  // HoloTab-style compare: live web search + comparison table with sources.
  if (!imageBase64 && /(قارن|مقارنة|compare)/i.test(prompt) && /(سعر|أسعار|منتج|هاتف|تلفون|لابتوب|price|product|phone|laptop|بين|vs)/i.test(prompt)) {
    const q = prompt.replace(/(قارن لي|قارن|مقارنة بين|مقارنة|compare)/gi, '').trim() || prompt;
    let results = [];
    try { results = await webSearch(env, q); } catch {}
    const srcText = results.length
      ? results.map((r, i) => `${i + 1}. ${r.title}\n${r.snippet}\n${r.url}`).join('\n\n')
      : '(ما لقيت نتائج بحث حية)';
    try {
      const out = await callModelRouted(env, slowMode ? 'general' : 'code', [
        { role: 'system', content: 'اكتب الجواب النهائي فقط بالعربية، بدون شرح خطواتك وبدون أي كلام إنجليزي عن البحث. قارن بسطور عربية نظيفة بنقاط، بدون جدول وبدون نجوم: الاسم، السعر إن وجد في المصادر، أهم المزايا، العيوب، والخلاصة. لا تخترع أسعارًا غير موجودة في المصادر، واذكر روابط المصادر.' },
        { role: 'user', content: `طلب المقارنة: ${prompt}\n\nنتائج بحث حية:\n${srcText}` },
      ], null);
      const cmp = cleanReply(String(out.content || out.reply || ''));
      const arRatio = (cmp.match(/[\u0600-\u06FF]/g) || []).length / Math.max(1, cmp.length);
      if (!cmp || arRatio < 0.25) throw new Error('reasoning leak');
      return { reply: cmp, model: out.model || 'compare', cost: user.byok_enc ? 0 : 1 };
    } catch {
      return { reply: results.length ? `دي نتائج البحث الحية:\n\n${srcText}` : 'تعذرت المقارنة الآن، حاول مرة أخرى.', model: 'compare', cost: 0 };
    }
  }

  // Augment prompt with search results / fetched page text when asked.
  let augmented = prompt;
  const urlMatch = prompt.match(/https?:\/\/[^\s)]+/);
  const wantsRead = /(اقرأ|افتح|لخص|لخّص|read|open|summarize|fetch)/i.test(prompt);
  const wantsSearch = /(ابحث|بحث عن|search)/i.test(prompt);
  if (urlMatch && wantsRead) {
    try {
      augmented = `${prompt}\n\n--- نص الصفحة (${urlMatch[0]}) ---\n${await fetchPageText(env, urlMatch[0])}`;
    } catch { augmented = `${prompt}\n\n(ملحوظة: تعذر جلب الرابط، أجب بما تعرفه واذكر ذلك)`; }
  } else if (wantsSearch) {
    const q = prompt.replace(/(ابحث عن|ابحث|بحث عن|search for|search)/gi, '').trim() || prompt;
    try {
      const results = await webSearch(env, q);
      if (results.length) {
        augmented = `${prompt}\n\n--- نتائج بحث ويب ---\n` +
          results.map((r, i) => `${i + 1}. ${r.title}\n${r.snippet}\n${r.url}`).join('\n\n') +
          '\n\nلخص النتائج وأجب، واذكر المصادر بروابطها.';
      }
    } catch { /* fall through to plain chat */ }
  }

  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    ...history.slice(-10).map((h) => ({ role: h.role, content: h.content })),
    { role: 'user', content: augmented },
  ];
  let out = user.byok_enc && !imageBase64
    ? await callByok(env, user, messages)
    : await callModelRouted(env, slowMode && kind === 'code' ? 'general' : kind, messages, imageBase64);
  // Leak guard: never show English planning/reasoning for an Arabic prompt.
  const arPrompt = /[\u0600-\u06FF]/.test(prompt);
  const arReply = ((String(out.reply).match(/[\u0600-\u06FF]/g) || []).length) / Math.max(1, String(out.reply).length);
  if (arPrompt && (arReply < 0.15 || /^\s*(we need|i need|let me|i should|the user)/i.test(String(out.reply)))) {
    const retry = await callModelRouted(env, 'general', [
      { role: 'system', content: 'أجب بالعربية السودانية الخفيفة فقط، الجواب النهائي مباشرة بدون شرح خطوات وبدون أي إنجليزي.' },
      { role: 'user', content: prompt },
    ], null).catch(() => null);
    if (retry && /[\u0600-\u06FF]/.test(retry.reply)) out = { ...retry, reply: cleanReply(retry.reply) };
    else out = { ...out, reply: 'تمام يا زول، قول لي طلبك بصيغة مباشرة وأنا أنفذ ليك طوالي: صورة، بحث، طقس، تذكير، ربط حساب، أو مهمة متكررة.' };
  }
  return { ...out, reply: cleanReply(out.reply), cost };
}

async function runAgent(env, user, prompt, opts = {}) {
  const out = await runAgentInner(env, user, prompt, opts);
  if (out && typeof out.reply === 'string' && out.model !== 'files') {
    out.reply = cleanReply(out.reply);
    if (!out.reply) out.reply = 'تمام يا زول، قول لي طلبك وأنا أنفذ ليك طوالي.';
  }
  return out;
}

// ---------- cron (5 fields, Africa/Khartoum) ----------
function parseCronField(field, min, max) {
  const values = new Set();
  for (const part of field.split(',')) {
    const [range, stepRaw] = part.split('/');
    const step = stepRaw ? Number(stepRaw) : 1;
    if (!Number.isInteger(step) || step < 1) return null;
    let lo = min; let hi = max;
    if (range !== '*') {
      const rm = range.match(/^(\d+)(?:-(\d+))?$/);
      if (!rm) return null;
      lo = Number(rm[1]); hi = rm[2] ? Number(rm[2]) : lo;
    }
    if (lo < min || hi > max || lo > hi) return null;
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  return values;
}
function parseCron(expr) {
  const f = String(expr || '').trim().split(/\s+/);
  if (f.length !== 5) return null;
  const minute = parseCronField(f[0], 0, 59);
  const hour = parseCronField(f[1], 0, 23);
  const dom = parseCronField(f[2], 1, 31);
  const month = parseCronField(f[3], 1, 12);
  const dowRaw = parseCronField(f[4], 0, 7);
  if (!minute || !hour || !dom || !month || !dowRaw) return null;
  const dow = new Set([...dowRaw].map((d) => d % 7));
  return { minute, hour, dom, month, dow, domRestricted: f[2] !== '*', dowRestricted: f[4] !== '*' };
}
function cronDue(parsed, date = new Date()) {
  const p = khartoumParts(date);
  if (!parsed.minute.has(p.minute) || !parsed.hour.has(p.hour) || !parsed.month.has(p.month)) return false;
  const domOk = parsed.dom.has(p.dom); const dowOk = parsed.dow.has(p.dow);
  if (parsed.domRestricted && parsed.dowRestricted) return domOk || dowOk;
  return domOk && dowOk;
}
function nextRunIso(expr, from = new Date()) {
  const parsed = parseCron(expr);
  if (!parsed) return null;
  const start = Math.floor(from.getTime() / 60000) * 60000 + 60000;
  for (let i = 0; i < 60 * 24 * 40; i++) {
    const cand = new Date(start + i * 60000);
    if (cronDue(parsed, cand)) return cand.toISOString();
  }
  return null;
}

// ---------- Arabic recurring-task phrases (minimal port of Node core) ----------
const WEEKDAYS = {
  'الأحد': 0, 'الاحد': 0, 'الاثنين': 1, 'الإثنين': 1, 'الثلاثاء': 2, 'الأربعاء': 3, 'الاربعاء': 3,
  'الخميس': 4, 'الجمعة': 5, 'السبت': 6, 'أحد': 0, 'احد': 0, 'اثنين': 1, 'ثلاثاء': 2,
  'أربعاء': 3, 'اربعاء': 3, 'خميس': 4, 'جمعة': 5, 'سبت': 6,
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
};
const WEEKDAY_AR = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
function parseTimeAr(text) {
  const m = text.match(/(\d{1,2})(?::(\d{2}))?\s*(صباحًا|صباحا|صباح|مساءً|مساء|ظهرًا|ظهرا|am|pm)?/i);
  if (!m) return null;
  let hour = Number(m[1]); const minute = Number(m[2] || 0);
  const suffix = (m[3] || '').toLowerCase();
  if (/مساء|pm/.test(suffix) && hour < 12) hour += 12;
  if (/صباح|am/.test(suffix) && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return null;
  return { hour, minute, raw: m[0] };
}
const hhmm = (t) => `${String(t.hour).padStart(2, '0')}:${String(t.minute).padStart(2, '0')}`;
// Returns {cron, prompt, description} or null.
function parsePhrase(text) {
  const t = String(text || '').trim();
  let cron = null; let description = ''; let rest = t;
  const strip = (re) => { rest = rest.replace(re, ' ').replace(/\s+/g, ' ').trim(); };
  const stripTime = (time) => { if (time && time.raw) strip(new RegExp(time.raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))); };
  let m;
  if ((m = t.match(/كل\s+(\d+)\s*(دقيقة|دقائق|دقيقه)/))) {
    const n = Number(m[1]); if (n < 1 || n > 59) return null;
    cron = `*/${n} * * * *`; description = `كل ${n} دقيقة`; strip(m[0]);
  } else if ((m = t.match(/كل\s+(\d+)\s*(ساعة|ساعات)/))) {
    const n = Number(m[1]); if (n < 1 || n > 23) return null;
    cron = `0 */${n} * * *`; description = `كل ${n} ساعة`; strip(m[0]);
  } else if (/كل\s+ساعة|every\s+hour/i.test(t)) {
    cron = '0 * * * *'; description = 'كل ساعة'; strip(/كل\s+ساعة|every\s+hour/i);
  } else if ((m = t.match(new RegExp(`كل\\s+(${Object.keys(WEEKDAYS).join('|')})`, 'i')))) {
    const dow = WEEKDAYS[m[1].toLowerCase()] ?? WEEKDAYS[m[1]];
    strip(m[0]);
    const time = parseTimeAr(rest) || { hour: 8, minute: 0 }; stripTime(time);
    cron = `${time.minute} ${time.hour} * * ${dow}`;
    description = `كل ${WEEKDAY_AR[dow]} الساعة ${hhmm(time)}`;
  } else if (/كل\s+يوم|يومياً|يوميًا|يوميا|every\s+day|daily/i.test(t)) {
    strip(/كل\s+يوم|يومياً|يوميًا|يوميا|every\s+day|daily/i);
    const time = parseTimeAr(rest) || { hour: 8, minute: 0 }; stripTime(time);
    cron = `${time.minute} ${time.hour} * * *`;
    description = `كل يوم الساعة ${hhmm(time)}`;
  } else if (/كل\s+شهر|شهرياً|شهريًا|شهريا|monthly/i.test(t)) {
    strip(/كل\s+شهر|شهرياً|شهريًا|شهريا|monthly/i);
    const time = parseTimeAr(rest) || { hour: 8, minute: 0 }; stripTime(time);
    cron = `${time.minute} ${time.hour} 1 * *`;
    description = `أول كل شهر الساعة ${hhmm(time)}`;
  } else if (/كل\s+أسبوع|كل\s+اسبوع|أسبوعياً|اسبوعيا|weekly/i.test(t)) {
    strip(/كل\s+أسبوع|كل\s+اسبوع|أسبوعياً|اسبوعيا|weekly/i);
    const time = parseTimeAr(rest) || { hour: 8, minute: 0 }; stripTime(time);
    cron = `${time.minute} ${time.hour} * * 1`;
    description = `كل اثنين الساعة ${hhmm(time)}`;
  } else {
    return null;
  }
  const prompt = rest.trim();
  if (!prompt || !parseCron(cron)) return null;
  return { cron, prompt, description };
}

// ---------- files (cloud computer = D1 files, no shell for public users) ----------
function validPath(path) {
  const p = String(path || '').trim();
  if (!p || p.length > 200 || p.startsWith('/') || p.includes('..') || p.includes('\\') || /[\0-\x1f]/.test(p)) return null;
  return p;
}
async function saveFile(env, user, path, content) {
  const p = validPath(path);
  if (!p) return { error: 'مسار الملف غير صالح' };
  const size = enc.encode(String(content)).length;
  if (size > MAX_FILE_BYTES) return { error: 'الملف أكبر من الحد الأقصى (256KB)' };
  const existing = await env.DB.prepare('SELECT path FROM files WHERE user_id=? AND path=?').bind(user.id, p).first();
  if (!existing) {
    const cnt = await env.DB.prepare('SELECT COUNT(*) AS c FROM files WHERE user_id=?').bind(user.id).first();
    if (cnt.c >= MAX_FILES_PER_USER) return { error: `وصلت حد الملفات (${MAX_FILES_PER_USER} ملف)` };
  }
  await env.DB.prepare(
    `INSERT INTO files (user_id,path,content,size,updated_at) VALUES (?,?,?,?,?)
     ON CONFLICT(user_id,path) DO UPDATE SET content=excluded.content,size=excluded.size,updated_at=excluded.updated_at`)
    .bind(user.id, p, String(content), size, nowIso()).run();
  return { ok: true, path: p, size };
}

// ---------- task execution (shared by cron + run-now) ----------
async function executeTask(env, task) {
  const claim = await env.DB.prepare('UPDATE tasks SET running=1 WHERE id=? AND running=0').bind(task.id).run();
  if (!claim.meta || claim.meta.changes === 0) return { skipped: true };
  const started = nowIso();
  const runRow = await env.DB.prepare(
    'INSERT INTO task_runs (task_id,user_id,status,started_at) VALUES (?,?,?,?)')
    .bind(task.id, task.user_id, 'running', started).run();
  const runId = runRow.meta.last_row_id;
  try {
    const user = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(task.user_id).first();
    if (!user || user.suspended) throw new Error('الحساب موقوف');
    const kind = classify(task.prompt, false);
    const estimate = user.byok_enc ? 0 : (kind === 'code' ? CODE_COST : 1);
    const used = await usageToday(env, user.id);
    const slowMode = !isAdminRole(user) && used >= (PLAN_LIMITS[user.plan] ?? PLAN_LIMITS.free);
    const out = await runAgent(env, user, task.prompt, { fromTask: true, slowMode });
    if (out.cost > 0) await chargeUsage(env, user, out.cost);
    await env.DB.prepare('UPDATE task_runs SET status=?,result=?,finished_at=? WHERE id=?')
      .bind('ok', out.reply.slice(0, 20000), nowIso(), runId).run();
    return { ok: true, result: out.reply };
  } catch (e) {
    const msg = /[\u0600-\u06FF]/.test(String(e.message)) ? e.message : 'فشل تنفيذ المهمة، حاول لاحقًا';
    await env.DB.prepare('UPDATE task_runs SET status=?,error=?,finished_at=? WHERE id=?')
      .bind('error', msg, nowIso(), runId).run();
    return { ok: false, error: msg };
  } finally {
    // Once-reminders (reminder_create) disable themselves after firing so
    // their yearly cron date never refires next year.
    const once = String(task.description || '').startsWith('تذكير لمرة واحدة');
    await env.DB.prepare('UPDATE tasks SET running=0,last_run_at=?,next_run_at=?,enabled=? WHERE id=?')
      .bind(started, nextRunIso(task.cron), once ? 0 : task.enabled, task.id).run();
  }
}

// ---------- auth endpoints ----------
const DISPOSABLE_DOMAINS = new Set([
  'mailinator.com', 'tempmail.com', 'temp-mail.org', 'guerrillamail.com', '10minutemail.com',
  'yopmail.com', 'throwaway.email', 'sharklasers.com', 'getnada.com', 'dispostable.com',
  'fakeinbox.com', 'trashmail.com', 'maildrop.cc', 'mintemail.com', 'tempinbox.com',
]);

export function normalizePhone(raw) {
  let d = String(raw || '').replace(/[^\d+]/g, '');
  if (d.startsWith('00')) d = '+' + d.slice(2);
  if (!d.startsWith('+')) {
    if (d.startsWith('0')) d = '+249' + d.slice(1);
    else if (d.startsWith('249')) d = '+' + d;
    else if (d.length === 9) d = '+249' + d;
    else d = '+' + d;
  }
  return /^\+[1-9]\d{7,14}$/.test(d) ? d : null;
}
const TELEGRAM_BOT = 'TAKERHOSTSupportbot';
const INVITE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newInviteCode() {
  const bytes = randBytes(8);
  let c = '';
  for (const b of bytes) c += INVITE_ALPHABET[b % INVITE_ALPHABET.length];
  return 'TAKER-' + c.slice(0, 4) + '-' + c.slice(4);
}
const normalizeInvite = (raw) => String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
async function findValidInvite(env, rawCode) {
  const code = normalizeInvite(rawCode);
  if (!code) return { error: 'التسجيل بالدعوة فقط — اكتب كود الدعوة، أو اطلب دعوة من بوت تيليغرام' };
  const inv = await env.DB.prepare('SELECT * FROM invites WHERE code=?').bind(code).first();
  if (!inv || inv.revoked) return { error: 'كود الدعوة غير صالح أو ملغي' };
  if (inv.expires_at && inv.expires_at <= nowIso()) return { error: 'كود الدعوة منتهي الصلاحية' };
  if (inv.used_count >= inv.max_uses) return { error: 'كود الدعوة استُخدم بالكامل' };
  return { invite: inv };
}
const inviteView = (inv, uses) => ({
  id: inv.id, code: inv.code, max_uses: inv.max_uses, used_count: inv.used_count,
  remaining: Math.max(0, inv.max_uses - inv.used_count), expires_at: inv.expires_at,
  revoked: !!inv.revoked, created_by: inv.created_by, created_at: inv.created_at,
  link: 'https://agent.takerhost.eu.cc/#/register?invite=' + encodeURIComponent(inv.code),
  uses: uses || [],
});
async function handlePhoneRegister(env, request) {
  if (!(await rateLimit(env, `phonereg:${clientIp(request)}`, 5, 3600))) return err('محاولات كتيرة، حاول بعد ساعة', 429);
  const { body, error } = await readBody(request);
  if (error) return error;
  if (body.website || body.company || body.nickname) return err('تعذر إنشاء الحساب');
  const phone = normalizePhone(body.phone);
  const name = String(body.name || '').trim().slice(0, 60);
  const password = String(body.password || '');
  if (!body.terms) return err('لازم توافق على شروط الاستخدام');
  const invCheck = await findValidInvite(env, body.invite_code);
  if (invCheck.error) return err(invCheck.error, 403);
  if (!phone) return err('اكتب رقم تلفون صحيح بصيغة دولية، مثال +2499xxxxxxxx');
  if (!name) return err('اكتب اسمك');
  if (password.length < 8) return err('كلمة المرور لازم 8 حروف على الأقل');
  if (!(await rateLimit(env, `phonereg-num:${phone}`, 3, 3600))) return err('طلبات تحقق كتيرة لهذا الرقم، حاول بعد ساعة', 429);
  const exists = await env.DB.prepare('SELECT id FROM users WHERE phone=?').bind(phone).first();
  if (exists) return err('الرقم ده مسجل قبل كده، سجل دخول برقمك', 409);
  const code = String(Math.floor(100000 + crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
  const token = b64url(randBytes(24));
  const id = b64url(randBytes(12));
  const expires = new Date(Date.now() + 10 * 60000).toISOString();
  await env.DB.prepare('DELETE FROM phone_verifications WHERE phone=? AND consumed_at IS NULL').bind(phone).run();
  await env.DB.prepare(`INSERT INTO phone_verifications
    (id,phone,display_name,password_hash,code_hash,token_hash,attempts,expires_at,created_at,invite_code)
    VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .bind(id, phone, name, await hashPassword(password), await sha256Hex(code), await sha256Hex(token), 0, expires, nowIso(), invCheck.invite.code).run();
  return json({ ok: true, pending: true, phone, code, expires_at: expires,
    telegram_url: `https://t.me/${TELEGRAM_BOT}?start=verify_${code}`,
    poll_token: token,
    instructions_ar: 'افتح رابط تيليغرام، اضغط Start، وبعدها شارك رقمك بزر مشاركة الرقم. لازم رقم تيليغرام يكون نفس رقم التسجيل.' }, 201);
}
async function handlePhoneStatus(env, request) {
  const { body, error } = await readBody(request);
  if (error) return error;
  const token = String(body.poll_token || '');
  if (!token) return err('رمز المتابعة ناقص');
  const row = await env.DB.prepare('SELECT * FROM phone_verifications WHERE token_hash=?')
    .bind(await sha256Hex(token)).first();
  if (!row) return err('طلب التحقق غير موجود', 404);
  if (!row.consumed_at) {
    if (row.expires_at <= nowIso()) return json({ ok: true, status: 'expired' });
    return json({ ok: true, status: 'pending' });
  }
  if (!row.user_id) return json({ ok: true, status: 'pending' });
  const user = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(row.user_id).first();
  if (!user) return err('الحساب غير موجود', 404);
  if (user.suspended) return err('الحساب موقوف، تواصل مع الدعم', 403);
  const cookie = await createSession(env, user.id);
  return json({ ok: true, status: 'verified', user: publicUser(user), usage: usageView(user, await usageToday(env, user.id)) }, 200, { 'set-cookie': cookie });
}
async function handleTelegramConfirm(env, request) {
  if (!(await rateLimit(env, `tgconfirm:${clientIp(request)}`, 30, 3600))) return err('محاولات كتيرة', 429);
  const { body, error } = await readBody(request);
  if (error) return error;
  const code = String(body.code || '').trim();
  const phone = normalizePhone(body.phone);
  if (!/^\d{6}$/.test(code) || !phone) return err('بيانات التحقق غير صحيحة');
  const row = await env.DB.prepare(
    'SELECT * FROM phone_verifications WHERE phone=? AND consumed_at IS NULL ORDER BY created_at DESC')
    .bind(phone).first();
  if (!row) return err('ما في طلب تحقق لهذا الرقم، سجل من الموقع أول', 404);
  if (row.expires_at <= nowIso()) return err('انتهت صلاحية الرمز، اطلب رمز جديد من الموقع', 410);
  if (row.attempts >= 5) return err('محاولات كتيرة، اطلب رمز جديد من الموقع', 429);
  if (!timingSafeEqual(await sha256Hex(code), row.code_hash)) {
    await env.DB.prepare('UPDATE phone_verifications SET attempts=attempts+1 WHERE id=?').bind(row.id).run();
    return err('الرمز غير صحيح', 401);
  }
  const exists = await env.DB.prepare('SELECT id FROM users WHERE phone=?').bind(phone).first();
  if (exists) return err('الرقم مسجل قبل كده', 409);
  let username = 'u' + phone.replace(/\D/g, '');
  const clash = await env.DB.prepare('SELECT id FROM users WHERE username=?').bind(username).first();
  if (clash) username += b64url(randBytes(3)).replace(/[^A-Za-z0-9]/g, '').slice(0, 4);
  const email = `phone${phone.replace(/\D/g, '')}@phone.taker-agent.local`;
  const ins = await env.DB.prepare(
    `INSERT INTO users (username,email,password_hash,role,plan,created_at,phone,phone_verified,display_name)
     VALUES (?,?,?,?,?,?,?,?,?)`)
    .bind(username, email, row.password_hash, 'user', 'free', nowIso(), phone, 1, row.display_name).run();
  await env.DB.prepare('UPDATE phone_verifications SET consumed_at=?,user_id=?,telegram_id=? WHERE id=?')
    .bind(nowIso(), ins.meta.last_row_id, String(body.telegram_id || ''), row.id).run();
  if (body.telegram_id) {
    try { await env.DB.prepare('UPDATE users SET telegram_id=? WHERE id=?').bind(String(body.telegram_id), ins.meta.last_row_id).run(); } catch {}
  }
  if (row.invite_code) {
    const inv = await env.DB.prepare('SELECT * FROM invites WHERE code=?').bind(row.invite_code).first();
    if (inv) {
      await env.DB.batch([
        env.DB.prepare('UPDATE invites SET used_count=used_count+1 WHERE id=?').bind(inv.id),
        env.DB.prepare('INSERT INTO invite_uses (invite_id,user_id,phone,used_at) VALUES (?,?,?,?)')
          .bind(inv.id, ins.meta.last_row_id, phone, nowIso()),
      ]);
    }
  }
  return json({ ok: true, verified: true });
}

// WhatsApp public-agent account lookup: the local bridge asks whether a
// sender number is registered by phone. Authenticated by a shared secret
// whose SHA-256 hash lives in internal_config (value never stored plain).
async function handleWaLookup(env, request) {
  if (!(await rateLimit(env, `walookup:${clientIp(request)}`, 600, 3600))) return err('محاولات كتيرة', 429);
  const provided = request.headers.get('x-agent-internal') || '';
  const row = await env.DB.prepare("SELECT value_enc FROM internal_config WHERE key='wa_lookup_secret_hash'").first();
  if (!row || !provided || !timingSafeEqual(await sha256Hex(provided), row.value_enc)) return err('غير مصرح', 401);
  const { body, error } = await readBody(request);
  if (error) return error;
  const phone = normalizePhone(body.phone);
  if (!phone) return json({ registered: false });
  const user = await env.DB.prepare(
    'SELECT id,username,plan,suspended FROM users WHERE phone=? AND phone_verified=1').bind(phone).first();
  if (!user || user.suspended) return json({ registered: false });
  return json({ registered: true, plan: user.plan || 'free', userId: user.username });
}

// Telegram agent channel: the @TAKERAGTBot loop forwards messages here (same internal secret as wa-lookup). Registered users are
// matched by telegram_id saved at phone verification; guests get 5/day.
async function handleTelegramChat(env, request) {
  if (!(await rateLimit(env, `tgchat:${clientIp(request)}`, 600, 3600))) return err('محاولات كتيرة', 429);
  const provided = request.headers.get('x-agent-internal') || '';
  const row = await env.DB.prepare("SELECT value_enc FROM internal_config WHERE key='wa_lookup_secret_hash'").first();
  if (!row || !provided || !timingSafeEqual(await sha256Hex(provided), row.value_enc)) return err('غير مصرح', 401);
  const { body, error } = await readBody(request);
  if (error) return error;
  const telegramId = String(body.telegram_id || '').trim();
  const telegramUsername = String(body.telegram_username || '').trim().replace(/^@/, '').toLowerCase();
  const prompt = String(body.text || '').trim().slice(0, 4000);
  if (!telegramId || !prompt) return err('بيانات ناقصة');
  let user = await env.DB.prepare(
    'SELECT * FROM users WHERE telegram_id=? AND suspended=0').bind(telegramId).first();
  // Owner recognition: TAKER's own Telegram account is admin/owner,
  // unlimited, never a guest trial. Username comes from Bot API update.
  if (telegramUsername === 'taker1312') {
    const owner = await env.DB.prepare(
      "SELECT * FROM users WHERE suspended=0 AND role IN ('owner','admin') ORDER BY CASE role WHEN 'owner' THEN 0 ELSE 1 END, id LIMIT 1").first();
    if (owner) {
      user = owner;
      try { await env.DB.prepare('UPDATE users SET telegram_id=? WHERE id=?').bind(telegramId, owner.id).run(); } catch {}
    } else if (user) {
      user = { ...user, role: 'owner', plan: 'pro' };
    } else {
      user = { id: 0, username: 'taker-owner', plan: 'pro', role: 'owner', byok_enc: null };
    }
  }
  if (!user) {
    // Guest trial: 5 messages/day per telegram id (Khartoum day in key).
    const guestKey = `tg-guest:${telegramId}:${khartoumDay()}`;
    const grow = await env.DB.prepare('SELECT count FROM rate_limits WHERE key=?').bind(guestKey).first();
    const usedGuest = grow ? grow.count : 0;
    if (usedGuest >= 5) {
      return json({ ok: true, registered: false, reply:
        'خلصت رسايلك التجريبية لليوم 🙏\nسجل برقم تلفونك في TAKER AGT عشان تكمل بحدود أكبر وتربط أدواتك ومهامك:\nhttps://agent.takerhost.eu.cc' });
    }
    await env.DB.prepare('INSERT OR REPLACE INTO rate_limits (key,window_start,count) VALUES (?,?,?)')
      .bind(guestKey, Math.floor(Date.now() / 1000), usedGuest + 1).run();
    const guest = { id: 0, username: 'tg-guest', plan: 'free', role: 'user', byok_enc: null };
    try {
      const out = await runAgent(env, guest, prompt, { origin: 'https://agent.takerhost.eu.cc' });
      const remaining = 5 - usedGuest - 1;
      return json({ ok: true, registered: false, model: out.model, image_url: out.image_url || null, reply:
        out.reply + `\n\n—\n🤖 TAKER AGT · باقي ليك ${remaining} رسالة تجريبية اليوم. التسجيل بالدعوة فقط — اطلب دعوتك: https://t.me/TAKERHOSTSupportbot?start=request_invite` });
    } catch {
      return err('تعذر توليد الرد الآن، حاول مرة أخرى', 502);
    }
  }
  if (!(await rateLimit(env, `tgchat-user:${user.id}`, 30, 60))) return err('رسائل كتيرة بسرعة، استنى دقيقة', 429);
  const kind = classify(prompt, false);
  const estimate = user.byok_enc ? 0 : (kind === 'code' ? CODE_COST : 1);
  const usedBefore = await usageToday(env, user.id);
  const slowMode = !isAdminRole(user) && usedBefore >= (PLAN_LIMITS[user.plan] ?? PLAN_LIMITS.free);
  const hist = await env.DB.prepare(
    'SELECT role,content FROM conversations WHERE user_id=? ORDER BY id DESC LIMIT 10').bind(user.id).all();
  let out;
  try {
    out = await runAgent(env, user, prompt, { history: hist.results.reverse(), origin: 'https://agent.takerhost.eu.cc', slowMode });
  } catch {
    return err('تعذر توليد الرد الآن، حاول مرة أخرى', 502);
  }
  if (out.cost > 0 && !isAdminRole(user)) {
    await env.DB.prepare(
      `INSERT INTO usage (user_id,day,cost) VALUES (?,?,?)
       ON CONFLICT(user_id,day) DO UPDATE SET cost=cost+excluded.cost`)
      .bind(user.id, khartoumWeekKey(), out.cost).run();
  }
  await env.DB.batch([
    env.DB.prepare('INSERT INTO conversations (user_id,role,content,model,created_at) VALUES (?,?,?,?,?)')
      .bind(user.id, 'user', prompt, null, nowIso()),
    env.DB.prepare('INSERT INTO conversations (user_id,role,content,model,created_at) VALUES (?,?,?,?,?)')
      .bind(user.id, 'assistant', out.reply.slice(0, 20000), out.model, nowIso()),
  ]);
  return json({ ok: true, registered: true, model: out.model, image_url: out.image_url || null, cards: out.cards || [], reply: out.reply + usageNotice(usageView(user, usedBefore + (out.cost || 0))) });
}


// ---------- WhatsApp Cloud API (official) ----------
// Callback URL for Meta app dashboard: https://agent.takerhost.eu.cc/webhooks/whatsapp
// GET = Meta verification handshake (hub.mode/hub.verify_token/hub.challenge).
// POST = incoming messages; X-Hub-Signature-256 HMAC verified when
// WHATSAPP_APP_SECRET is set (required in production). Replies go out via
// Graph API /{phone_number_id}/messages. On-demand only: we never initiate,
// guests 5/day, registered by phone = weekly almost-unlimited (Pally-style),
// chat never hard-stops. Dedupe by Meta message id in rate_limits keys.
export function waExtractMessages(payload) {
  const out = [];
  for (const entry of payload?.entry || []) {
    for (const change of entry?.changes || []) {
      const v = change?.value || {};
      for (const m of v.messages || []) {
        const text = m.type === 'text' ? (m.text?.body || '')
          : (m.image?.caption || m.video?.caption || m.document?.caption || '');
        out.push({ id: m.id || '', from: String(m.from || '').replace(/\D/g, ''),
          type: m.type || '', text: String(text || '').trim().slice(0, 4000),
          phoneNumberId: v.metadata?.phone_number_id || '' });
      }
    }
  }
  return out;
}
async function waVerifySignature(env, request, rawBody) {
  if (!env.WHATSAPP_APP_SECRET) return false; // production must set it
  const sig = request.headers.get('x-hub-signature-256') || '';
  if (!sig.startsWith('sha256=')) return false;
  const key = await crypto.subtle.importKey('raw', enc.encode(env.WHATSAPP_APP_SECRET),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(rawBody));
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return timingSafeEqual(hex, sig.slice(7));
}
async function waSendText(env, toDigits, text) {
  const version = env.WHATSAPP_API_VERSION || 'v21.0';
  const res = await fetch(
    `https://graph.facebook.com/${version}/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${env.WHATSAPP_ACCESS_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual',
      to: toDigits, type: 'text', text: { preview_url: true, body: String(text).slice(0, 4096) } }),
  });
  if (!res.ok) throw new Error(`whatsapp send HTTP ${res.status}`);
  return res.json().catch(() => ({}));
}
async function handleWhatsAppWebhook(env, request, url) {
  if (request.method === 'GET') {
    const mode = url.searchParams.get('hub.mode');
    const token = url.searchParams.get('hub.verify_token');
    const challenge = url.searchParams.get('hub.challenge') || '';
    if (!env.WHATSAPP_VERIFY_TOKEN) return err('واتساب API لسه ما اتفعل', 503);
    if (mode === 'subscribe' && token && timingSafeEqual(token, env.WHATSAPP_VERIFY_TOKEN)) {
      return new Response(challenge, { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    return err('تحقق فشل', 403);
  }
  if (request.method !== 'POST') return err('غير موجود', 404);
  if (!env.WHATSAPP_ACCESS_TOKEN || !env.WHATSAPP_PHONE_NUMBER_ID || !env.WHATSAPP_APP_SECRET) {
    return err('واتساب API لسه ما اتفعل', 503);
  }
  const raw = await request.text();
  if (enc.encode(raw).length > MAX_BODY_BYTES) return err('حجم الطلب كبير جدًا', 413);
  if (!(await waVerifySignature(env, request, raw))) return err('توقيع غير صالح', 401);
  let payload; try { payload = JSON.parse(raw); } catch { return err('بيانات غير صالحة'); }
  if (payload?.object !== 'whatsapp_business_account') return err('بيانات غير صالحة', 400);
  if (!(await rateLimit(env, 'wa-webhook-global', 600, 60))) return err('طلبات كتيرة', 429);
  // Ack fast semantics: process inline (Workers), ignore statuses/non-text.
  for (const m of waExtractMessages(payload)) {
    if (!m.from || !m.text) continue;
    if (m.phoneNumberId && String(m.phoneNumberId) !== String(env.WHATSAPP_PHONE_NUMBER_ID)) continue;
    if (m.id) {
      const seenKey = `wa-msg:${m.id}`;
      const seen = await env.DB.prepare('SELECT count FROM rate_limits WHERE key=?').bind(seenKey).first();
      if (seen) continue;
      await env.DB.prepare('INSERT OR REPLACE INTO rate_limits (key,window_start,count) VALUES (?,?,1)')
        .bind(seenKey, Math.floor(Date.now() / 1000)).run();
    }
    if (!(await rateLimit(env, `wa-user:${m.from}`, 20, 60))) continue;
    // Audit without message content or full number (last 2 digits only).
    try { await env.DB.prepare('INSERT INTO audit_log (user_id,event,detail,created_at) VALUES (NULL,?,?,?)')
      .bind('whatsapp_cloud_message', JSON.stringify({ from_tail: m.from.slice(-2), type: m.type }), nowIso()).run(); } catch {}
    const phone = normalizePhone('+' + m.from);
    const user = phone ? await env.DB.prepare(
      'SELECT * FROM users WHERE phone=? AND phone_verified=1 AND suspended=0').bind(phone).first() : null;
    try {
      if (!user) {
        const guestKey = `wa-guest:${m.from}:${khartoumDay()}`;
        const grow = await env.DB.prepare('SELECT count FROM rate_limits WHERE key=?').bind(guestKey).first();
        const usedGuest = grow ? grow.count : 0;
        if (usedGuest >= 5) {
          await waSendText(env, m.from,
            'خلصت رسايلك التجريبية لليوم 🙏\nالتسجيل بالدعوة فقط — اطلب دعوتك: https://t.me/TAKERHOSTSupportbot?start=request_invite');
          continue;
        }
        await env.DB.prepare('INSERT OR REPLACE INTO rate_limits (key,window_start,count) VALUES (?,?,?)')
          .bind(guestKey, Math.floor(Date.now() / 1000), usedGuest + 1).run();
        const guest = { id: 0, username: 'wa-guest', plan: 'free', role: 'user', byok_enc: null };
        const out = await runAgent(env, guest, m.text, { origin: 'https://agent.takerhost.eu.cc' });
        await waSendText(env, m.from, out.reply +
          `\n\n—\n🤖 TAKER AGT · باقي ليك ${5 - usedGuest - 1} رسالة تجريبية اليوم. التسجيل بالدعوة فقط — اطلب دعوتك: https://t.me/TAKERHOSTSupportbot?start=request_invite`);
      } else {
        const usedBefore = await usageToday(env, user.id);
        const slowMode = !isAdminRole(user) && usedBefore >= (PLAN_LIMITS[user.plan] ?? PLAN_LIMITS.free);
        const hist = await env.DB.prepare(
          'SELECT role,content FROM conversations WHERE user_id=? ORDER BY id DESC LIMIT 10').bind(user.id).all();
        const out = await runAgent(env, user, m.text,
          { history: hist.results.reverse(), origin: 'https://agent.takerhost.eu.cc', slowMode });
        if (out.cost > 0 && !isAdminRole(user)) {
          await env.DB.prepare(
            `INSERT INTO usage (user_id,day,cost) VALUES (?,?,?)
             ON CONFLICT(user_id,day) DO UPDATE SET cost=cost+excluded.cost`)
            .bind(user.id, khartoumWeekKey(), out.cost).run();
        }
        await env.DB.batch([
          env.DB.prepare('INSERT INTO conversations (user_id,role,content,model,created_at) VALUES (?,?,?,?,?)')
            .bind(user.id, 'user', m.text, null, nowIso()),
          env.DB.prepare('INSERT INTO conversations (user_id,role,content,model,created_at) VALUES (?,?,?,?,?)')
            .bind(user.id, 'assistant', out.reply.slice(0, 20000), out.model, nowIso()),
        ]);
        await waSendText(env, m.from, out.reply + usageNotice(usageView(user, usedBefore + (out.cost || 0))));
      }
    } catch {
      try { await waSendText(env, m.from, 'حصلت مشكلة مؤقتة، حاول تاني بعد شوية 🙏'); } catch {}
    }
  }
  return json({ ok: true });
}

async function handleMyInvites(env, request, user) {
  // Each registered user gets 3 single-use invites (30 days), created lazily.
  let rows = await env.DB.prepare(
    'SELECT * FROM invites WHERE created_by=? ORDER BY created_at ASC').bind(user.id).all();
  if (rows.results.length < 3) {
    const expires = new Date(Date.now() + 30 * 86400000).toISOString();
    for (let i = rows.results.length; i < 3; i++) {
      await env.DB.prepare(
        'INSERT INTO invites (id,code,created_by,max_uses,used_count,expires_at,revoked,created_at) VALUES (?,?,?,1,0,?,0,?)')
        .bind(randId(), newInviteCode(), user.id, expires, nowIso()).run();
    }
    rows = await env.DB.prepare(
      'SELECT * FROM invites WHERE created_by=? ORDER BY created_at ASC').bind(user.id).all();
  }
  const out = [];
  for (const inv of rows.results.slice(0, 3)) {
    const uses = await env.DB.prepare(
      'SELECT phone, used_at FROM invite_uses WHERE invite_id=?').bind(inv.id).all();
    out.push(inviteView(inv, uses.results));
  }
  return json({ invites: out });
}

async function handleApiKeys(env, request, user, rest) {
  if (rest.length === 0 && request.method === 'GET') {
    const rows = await env.DB.prepare('SELECT id,name,masked,created_at,last_used_at FROM api_keys WHERE user_id=? ORDER BY created_at DESC').bind(user.id).all();
    return json({ keys: rows.results });
  }
  if (rest.length === 0 && request.method === 'POST') {
    const { body } = await readBody(request);
    const key = 'tak_' + b64url(randBytes(32));
    const id = randId();
    await env.DB.prepare('INSERT INTO api_keys (id,user_id,name,key_hash,masked,created_at) VALUES (?,?,?,?,?,?)')
      .bind(id, user.id, String(body.name || 'API key').slice(0, 60), await sha256Hex(key), maskKey(key), nowIso()).run();
    return json({ ok: true, id, api_key: key, masked: maskKey(key) }, 201);
  }
  if (rest.length === 1 && request.method === 'DELETE') {
    await env.DB.prepare('DELETE FROM api_keys WHERE id=? AND user_id=?').bind(rest[0], user.id).run();
    return json({ ok: true });
  }
  return err('غير موجود', 404);
}
async function handleV1Chat(env, request) {
  const auth = request.headers.get('authorization') || '';
  const key = auth.replace(/^Bearer\s+/i, '');
  if (!key) return err('مفتاح API مطلوب', 401);
  const row = await env.DB.prepare(
    'SELECT u.* FROM api_keys k JOIN users u ON u.id=k.user_id WHERE k.key_hash=?').bind(await sha256Hex(key)).first();
  if (!row || row.suspended) return err('مفتاح API غير صالح', 401);
  const { body, error } = await readBody(request);
  if (error) return error;
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  const prompt = msgs.filter((m) => m && m.role === 'user').map((m) => String(m.content || '')).join('\n').trim();
  if (!prompt) return err('messages مطلوبة');
  const out = await runAgent(env, row, prompt, { origin: new URL(request.url).origin });
  if (out.cost > 0 && !isAdminRole(row)) {
    await env.DB.prepare(`INSERT INTO usage (user_id,day,cost) VALUES (?,?,?)
      ON CONFLICT(user_id,day) DO UPDATE SET cost=cost+excluded.cost`).bind(row.id, khartoumWeekKey(), out.cost).run();
  }
  await env.DB.prepare('UPDATE api_keys SET last_used_at=? WHERE key_hash=?').bind(nowIso(), await sha256Hex(key)).run();
  return json({ id: 'chatcmpl-' + randId(), object: 'chat.completion', model: out.model,
    choices: [{ index: 0, message: { role: 'assistant', content: out.reply }, finish_reason: 'stop' }] });
}
async function handleRegister(env, request) {
  if (!(await rateLimit(env, `reg:${clientIp(request)}`, 5, 3600))) return err('محاولات كثيرة، حاول بعد ساعة', 429);
  const { body, error } = await readBody(request);
  if (error) return error;
  // Honeypot: hidden field humans never fill.
  if (body.website || body.company || body.nickname) return err('تعذر إنشاء الحساب');
  const username = String(body.username || '').trim();
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (!body.terms) return err('لازم توافق على شروط الاستخدام');
  const invCheck2 = await findValidInvite(env, body.invite_code);
  if (invCheck2.error) return err(invCheck2.error, 403);
  if (!/^[A-Za-z0-9_.-]{3,32}$/.test(username)) return err('اسم المستخدم: 3-32 حرف إنجليزي أو رقم أو _ . -');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return err('الإيميل غير صالح');
  if (DISPOSABLE_DOMAINS.has(email.split('@')[1])) return err('الإيميلات المؤقتة غير مسموحة');
  if (password.length < 8) return err('كلمة المرور لازم 8 حروف على الأقل');
  const exists = await env.DB.prepare('SELECT id FROM users WHERE username=? OR email=?').bind(username, email).first();
  if (exists) return err('اسم المستخدم أو الإيميل مستخدم قبل كده', 409);
  const ins = await env.DB.prepare(
    'INSERT INTO users (username,email,password_hash,role,plan,created_at) VALUES (?,?,?,?,?,?)')
    .bind(username, email, await hashPassword(password), 'user', 'free', nowIso()).run();
  const user = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(ins.meta.last_row_id).first();
  const cookie = await createSession(env, user.id);
  return json({ user: publicUser(user), usage: usageView(user, 0) }, 201, { 'set-cookie': cookie });
}
async function handleLogin(env, request) {
  const { body, error } = await readBody(request);
  if (error) return error;
  const idf = String(body.username || body.email || body.identifier || '').trim();
  if (!(await rateLimit(env, `login:${clientIp(request)}:${idf.toLowerCase()}`, 10, 900))) {
    return err('محاولات دخول كثيرة، حاول بعد 15 دقيقة', 429);
  }
  const phoneId = normalizePhone(idf);
  const user = await env.DB.prepare('SELECT * FROM users WHERE username=? OR email=? OR phone=?')
    .bind(idf, idf.toLowerCase(), phoneId || idf).first();
  if (!user || !(await verifyPassword(String(body.password || ''), user.password_hash))) {
    return err('بيانات الدخول غير صحيحة', 401);
  }
  if (user.suspended) return err('الحساب موقوف، تواصل مع الدعم', 403);
  const cookie = await createSession(env, user.id);
  return json({ user: publicUser(user), usage: usageView(user, await usageToday(env, user.id)) }, 200, { 'set-cookie': cookie });
}
async function handleLogout(env, request) {
  const token = cookieToken(request);
  if (token) await env.DB.prepare('DELETE FROM sessions WHERE token_hash=?').bind(await sha256Hex(token)).run();
  return json({ ok: true }, 200, { 'set-cookie': 'session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0' });
}
async function requireUser(env, request) {
  const user = await getUser(env, request);
  if (!user) return { error: err('لازم تسجل دخول أول', 401) };
  if (user.suspended) return { error: err('الحساب موقوف، تواصل مع الدعم', 403) };
  return { user };
}

// ---------- chat ----------
async function handleChat(env, request, user) {
  if (!(await rateLimit(env, `chat:${user.id}`, 30, 60))) return err('رسائل كتيرة بسرعة، استنى دقيقة', 429);
  const { body, error } = await readBody(request);
  if (error) return error;
  const prompt = String(body.prompt || body.message || '').trim();
  if (!prompt) return err('اكتب رسالتك أول');
  if (prompt.length > 8000) return err('الرسالة طويلة جدًا');
  const imageBase64 = typeof body.image_base64 === 'string' ? body.image_base64 : null;
  if (imageBase64 && imageBase64.length > 400000) return err('الصورة كبيرة جدًا', 413);

  // Pre-check estimated cost; charge actual cost after success.
  const kind = classify(prompt, !!imageBase64);
  const estimate = user.byok_enc ? 0 : (kind === 'code' ? CODE_COST : 1);
  const usedBefore = await usageToday(env, user.id);
  const slowMode = !isAdminRole(user) && usedBefore >= (PLAN_LIMITS[user.plan] ?? PLAN_LIMITS.free);
  const hist = await env.DB.prepare(
    'SELECT role,content FROM conversations WHERE user_id=? ORDER BY id DESC LIMIT 10').bind(user.id).all();
  let out;
  try {
    out = await runAgent(env, user, prompt, { imageBase64, history: hist.results.reverse(), origin: new URL(request.url).origin, slowMode });
  } catch {
    return err('تعذر توليد الرد الآن، حاول مرة أخرى', 502);
  }
  let used = usedBefore;
  if (out.cost > 0 && !isAdminRole(user)) {
    await env.DB.prepare(
      `INSERT INTO usage (user_id,day,cost) VALUES (?,?,?)
       ON CONFLICT(user_id,day) DO UPDATE SET cost=cost+excluded.cost`)
      .bind(user.id, khartoumWeekKey(), out.cost).run();
    used += out.cost;
  }
  await env.DB.batch([
    env.DB.prepare('INSERT INTO conversations (user_id,role,content,model,created_at) VALUES (?,?,?,?,?)')
      .bind(user.id, 'user', prompt, null, nowIso()),
    env.DB.prepare('INSERT INTO conversations (user_id,role,content,model,created_at) VALUES (?,?,?,?,?)')
      .bind(user.id, 'assistant', out.reply.slice(0, 20000), out.model, nowIso()),
  ]);
  return json({ reply: out.reply + usageNotice(usageView(user, used)), cards: out.cards || [], model: out.model, usage: { ...usageView(user, used, out.cost), byok: !!user.byok_enc } });
}

// ---------- tasks ----------
const taskView = (t) => ({
  id: t.id, title: t.title, prompt: t.prompt, cron: t.cron, phrase: t.phrase,
  description: t.description, enabled: !!t.enabled, running: !!t.running,
  last_run_at: t.last_run_at, next_run_at: t.next_run_at, created_at: t.created_at,
});
async function ownTask(env, user, id) {
  return env.DB.prepare('SELECT * FROM tasks WHERE id=? AND user_id=?').bind(id, user.id).first();
}
async function handleTasks(env, request, user, url, parts) {
  const method = request.method;
  if (parts.length === 0) {
    if (method === 'GET') {
      const rows = await env.DB.prepare('SELECT * FROM tasks WHERE user_id=? ORDER BY id DESC').bind(user.id).all();
      return json({ tasks: rows.results.map(taskView) });
    }
    if (method === 'POST') {
      const { body, error } = await readBody(request);
      if (error) return error;
      let cron; let prompt = String(body.prompt || '').trim();
      let description = String(body.description || '');
      const phrase = String(body.phrase || '').trim();
      if (body.cron) {
        cron = String(body.cron).trim();
        if (!parseCron(cron)) return err('صيغة الجدولة (cron) غير صالحة');
      } else {
        const parsed = parsePhrase(phrase || prompt);
        if (!parsed) return err('ما فهمت التوقيت. مثال: كل يوم 8 صباحًا لخص أخبار التقنية');
        cron = parsed.cron; description = description || parsed.description;
        if (!prompt || prompt === phrase) prompt = parsed.prompt;
      }
      if (!prompt) return err('اكتب نص المهمة');
      const cnt = await env.DB.prepare('SELECT COUNT(*) AS c FROM tasks WHERE user_id=?').bind(user.id).first();
      if (cnt.c >= MAX_TASKS_PER_USER) return err(`وصلت حد المهام (${MAX_TASKS_PER_USER})`);
      const ins = await env.DB.prepare(
        `INSERT INTO tasks (user_id,title,prompt,cron,phrase,description,enabled,next_run_at,created_at)
         VALUES (?,?,?,?,?,?,1,?,?)`)
        .bind(user.id, String(body.title || description || prompt).slice(0, 120), prompt, cron,
          phrase || null, description || null, nextRunIso(cron), nowIso()).run();
      const task = await ownTask(env, user, ins.meta.last_row_id);
      return json({ task: taskView(task) }, 201);
    }
  }
  const id = Number(parts[0]);
  if (!Number.isInteger(id)) return err('المهمة غير موجودة', 404);
  const task = await ownTask(env, user, id);
  if (!task) return err('المهمة غير موجودة', 404);
  const action = parts[1];
  if (!action && method === 'DELETE') {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM task_runs WHERE task_id=?').bind(id),
      env.DB.prepare('DELETE FROM tasks WHERE id=?').bind(id),
    ]);
    return json({ ok: true });
  }
  if (action === 'pause' && method === 'POST') {
    await env.DB.prepare('UPDATE tasks SET enabled=0 WHERE id=?').bind(id).run();
    return json({ task: taskView(await ownTask(env, user, id)) });
  }
  if (action === 'resume' && method === 'POST') {
    await env.DB.prepare('UPDATE tasks SET enabled=1,next_run_at=? WHERE id=?').bind(nextRunIso(task.cron), id).run();
    return json({ task: taskView(await ownTask(env, user, id)) });
  }
  if (action === 'run' && method === 'POST') {
    if (task.running) return err('المهمة شغالة الآن', 409);
    const result = await executeTask(env, task);
    if (result.skipped) return err('المهمة شغالة الآن', 409);
    return json({ ok: result.ok, result: result.result || null, error: result.error || null, task: taskView(await ownTask(env, user, id)) });
  }
  if (action === 'runs' && method === 'GET') {
    const rows = await env.DB.prepare('SELECT * FROM task_runs WHERE task_id=? ORDER BY id DESC LIMIT 50').bind(id).all();
    return json({ runs: rows.results });
  }
  return err('غير موجود', 404);
}

// ---------- Arabic task commands inside chat ----------
function fmtKhartoum(iso) {
  if (!iso) return 'غير محدد';
  const d = new Date(Date.parse(iso) + KHARTOUM_OFFSET_MS);
  return `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)} بتوقيت الخرطوم`;
}
async function findTaskByRef(env, user, ref) {
  const rows = await env.DB.prepare('SELECT * FROM tasks WHERE user_id=? ORDER BY id').bind(user.id).all();
  const n = Number(ref);
  if (Number.isInteger(n)) return rows.results.find((t) => t.id === n) || null;
  return rows.results.find((t) => (t.title || '').includes(ref) || t.prompt.includes(ref)) || null;
}
// Returns Arabic reply string, or null if the prompt is not a task command.
async function handleTaskCommand(env, user, prompt) {
  if (/^(وريني مهامي|مهامي|قائمة مهامي|my tasks)\s*$/.test(prompt)) {
    const rows = await env.DB.prepare('SELECT * FROM tasks WHERE user_id=? ORDER BY id').bind(user.id).all();
    if (!rows.results.length) return 'ما عندك مهام متكررة لسه. مثال: «كل يوم 8 صباحًا لخص لي أخبار التقنية»';
    return 'مهامك:\n' + rows.results.map((t) =>
      `${t.id}. ${t.description || t.cron} — ${t.prompt} (${t.enabled ? 'شغالة' : 'موقوفة'}، الجاي: ${fmtKhartoum(t.next_run_at)})`).join('\n');
  }
  let m;
  if ((m = prompt.match(/^(?:أوقف|اوقف|وقف) مهمة\s+(.+)$/))) {
    const t = await findTaskByRef(env, user, m[1].trim());
    if (!t) return 'ما لقيت المهمة دي.';
    await env.DB.prepare('UPDATE tasks SET enabled=0 WHERE id=?').bind(t.id).run();
    return `اتوقفت المهمة ${t.id}: ${t.prompt}`;
  }
  if ((m = prompt.match(/^(?:شغّل|شغل|فعّل|فعل) مهمة\s+(.+)$/))) {
    const t = await findTaskByRef(env, user, m[1].trim());
    if (!t) return 'ما لقيت المهمة دي.';
    await env.DB.prepare('UPDATE tasks SET enabled=1,next_run_at=? WHERE id=?').bind(nextRunIso(t.cron), t.id).run();
    return `اتفعّلت المهمة ${t.id}، التشغيل الجاي: ${fmtKhartoum(nextRunIso(t.cron))}`;
  }
  if ((m = prompt.match(/^احذف مهمة\s+(.+)$/))) {
    const t = await findTaskByRef(env, user, m[1].trim());
    if (!t) return 'ما لقيت المهمة دي.';
    await env.DB.batch([
      env.DB.prepare('DELETE FROM task_runs WHERE task_id=?').bind(t.id),
      env.DB.prepare('DELETE FROM tasks WHERE id=?').bind(t.id),
    ]);
    return `اتحذفت المهمة ${t.id}: ${t.prompt}`;
  }
  if ((m = prompt.match(/^(?:نفذ|نفّذ|شغل الآن|شغّل الآن) مهمة\s+(.+)$/))) {
    const t = await findTaskByRef(env, user, m[1].trim());
    if (!t) return 'ما لقيت المهمة دي.';
    if (t.running) return 'المهمة شغالة الآن.';
    const r = await executeTask(env, t);
    return r.ok ? `نتيجة المهمة ${t.id}:\n${r.result}` : `المهمة فشلت: ${r.error || 'خطأ غير معروف'}`;
  }
  // New recurring task phrase, e.g. «كل يوم 8 صباحًا لخص لي أخبار التقنية».
  if (/^(كل\s|يومياً|يوميًا|يوميا|شهرياً|شهريًا|أسبوعياً|اسبوعيا|every\s|daily|weekly|monthly)/i.test(prompt)) {
    const parsed = parsePhrase(prompt);
    if (parsed) {
      const cnt = await env.DB.prepare('SELECT COUNT(*) AS c FROM tasks WHERE user_id=?').bind(user.id).first();
      if (cnt.c >= MAX_TASKS_PER_USER) return `وصلت حد المهام (${MAX_TASKS_PER_USER}).`;
      const ins = await env.DB.prepare(
        `INSERT INTO tasks (user_id,title,prompt,cron,phrase,description,enabled,next_run_at,created_at)
         VALUES (?,?,?,?,?,?,1,?,?)`)
        .bind(user.id, parsed.description, parsed.prompt, parsed.cron, prompt,
          parsed.description, nextRunIso(parsed.cron), nowIso()).run();
      return `تمام، عملت ليك مهمة متكررة رقم ${ins.meta.last_row_id}: ${parsed.description} — «${parsed.prompt}».\nالتشغيل الجاي: ${fmtKhartoum(nextRunIso(parsed.cron))}. تقدر تقول «وريني مهامي» أو «أوقف مهمة ${ins.meta.last_row_id}» في أي وقت.`;
    }
  }
  return null;
}

// ---------- files endpoints ----------
async function handleFiles(env, request, user, url, sub) {
  const method = request.method;
  if (!sub && method === 'GET') {
    const prefix = url.searchParams.get('path') || '';
    const rows = prefix
      ? await env.DB.prepare('SELECT path,size,updated_at FROM files WHERE user_id=? AND path LIKE ? ORDER BY path')
          .bind(user.id, `${prefix.replace(/[%_]/g, '')}%`).all()
      : await env.DB.prepare('SELECT path,size,updated_at FROM files WHERE user_id=? ORDER BY path').bind(user.id).all();
    return json({ files: rows.results });
  }
  if (sub === 'content') {
    if (method === 'GET') {
      const path = validPath(url.searchParams.get('path'));
      if (!path) return err('مسار الملف غير صالح');
      const row = await env.DB.prepare('SELECT path,content,size,updated_at FROM files WHERE user_id=? AND path=?')
        .bind(user.id, path).first();
      if (!row) return err('الملف غير موجود', 404);
      return json(row);
    }
    if (method === 'PUT') {
      const { body, error } = await readBody(request);
      if (error) return error;
      const saved = await saveFile(env, user, body.path, body.content ?? '');
      if (saved.error) return err(saved.error);
      return json({ ok: true, path: saved.path, size: saved.size });
    }
    if (method === 'DELETE') {
      let path = url.searchParams.get('path');
      if (!path) { const { body } = await readBody(request); path = body?.path; }
      path = validPath(path);
      if (!path) return err('مسار الملف غير صالح');
      const del = await env.DB.prepare('DELETE FROM files WHERE user_id=? AND path=?').bind(user.id, path).run();
      if (!del.meta?.changes) return err('الملف غير موجود', 404);
      return json({ ok: true });
    }
  }
  return err('غير موجود', 404);
}

// ---------- BYOK endpoints ----------
async function handleByok(env, request, user, sub) {
  const method = request.method;
  if (!sub && method === 'PUT') {
    const { body, error } = await readBody(request);
    if (error) return error;
    const key = String(body.api_key || body.apiKey || body.key || '').trim();
    const baseUrl = String(body.base_url || body.baseUrl || '').trim().replace(/\/+$/, '');
    const model = String(body.model || '').trim();
    if (!key) return err('اكتب مفتاحك الخاص');
    if (!validatePublicUrl(baseUrl, { httpsOnly: true })) return err('رابط الخدمة لازم يكون https عام وصحيح');
    if (!model) return err('اكتب اسم النموذج');
    let encBlob;
    try { encBlob = await byokEncrypt(env, { key, base_url: baseUrl }); }
    catch { return err('إعدادات التشفير غير مكتملة عند الإدارة', 500); }
    const masked = key.length > 7 ? `${key.slice(0, 3)}…${key.slice(-4)}` : '•••';
    await env.DB.prepare('UPDATE users SET byok_enc=?,byok_masked=?,byok_model=?,byok_base_url=? WHERE id=?')
      .bind(encBlob, masked, model, baseUrl, user.id).run();
    return json({ ok: true, byok: { configured: true, masked, model, base_url: baseUrl } });
  }
  if (!sub && method === 'DELETE') {
    await env.DB.prepare('UPDATE users SET byok_enc=NULL,byok_masked=NULL,byok_model=NULL,byok_base_url=NULL WHERE id=?')
      .bind(user.id).run();
    return json({ ok: true, byok: { configured: false } });
  }
  if (sub === 'test' && method === 'POST') {
    if (!user.byok_enc) return err('ما عندك مفتاح خاص محفوظ');
    let secret;
    try { secret = await byokDecrypt(env, user.byok_enc); }
    catch { return err('تعذر فك تشفير المفتاح المحفوظ', 500); }
    const base = String(secret.base_url || user.byok_base_url || '').replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
    if (!validatePublicUrl(base, { httpsOnly: true })) return err('رابط الخدمة غير صالح');
    try {
      const res = await fetch(`${base}/models`, {
        headers: { authorization: `Bearer ${secret.key}` }, redirect: 'manual',
      });
      if (res.ok) return json({ ok: true, message: 'المفتاح شغال' });
      if (res.status === 401 || res.status === 403) return err('المفتاح مرفوض من الخدمة', 400);
      return err(`الخدمة ردت بحالة ${res.status}، شيك على الرابط`, 400);
    } catch { return err('تعذر الاتصال بالخدمة، شيك على الرابط', 502); }
  }
  return err('غير موجود', 404);
}

// ---------- account ----------
async function handlePassword(env, request, user) {
  const { body, error } = await readBody(request);
  if (error) return error;
  const current = String(body.current_password || body.currentPassword || '');
  const next = String(body.new_password || body.newPassword || '');
  if (!(await verifyPassword(current, user.password_hash))) return err('كلمة المرور الحالية غير صحيحة', 401);
  if (next.length < 8) return err('كلمة المرور الجديدة لازم 8 حروف على الأقل');
  await env.DB.prepare('UPDATE users SET password_hash=? WHERE id=?').bind(await hashPassword(next), user.id).run();
  const token = cookieToken(request);
  if (token) {
    await env.DB.prepare('DELETE FROM sessions WHERE user_id=? AND token_hash<>?')
      .bind(user.id, await sha256Hex(token)).run();
  }
  return json({ ok: true });
}

// ---------- providers registry / activation (admin) ----------
// Built-in tools that are live in this Worker without any key, alongside the
// registry entries. Labels are honest: "configured" = key present but not
// yet probe-verified; never claim a documented-only service is connected.
const BUILTIN_PROVIDERS = [
  { id: 'duckduckgo-search', name: 'DuckDuckGo Lite Search (built-in)', category: 'agent-tool', status: 'live-no-key', signup: 'https://duckduckgo.com/', free: 'Free, no key (fallback when Tavily/Brave keys absent)', envKey: null, baseUrl: 'https://lite.duckduckgo.com', models: [] },
  { id: 'direct-fetch', name: 'Direct URL Fetch (built-in)', category: 'agent-tool', status: 'live-no-key', signup: '', free: 'Free, no key (Firecrawl used instead when its key is set)', envKey: null, baseUrl: '', models: [] },
];
const allProviders = () => [...PROVIDERS, ...BUILTIN_PROVIDERS,
  ...EXTRA_TOOLS.map((t) => ({
    id: t.id, name: `${t.name_en} (${t.name_ar})`, category: t.category,
    status: t.status, signup: t.signup, free: t.free, envKey: t.envKey,
    baseUrl: null, models: [], kind: 'extra-tool', name_ar: t.name_ar,
    description_ar: t.description_ar,
  }))];
function activationOf(env, p, health) {
  if (p.status === 'documented-only' || p.status === 'external') return 'external';
  if (p.status === 'live-no-key') return 'live';
  if (['cloudflare-workers-ai', 'taker-router-ai', 'pollinations', 'duckduckgo-search', 'direct-fetch'].includes(p.id)) return 'live';
  if (p.envKey && env[p.envKey]) return health?.status === 'ok' ? 'live' : 'configured';
  return 'needs_key';
}
const ACTIVATION_AR = {
  live: 'شغال فعليًا',
  configured: 'المفتاح موجود، لسه ما اتحقق بالفحص',
  needs_key: 'محتاج مفتاح',
  external: 'خارجي/موثّق فقط، غير موصول',
};
function providerView(env, p, health) {
  const activation = activationOf(env, p, health);
  return {
    id: p.id, name: p.name, category: p.category, status: p.status,
    signup: p.signup || null, free: p.free || null, env_key: p.envKey || null,
    key_present: !!(p.envKey && env[p.envKey]),
    base_url: providerBaseUrl(env, p) || null,
    models: p.models || [],
    activation, activation_ar: ACTIVATION_AR[activation],
    kind: p.kind || 'provider', name_ar: p.name_ar || null,
    description_ar: p.description_ar || null,
    health: health ? { status: health.status, detail: health.detail, latency_ms: health.latency_ms, checked_at: health.checked_at } : null,
  };
}
async function handleAdminProviders(env) {
  const rows = await env.DB.prepare('SELECT * FROM provider_health').all();
  const health = Object.fromEntries(rows.results.map((r) => [r.provider_id, r]));
  const providers = allProviders().map((p) => providerView(env, p, health[p.id]));
  const summary = { total: providers.length, live: 0, configured: 0, needs_key: 0, external: 0 };
  for (const p of providers) summary[p.activation]++;
  const extra = providers.filter((p) => p.kind === 'extra-tool');
  const extraSummary = { total: extra.length, live: 0, configured: 0, needs_key: 0, external: 0 };
  for (const p of extra) extraSummary[p.activation]++;
  return json({ providers, summary, extra_tools: extra, extra_tools_summary: extraSummary });
}
// Real minimal probe per provider; result stored in provider_health.
async function probeProvider(env, p) {
  const t0 = Date.now();
  const done = async (status, detail) => {
    await recordHealth(env, p.id, status, detail, Date.now() - t0);
    const health = await env.DB.prepare('SELECT * FROM provider_health WHERE provider_id=?').bind(p.id).first();
    return json({ ok: status === 'ok', provider: providerView(env, p, health) });
  };
  if (p.status === 'documented-only' || p.status === 'external') return done('external', 'documented-only/external, no runtime integration');
  if (p.kind === 'extra-tool') {
    if (p.status === 'live-no-key') return done('ok', 'extra tool live without key (POST /api/tools)');
    if (!p.envKey || !env[p.envKey]) return done('needs_key', `env ${p.envKey || '?'} absent`);
    return done('configured_unprobed', 'key present; tool runs via POST /api/tools, no probe call made');
  }
  try {
    if (p.id === 'pollinations') {
      const res = await fetch('https://image.pollinations.ai/prompt/test?width=64&height=64&nologo=true');
      const type = res.headers.get('content-type') || '';
      return done(res.ok && type.startsWith('image/') ? 'ok' : 'error', `HTTP ${res.status} ${type}`);
    }
    if (p.id === 'duckduckgo-search') {
      const r = await webSearchDDG('TAKER');
      return done(r.length ? 'ok' : 'error', `${r.length} results`);
    }
    if (p.id === 'direct-fetch') {
      const page = await safeFetch('https://example.com/');
      return done(page.status === 200 ? 'ok' : 'error', `HTTP ${page.status}`);
    }
    if (['cloudflare-workers-ai', 'taker-router-ai'].includes(p.id)) {
      const out = await env.AI.run(MODELS.general, { messages: [{ role: 'user', content: 'ping' }], max_tokens: 16 });
      const content = out?.choices?.[0]?.message?.content || out?.response || '';
      return done(content ? 'ok' : 'error', 'AI binding reply received');
    }
    if (!p.envKey || !env[p.envKey]) return done('needs_key', `env ${p.envKey || '?'} absent`);
    const base = providerBaseUrl(env, p);
    if (p.id === 'tavily') {
      const res = await fetch('https://api.tavily.com/search', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ api_key: env.TAVILY_API_KEY, query: 'test', max_results: 1 }),
      });
      return done(res.ok ? 'ok' : 'error', `HTTP ${res.status}`);
    }
    if (p.id === 'brave-search') {
      const res = await fetch('https://api.search.brave.com/res/v1/web/search?q=test&count=1',
        { headers: { 'x-subscription-token': env.BRAVE_SEARCH_API_KEY, accept: 'application/json' } });
      return done(res.ok ? 'ok' : 'error', `HTTP ${res.status}`);
    }
    if (p.id === 'firecrawl') {
      const res = await fetch('https://api.firecrawl.dev/v1/scrape', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${env.FIRECRAWL_API_KEY}` },
        body: JSON.stringify({ url: 'https://example.com/', formats: ['markdown'] }),
      });
      return done(res.ok ? 'ok' : 'error', `HTTP ${res.status}`);
    }
    if (p.id === 'composio') {
      const res = await fetch('https://backend.composio.dev/api/v3/toolkits?limit=1',
        { headers: { 'x-api-key': env.COMPOSIO_API_KEY } });
      return done(res.ok ? 'ok' : 'error', `HTTP ${res.status}`);
    }
    if (['model', 'gateway'].includes(p.category)) {
      if (!base) return done('needs_base_url', `set ${p.id.replace(/-/g, '_').toUpperCase()}_BASE_URL`);
      const out = await callOpenAICompat(env, p, 'general', [{ role: 'user', content: 'ping' }], 1);
      return done('ok', `chat ok via ${out.model}`);
    }
    // Agent-tool / observability with a key but no known probe endpoint:
    // honest reachability check only if a base URL is configured.
    if (base && validatePublicUrl(base, { httpsOnly: true })) {
      const res = await fetch(base, { headers: { authorization: `Bearer ${env[p.envKey]}` }, redirect: 'manual' });
      return done(res.status < 500 ? 'ok' : 'error', `reachability HTTP ${res.status} (no functional probe wired)`);
    }
    return done('configured_unprobed', 'key present; no probe endpoint wired in web build');
  } catch (e) {
    return done('error', String(e.message || e).slice(0, 200));
  }
}

// ---------- admin ----------
async function isAdminRequest(env, request) {
  const token = request.headers.get('x-admin-token');
  if (token && env.ADMIN_TOKEN && timingSafeEqual(token, env.ADMIN_TOKEN)) return true;
  const user = await getUser(env, request);
  return isAdminRole(user);
}
async function handleAdmin(env, request, parts) {
  if (!(await isAdminRequest(env, request))) return err('غير مصرح', 403);
  const method = request.method;
  if (parts[0] === 'providers' && parts.length === 1 && method === 'GET') return handleAdminProviders(env);
  if (parts[0] === 'providers' && parts[2] === 'test' && method === 'POST') {
    const p = allProviders().find((x) => x.id === parts[1]);
    if (!p) return err('المزود غير موجود', 404);
    return probeProvider(env, p);
  }
  if (parts[0] === 'users' && parts.length === 1 && method === 'GET') {
    const rows = await env.DB.prepare(
      `SELECT u.id,u.username,u.email,u.role,u.plan,u.suspended,u.byok_masked,u.created_at,
              COALESCE(us.cost,0) AS usage_today
       FROM users u LEFT JOIN usage us ON us.user_id=u.id AND us.day=?
       ORDER BY u.id DESC LIMIT 200`).bind(khartoumWeekKey()).all();
    return json({ users: rows.results.map((u) => ({ ...u, suspended: !!u.suspended, byok_configured: !!u.byok_masked })) });
  }
  if (parts[0] === 'users' && parts[2] === 'suspend' && method === 'POST') {
    const { body } = await readBody(request);
    const target = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(Number(parts[1])).first();
    if (!target) return err('المستخدم غير موجود', 404);
    const suspended = typeof body?.suspended === 'boolean' ? body.suspended : !target.suspended;
    await env.DB.prepare('UPDATE users SET suspended=? WHERE id=?').bind(suspended ? 1 : 0, target.id).run();
    if (suspended) await env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(target.id).run();
    return json({ ok: true, user: { id: target.id, suspended } });
  }
  if (parts[0] === 'users' && parts[2] === 'plan' && method === 'POST') {
    const { body, error } = await readBody(request);
    if (error) return error;
    const target = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(Number(parts[1])).first();
    if (!target) return err('المستخدم غير موجود', 404);
    if (body.plan !== undefined) {
      if (!PLAN_LIMITS[body.plan]) return err('الخطة غير صالحة');
      await env.DB.prepare('UPDATE users SET plan=? WHERE id=?').bind(body.plan, target.id).run();
    }
    if (body.role !== undefined) { // extra: promote admin/owner without raw SQL
      if (!['user', 'admin', 'owner'].includes(body.role)) return err('الدور غير صالح');
      await env.DB.prepare('UPDATE users SET role=? WHERE id=?').bind(body.role, target.id).run();
    }
    const fresh = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(target.id).first();
    return json({ ok: true, user: publicUser(fresh) });
  }
  if (parts[0] === 'invites' && parts.length === 1 && method === 'GET') {
    const rows = await env.DB.prepare('SELECT * FROM invites ORDER BY created_at DESC LIMIT 300').all();
    const out = [];
    for (const inv of rows.results) {
      const uses = await env.DB.prepare(
        `SELECT iu.phone, iu.used_at, u.username, u.display_name FROM invite_uses iu
         LEFT JOIN users u ON u.id=iu.user_id WHERE iu.invite_id=? ORDER BY iu.id DESC`).bind(inv.id).all();
      out.push(inviteView(inv, uses.results));
    }
    return json({ invites: out });
  }
  if (parts[0] === 'invites' && parts.length === 1 && method === 'POST') {
    const { body } = await readBody(request);
    const count = Math.min(100, Math.max(1, Number(body?.count) || 1));
    const maxUses = Math.min(1000, Math.max(1, Number(body?.max_uses) || 1));
    const days = Math.min(365, Math.max(1, Number(body?.expires_days) || 30));
    const expires = new Date(Date.now() + days * 86400000).toISOString();
    const admin = await getUser(env, request);
    const created = [];
    for (let i = 0; i < count; i++) {
      const code = newInviteCode();
      const id = randId();
      await env.DB.prepare(
        'INSERT INTO invites (id,code,created_by,max_uses,used_count,expires_at,revoked,created_at) VALUES (?,?,?,?,0,?,0,?)')
        .bind(id, code, admin?.id || null, maxUses, expires, nowIso()).run();
      created.push(inviteView({ id, code, created_by: admin?.id || null, max_uses: maxUses, used_count: 0, expires_at: expires, revoked: 0, created_at: nowIso() }));
    }
    return json({ ok: true, invites: created }, 201);
  }
  if (parts[0] === 'invites' && parts[2] === 'revoke' && method === 'POST') {
    await env.DB.prepare('UPDATE invites SET revoked=1 WHERE id=?').bind(parts[1]).run();
    return json({ ok: true });
  }
  return err('غير موجود', 404);
}

// ---------- extra agent tools (port of src/extra-tools.js for Workers) ----------
// No-key tools call free public APIs (Open-Meteo, Aladhan, Frankfurter,
// MyMemory, DuckDuckGo Lite, Nominatim, Pollinations) or D1 (memory/calendar).
// Key-gated tools read keys from env ONLY and fail with an honest Arabic
// KEY_GATED error naming the missing env var — never a fake result.
const TOOL_UA = 'TAKER-Agent/2.0 (+https://takerhost.eu.cc)';
const KEY_GATED = { // fallback if registry not embedded (unbuilt source)
  ocr_image: ['OCR_API_KEY', 'https://ocr.space/ocrapi/freekey', 'قراءة نص من صورة OCR'],
  speech_to_text: ['GROQ_API_KEY', 'https://console.groq.com/keys', 'تحويل الصوت لنص'],
  video_transcription: ['GROQ_API_KEY', 'https://console.groq.com/keys', 'تفريغ فيديو'],
  email_search: ['GMAIL_ACCESS_TOKEN', 'https://console.cloud.google.com/apis/credentials', 'بحث البريد'],
  email_draft: ['GMAIL_ACCESS_TOKEN', 'https://console.cloud.google.com/apis/credentials', 'مسودة بريد'],
  email_send: ['GMAIL_ACCESS_TOKEN', 'https://console.cloud.google.com/apis/credentials', 'إرسال بريد'],
  telegram_notify: ['TELEGRAM_BOT_TOKEN', 'https://t.me/BotFather', 'تنبيه تيليغرام'],
  github_repos: ['GITHUB_TOKEN', 'https://github.com/settings/tokens', 'مستودعات GitHub'],
  github_file: ['GITHUB_TOKEN', 'https://github.com/settings/tokens', 'قراءة ملف GitHub'],
  github_issues: ['GITHUB_TOKEN', 'https://github.com/settings/tokens', 'قضايا GitHub'],
  github_create_issue: ['GITHUB_TOKEN', 'https://github.com/settings/tokens', 'فتح قضية GitHub'],
};
const TOOL_ALIASES = { image_generate: 'image_edit_hook', image: 'image_edit_hook', ocr: 'ocr_image', stt: 'speech_to_text' };
const WEATHER_AR = {
  0: 'صافي', 1: 'صافي غالباً', 2: 'غائم جزئياً', 3: 'غائم', 45: 'ضباب', 48: 'ضباب متجمد',
  51: 'رذاذ خفيف', 53: 'رذاذ', 55: 'رذاذ كثيف', 61: 'مطر خفيف', 63: 'مطر', 65: 'مطر غزير',
  71: 'ثلج خفيف', 73: 'ثلج', 75: 'ثلج كثيف', 80: 'زخات خفيفة', 81: 'زخات', 82: 'زخات عنيفة',
  95: 'عاصفة رعدية', 96: 'عاصفة مع برد', 99: 'عاصفة مع برد كثيف',
};
function toolRegistryEntry(id) { return EXTRA_TOOLS.find((t) => t.id === id) || null; }
function keyGatedError(tool) {
  const reg = toolRegistryEntry(tool);
  const [envKey, signup, nameAr] = KEY_GATED[tool] ||
    [reg?.envKey, reg?.signup, reg?.name_ar || tool];
  const e = new Error(`${nameAr} محتاج مفتاح ${envKey} في إعدادات البيئة (env) عشان يشتغل. التسجيل المجاني: ${signup || '—'}`);
  e.code = 'KEY_GATED'; e.envKey = envKey; e.signup = signup || null; e.status = 400;
  return e;
}
function requireEnvKey(env, tool) {
  const reg = toolRegistryEntry(tool);
  const envKey = (KEY_GATED[tool] || [])[0] || reg?.envKey;
  if (!envKey || !env[envKey]) throw keyGatedError(tool);
  return env[envKey];
}
async function toolFetchJson(url, opts = {}, what = 'الطلب') {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || 20000);
  try {
    const res = await fetch(url, {
      ...opts, signal: ctrl.signal, redirect: opts.redirect || 'follow',
      headers: { 'user-agent': TOOL_UA, accept: 'application/json', ...(opts.headers || {}) },
    });
    if (!res.ok) throw new Error(`${what} فشل: HTTP ${res.status}`);
    return await res.json();
  } catch (e) {
    if (/[\u0600-\u06FF]/.test(String(e.message))) throw e;
    throw new Error(`${what} فشل: ${e.name === 'AbortError' ? 'انتهت المهلة' : 'تعذر الاتصال بالخدمة'}`);
  } finally { clearTimeout(timer); }
}
const randId = () => [...randBytes(8)].map((b) => b.toString(16).padStart(2, '0')).join('');

const SD_CITIES={'الخرطوم':'Khartoum','أم درمان':'Omdurman','ام درمان':'Omdurman','بحري':'Khartoum Bahri','بورتسودان':'Port Sudan','مدني':'Wad Madani','ود مدني':'Wad Madani','الأبيض':'El Obeid','كسلا':'Kassala','عطبرة':'Atbara','نيالا':'Nyala','الفاشر':'El Fasher','القضارف':'Gedaref','كوستي':'Kosti','دنقلا':'Dongola','شندي':'Shendi','حلفا':'Wadi Halfa','الدمازين':'Ed Damazin','سنار':'Sennar','الجنينة':'Geneina','زالنجي':'Zalingei'};
async function toolWeather(args) {
  let { latitude, longitude } = args; const city = args.city || 'Khartoum';
  let place = args.city || 'الخرطوم';
  if (latitude == null || longitude == null) {
    const geo = await toolFetchJson(
      `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(SD_CITIES[city] || city)}&count=10&language=ar&format=json`,
      {}, 'بحث المدينة');
    const hit = (geo.results || []).find((r) => r.country_code === 'SD') || (geo.results || []).sort((a,b)=>(b.population||0)-(a.population||0))[0];
    if (!hit) throw new Error(`ما لقينا مدينة باسم: ${city}`);
    latitude = hit.latitude; longitude = hit.longitude;
    place = [hit.name, hit.country].filter(Boolean).join('، ');
  }
  const d = await toolFetchJson(
    `https://api.open-meteo.com/v1/forecast?latitude=${latitude}&longitude=${longitude}` +
    '&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m' +
    '&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=3',
    {}, 'جلب الطقس');
  const c = d.current || {};
  return {
    source: 'Open-Meteo (مجاني بدون مفتاح)', place, latitude, longitude,
    now: {
      temperature_c: c.temperature_2m, feels_like_c: c.apparent_temperature,
      humidity_pct: c.relative_humidity_2m, wind_kmh: c.wind_speed_10m,
      condition_ar: WEATHER_AR[c.weather_code] || `رمز ${c.weather_code}`, time: c.time,
    },
    daily: (d.daily?.time || []).map((date, i) => ({
      date, max_c: d.daily.temperature_2m_max?.[i], min_c: d.daily.temperature_2m_min?.[i],
      rain_probability_pct: d.daily.precipitation_probability_max?.[i] ?? null,
    })),
  };
}
async function toolPrayerTimes(args) {
  const method = args.method ?? 3;
  const p = khartoumParts();
  const dd = `${String(p.dom).padStart(2, '0')}-${String(p.month).padStart(2, '0')}-${khartoumDay().slice(0, 4)}`;
  const url = (args.latitude != null && args.longitude != null)
    ? `https://api.aladhan.com/v1/timings/${dd}?latitude=${args.latitude}&longitude=${args.longitude}&method=${method}`
    : `https://api.aladhan.com/v1/timingsByCity?city=${encodeURIComponent(args.city || 'Khartoum')}&country=${encodeURIComponent(args.country || 'Sudan')}&method=${method}`;
  const d = await toolFetchJson(url, {}, 'جلب مواقيت الصلاة');
  const t = d.data?.timings || {}; const pick = {};
  for (const k of ['Fajr', 'Sunrise', 'Dhuhr', 'Asr', 'Maghrib', 'Isha']) pick[k] = t[k];
  return {
    source: 'Aladhan (مجاني بدون مفتاح)', method,
    place: args.city || (args.latitude != null ? `${args.latitude},${args.longitude}` : 'الخرطوم'),
    date: d.data?.date?.readable, hijri: d.data?.date?.hijri?.date,
    timezone: d.data?.meta?.timezone, timings: pick,
  };
}
async function toolCurrency(env, args) {
  const amount = Number(args.amount ?? 1);
  const from = String(args.from || 'USD').toUpperCase();
  const to = String(args.to || 'SDG').toUpperCase();
  if (!Number.isFinite(amount)) throw new Error('المبلغ غير صالح');
  if (from === to) return { amount, from, to, result: amount, rate: 1, source: 'نفس العملة' };
  const sdgPerUsd = Number(env.SDG_PER_USD) || 12500;
  const frank = async (f, t) => {
    const d = await toolFetchJson(`https://api.frankfurter.app/latest?from=${f}&to=${t}`, {}, 'جلب سعر العملة');
    const rate = d.rates?.[t];
    if (!rate) throw new Error(`Frankfurter ما بيدعم ${f}->${t}`);
    return { rate, date: d.date };
  };
  let rate; let source; let date = null;
  if (from === 'SDG' || to === 'SDG') {
    const other = from === 'SDG' ? to : from;
    const usdToOther = other === 'USD' ? { rate: 1 } : await frank('USD', other);
    date = usdToOther.date || null;
    rate = to === 'SDG' ? sdgPerUsd / usdToOther.rate : usdToOther.rate / sdgPerUsd;
    source = `الجنيه السوداني غير مدعوم في Frankfurter: سعر يدوي من الإعدادات SDG_PER_USD=${sdgPerUsd} (افتراضي 12500، ما سعر سوق لحظي)` +
      (other !== 'USD' ? ` + سعر USD/${other} من Frankfurter` : '');
  } else {
    const r = await frank(from, to); rate = r.rate; date = r.date;
    source = 'Frankfurter (أسعار البنك المركزي الأوروبي)';
  }
  return { amount, from, to, rate, result: Math.round(amount * rate * 100) / 100, date, source };
}
async function toolTranslate(env, args) {
  if (!args.text || !args.to) throw new Error('محتاج text و to (لغة الهدف مثل en أو ar)');
  const from = args.from || 'autodetect';
  let url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(String(args.text).slice(0, 500))}` +
    `&langpair=${encodeURIComponent(from)}|${encodeURIComponent(args.to)}`;
  if (env.MYMEMORY_EMAIL) url += `&de=${encodeURIComponent(env.MYMEMORY_EMAIL)}`;
  const d = await toolFetchJson(url, {}, 'الترجمة');
  const text = d.responseData?.translatedText;
  if (!text || Number(d.responseStatus) >= 400) {
    throw new Error(`MyMemory رفض الترجمة: ${d.responseDetails || d.responseStatus || 'بدون تفاصيل'} (قد يكون الحد اليومي المجاني خلص)`);
  }
  return { source: 'MyMemory (مجاني بدون مفتاح)', from, to: args.to, original: args.text, translated: text, match: d.responseData.match ?? null };
}
async function toolNewsSearch(args) {
  const max = Math.min(Number(args.max) || 8, 20);
  if (args.feedUrl) {
    const page = await safeFetch(args.feedUrl, { headers: { 'user-agent': TOOL_UA } });
    if (page.status >= 400) throw new Error(`جلب خلاصة RSS فشل: HTTP ${page.status}`);
    const items = [...page.text.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, max).map(([, it]) => {
      const grab = (tag) => {
        const mm = it.match(new RegExp(`<${tag}[^>]*>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</${tag}>`));
        return mm ? stripHtml(mm[1]) : '';
      };
      return { title: grab('title'), url: grab('link'), published: grab('pubDate'), snippet: grab('description').slice(0, 300) };
    });
    return { source: 'RSS', feedUrl: args.feedUrl, results: items };
  }
  if (!args.query) throw new Error('اديني query أو feedUrl');
  const results = await webSearchDDG(String(args.query));
  return { source: 'DuckDuckGo Lite (مجاني بدون مفتاح)', query: args.query, results: results.slice(0, max) };
}
async function toolPlacesSearch(args) {
  if (!args.query) throw new Error('محتاج query');
  const limit = Math.min(Number(args.limit) || 5, 10);
  const d = await toolFetchJson(
    `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(args.query)}&format=jsonv2&limit=${limit}&addressdetails=1`,
    { headers: { 'accept-language': 'ar,en' } }, 'بحث الأماكن');
  return {
    source: 'OpenStreetMap Nominatim (مجاني؛ حد السياسة طلب واحد/ثانية)',
    results: (Array.isArray(d) ? d : []).map((p) => ({
      name: p.display_name, type: p.type, latitude: Number(p.lat), longitude: Number(p.lon),
      address: p.address || null,
      map_url: `https://www.openstreetmap.org/?mlat=${p.lat}&mlon=${p.lon}#map=15/${p.lat}/${p.lon}`,
    })),
  };
}
function parseCsv(text) {
  const firstLine = String(text).split(/\r?\n/, 1)[0] || '';
  const delim = ['\t', ';', ','].sort((a, b) => firstLine.split(b).length - firstLine.split(a).length)[0];
  const rows = []; let row = []; let cur = ''; let inQ = false;
  const s = String(text).replace(/\r\n/g, '\n');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQ) {
      if (c === '"') { if (s[i + 1] === '"') { cur += '"'; i++; } else inQ = false; } else cur += c;
    } else if (c === '"') inQ = true;
    else if (c === delim) { row.push(cur); cur = ''; }
    else if (c === '\n') { row.push(cur); cur = ''; rows.push(row); row = []; }
    else cur += c;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
}
const csvNum = (v) => {
  const n = Number(String(v).replace(/[, ]/g, ''));
  return String(v).trim() !== '' && Number.isFinite(n) ? n : null;
};
function toolCsvAnalyze(args) {
  if (!args.content) throw new Error('محتاج content فيه نص CSV');
  const rows = parseCsv(String(args.content).slice(0, 400000));
  if (!rows.length) throw new Error('CSV فاضي');
  const headerIsText = rows[0].some((c) => csvNum(c) === null && String(c).trim() !== '');
  const headers = headerIsText ? rows[0].map((h, i) => String(h).trim() || `col_${i + 1}`)
    : rows[0].map((_, i) => `col_${i + 1}`);
  const data = headerIsText ? rows.slice(1) : rows;
  const columns = headers.map((name, i) => {
    const cells = data.map((r) => (r[i] ?? '').trim());
    const nums = cells.map(csvNum).filter((v) => v !== null);
    const col = { name, filled: cells.filter(Boolean).length, empty: cells.filter((c) => !c).length };
    if (nums.length && nums.length >= cells.filter(Boolean).length / 2) {
      const sum = nums.reduce((a, b) => a + b, 0);
      Object.assign(col, {
        type: 'number', count: nums.length, sum,
        average: Math.round((sum / nums.length) * 1000) / 1000,
        min: Math.min(...nums), max: Math.max(...nums),
      });
    } else {
      const freq = {};
      for (const c of cells) if (c) freq[c] = (freq[c] || 0) + 1;
      col.type = 'text';
      col.top_values = Object.entries(freq).sort((a, b) => b[1] - a[1]).slice(0, 5)
        .map(([value, count]) => ({ value, count }));
    }
    return col;
  });
  return { rows: data.length, columns_count: headers.length, headers, columns, preview: data.slice(0, 5) };
}
function toolDocumentRead(args) {
  const fmt = String(args.format || (args.filename || '').split('.').pop() || 'txt').toLowerCase();
  let content = '';
  if (args.contentBase64) {
    try { content = dec.decode(unb64(String(args.contentBase64).replace(/^data:[^,]+,/, ''))); }
    catch { throw new Error('contentBase64 غير صالح'); }
  } else content = String(args.content || '');
  if (fmt === 'pdf') {
    // Minimal honest extraction: literal strings in Tj/TJ operators only.
    // Compressed streams / scanned PDFs return extracted:false, no invention.
    const raw = args.contentBase64
      ? [...unb64(String(args.contentBase64).replace(/^data:[^,]+,/, ''))].map((b) => String.fromCharCode(b)).join('')
      : content;
    if (!raw) throw new Error('PDF محتاج contentBase64 أو content');
    const parts = [];
    for (const m of raw.matchAll(/\((?:\\.|[^()\\]){2,}\)\s*(?:Tj|TJ|'|")/g)) {
      parts.push(m[0].slice(1, m[0].lastIndexOf(')'))
        .replace(/\\([()\\])/g, '$1').replace(/\\n/g, '\n'));
    }
    const text = parts.join(' ').replace(/\s+/g, ' ').trim();
    if (!text) {
      return {
        format: 'pdf', extracted: false,
        error_ar: 'ما قدرنا نستخرج نص من الـPDF ده في الـWorker (تيارات مضغوطة أو صور ممسوحة) — جرّب OCR بمفتاح OCR_API_KEY أو نموذج رؤية، ما حنخترع نص',
      };
    }
    return { format: 'pdf', extracted: true, chars: text.length, text: text.slice(0, 20000) };
  }
  if (!content) throw new Error('محتاج content (نص المستند) أو contentBase64');
  if (fmt === 'html' || fmt === 'htm') {
    const text = stripHtml(content);
    return { format: fmt, extracted: true, chars: text.length, text: text.slice(0, 20000) };
  }
  if (fmt === 'json') {
    try {
      const text = JSON.stringify(JSON.parse(content), null, 1);
      return { format: fmt, extracted: true, chars: text.length, text: text.slice(0, 20000) };
    } catch { throw new Error('JSON غير صالح'); }
  }
  if (fmt === 'csv') {
    return { format: fmt, extracted: true, chars: content.length, text: content.slice(0, 20000), analysis: toolCsvAnalyze({ content }) };
  }
  return { format: fmt, extracted: true, chars: content.length, text: content.slice(0, 20000) };
}
function toolImageGenerate(args) {
  const prompt = String(args.prompt || args.description || '').trim();
  if (!prompt) throw new Error('محتاج prompt وصف الصورة');
  const seed = args.seed ?? Math.floor(Math.random() * 1e9);
  const w = Math.min(Number(args.width) || 1024, 2048);
  const h = Math.min(Number(args.height) || 1024, 2048);
  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=${w}&height=${h}&seed=${seed}&model=flux&nologo=true`;
  return {
    source: 'Pollinations (مجاني بدون مفتاح)', url, seed, width: w, height: h,
    note_ar: args.imageUrl
      ? 'التعديل هنا بالوصف فقط (توليد صورة جديدة من الوصف)؛ تعديل صورة موجودة بكسل-ببكسل والتكبير Upscale خدمات خارجية بمفتاح'
      : 'صورة مولّدة من الوصف؛ التكبير Upscale خدمة خارجية بمفتاح',
  };
}

// ---- memory + calendar + reminder (D1, per user) ----
async function toolMemory(env, user, tool, args) {
  if (tool === 'memory_save') {
    const text = String(args.text || '').trim();
    if (!text) throw new Error('محتاج text');
    const cnt = await env.DB.prepare('SELECT COUNT(*) AS c FROM memory_notes WHERE user_id=?').bind(user.id).first();
    if (cnt.c >= 500) throw new Error('ذاكرة المستخدم وصلت الحد (500 ملاحظة) — احذف قديم أول');
    const entry = {
      id: randId(), text: text.slice(0, 4000),
      tags: Array.isArray(args.tags) ? args.tags.slice(0, 10).map(String) : [], at: nowIso(),
    };
    await env.DB.prepare('INSERT INTO memory_notes (id,user_id,text,tags,created_at) VALUES (?,?,?,?,?)')
      .bind(entry.id, user.id, entry.text, JSON.stringify(entry.tags), entry.at).run();
    return { saved: true, entry, total: cnt.c + 1 };
  }
  if (tool === 'memory_list' || tool === 'memory_recall') {
    const q = String(args.query || '').trim();
    if (tool === 'memory_recall' && !q) throw new Error('محتاج query للبحث في الذاكرة');
    const rows = q
      ? await env.DB.prepare('SELECT * FROM memory_notes WHERE user_id=? AND (text LIKE ? OR tags LIKE ?) ORDER BY created_at DESC LIMIT 20')
          .bind(user.id, `%${q.replace(/[%_]/g, '')}%`, `%${q.replace(/[%_]/g, '')}%`).all()
      : await env.DB.prepare('SELECT * FROM memory_notes WHERE user_id=? ORDER BY created_at DESC LIMIT 50')
          .bind(user.id).all();
    const results = rows.results.map((r) => ({ id: r.id, text: r.text, tags: safeJson(r.tags, []), at: r.created_at }));
    return { ...(q ? { query: q } : {}), count: results.length, results };
  }
  if (tool === 'memory_delete') {
    if (!args.id) throw new Error('محتاج id الملاحظة');
    const del = await env.DB.prepare('DELETE FROM memory_notes WHERE id=? AND user_id=?')
      .bind(String(args.id), user.id).run();
    if (!del.meta?.changes) throw new Error(`ما في ملاحظة بالمعرّف ${args.id}`);
    const cnt = await env.DB.prepare('SELECT COUNT(*) AS c FROM memory_notes WHERE user_id=?').bind(user.id).first();
    return { deleted: true, id: String(args.id), total: cnt.c };
  }
  throw new Error(`أداة غير معروفة: ${tool}`);
}
function safeJson(s, fallback) { try { return JSON.parse(s); } catch { return fallback; } }
async function toolCalendar(env, user, tool, args) {
  if (tool === 'calendar_add') {
    if (!args.title || !args.time) throw new Error('محتاج title و time (ISO)');
    const when = new Date(args.time);
    if (Number.isNaN(when.getTime())) throw new Error('الوقت غير صالح — استخدم ISO مثل 2026-12-20T09:00:00+02:00');
    const cnt = await env.DB.prepare('SELECT COUNT(*) AS c FROM calendar_events WHERE user_id=?').bind(user.id).first();
    if (cnt.c >= 1000) throw new Error('تقويم المستخدم وصل الحد (1000 حدث)');
    const event = {
      id: randId(), title: String(args.title).slice(0, 300),
      time: when.toISOString(), note: String(args.note || '').slice(0, 1000), at: nowIso(),
    };
    await env.DB.prepare('INSERT INTO calendar_events (id,user_id,title,time,note,created_at) VALUES (?,?,?,?,?,?)')
      .bind(event.id, user.id, event.title, event.time, event.note, event.at).run();
    return { added: true, event, total: cnt.c + 1 };
  }
  if (tool === 'calendar_list') {
    const from = args.from && !Number.isNaN(Date.parse(args.from)) ? new Date(args.from).toISOString() : null;
    const rows = from
      ? await env.DB.prepare('SELECT * FROM calendar_events WHERE user_id=? AND time>=? ORDER BY time LIMIT 100').bind(user.id, from).all()
      : await env.DB.prepare('SELECT * FROM calendar_events WHERE user_id=? ORDER BY time LIMIT 100').bind(user.id).all();
    const events = rows.results.map((r) => ({ id: r.id, title: r.title, time: r.time, note: r.note, at: r.created_at }));
    return { count: events.length, events };
  }
  if (tool === 'calendar_delete') {
    if (!args.id) throw new Error('محتاج id الحدث');
    const del = await env.DB.prepare('DELETE FROM calendar_events WHERE id=? AND user_id=?')
      .bind(String(args.id), user.id).run();
    if (!del.meta?.changes) throw new Error(`ما في حدث بالمعرّف ${args.id}`);
    return { deleted: true, id: String(args.id) };
  }
  throw new Error(`أداة غير معروفة: ${tool}`);
}
async function toolReminderCreate(env, user, args) {
  const text = String(args.text || args.title || '').trim();
  if (!text || !args.time) throw new Error('محتاج text و time (ISO)');
  const when = new Date(args.time);
  if (Number.isNaN(when.getTime())) throw new Error('الوقت غير صالح — استخدم ISO');
  const repeat = ['once', 'daily', 'weekly'].includes(args.repeat) ? args.repeat : 'once';
  const local = new Date(when.getTime() + KHARTOUM_OFFSET_MS);
  const cron = repeat === 'daily'
    ? `${local.getUTCMinutes()} ${local.getUTCHours()} * * *`
    : repeat === 'weekly'
      ? `${local.getUTCMinutes()} ${local.getUTCHours()} * * ${local.getUTCDay()}`
      : `${local.getUTCMinutes()} ${local.getUTCHours()} ${local.getUTCDate()} ${local.getUTCMonth() + 1} *`;
  const prompt = `ذكّر المستخدم: ${text}`;
  const added = await toolCalendar(env, user, 'calendar_add',
    { title: `تذكير: ${text}`, time: when.toISOString(), note: `repeat=${repeat}` });
  // Create a real recurring-task row so the minute cron actually fires it.
  // Once-reminders carry the description prefix below; executeTask disables
  // them after their first run so the yearly cron date never refires.
  let taskId = null; let taskError = null;
  const cnt = await env.DB.prepare('SELECT COUNT(*) AS c FROM tasks WHERE user_id=?').bind(user.id).first();
  if (cnt.c >= MAX_TASKS_PER_USER) taskError = `وصلت حد المهام (${MAX_TASKS_PER_USER}) — اتحفظ في التقويم بس`;
  else {
    const desc = repeat === 'once' ? `تذكير لمرة واحدة — ${fmtKhartoum(when.toISOString())}`
      : `تذكير ${repeat === 'daily' ? 'يومي' : 'أسبوعي'} — ${text}`;
    const ins = await env.DB.prepare(
      `INSERT INTO tasks (user_id,title,prompt,cron,phrase,description,enabled,next_run_at,created_at)
       VALUES (?,?,?,?,?,?,1,?,?)`)
      .bind(user.id, `تذكير: ${text}`.slice(0, 120), prompt, cron, null, desc,
        nextRunIso(cron), nowIso()).run();
    taskId = ins.meta.last_row_id;
  }
  return {
    created: true, event: added.event, repeat, task_id: taskId,
    ...(taskError ? { task_error_ar: taskError } : {}),
    task_spec: { cron, prompt, once: repeat === 'once', run_at: when.toISOString(), timezone: 'Africa/Khartoum' },
    note_ar: taskId
      ? 'اتعملت مهمة مجدولة حقيقية وحتتنفذ بالكرون في وقتها (توقيت الخرطوم)'
      : 'اتحفظ في التقويم فقط (شوف task_error_ar)',
  };
}

// ---- key-gated implementations (run only when the env key exists) ----
async function toolOcr(env, args) {
  const key = requireEnvKey(env, 'ocr_image');
  if (!args.imageUrl && !args.imageBase64) throw new Error('محتاج imageUrl أو imageBase64');
  if (args.imageUrl && !validatePublicUrl(args.imageUrl)) throw new Error('رابط الصورة غير صالح/محظور');
  const body = new URLSearchParams({
    apikey: key, language: args.language || 'ara',
    ...(args.imageUrl ? { url: args.imageUrl }
      : { base64Image: `data:image/png;base64,${String(args.imageBase64).replace(/^data:[^,]+,/, '')}` }),
  });
  const d = await toolFetchJson('https://api.ocr.space/parse/image', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(), timeoutMs: 60000,
  }, 'OCR');
  const parsed = d.ParsedResults?.[0];
  if (!parsed || d.IsErroredOnProcessing) {
    throw new Error(`OCR فشل: ${[].concat(d.ErrorMessage || 'بدون تفاصيل').join('; ')}`);
  }
  return { source: 'ocr.space', text: (parsed.ParsedText || '').trim() };
}
async function toolTelegramNotify(env, args) {
  const token = requireEnvKey(env, 'telegram_notify');
  if (!args.chat_id || !args.text) throw new Error('محتاج chat_id و text');
  const d = await toolFetchJson(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: args.chat_id, text: String(args.text).slice(0, 4096) }),
  }, 'إرسال تيليغرام');
  if (!d.ok) throw new Error(`تيليغرام رفض: ${d.description || 'بدون تفاصيل'}`);
  return { sent: true, message_id: d.result?.message_id, chat_id: String(args.chat_id) };
}
function githubHeaders(env, tool, args) {
  const token = args.token || env.GITHUB_TOKEN;
  if (!token) throw keyGatedError(tool);
  return {
    authorization: `Bearer ${token}`, accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
  };
}
async function toolGithub(env, tool, args) {
  const headers = githubHeaders(env, tool, args);
  if (tool === 'github_repos') {
    const url = args.owner
      ? `https://api.github.com/users/${encodeURIComponent(args.owner)}/repos?per_page=30&sort=updated`
      : 'https://api.github.com/user/repos?per_page=30&sort=updated';
    const d = await toolFetchJson(url, { headers }, 'جلب مستودعات GitHub');
    return {
      count: d.length,
      repos: d.map((r) => ({
        name: r.full_name, private: r.private, description: r.description,
        url: r.html_url, updated_at: r.updated_at,
      })),
    };
  }
  if (!args.owner || !args.repo) throw new Error('محتاج owner و repo');
  const base = `https://api.github.com/repos/${encodeURIComponent(args.owner)}/${encodeURIComponent(args.repo)}`;
  if (tool === 'github_file') {
    if (!args.path) throw new Error('محتاج path');
    const d = await toolFetchJson(`${base}/contents/${String(args.path).split('/').map(encodeURIComponent).join('/')}`,
      { headers }, 'قراءة ملف GitHub');
    if (Array.isArray(d)) return { type: 'dir', entries: d.map((e) => ({ name: e.name, type: e.type, path: e.path })) };
    let text = '';
    if (d.encoding === 'base64') {
      try { text = dec.decode(unb64(String(d.content || '').replace(/\n/g, ''))); } catch { text = ''; }
    }
    return { type: 'file', path: d.path, size: d.size, sha: d.sha, text: text.slice(0, 20000) };
  }
  if (tool === 'github_issues') {
    const d = await toolFetchJson(`${base}/issues?state=open&per_page=30`, { headers }, 'جلب قضايا GitHub');
    return {
      count: d.length,
      issues: d.filter((i) => !i.pull_request).map((i) => ({
        number: i.number, title: i.title, state: i.state, url: i.html_url, created_at: i.created_at,
      })),
    };
  }
  if (tool === 'github_create_issue') {
    if (!args.title) throw new Error('محتاج title');
    if (args.confirmed !== true) {
      return {
        created: false, needs_confirmation: true,
        preview: { repo: `${args.owner}/${args.repo}`, title: args.title, body: args.body || '' },
        note_ar: 'ما اتفتحت قضية — معاينة فقط. للتأكيد confirmed=true',
      };
    }
    const d = await toolFetchJson(`${base}/issues`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ title: args.title, body: args.body || '' }),
    }, 'فتح قضية GitHub');
    return { created: true, number: d.number, url: d.html_url };
  }
  throw new Error(`أداة غير معروفة: ${tool}`);
}
async function toolTranscribe(env, tool, args) {
  const key = requireEnvKey(env, tool);
  if (!args.audioBase64) throw new Error('محتاج audioBase64');
  const bytes = unb64(String(args.audioBase64).replace(/^data:[^,]+,/, ''));
  if (!bytes.length) throw new Error('الملف الصوتي فاضي');
  if (bytes.length > 25 * 1024 * 1024) throw new Error('الملف أكبر من حد Groq المجاني (25MB)');
  const form = new FormData();
  form.append('file', new Blob([bytes]), args.filename || 'audio.ogg');
  form.append('model', args.model || 'whisper-large-v3-turbo');
  if (args.language) form.append('language', args.language);
  form.append('response_format', 'json');
  const d = await toolFetchJson('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST', headers: { authorization: `Bearer ${key}` }, body: form, timeoutMs: 120000,
  }, 'التفريغ الصوتي');
  return { source: 'Groq Whisper', text: d.text || '', language: d.language || args.language || null };
}
function gmailRaw({ to, subject, body }) {
  const msg = [`To: ${to}`, `Subject: =?UTF-8?B?${b64(enc.encode(subject))}?=`,
    'Content-Type: text/plain; charset="UTF-8"', '', body].join('\r\n');
  return b64url(enc.encode(msg));
}
async function toolEmail(env, tool, args) {
  if (tool === 'email_send') {
    if (!args.to || !args.subject || !args.body) throw new Error('محتاج to و subject و body');
    if (args.confirmed !== true) {
      return {
        sent: false, needs_confirmation: true,
        preview: { to: args.to, subject: args.subject, body: args.body },
        note_ar: 'ما اتبعت شيء — دي معاينة فقط. للإرسال الفعلي أكّد confirmed=true',
      };
    }
  }
  const token = requireEnvKey(env, tool);
  const base = 'https://gmail.googleapis.com/gmail/v1/users/me';
  const headers = { authorization: `Bearer ${token}` };
  if (tool === 'email_search') {
    if (!args.query) throw new Error('محتاج query بحث');
    const max = Math.min(Number(args.max) || 5, 10);
    const list = await toolFetchJson(
      `${base}/messages?q=${encodeURIComponent(args.query)}&maxResults=${max}`, { headers }, 'بحث Gmail');
    const results = [];
    for (const m of list.messages || []) {
      const d = await toolFetchJson(
        `${base}/messages/${m.id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`,
        { headers }, 'قراءة رسالة Gmail');
      const h = {};
      for (const x of d.payload?.headers || []) h[x.name.toLowerCase()] = x.value;
      results.push({ id: m.id, subject: h.subject || '', from: h.from || '', date: h.date || '', snippet: d.snippet || '' });
    }
    return { source: 'Gmail API', query: args.query, count: results.length, results };
  }
  if (!args.to || !args.subject || !args.body) throw new Error('محتاج to و subject و body');
  const raw = gmailRaw(args);
  if (tool === 'email_draft') {
    const d = await toolFetchJson(`${base}/drafts`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ message: { raw } }),
    }, 'إنشاء مسودة Gmail');
    return { drafted: true, draft_id: d.id, to: args.to, subject: args.subject };
  }
  const d = await toolFetchJson(`${base}/messages/send`, {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ raw }),
  }, 'إرسال Gmail');
  return { sent: true, message_id: d.id, to: args.to, subject: args.subject };
}
async function toolTts(args) {
  if (!args.text) throw new Error('محتاج text');
  const voice = args.voice || 'alloy';
  const url = `https://text.pollinations.ai/${encodeURIComponent(String(args.text).slice(0, 500))}` +
    `?model=openai-audio&voice=${encodeURIComponent(voice)}`;
  let res;
  try { res = await fetch(url, { headers: { 'user-agent': TOOL_UA } }); }
  catch { throw new Error('تحويل النص لصوت فشل (Pollinations تجريبي). بديل بمفتاح مجاني: ElevenLabs https://elevenlabs.io'); }
  const type = (res.headers.get('content-type') || '').toLowerCase();
  if (!res.ok || !type.startsWith('audio')) {
    throw new Error(`تحويل النص لصوت ما رجّع صوت حقيقي (HTTP ${res.status}, ${type || 'بدون نوع'}) — ما حنرجع رابط وهمي. بديل بمفتاح مجاني: ElevenLabs https://elevenlabs.io`);
  }
  return { source: 'Pollinations audio (تجريبي مجاني بدون مفتاح)', audio_url: url, content_type: type, voice, verified: true };
}
async function toolWebhookSend(args) {
  if (!args.url) throw new Error('محتاج url');
  const u = validatePublicUrl(args.url);
  if (!u) throw new Error('ممنوع (SSRF): الرابط لازم يكون http/https عام، ما محلي/خاص/ميتاداتا');
  const headers = { 'content-type': 'application/json' };
  for (const [k, v] of Object.entries(args.headers || {})) {
    if (!/^(host|content-length|connection|authorization)$/i.test(k)) headers[k.toLowerCase()] = String(v);
  }
  const page = await safeFetch(u.toString(), {
    method: 'POST', headers, body: JSON.stringify(args.payload ?? {}),
  }, { maxBytes: 1000 });
  return {
    sent: true, url: u.toString(), status: page.status, ok: page.status < 400,
    response_snippet: page.text.slice(0, 1000),
    ...(u.protocol === 'http:' ? { warning_ar: 'الرابط http غير مشفّر — الأفضل https' } : {}),
  };
}
async function toolExternalMcp(tool, args) {
  if (!args.url) throw new Error('محتاج url خادم MCP');
  if (tool === 'mcp_call' && !args.tool) throw new Error('محتاج url و tool');
  const u = validatePublicUrl(args.url);
  if (!u) throw new Error('ممنوع (SSRF): الرابط لازم يكون http/https عام، ما محلي/خاص/ميتاداتا');
  const method = tool === 'mcp_tools_list' ? 'tools/list' : 'tools/call';
  const params = tool === 'mcp_tools_list' ? {} : { name: args.tool, arguments: args.arguments || {} };
  const page = await safeFetch(u.toString(), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }, { maxBytes: 512 * 1024 });
  if (page.status >= 400) throw new Error(`خادم MCP رد HTTP ${page.status}`);
  let payload;
  try { payload = JSON.parse(page.text); }
  catch {
    const line = page.text.split(/\r?\n/).find((l) => l.startsWith('data:'));
    if (!line) throw new Error('رد MCP غير مفهوم (لا JSON ولا SSE)');
    payload = JSON.parse(line.slice(5).trim());
  }
  if (payload.error) throw new Error(`MCP خطأ: ${payload.error.message || JSON.stringify(payload.error)}`);
  if (tool === 'mcp_tools_list') {
    const tools = (payload.result?.tools || []).map((t) => ({
      name: t.name, description: t.description || '', inputSchema: t.inputSchema || null,
    }));
    return { server: args.url, count: tools.length, tools };
  }
  return { server: args.url, tool: args.tool, result: payload.result };
}

// Single entry: POST /api/tools, chat intents and MCP tools/call all use this.
// Scope is always the given user row (session user or MCP token owner).
async function executeExtraTool(env, user, rawTool, args = {}) {
  const tool = TOOL_ALIASES[rawTool] || String(rawTool || '');
  args = (args && typeof args === 'object') ? args : {};
  switch (tool) {
    case 'weather': return toolWeather(args);
    case 'prayer_times': return toolPrayerTimes(args);
    case 'currency': return toolCurrency(env, args);
    case 'translate': return toolTranslate(env, args);
    case 'news_search': return toolNewsSearch(args);
    case 'places_search': return toolPlacesSearch(args);
    case 'csv_analyze': return toolCsvAnalyze(args);
    case 'document_read': return toolDocumentRead(args);
    case 'image_edit_hook': return toolImageGenerate(args);
    case 'text_to_speech': return toolTts(args);
    case 'memory_save': case 'memory_recall': case 'memory_list': case 'memory_delete':
      return toolMemory(env, user, tool, args);
    case 'calendar_add': case 'calendar_list': case 'calendar_delete':
      return toolCalendar(env, user, tool, args);
    case 'reminder_create': return toolReminderCreate(env, user, args);
    case 'ocr_image': return toolOcr(env, args);
    case 'telegram_notify': return toolTelegramNotify(env, args);
    case 'github_repos': case 'github_file': case 'github_issues': case 'github_create_issue':
      return toolGithub(env, tool, args);
    case 'speech_to_text': case 'video_transcription': return toolTranscribe(env, tool, args);
    case 'email_search': case 'email_draft': case 'email_send': return toolEmail(env, tool, args);
    case 'webhook_send': return toolWebhookSend(args);
    case 'mcp_tools_list': case 'mcp_call': return toolExternalMcp(tool, args);
    default: {
      const e = new Error(`أداة غير معروفة: ${rawTool}. الأدوات المتاحة في GET /api/tools`);
      e.status = 404; throw e;
    }
  }
}
function extraToolViews(env) {
  return EXTRA_TOOLS.map((t) => {
    const activation = t.status === 'live-no-key' ? 'live'
      : t.status === 'external' ? 'external'
        : (t.envKey && env[t.envKey]) ? 'configured' : 'needs_key';
    return {
      id: t.id, kind: 'extra-tool', name: t.name_en, name_ar: t.name_ar,
      category: t.category, status: t.status, signup: t.signup || null,
      free: t.free || null, description_ar: t.description_ar || null,
      env_key: t.envKey || null, key_present: !!(t.envKey && env[t.envKey]),
      activation, activation_ar: ACTIVATION_AR[activation],
      ready: activation === 'live' || activation === 'configured',
    };
  });
}
async function handleTools(env, request, user) {
  if (request.method === 'GET') {
    const tools = extraToolViews(env);
    return json({ tools, count: tools.length });
  }
  if (request.method !== 'POST') return err('غير موجود', 404);
  if (!(await rateLimit(env, `tools:${user.id}`, 60, 60))) return err('طلبات أدوات كتيرة بسرعة، استنى دقيقة', 429);
  const { body, error } = await readBody(request);
  if (error) return error;
  const tool = String(body.tool || body.name || '');
  if (!tool) return err('اكتب اسم الأداة في tool');
  try {
    const result = await executeExtraTool(env, user, tool, body.args || body.arguments || {});
    return json({ ok: true, tool: TOOL_ALIASES[tool] || tool, result });
  } catch (e) {
    if (e.code === 'KEY_GATED') {
      return json({ ok: false, error: e.message, code: e.code, env_key: e.envKey, signup: e.signup }, 400);
    }
    return err(/[\u0600-\u06FF]/.test(String(e.message)) ? e.message : 'فشل تنفيذ الأداة', e.status || 400);
  }
}


// ---------- Arabic chat intents for extra tools (integrated agent feel) ----------
const CURRENCY_AR = [
  [/جنيه\s*سوداني|سوداني|sdg/i, 'SDG'], [/دولار|usd|\$/i, 'USD'],
  [/ريال\s*سعودي|سعودي|sar/i, 'SAR'], [/درهم|إماراتي|اماراتي|aed/i, 'AED'],
  [/يورو|eur/i, 'EUR'], [/جنيه\s*مصري|مصري|egp/i, 'EGP'],
  [/ريال\s*قطري|قطري|qar/i, 'QAR'], [/دينار\s*كويتي|كويتي|kwd/i, 'KWD'],
  [/جنيه\s*إسترليني|استرليني|gbp/i, 'GBP'], [/فرنك|chf/i, 'CHF'],
];
const LANG_AR = [
  [/إنجليزي|انجليزي|english|\ben\b/i, 'en'], [/عربي|arabic|\bar\b/i, 'ar'],
  [/فرنسي|french|\bfr\b/i, 'fr'], [/ألماني|الماني|german|\bde\b/i, 'de'],
  [/إسباني|اسباني|spanish|\bes\b/i, 'es'], [/تركي|turkish|\btr\b/i, 'tr'],
  [/صيني|chinese|\bzh\b/i, 'zh-CN'], [/روسي|russian|\bru\b/i, 'ru'],
];
function cityFromPrompt(prompt, fallback = null) {
  const m = prompt.match(/(?:في|بـ|ب|لـ|ل)\s+([\u0600-\u06FFa-zA-Z][\u0600-\u06FFa-zA-Z\s-]{1,30}?)(?:\s+(?:اليوم|بكرة|غدًا|غدا|الآن|الان|هسه)|[؟?!.،,]|$)/);
  if (m) {
    const city = m[1].trim().replace(/^(ال)?(طقس|جو|صلاة|أذان|اذان)\s+/, '');
    if (city && !/^(ال)?(يوم|سودان|خرطوم)$/.test(city) || /خرطوم/.test(city)) return city;
    if (city) return city;
  }
  if (/خرطوم/.test(prompt)) return 'الخرطوم';
  if (/أم درمان|ام درمان/.test(prompt)) return 'أم درمان';
  if (/بورتسودان/.test(prompt)) return 'بورتسودان';
  if (/القاهرة/.test(prompt)) return 'القاهرة';
  if (/الرياض/.test(prompt)) return 'الرياض';
  if (/جدة/.test(prompt)) return 'جدة';
  if (/دبي/.test(prompt)) return 'دبي';
  return fallback;
}
function formatToolReply(tool, r) {
  switch (tool) {
    case 'weather': return `طقس ${r.place} الآن: ${r.now.temperature_c}°م (المحسوسة ${r.now.feels_like_c}°م)، ${r.now.condition_ar}، رطوبة ${r.now.humidity_pct}%، رياح ${r.now.wind_kmh} كم/س.\n` +
      r.daily.map((d) => `- ${d.date}: من ${d.min_c}° إلى ${d.max_c}°${d.rain_probability_pct != null ? `، احتمال مطر ${d.rain_probability_pct}%` : ''}`).join('\n') +
      `\nالمصدر: ${r.source}`;
    case 'prayer_times': {
      const names = { Fajr: 'الفجر', Sunrise: 'الشروق', Dhuhr: 'الظهر', Asr: 'العصر', Maghrib: 'المغرب', Isha: 'العشاء' };
      return `مواقيت الصلاة في ${r.place}${r.date ? ` (${r.date})` : ''}:\n` +
        Object.entries(r.timings).map(([k, v]) => `- ${names[k] || k}: ${v}`).join('\n') +
        `\nالمصدر: ${r.source}`;
    }
    case 'currency': return `${r.amount} ${r.from} = ${r.result.toLocaleString('en-US')} ${r.to} (السعر: ${r.rate})\nالمصدر: ${r.source}${r.date ? ` — بتاريخ ${r.date}` : ''}`;
    case 'translate': return `الترجمة (${r.from} ← ${r.to}):\n${r.translated}\nالمصدر: ${r.source}`;
    case 'news_search': return r.results.length
      ? 'آخر النتائج:\n' + r.results.map((x, i) => `${i + 1}. ${x.title}\n${x.snippet ? `${x.snippet}\n` : ''}${x.url}`).join('\n\n')
      : 'ما لقينا نتائج للأخبار دي.';
    case 'places_search': return r.results.length
      ? 'الأماكن:\n' + r.results.map((x, i) => `${i + 1}. ${x.name}\n${x.map_url}`).join('\n\n')
      : 'ما لقينا مكان بالاسم ده.';
    case 'memory_save': return `اتحفظ في ذاكرتك: «${r.entry.text}» (رقمها ${r.entry.id}، عندك ${r.total} ملاحظة)`;
    case 'memory_list': case 'memory_recall': return r.results.length
      ? 'ذاكرتك:\n' + r.results.map((x) => `- [${x.id}] ${x.text}`).join('\n')
      : 'ذاكرتك فاضية لسه. قول «تذكر أن ...» عشان أحفظ ليك.';
    case 'memory_delete': return `اتحذفت الملاحظة ${r.id}. باقي عندك ${r.total}.`;
    case 'calendar_list': return r.events.length
      ? 'مواعيدك:\n' + r.events.map((x) => `- [${x.id}] ${x.title} — ${fmtKhartoum(x.time)}`).join('\n')
      : 'ما عندك مواعيد محفوظة لسه.';
    case 'calendar_add': return `اتضاف الموعد: «${r.event.title}» — ${fmtKhartoum(r.event.time)} (رقمه ${r.event.id})`;
    case 'calendar_delete': return `اتحذف الموعد ${r.id}.`;
    case 'reminder_create': return `تمام، عملت ليك تذكير: «${r.event.title.replace(/^تذكير: /, '')}» — ${fmtKhartoum(r.event.time)}${r.repeat !== 'once' ? ` (${r.repeat === 'daily' ? 'يومي' : 'أسبوعي'})` : ''}.${r.task_id ? ` رقم المهمة ${r.task_id}.` : ''}${r.task_error_ar ? `\n${r.task_error_ar}` : ''}`;
    case 'image_edit_hook': return `![صورة](${r.url})\n\nدي صورتك. ${r.note_ar}`;
    default: return JSON.stringify(r, null, 1).slice(0, 4000);
  }
}
// Returns {reply, model, cost:0} or null when no explicit tool intent.
// Direct tool replies cost 0 plan units (no model call) — like file commands.
async function handleToolIntent(env, user, prompt) {
  const p = prompt.trim();
  const run = async (tool, args) => {
    try {
      const result = await executeExtraTool(env, user, tool, args);
      return { reply: formatToolReply(tool, result), model: `tool:${tool}`, cost: 0 };
    } catch (e) {
      return { reply: /[\u0600-\u06FF]/.test(String(e.message)) ? e.message : 'فشل تنفيذ الأداة، حاول مرة أخرى', model: `tool:${tool}`, cost: 0 };
    }
  };
  let m;
  // memory
  if (/^(وريني ذاكرتك|وريني ذاكرتي|ذاكرتي|شنو بتتذكر عني|ماذا تتذكر عني)\s*[؟?]?\s*$/.test(p)) return run('memory_list', {});
  if ((m = p.match(/^(?:ابحث|فتش|دور) في ذاكرتك عن\s+(.+)$/))) return run('memory_recall', { query: m[1].trim() });
  if ((m = p.match(/^(?:احذف|امسح) من ذاكرتك\s+(\S+)\s*$/))) return run('memory_delete', { id: m[1] });
  if ((m = p.match(/^(?:احفظ في ذاكرتك|خزن في ذاكرتك|تذكر أن|تذكر ان|اذكر أن|اذكر ان|remember that)\s*:?\s*([\s\S]+)$/i))) {
    return run('memory_save', { text: m[1].trim() });
  }
  // calendar / reminder
  if (/^(وريني مواعيدي|مواعيدي|تقويمي|وريني تقويمي|my calendar)\s*[؟?]?\s*$/.test(p)) return run('calendar_list', {});
  if ((m = p.match(/^(?:احذف|امسح) موعد\s+(\S+)\s*$/))) return run('calendar_delete', { id: m[1] });
  if (/^(ذكّرني|ذكرني|remind me)(?=\s|$)/i.test(p)) { // \b is ASCII-only, never matches after Arabic
    const rest = p.replace(/^(ذكّرني|ذكرني|remind me)\s*/i, '');
    const parsed = parsePhrase(rest) || parsePhrase(`كل يوم ${rest}`);
    if (parsed && /كل\s|يومي|أسبوعي|اسبوعي|شهري/.test(rest)) {
      // recurring reminder -> real task via reminder_create semantics
      const next = nextRunIso(parsed.cron);
      const repeat = /أسبوع|اسبوع/.test(rest) ? 'weekly' : 'daily';
      return run('reminder_create', { text: parsed.prompt, time: next, repeat });
    }
    const time = parseTimeAr(rest) || { hour: 9, minute: 0 };
    const dayOffset = /بكرة|باكر|غدًا|غدا|tomorrow/i.test(rest) ? 1 : 0;
    const kp = khartoumParts(new Date(Date.now() + dayOffset * 86400000));
    const iso = new Date(Date.UTC(
      Number(kp.day.slice(0, 4)), kp.month - 1, kp.dom, time.hour, time.minute) - KHARTOUM_OFFSET_MS).toISOString();
    const text = rest
      .replace(/بكرة|باكر|غدًا|غدا|اليوم|tomorrow|today/gi, ' ')
      .replace(time.raw || '', ' ')
      .replace(/^(?:الساعة|ساعة)\s*/, ' ')
      .replace(/\s+/g, ' ').trim() || rest;
    return run('reminder_create', { text, time: iso, repeat: 'once' });
  }
  if ((m = p.match(/^(?:أضف|اضف|ضيف|سجل) (?:موعد|حدث)\s*:?\s*([\s\S]+)$/))) {
    const time = parseTimeAr(m[1]) || { hour: 9, minute: 0 };
    const dayOffset = /بكرة|باكر|غدًا|غدا/.test(m[1]) ? 1 : 0;
    const base = new Date(Date.now() + dayOffset * 86400000);
    const kp = khartoumParts(base);
    const iso = new Date(Date.UTC(Number(kp.day.slice(0, 4)), kp.month - 1, kp.dom, time.hour, time.minute) - KHARTOUM_OFFSET_MS).toISOString();
    const title = m[1].replace(/بكرة|باكر|غدًا|غدا|اليوم/g, ' ').replace(time.raw || '', ' ')
      .replace(/^(?:الساعة|ساعة)\s*/, ' ').replace(/\s+/g, ' ').trim() || m[1];
    return run('calendar_add', { title, time: iso });
  }
  // weather / prayer
  if (/(الطقس|طقس|الجو|درجة الحرارة|weather)/i.test(p) && p.length < 120) {
    return run('weather', { city: cityFromPrompt(p, 'الخرطوم') });
  }
  if (/(مواقيت الصلاة|وقت الصلاة|موعد الصلاة|الأذان|الاذان|prayer times)/i.test(p) && p.length < 120) {
    const city = cityFromPrompt(p, 'الخرطوم');
    return run('prayer_times', { city, country: /خرطوم|أم درمان|ام درمان|بورتسودان|سودان/.test(city) ? 'Sudan' : undefined });
  }
  // currency
  if (/(سعر الدولار|سعر الصرف|حوّل|حول لي|تحويل عملة|كم يساوي|exchange rate|currency)/i.test(p) && p.length < 160) {
    const amount = Number((p.match(/(\d+(?:\.\d+)?)/) || [])[1] || 1);
    const found = [];
    for (const [re, code] of CURRENCY_AR) if (re.test(p) && !found.includes(code)) found.push(code);
    let from = found[0] || 'USD'; let to = found[1] || (from === 'USD' ? 'SDG' : 'USD');
    if (/سعر الدولار/.test(p) && found.length < 2) { from = 'USD'; to = 'SDG'; }
    return run('currency', { amount, from, to });
  }
  // translate: «ترجم X إلى الإنجليزية»
  if ((m = p.match(/^ترجم\s+([\s\S]+?)(?:\s+(?:إلى|الى|لـ|ل)\s+(\S+))?\s*$/))) {
    let to = 'en'; let text = m[1].trim();
    const tail = `${m[2] || ''} ${text.split(/\s+/).slice(-2).join(' ')}`;
    for (const [re, code] of LANG_AR) if (re.test(m[2] || '')) { to = code; break; }
    if (!m[2]) { // «ترجم للإنجليزية: نص» handled below; default en, ar if text is English
      to = /[\u0600-\u06FF]/.test(text) ? 'en' : 'ar';
    }
    void tail;
    if (text) return run('translate', { text, to });
  }
  if ((m = p.match(/^ترجم\s+(?:إلى|الى|لـ|ل)\s*(\S+)\s*:\s*([\s\S]+)$/))) {
    let to = 'en';
    for (const [re, code] of LANG_AR) if (re.test(m[1])) { to = code; break; }
    return run('translate', { text: m[2].trim(), to });
  }
  // news
  if ((m = p.match(/^(?:آخر |اخر )?(?:أخبار|اخبار|news)\s*(?:عن\s+)?([\s\S]*)$/i)) && p.length < 160) {
    const topic = (m[1] || '').trim() || 'السودان';
    return run('news_search', { query: topic });
  }
  // places
  if (/(أين يقع|اين يقع|ابحث عن مكان|دور على مكان|عنوان|خريطة)/i.test(p) && p.length < 160) {
    const q = p.replace(/أين يقع|اين يقع|ابحث عن مكان|دور على مكان|عنوان|خريطة|شنو|وين/g, ' ')
      .replace(/\s+/g, ' ').trim();
    if (q) return run('places_search', { query: q });
  }
  return null;
}


// ---------- connect-link system (port of src/connect.js to D1/WebCrypto) ----------
// Signed expiring links (HMAC, CONNECT_SECRET or SESSION_SECRET) + 8-char
// codes. Secrets AES-GCM encrypted at rest (byokEncrypt), masked in every
// response, never written to audit_log. Webhook secret / MCP token shown
// exactly once at creation; MCP token stored as SHA-256 hash only.
const LINK_TYPES = ['oauth', 'api_key', 'webhook', 'mcp', 'channel', 'rest'];
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O/1/I/L
const SERVICE_CATALOG = {
  github: { name_ar: 'جيت هب', type: 'oauth', aliases: ['github', 'جيت هب', 'قيت هب', 'جيتهب', 'قيث هب', 'جيثب', 'جيت هاب', 'قيت هاب'], note: 'تسجيل دخول OAuth بحساب GitHub — لا يحتاج مفتاحاً.' },
  google: { name_ar: 'جوجل', type: 'oauth', aliases: ['google', 'جوجل', 'قوقل', 'جيميل', 'gmail', 'ايميل', 'إيميل', 'بريد', 'بريد إلكتروني', 'email'], note: 'تسجيل دخول OAuth بحساب Google — لا يحتاج مفتاحاً.' },
  openrouter: { name_ar: 'OpenRouter', type: 'api_key', aliases: ['openrouter', 'اوبن راوتر', 'أوبن راوتر'], note: 'أنشئ مفتاحاً مجانياً من openrouter.ai ثم الصقه في صفحة الربط.' },
  groq: { name_ar: 'جروك', type: 'api_key', aliases: ['groq', 'جروك', 'قروك'], note: 'أنشئ مفتاحاً مجانياً من console.groq.com ثم الصقه في صفحة الربط.' },
  tavily: { name_ar: 'تافيلي', type: 'api_key', aliases: ['tavily', 'تافيلي'], note: 'بحث ويب للذكاء الاصطناعي — أنشئ مفتاحاً من app.tavily.com ثم الصقه في صفحة الربط.' },
  firecrawl: { name_ar: 'فاير كرول', type: 'api_key', aliases: ['firecrawl', 'فاير كرول', 'فايركرول'], note: 'زحف واستخراج صفحات الويب — أنشئ مفتاحاً من firecrawl.dev ثم الصقه في صفحة الربط.' },
  telegram: { name_ar: 'تيليجرام', type: 'channel', aliases: ['telegram', 'تيليجرام', 'تليغرام', 'تلغرام'], note: 'افتح رابط البوت واضغط Start — يتم الربط برمز الاقتران.' },
  whatsapp: { name_ar: 'واتساب', type: 'channel', aliases: ['whatsapp', 'واتساب', 'وتساب'], note: 'ربط يدوي للمالك فقط من الأجهزة المرتبطة الرسمية — الأتمتة غير الرسمية تعرّض الرقم للحظر.' },
  webhook: { name_ar: 'ويبهوك', type: 'webhook', aliases: ['webhook', 'ويبهوك', 'ويب هوك'], note: 'رابط استقبال أحداث من أي خدمة خارجية، موقّع بـ HMAC-SHA256.' },
  mcp: { name_ar: 'MCP', type: 'mcp', aliases: ['mcp', 'ام سي بي', 'إم سي بي'], note: 'نقطة MCP خاصة بك تربطها بأدوات خارجية بتوكن خاص.' },
  'custom-rest': { name_ar: 'خدمة REST مخصصة', type: 'rest', aliases: ['custom-rest', 'custom rest', 'rest', 'ريست', 'خدمة مخصصة', 'api مخصص'], note: 'عرّف أي خدمة REST برابطها ونقاطها وتتحول إلى أدوات يستدعيها الوكيل.' },
};
const OAUTH_PROVIDERS = {
  google: {
    name_ar: 'جوجل', clientIdEnv: 'GOOGLE_CLIENT_ID', clientSecretEnv: 'GOOGLE_CLIENT_SECRET',
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    defaultScopes: ['openid', 'email', 'profile', 'https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send'],
    setupStep: 'ربط جوجل بيجهز من الإدارة، جرب بعد شوية أو كلم الدعم.',
    extraAuthParams: { access_type: 'offline', prompt: 'consent' },
  },
  github: {
    name_ar: 'جيت هب', clientIdEnv: 'GITHUB_CLIENT_ID', clientSecretEnv: 'GITHUB_CLIENT_SECRET',
    authorizeUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    defaultScopes: ['read:user', 'user:email', 'repo'],
    setupStep: 'ربط جيت هب بيجهز من الإدارة، جرب بعد شوية أو كلم الدعم.',
    extraAuthParams: {},
  },
};
function normalizeArabic(s) {
  return String(s || '').toLowerCase()
    .replace(/[ً-ٰٟ]/g, '').replace(/ـ/g, '')
    .replace(/[إأآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
    .replace(/\s+/g, ' ').trim();
}
// «اصنع لي رابط ربط GitHub» -> {type:'oauth',service:'github'}; null if none.
function parseConnectCommand(prompt) {
  const text = normalizeArabic(prompt);
  if (!text) return null;
  if (!/(رابط\s*ربط|اربط|نربط|ربط|وصل|تدير|ادير|إدارة|حسابي|حساباتي|تطبيقاتي|connect|link)/.test(text)) return null;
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
const maskKey = (k) => (k ? `••••${String(k).slice(-4)}` : null);
const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g,
  (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function connectSecret(env) {
  const s = env.CONNECT_SECRET || env.SESSION_SECRET;
  if (!s) {
    const e = new Error('نظام الربط غير مفعّل: ناقص CONNECT_SECRET أو SESSION_SECRET في أسرار الـWorker');
    e.status = 501; throw e;
  }
  return s;
}
async function hmacKey(env) {
  return crypto.subtle.importKey('raw', enc.encode(connectSecret(env)),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
async function signToken(env, payload) {
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(env), enc.encode(body));
  return `${body}.${b64url(new Uint8Array(sig))}`;
}
async function verifyToken(env, token) {
  const [body, sig] = String(token || '').split('.');
  if (!body || !sig) return null;
  let sigBytes;
  try { sigBytes = unb64(sig.replace(/-/g, '+').replace(/_/g, '/')); } catch { return null; }
  const ok = await crypto.subtle.verify('HMAC', await hmacKey(env), sigBytes, enc.encode(body))
    .catch(() => false);
  if (!ok) return null;
  try {
    const payload = JSON.parse(dec.decode(unb64(body.replace(/-/g, '+').replace(/_/g, '/'))));
    if (payload.exp && payload.exp * 1000 < Date.now()) return null;
    return payload;
  } catch { return null; }
}
async function audit(env, userId, event, detail = {}) {
  try {
    const clean = {};
    for (const [k, v] of Object.entries(detail)) {
      if (!/secret|token|key|password|auth/i.test(k)) clean[k] = v;
    }
    await env.DB.prepare('INSERT INTO audit_log (user_id,event,detail,created_at) VALUES (?,?,?,?)')
      .bind(userId ?? null, event, JSON.stringify(clean).slice(0, 1000), nowIso()).run();
  } catch { /* audit is best effort, never blocks the action */ }
}
function randomCode(len = 8) {
  const bytes = randBytes(len); let out = '';
  for (let i = 0; i < len; i++) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}
async function createConnectLink(env, user, { type, service, scopes = [], ttlMinutes = 15, origin = '' } = {}) {
  if (!LINK_TYPES.includes(type)) throw new Error(`نوع ربط غير معروف: ${type} (المتاح: ${LINK_TYPES.join(', ')})`);
  const svc = service || (type === 'webhook' ? 'webhook' : type === 'mcp' ? 'mcp' : type === 'rest' ? 'custom-rest' : null);
  if (!svc) throw new Error('service مطلوب لهذا النوع (مثل github أو google أو openrouter)');
  const ttl = Math.min(Math.max(Number(ttlMinutes) || 15, 5), 1440);
  let code = randomCode(8);
  for (let i = 0; i < 5; i++) {
    const clash = await env.DB.prepare('SELECT id FROM connect_links WHERE code=? AND revoked_at IS NULL')
      .bind(code).first();
    if (!clash) break;
    code = randomCode(8);
  }
  const id = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + ttl * 60000);
  const token = await signToken(env, {
    lid: id, uid: user.id, type, service: svc,
    exp: Math.floor(expiresAt.getTime() / 1000), nonce: randId(),
  });
  await env.DB.prepare(
    `INSERT INTO connect_links (id,code,token_hash,user_id,type,service,scopes,single_use,expires_at,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .bind(id, code, await sha256Hex(token), user.id, type, svc,
      JSON.stringify(Array.isArray(scopes) ? scopes : [scopes]),
      ['api_key', 'oauth', 'channel'].includes(type) ? 1 : 0,
      expiresAt.toISOString(), nowIso()).run();
  await audit(env, user.id, 'link_create', { linkId: id, type, service: svc });
  const url = `${origin}/connect/${code}`;
  return { url, code, token, type, service: svc, expires_at: expiresAt.toISOString(), qr_payload: url };
}
async function findLink(env, tokenOrCode) {
  const input = String(tokenOrCode || '').trim();
  if (!input) return null;
  if (input.includes('.')) {
    const payload = await verifyToken(env, input);
    if (!payload?.lid) return null;
    const link = await env.DB.prepare('SELECT * FROM connect_links WHERE id=?').bind(payload.lid).first();
    if (!link || !timingSafeEqual(link.token_hash || '', await sha256Hex(input))) return null;
    return link;
  }
  return env.DB.prepare('SELECT * FROM connect_links WHERE code=?').bind(input.toUpperCase()).first();
}
async function validateLink(env, tokenOrCode) {
  const link = await findLink(env, tokenOrCode);
  if (!link) throw new Error('رابط الربط غير موجود أو غير صالح');
  if (link.revoked_at) throw new Error('تم إلغاء رابط الربط هذا');
  if (link.used_at) throw new Error('رابط الربط هذا مستخدم من قبل — اطلب رابطاً جديداً');
  if (Date.now() > Date.parse(link.expires_at)) throw new Error('انتهت صلاحية رابط الربط — اطلب رابطاً جديداً');
  return link;
}
async function consumeLink(env, link) {
  if (link.single_use) {
    await env.DB.prepare('UPDATE connect_links SET used_at=? WHERE id=? AND used_at IS NULL')
      .bind(nowIso(), link.id).run();
  }
}
function publicConnection(c, origin = '') {
  const out = {
    id: c.id, type: c.type, service: c.service, name: c.name || null,
    status: c.status, scopes: safeJson(c.scopes, []),
    masked_key: c.masked_key || null, base_url: c.base_url || null,
    model: c.model || null, created_at: c.created_at, updated_at: c.updated_at,
    last_event_at: c.last_event_at || null,
  };
  if (c.type === 'webhook') out.url = `${origin}/hooks/${c.id}`;
  if (c.type === 'mcp') out.url = `${origin}/mcp`;
  if (c.type === 'rest') {
    out.endpoints = safeJson(c.endpoints, []).map((e) => ({
      name: e.name, method: e.method, path: e.path, description: e.description || null,
    }));
  }
  if (c.type === 'channel') { out.channel = c.service; out.external_id = c.external_id ? maskKey(c.external_id) : null; }
  return out;
}
async function addConnection(env, conn) {
  const cnt = await env.DB.prepare('SELECT COUNT(*) AS c FROM connections WHERE user_id=?')
    .bind(conn.user_id).first();
  if (cnt.c >= 100) throw new Error('وصلت حد الاتصالات (100) — احذف اتصال قديم أول');
  const row = {
    id: crypto.randomUUID(), name: null, status: 'connected', scopes: '[]',
    masked_key: null, base_url: null, model: null, encrypted: null,
    token_hash: null, auth_type: null, endpoints: null, external_id: null,
    created_at: nowIso(), updated_at: nowIso(), last_event_at: null, ...conn,
  };
  await env.DB.prepare(
    `INSERT INTO connections (id,user_id,type,service,name,status,scopes,masked_key,base_url,model,
     encrypted,token_hash,auth_type,endpoints,external_id,created_at,updated_at,last_event_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(row.id, row.user_id, row.type, row.service, row.name, row.status, row.scopes,
      row.masked_key, row.base_url, row.model, row.encrypted, row.token_hash,
      row.auth_type, row.endpoints, row.external_id, row.created_at, row.updated_at,
      row.last_event_at).run();
  return row;
}
async function createWebhookConn(env, user, name, origin) {
  const secret = `whsec_${b64url(randBytes(24))}`;
  const conn = await addConnection(env, {
    user_id: user.id, type: 'webhook', service: 'webhook', name: name || 'ويبهوك',
    masked_key: maskKey(secret), encrypted: await byokEncrypt(env, { secret }),
  });
  await env.DB.prepare(
    'INSERT INTO webhooks (id,user_id,name,secret_enc,masked_key,created_at) VALUES (?,?,?,?,?,?)')
    .bind(conn.id, user.id, conn.name, conn.encrypted, conn.masked_key, nowIso()).run();
  await audit(env, user.id, 'connect', { connectionId: conn.id, type: 'webhook', service: 'webhook' });
  // secret returned ONCE here, to the owner; only masked afterwards.
  return { id: conn.id, url: `${origin}/hooks/${conn.id}`, secret, name: conn.name, masked_key: conn.masked_key };
}
async function createMcpConn(env, user, origin) {
  const token = `tkmcp_${b64url(randBytes(24))}`;
  const conn = await addConnection(env, {
    user_id: user.id, type: 'mcp', service: 'mcp', name: 'MCP',
    masked_key: maskKey(token), token_hash: await sha256Hex(token),
  });
  await audit(env, user.id, 'connect', { connectionId: conn.id, type: 'mcp', service: 'mcp' });
  const url = `${origin}/mcp`;
  return {
    id: conn.id, url, token, masked_key: conn.masked_key, // token shown ONCE
    manifest: {
      name: 'وكيل TAKER MCP', version: VERSION, protocolVersion: '2025-03-26',
      transport: 'streamable-http', url,
      auth: { type: 'bearer', header: 'Authorization: Bearer <token>' },
      capabilities: { tools: {} },
      tools: mcpToolList().map((t) => ({ name: t.name, description: t.description })),
    },
  };
}
function mcpToolList() {
  const props = {
    weather: { city: { type: 'string' } }, prayer_times: { city: { type: 'string' }, country: { type: 'string' } },
    currency: { amount: { type: 'number' }, from: { type: 'string' }, to: { type: 'string' } },
    translate: { text: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' } },
    news_search: { query: { type: 'string' } }, places_search: { query: { type: 'string' } },
    memory_save: { text: { type: 'string' } }, memory_recall: { query: { type: 'string' } },
    memory_delete: { id: { type: 'string' } },
    calendar_add: { title: { type: 'string' }, time: { type: 'string' } },
    calendar_delete: { id: { type: 'string' } },
    reminder_create: { text: { type: 'string' }, time: { type: 'string' }, repeat: { type: 'string' } },
    csv_analyze: { content: { type: 'string' } }, document_read: { content: { type: 'string' }, format: { type: 'string' } },
    image_edit_hook: { prompt: { type: 'string' } },
  };
  const fallback = Object.keys(KEY_GATED).concat(Object.keys(props),
    ['memory_list', 'calendar_list', 'text_to_speech', 'webhook_send', 'mcp_tools_list', 'mcp_call']);
  const source = EXTRA_TOOLS.length ? EXTRA_TOOLS : [...new Set(fallback)].map((id) => ({ id, description_ar: id }));
  return source.map((t) => ({
    name: t.id,
    description: t.description_ar || t.name_ar || t.id,
    inputSchema: { type: 'object', properties: props[t.id] || {}, additionalProperties: true },
  }));
}
async function createRestConn(env, user, body, origin) {
  const name = String(body.name || '').trim();
  const baseUrl = String(body.baseUrl || body.base_url || '').trim().replace(/\/+$/, '');
  const authType = body.authType || body.auth_type || 'none';
  if (!name) throw new Error('اسم الموصّل مطلوب');
  if (!['none', 'api_key', 'bearer', 'basic'].includes(authType)) {
    throw new Error(`نوع مصادقة غير مدعوم: ${authType}`);
  }
  if (!validatePublicUrl(baseUrl)) {
    throw new Error('ممنوع (SSRF): رابط الخدمة لازم يكون http/https عام، ما محلي/خاص/ميتاداتا');
  }
  let endpoints = body.endpoints;
  if (typeof endpoints === 'string') endpoints = safeJson(endpoints, null);
  if (!Array.isArray(endpoints) || !endpoints.length) {
    endpoints = [{ name: 'call', method: 'GET', path: '/', description: 'نقطة افتراضية' }];
  }
  for (const e of endpoints) {
    if (!e.name || !e.method || !e.path) throw new Error('كل نقطة تحتاج name و method و path');
    if (!/^(GET|POST|PUT|PATCH|DELETE)$/i.test(e.method)) throw new Error(`طريقة HTTP غير مدعومة: ${e.method}`);
  }
  const authValue = body.authValue ?? body.auth_value ?? null;
  const conn = await addConnection(env, {
    user_id: user.id, type: 'rest', service: 'custom-rest', name,
    masked_key: typeof authValue === 'string' && authValue ? maskKey(authValue) : null,
    base_url: baseUrl, auth_type: authType,
    endpoints: JSON.stringify(endpoints.map((e) => ({
      name: String(e.name), method: String(e.method).toUpperCase(),
      path: String(e.path).startsWith('/') ? String(e.path) : `/${e.path}`,
      description: e.description || null,
    }))),
    encrypted: await byokEncrypt(env, {
      authValue, authHeaderName: body.authHeaderName || body.auth_header_name || null,
      headers: (body.headers && typeof body.headers === 'object') ? body.headers : {},
    }),
  });
  await audit(env, user.id, 'connect', { connectionId: conn.id, type: 'rest', service: 'custom-rest', name });
  return publicConnection(conn, origin);
}
async function callRestConn(env, user, conn, body) {
  const endpoints = safeJson(conn.endpoints, []);
  let endpoint = endpoints.find((e) => e.name === (body.endpoint || body.endpoint_name));
  if (!endpoint && body.path) {
    endpoint = { name: 'adhoc', method: String(body.method || 'GET').toUpperCase(), path: String(body.path) };
  }
  if (!endpoint) throw new Error(`النقطة غير موجودة: ${body.endpoint || ''} (المتاح: ${endpoints.map((e) => e.name).join(', ')})`);
  const params = { ...(body.params || body.arguments || {}) };
  const pathPart = endpoint.path.replace(/\{(\w+)\}/g, (_, k) => {
    if (params[k] === undefined) throw new Error(`معامل المسار مفقود: ${k}`);
    const v = encodeURIComponent(String(params[k])); delete params[k]; return v;
  });
  const url = new URL(conn.base_url + (pathPart.startsWith('/') ? pathPart : `/${pathPart}`));
  if (!validatePublicUrl(url.toString())) throw new Error('ممنوع (SSRF): الرابط النهائي غير عام');
  let secret = {};
  try { secret = conn.encrypted ? await byokDecrypt(env, conn.encrypted) : {}; } catch { secret = {}; }
  const headers = { accept: 'application/json', ...(secret.headers || {}) };
  if (conn.auth_type === 'api_key' && secret.authValue) headers[secret.authHeaderName || 'x-api-key'] = secret.authValue;
  else if (conn.auth_type === 'bearer' && secret.authValue) headers.authorization = `Bearer ${secret.authValue}`;
  else if (conn.auth_type === 'basic' && secret.authValue) {
    const raw = typeof secret.authValue === 'string' ? secret.authValue
      : `${secret.authValue.username || ''}:${secret.authValue.password || ''}`;
    headers.authorization = `Basic ${b64(enc.encode(raw))}`;
  }
  const method = endpoint.method.toUpperCase();
  const init = { method, headers };
  if (method === 'GET' || method === 'DELETE') {
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  } else if (Object.keys(params).length) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(params);
  }
  const page = await safeFetch(url.toString(), init, { maxBytes: 512 * 1024 });
  let data; try { data = JSON.parse(page.text); } catch { data = page.text; }
  await env.DB.prepare('UPDATE connections SET last_event_at=?,updated_at=? WHERE id=?')
    .bind(nowIso(), nowIso(), conn.id).run();
  await audit(env, user.id, 'rest_call', { connectionId: conn.id, endpoint: endpoint.name, status: page.status });
  return { status: page.status, ok: page.status < 400, data, truncated: page.text.length >= 512 * 1024 };
}
async function testConnection(env, user, conn) {
  const probeUrl = conn.type === 'rest' ? conn.base_url
    : (conn.type === 'api_key' && conn.base_url ? conn.base_url : null);
  let result;
  if (probeUrl) {
    const t0 = Date.now();
    try {
      if (!validatePublicUrl(probeUrl)) throw new Error('ممنوع (SSRF): الرابط غير عام');
      const page = await safeFetch(probeUrl, { method: 'GET' }, { maxBytes: 4096 });
      result = { ok: page.status < 500, status: page.status, latency_ms: Date.now() - t0, live: true };
    } catch (e) {
      result = { ok: false, status: null, latency_ms: Date.now() - t0, live: true, error: e.message };
    }
  } else {
    result = {
      ok: conn.status === 'connected', status: null, live: false,
      detail: 'لا يوجد فحص حي لهذا النوع — الحالة من السجل فقط.',
    };
  }
  await audit(env, user.id, 'test', { connectionId: conn.id, type: conn.type, ok: result.ok });
  return { connectionId: conn.id, type: conn.type, service: conn.service, ...result };
}

// ---- /api/connections* (session auth) ----
async function handleConnections(env, request, user, rest, origin) {
  const method = request.method;
  const fail = (e) => err(/[\u0600-\u06FF]/.test(String(e.message)) ? e.message : 'فشل عملية الربط', e.status || 400);
  try {
    if (rest.length === 0 && method === 'GET') {
      const rows = await env.DB.prepare('SELECT * FROM connections WHERE user_id=? ORDER BY created_at DESC')
        .bind(user.id).all();
      const links = await env.DB.prepare(
        `SELECT id,code,type,service,expires_at,used_at,revoked_at,created_at FROM connect_links
         WHERE user_id=? AND revoked_at IS NULL AND used_at IS NULL AND expires_at>? ORDER BY created_at DESC LIMIT 20`)
        .bind(user.id, nowIso()).all();
      return json({
        connections: rows.results.map((c) => publicConnection(c, origin)),
        pending_links: links.results.map((l) => ({ ...l, url: `${origin}/connect/${l.code}` })),
        catalog: Object.entries(SERVICE_CATALOG).map(([service, i]) => ({
          service, name_ar: i.name_ar, type: i.type, note: i.note,
        })),
      });
    }
    if (rest[0] === 'audit' && method === 'GET') {
      const rows = await env.DB.prepare(
        'SELECT id,event,detail,created_at FROM audit_log WHERE user_id=? ORDER BY id DESC LIMIT 100')
        .bind(user.id).all();
      return json({ audit: rows.results.map((r) => ({ ...r, detail: safeJson(r.detail, {}) })) });
    }
    if (rest[0] === 'link' && method === 'POST') {
      if (!(await rateLimit(env, `link:${user.id}`, 30, 3600))) return err('روابط كتيرة، حاول بعد ساعة', 429);
      const { body, error } = await readBody(request);
      if (error) return error;
      let { type, service } = body;
      if (service && SERVICE_CATALOG[service] && !type) type = SERVICE_CATALOG[service].type;
      const link = await createConnectLink(env, user, {
        type, service, scopes: body.scopes || [],
        ttlMinutes: body.ttlMinutes ?? body.ttl_minutes ?? 15, origin,
      });
      return json({ ok: true, ...link }, 201);
    }
    if (rest[0] === 'webhook' && method === 'POST') {
      const { body, error } = await readBody(request);
      if (error) return error;
      return json({ ok: true, ...(await createWebhookConn(env, user, body.name, origin)) }, 201);
    }
    if (rest[0] === 'mcp' && method === 'POST') {
      return json({ ok: true, ...(await createMcpConn(env, user, origin)) }, 201);
    }
    if (rest[0] === 'rest' && method === 'POST') {
      const { body, error } = await readBody(request);
      if (error) return error;
      return json({ ok: true, connection: await createRestConn(env, user, body, origin) }, 201);
    }
    const id = rest[0];
    const conn = id ? await env.DB.prepare('SELECT * FROM connections WHERE id=? AND user_id=?')
      .bind(id, user.id).first() : null;
    if (rest.length === 1 && method === 'DELETE') {
      if (!conn) return err('الاتصال غير موجود', 404);
      await env.DB.batch([
        env.DB.prepare('DELETE FROM webhook_events WHERE hook_id=?').bind(id),
        env.DB.prepare('DELETE FROM webhooks WHERE id=?').bind(id),
        env.DB.prepare('DELETE FROM connections WHERE id=?').bind(id),
      ]);
      await audit(env, user.id, 'disconnect', { connectionId: id, type: conn.type, service: conn.service });
      return json({ ok: true, id });
    }
    if (!conn) return err('الاتصال غير موجود', 404);
    if (rest[1] === 'test' && method === 'POST') return json({ ok: true, ...(await testConnection(env, user, conn)) });
    if (rest[1] === 'call' && method === 'POST') {
      if (conn.type !== 'rest') return err('الاستدعاء المباشر لموصّلات REST فقط');
      const { body, error } = await readBody(request);
      if (error) return error;
      return json({ ok: true, ...(await callRestConn(env, user, conn, body)) });
    }
    if (rest[1] === 'events' && method === 'GET') {
      const rows = await env.DB.prepare(
        'SELECT id,payload,signature_ok,created_at FROM webhook_events WHERE hook_id=? ORDER BY id DESC LIMIT 50')
        .bind(id).all();
      return json({
        events: rows.results.map((r) => ({
          id: r.id, payload: safeJson(r.payload, r.payload),
          signature_ok: !!r.signature_ok, created_at: r.created_at,
        })),
      });
    }
    return err('غير موجود', 404);
  } catch (e) { return fail(e); }
}

// ---- public connect page + completion ----
function connectPageHtml(title, inner) {
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escHtml(title)} — وكيل TAKER</title>
<style>body{font-family:system-ui,sans-serif;background:#0b1220;color:#e8eef7;margin:0;padding:24px}
.card{max-width:480px;margin:40px auto;background:#131c2e;border:1px solid #24334d;border-radius:16px;padding:24px}
h1{font-size:20px;margin:0 0 8px}p{color:#a9b8cc;line-height:1.7}
label{display:block;margin:14px 0 6px;font-size:14px}
input{width:100%;box-sizing:border-box;padding:12px;border-radius:10px;border:1px solid #33465f;background:#0b1220;color:#fff}
button,a.btn{display:block;width:100%;box-sizing:border-box;text-align:center;margin-top:18px;padding:13px;border:0;border-radius:10px;background:#2563eb;color:#fff;font-size:16px;cursor:pointer;text-decoration:none}
code{background:#0b1220;padding:2px 6px;border-radius:6px;direction:ltr;display:inline-block;word-break:break-all}
.warn{color:#fbbf24}.ok{color:#34d399}.err{color:#f87171}</style></head>
<body><div class="card">${inner}</div></body></html>`;
}
function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
      ...SECURITY_HEADERS,
      // No JS on connect pages at all: plain form posts only.
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://github.com; base-uri 'none'; frame-ancestors 'none'",
    },
  });
}
async function handleConnectPage(env, code, origin) {
  let link;
  try { link = await validateLink(env, code); }
  catch (e) {
    return htmlResponse(connectPageHtml('رابط ربط', `<h1>رابط الربط</h1><p class="err">${escHtml(e.message)}</p>`), 400);
  }
  await audit(env, link.user_id, 'link_redeem', { linkId: link.id, type: link.type, service: link.service });
  const info = SERVICE_CATALOG[link.service] || {};
  const nameAr = info.name_ar || link.service;
  const head = `<h1>ربط ${escHtml(nameAr)}</h1><p>${escHtml(info.note || '')}</p>
    <p>الرابط صالح حتى <code>${escHtml(link.expires_at)}</code>${link.single_use ? ' ولمرة واحدة فقط' : ''}.</p>`;
  const action = `/connect/${escHtml(link.code)}/complete`;
  let inner;
  if (link.type === 'api_key') {
    inner = `${head}<form method="post" action="${action}">
      <label>مفتاح API</label><input name="api_key" type="password" required autocomplete="off" placeholder="الصق المفتاح هنا">
      <label>رابط الخدمة (اختياري)</label><input name="base_url" type="url" placeholder="https://...">
      <label>النموذج (اختياري)</label><input name="model" type="text">
      <button type="submit">ربط الآن</button></form>
      <p>المفتاح بيتحفظ مشفّر (AES-GCM) وما بيظهر تاني أبدًا — بس آخر 4 حروف مقنّعة.</p>`;
  } else if (link.type === 'oauth') {
    inner = `${head}<a class="btn" href="/auth/${escHtml(link.service)}/start?link=${escHtml(link.code)}">تسجيل الدخول بـ ${escHtml(nameAr)}</a>
      <p>حيتم تحويلك لصفحة ${escHtml(nameAr)} الرسمية، وبعد الموافقة ترجع هنا والربط يكتمل تلقائيًا.</p>`;
  } else if (link.type === 'webhook') {
    inner = `${head}<form method="post" action="${action}">
      <label>اسم الويبهوك</label><input name="name" type="text" placeholder="ويبهوك">
      <button type="submit">إنشاء رابط الاستقبال</button></form>
      <p>حيظهر ليك رابط الاستقبال والسر مرة واحدة فقط — احفظهم.</p>`;
  } else if (link.type === 'mcp') {
    inner = `${head}<form method="post" action="${action}">
      <button type="submit">إنشاء نقطة MCP والتوكن</button></form>
      <p>التوكن حيظهر مرة واحدة فقط — احفظه. نقطة MCP: <code>${escHtml(origin)}/mcp</code></p>`;
  } else if (link.type === 'rest') {
    inner = `${head}<form method="post" action="${action}">
      <label>اسم الخدمة</label><input name="name" type="text" required>
      <label>رابط الخدمة الأساسي</label><input name="base_url" type="url" required placeholder="https://api.example.com">
      <label>مفتاح/توكن المصادقة (اختياري)</label><input name="auth_value" type="password" autocomplete="off">
      <button type="submit">ربط الخدمة</button></form>
      <p>الرابط لازم يكون عام (http/https) — العناوين المحلية/الخاصة محظورة.</p>`;
  } else if (link.type === 'channel' && link.service === 'telegram') {
    const username = env.TELEGRAM_BOT_USERNAME;
    inner = username
      ? `${head}<a class="btn" href="https://t.me/${escHtml(String(username).replace(/^@/, ''))}?start=${escHtml(link.code)}">فتح البوت في تيليغرام</a>
         <p>اضغط Start في البوت ليتم الربط برمز الاقتران <code>${escHtml(link.code)}</code>.</p>`
      : `${head}<p class="warn">ربط تيليغرام غير مفعّل بعد: ناقص TELEGRAM_BOT_USERNAME في أسرار الـWorker (اسم مستخدم البوت بدون @).</p>`;
  } else if (link.type === 'channel' && link.service === 'whatsapp') {
    inner = `${head}<p class="warn">تحذير: ربط واتساب بأدوات غير رسمية أو أتمتة قد يعرّض رقمك للحظر الدائم. لا يوجد ربط تلقائي هنا.</p>
      <p>الربط للمالك فقط ومن جهازه هو، عبر «الأجهزة المرتبطة» الرسمية داخل تطبيق واتساب فقط. لا تشارك رمز الاقتران <code>${escHtml(link.code)}</code> مع أي شخص.</p>`;
  } else {
    inner = `${head}<p>نوع الربط: <code>${escHtml(link.type)}</code> — الخدمة: <code>${escHtml(link.service)}</code></p>`;
  }
  return htmlResponse(connectPageHtml(`ربط ${nameAr}`, inner));
}
async function completeConnect(env, link, body, origin) {
  const owner = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(link.user_id).first();
  if (!owner) throw new Error('صاحب الرابط غير موجود');
  if (link.type === 'api_key') {
    const key = String(body.api_key || body.apiKey || '').trim();
    if (!key) throw new Error('مفتاح API مطلوب');
    const conn = await addConnection(env, {
      user_id: owner.id, type: 'api_key', service: link.service,
      scopes: link.scopes, masked_key: maskKey(key),
      base_url: body.base_url || body.baseUrl || null, model: body.model || null,
      encrypted: await byokEncrypt(env, { apiKey: key }),
    });
    await consumeLink(env, link);
    await audit(env, owner.id, 'connect', { connectionId: conn.id, type: 'api_key', service: link.service });
    return { connection: publicConnection(conn, origin), message_ar: `اتربط ${link.service} بنجاح. المفتاح محفوظ مشفّر ومقنّع: ${conn.masked_key}` };
  }
  if (link.type === 'oauth') {
    return { redirect: `/auth/${link.service}/start?link=${link.code}`, message_ar: 'كمّل تسجيل الدخول عند الخدمة' };
  }
  if (link.type === 'webhook') {
    const wh = await createWebhookConn(env, owner, body.name, origin);
    return { ...wh, message_ar: 'اتعمل الويبهوك. احفظ الرابط والسر — السر بيظهر مرة واحدة بس. وقّع الطلبات بـ HMAC-SHA256 في هيدر x-taker-signature بصيغة sha256=<hex>' };
  }
  if (link.type === 'mcp') {
    const mcp = await createMcpConn(env, owner, origin);
    return { ...mcp, message_ar: 'اتعملت نقطة MCP. احفظ التوكن — بيظهر مرة واحدة بس.' };
  }
  if (link.type === 'rest') {
    const conn = await createRestConn(env, owner, {
      name: body.name, base_url: body.base_url || body.baseUrl,
      authType: body.auth_value ? 'bearer' : 'none', authValue: body.auth_value || null,
      endpoints: body.endpoints,
    }, origin);
    return { connection: conn, message_ar: `اتربطت خدمة REST «${conn.name}» بنجاح.` };
  }
  if (link.type === 'channel') {
    if (link.service === 'whatsapp') {
      throw new Error('واتساب ربط يدوي للمالك فقط من الأجهزة المرتبطة الرسمية — لا تأكيد تلقائي (خطر حظر)');
    }
    if (!body.external_id) throw new Error('الاقتران بيكتمل من البوت نفسه بعد ضغط Start، ما من الصفحة دي');
    const conn = await addConnection(env, {
      user_id: owner.id, type: 'channel', service: link.service,
      scopes: link.scopes, external_id: String(body.external_id),
    });
    await consumeLink(env, link);
    await audit(env, owner.id, 'connect', { connectionId: conn.id, type: 'channel', service: link.service });
    return { connection: publicConnection(conn, origin), message_ar: 'اكتمل اقتران القناة بنجاح.' };
  }
  throw new Error(`نوع ربط غير مدعوم للإكمال: ${link.type}`);
}
async function handleConnectComplete(env, request, code, origin) {
  if (!(await rateLimit(env, `connect:${clientIp(request)}:${code}`, 20, 900))) {
    return err('محاولات كتيرة، حاول بعد 15 دقيقة', 429);
  }
  const isForm = (request.headers.get('content-type') || '').includes('form');
  let body = {};
  if (isForm) {
    const fd = await request.formData().catch(() => null);
    if (fd) for (const [k, v] of fd.entries()) body[k] = String(v);
  } else {
    const parsed = await readBody(request);
    if (parsed.error) return parsed.error;
    body = parsed.body;
  }
  try {
    const link = await validateLink(env, code);
    const result = await completeConnect(env, link, body, origin);
    if (result.redirect) {
      if (isForm) return Response.redirect(`${origin}${result.redirect}`, 302);
      return json({ ok: true, ...result });
    }
    if (isForm) {
      const secretLine = result.secret ? `<p>السر (مرة واحدة بس): <code>${escHtml(result.secret)}</code></p>` : '';
      const tokenLine = result.token ? `<p>التوكن (مرة واحدة بس): <code>${escHtml(result.token)}</code></p>` : '';
      const urlLine = result.url ? `<p>الرابط: <code>${escHtml(result.url)}</code></p>` : '';
      return htmlResponse(connectPageHtml('اكتمل الربط',
        `<h1 class="ok">اكتمل الربط</h1><p>${escHtml(result.message_ar || 'تمام')}</p>${urlLine}${secretLine}${tokenLine}`));
    }
    return json({ ok: true, ...result }, 201);
  } catch (e) {
    const msg = /[\u0600-\u06FF]/.test(String(e.message)) ? e.message : 'فشل إكمال الربط';
    if (isForm) return htmlResponse(connectPageHtml('فشل الربط', `<h1 class="err">فشل الربط</h1><p>${escHtml(msg)}</p>`), e.status || 400);
    return err(msg, e.status || 400);
  }
}

// ---- inbound webhook receiver ----
async function handleHook(env, request, id) {
  if (!(await rateLimit(env, `hook:${id}`, 120, 60))) return err('طلبات كتيرة', 429);
  const hook = await env.DB.prepare('SELECT * FROM webhooks WHERE id=?').bind(id).first();
  if (!hook) return err('الويبهوك غير موجود', 404);
  const raw = await request.text();
  if (enc.encode(raw).length > 256 * 1024) return err('حجم الطلب كبير جدًا', 413);
  const sigHeader = request.headers.get('x-taker-signature') || request.headers.get('x-signature') || '';
  let secret = null;
  try { secret = (await byokDecrypt(env, hook.secret_enc)).secret; } catch { secret = null; }
  let ok = false;
  if (secret && sigHeader) {
    const key = await crypto.subtle.importKey('raw', enc.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = await crypto.subtle.sign('HMAC', key, enc.encode(raw));
    const expected = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
    ok = timingSafeEqual(sigHeader.trim().replace(/^sha256=/i, '').toLowerCase(), expected);
  }
  if (!ok) return err('توقيع الويبهوك غير صالح', 401);
  const ins = await env.DB.prepare(
    'INSERT INTO webhook_events (hook_id,user_id,payload,signature_ok,created_at) VALUES (?,?,?,?,?)')
    .bind(id, hook.user_id, raw.slice(0, 65536), 1, nowIso()).run();
  // Keep only the latest 50 events per hook.
  await env.DB.prepare(
    `DELETE FROM webhook_events WHERE hook_id=? AND id NOT IN
     (SELECT id FROM webhook_events WHERE hook_id=? ORDER BY id DESC LIMIT 50)`)
    .bind(id, id).run();
  await env.DB.prepare('UPDATE connections SET last_event_at=?,updated_at=? WHERE id=?')
    .bind(nowIso(), nowIso(), id).run();
  await audit(env, hook.user_id, 'webhook_event', { connectionId: id, type: 'webhook' });
  return json({ ok: true, event_id: ins.meta.last_row_id });
}

// ---- MCP endpoint (JSON-RPC 2.0, bearer token owner scope) ----
async function handleMcp(env, request) {
  const auth = request.headers.get('authorization') || '';
  const token = auth.replace(/^Bearer\s+/i, '').trim();
  if (!token) return json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'محتاج Authorization: Bearer <token>' } }, 401);
  if (!(await rateLimit(env, `mcp:${(await sha256Hex(token)).slice(0, 16)}`, 120, 60))) {
    return json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'طلبات كتيرة، استنى دقيقة' } }, 429);
  }
  const conn = await env.DB.prepare(
    "SELECT * FROM connections WHERE type='mcp' AND token_hash=?").bind(await sha256Hex(token)).first();
  if (!conn) return json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'توكن MCP غير صالح' } }, 401);
  const owner = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(conn.user_id).first();
  if (!owner || owner.suspended) {
    return json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'الحساب موقوف' } }, 403);
  }
  const { body, error } = await readBody(request);
  if (error) return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON غير صالح' } }, 400);
  const id = body.id ?? null;
  const rpcOk = (result) => json({ jsonrpc: '2.0', id, result });
  const rpcErr = (code, message) => json({ jsonrpc: '2.0', id, error: { code, message } });
  if (typeof body.method === 'string' && body.method.startsWith('notifications/')) {
    return new Response(null, { status: 202, headers: SECURITY_HEADERS });
  }
  await env.DB.prepare('UPDATE connections SET last_event_at=? WHERE id=?').bind(nowIso(), conn.id).run();
  if (body.method === 'initialize') {
    return rpcOk({
      protocolVersion: body.params?.protocolVersion || '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: { name: 'وكيل TAKER MCP', version: VERSION },
    });
  }
  if (body.method === 'ping') return rpcOk({});
  if (body.method === 'tools/list') return rpcOk({ tools: mcpToolList() });
  if (body.method === 'tools/call') {
    const name = body.params?.name;
    if (!name) return rpcErr(-32602, 'محتاج params.name');
    try {
      const result = await executeExtraTool(env, owner, name, body.params?.arguments || {});
      await audit(env, owner.id, 'mcp_call', { connectionId: conn.id, tool: name });
      return rpcOk({
        content: [{ type: 'text', text: JSON.stringify(result) }],
        structuredContent: result, isError: false,
      });
    } catch (e) {
      return rpcOk({
        content: [{ type: 'text', text: e.message }],
        isError: true,
        ...(e.code === 'KEY_GATED' ? { code: e.code, env_key: e.envKey, signup: e.signup } : {}),
      });
    }
  }
  return rpcErr(-32601, `طريقة غير مدعومة: ${body.method}`);
}

// ---- OAuth start/callback (google/github) ----
// Credentials: Worker env first, else encrypted internal_config (GitHub App
// created by the owner with one approval tap via the manifest flow — the
// client secret is generated by GitHub and stored encrypted, never shown).
// Google may exchange through the TAKER HOST backend broker (secret stays
// there) when AGENT_INTERNAL_SECRET is configured on both sides.
async function oauthCreds(env, service) {
  const p = OAUTH_PROVIDERS[service];
  if (env[p.clientIdEnv] && env[p.clientSecretEnv]) {
    return { clientId: env[p.clientIdEnv], clientSecret: env[p.clientSecretEnv], broker: false };
  }
  try {
    const row = await env.DB.prepare('SELECT value_enc FROM internal_config WHERE key=?')
      .bind(`${service}_oauth`).first();
    if (row?.value_enc) {
      const d = await byokDecrypt(env, row.value_enc);
      if (d.client_id && d.client_secret) return { clientId: d.client_id, clientSecret: d.client_secret, broker: false };
    }
  } catch { /* fall through */ }
  if (service === 'google' && env.GOOGLE_CLIENT_ID && env.AGENT_INTERNAL_SECRET) {
    return { clientId: env.GOOGLE_CLIENT_ID, clientSecret: null, broker: true };
  }
  if (env[p.clientIdEnv]) return { clientId: env[p.clientIdEnv], clientSecret: null, broker: false, incomplete: true };
  return null;
}
function oauthRedirectUri(service, origin, creds) {
  // The already-registered Google redirect URI on the existing client.
  if (service === 'google' && creds?.broker) return `${origin}/auth/google/login-callback`;
  return `${origin}/auth/${service}/callback`;
}
function oauthWaitingPage(service) {
  const p = OAUTH_PROVIDERS[service];
  return htmlResponse(connectPageHtml(`ربط ${p.name_ar}`,
    `<h1>ربط ${escHtml(p.name_ar)} بيجهز هسي</h1><p>الإدارة بتفعّلو، جرب بعد شوية. ما محتاج منك أي توكن أو كلمة سر.</p>`), 503);
}
async function githubSetupPage(env, user, linkCode, origin) {
  const state = await signToken(env, {
    svc: 'github-setup', uid: user.id, link: linkCode || null,
    exp: Math.floor(Date.now() / 1000) + 15 * 60, nonce: randId(),
  });
  const manifest = {
    name: 'TAKER AGT', url: origin,
    redirect_url: `${origin}/auth/github/setup-callback`,
    callback_urls: [`${origin}/auth/github/callback`],
    description: 'وكيل TAKER AGT — اربطه بحسابك وينفذ ليك مهامك',
    public: true, request_oauth_on_install: false,
    default_permissions: { contents: 'write', issues: 'write', pull_requests: 'write', metadata: 'read' },
    default_events: [],
  };
  return htmlResponse(connectPageHtml('تفعيل ربط جيت هب',
    `<h1>ضغطة واحدة وتفعيل ربط جيت هب بيكمل</h1>
     <p>إنت المالك. اضغط الزر، وافق في جيت هب، وخلاص — الربط بيشتغل ليك ولكل المستخدمين. ما في أي سر تنسخو.</p>
     <form action="https://github.com/settings/apps/new?state=${encodeURIComponent(state)}" method="post">
       <input type="hidden" name="manifest" value="${escHtml(JSON.stringify(manifest))}">
       <button type="submit" style="font-size:18px;padding:12px 28px;border-radius:12px;border:0;background:#2563eb;color:#fff">فعّل ربط جيت هب</button>
     </form>`), 200);
}
async function handleGithubSetupCallback(env, url, origin) {
  const page = (t, inner, st = 200) => htmlResponse(connectPageHtml(t, inner), st);
  const code = url.searchParams.get('code');
  const state = await verifyToken(env, url.searchParams.get('state') || '').catch(() => null);
  if (!code || !state || state.svc !== 'github-setup' || !state.uid) {
    return page('فشل التفعيل', '<h1 class="err">رابط التفعيل انتهى — اطلب بطاقة ربط جديدة.</h1>', 400);
  }
  const owner = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(state.uid).first();
  if (!isAdminRole(owner)) return page('فشل التفعيل', '<h1 class="err">التفعيل للمالك بس.</h1>', 403);
  let app;
  try {
    const res = await fetch(`https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`, {
      method: 'POST', headers: { accept: 'application/vnd.github+json', 'user-agent': 'TAKER-AGT' },
    });
    app = await res.json().catch(() => ({}));
    if (!res.ok || !app.client_id || !app.client_secret) throw new Error(app.message || `HTTP ${res.status}`);
  } catch (e) {
    return page('فشل التفعيل', `<h1 class="err">جيت هب ما أكمل التفعيل: ${escHtml(e.message)}</h1>`, 502);
  }
  const enc = await byokEncrypt(env, { client_id: app.client_id, client_secret: app.client_secret, app_id: app.id || null, slug: app.slug || null });
  await env.DB.prepare(
    `INSERT INTO internal_config (key,value_enc,created_at) VALUES ('github_oauth',?,?)
     ON CONFLICT(key) DO UPDATE SET value_enc=excluded.value_enc`)
    .bind(enc, nowIso()).run();
  await audit(env, owner.id, 'oauth_app_setup', { service: 'github' });
  if (state.link) return Response.redirect(`${origin}/auth/github/start?link=${encodeURIComponent(state.link)}`, 302);
  return page('اتفعّل الربط', '<h1 class="ok">اتفعّل ربط جيت هب ✅</h1><p>ارجع للوكيل وقول ليهو «اربط جيت هب» وحيكمل معاك بضغطة موافقة.</p>');
}
async function handleOAuthStart(env, request, service, url, origin) {
  const p = OAUTH_PROVIDERS[service];
  if (!p) return err(`خدمة OAuth غير مدعومة: ${service} (المدعوم: google, github)`, 404);
  let user = null; let linkCode = url.searchParams.get('link');
  if (linkCode) {
    try {
      const link = await validateLink(env, linkCode);
      if (link.type !== 'oauth' || link.service !== service) return err('رابط الربط ده ما بيطابق الخدمة');
      user = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(link.user_id).first();
    } catch (e) { return err(e.message); }
  } else {
    user = await getUser(env, request);
    if (!user) return err('لازم تسجل دخول أول أو تستخدم رابط ربط', 401);
    linkCode = null;
  }
  if (!user) return err('الحساب غير موجود', 400);
  const creds = await oauthCreds(env, service);
  if (!creds || creds.incomplete) {
    if (service === 'github' && isAdminRole(user)) return githubSetupPage(env, user, linkCode, origin);
    return oauthWaitingPage(service);
  }
  const state = await signToken(env, {
    svc: service, uid: user.id, link: linkCode,
    exp: Math.floor(Date.now() / 1000) + 15 * 60, nonce: randId(),
  });
  const params = new URLSearchParams({
    client_id: creds.clientId,
    redirect_uri: oauthRedirectUri(service, origin, creds),
    response_type: 'code', scope: p.defaultScopes.join(' '), state,
    ...p.extraAuthParams,
  });
  return Response.redirect(`${p.authorizeUrl}?${params.toString()}`, 302);
}
async function handleOAuthCallback(env, service, url, origin) {
  const p = OAUTH_PROVIDERS[service];
  if (!p) return err(`خدمة OAuth غير مدعومة: ${service}`, 404);
  const page = (title, inner, status = 200) => htmlResponse(connectPageHtml(title, inner), status);
  const creds = await oauthCreds(env, service);
  if (!creds || creds.incomplete) return oauthWaitingPage(service);
  const code = url.searchParams.get('code');
  const stateRaw = url.searchParams.get('state');
  const providerError = url.searchParams.get('error');
  if (providerError) {
    return page('فشل الربط', `<h1 class="err">فشل الربط</h1><p>${escHtml(p.name_ar)} رد بخطأ: ${escHtml(providerError)}</p>`, 400);
  }
  const state = stateRaw ? await verifyToken(env, stateRaw) : null;
  if (!state || state.svc !== service || !state.uid) {
    return page('فشل الربط', '<h1 class="err">فشل الربط</h1><p>حالة OAuth (state) غير صالحة أو منتهية — أعد بدء الربط.</p>', 400);
  }
  if (!code) return page('فشل الربط', '<h1 class="err">فشل الربط</h1><p>رمز التفويض (code) مفقود.</p>', 400);
  const owner = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(state.uid).first();
  if (!owner) return page('فشل الربط', '<h1 class="err">فشل الربط</h1><p>الحساب غير موجود.</p>', 400);
  const redirectUri = oauthRedirectUri(service, origin, creds);
  let data;
  try {
    if (creds.broker) {
      const res = await fetch('https://takerhost.go.altare.global/api/auth/oauth/google/agent-connect-exchange', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-agent-internal': env.AGENT_INTERNAL_SECRET },
        body: JSON.stringify({ code, redirect_uri: redirectUri }),
      });
      data = await res.json().catch(() => ({}));
      if (!res.ok || !data.access_token) throw new Error(data.error || `HTTP ${res.status}`);
    } else {
      const res = await fetch(p.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({
          client_id: creds.clientId, client_secret: creds.clientSecret,
          code, redirect_uri: redirectUri,
          grant_type: 'authorization_code',
        }).toString(),
      });
      const text = await res.text();
      try { data = JSON.parse(text); } catch { data = Object.fromEntries(new URLSearchParams(text)); }
      if (!res.ok || data.error || !data.access_token) {
        throw new Error(data.error_description || data.error || `HTTP ${res.status}`);
      }
    }
  } catch (e) {
    return page('فشل الربط', `<h1 class="err">فشل الربط</h1><p>فشل تبادل رمز ${escHtml(p.name_ar)}: ${escHtml(e.message)}</p>`, 502);
  }
  const scopes = data.scope ? String(data.scope).split(/[ ,]+/).filter(Boolean) : p.defaultScopes;
  let identity = null; let externalId = null;
  try {
    if (service === 'google') {
      const r = await fetch('https://openidconnect.googleapis.com/v1/userinfo',
        { headers: { authorization: `Bearer ${data.access_token}` } });
      const d = await r.json().catch(() => ({}));
      if (r.ok && d.email && !isPlaceholderIdentity(d.email)) { identity = d.email; externalId = d.sub || null; }
    } else if (service === 'github') {
      const r = await fetch('https://api.github.com/user',
        { headers: { authorization: `Bearer ${data.access_token}`, accept: 'application/vnd.github+json', 'user-agent': 'TAKER-AGT' } });
      const d = await r.json().catch(() => ({}));
      if (r.ok && d.login && !isPlaceholderIdentity(d.login)) {
        identity = d.email && !isPlaceholderIdentity(d.email) ? `${d.login} (${d.email})` : d.login;
        externalId = d.id ? String(d.id) : null;
      }
    }
  } catch { /* connection still saved; identity read later on demand */ }
  const conn = await addConnection(env, {
    user_id: owner.id, type: 'oauth', service, scopes: JSON.stringify(scopes),
    name: identity, external_id: externalId,
    masked_key: maskKey(data.access_token),
    encrypted: await byokEncrypt(env, {
      access_token: data.access_token, refresh_token: data.refresh_token || null,
      token_type: data.token_type || 'Bearer', expires_in: data.expires_in || null,
      obtained_at: nowIso(),
    }),
  });
  if (state.link) {
    const link = await findLink(env, state.link).catch(() => null);
    if (link) await consumeLink(env, link);
  }
  await audit(env, owner.id, 'connect', { connectionId: conn.id, type: 'oauth', service });
  return page('اكتمل الربط',
    `<h1 class="ok">اكتمل ربط ${escHtml(p.name_ar)} ✅</h1>
     <p>خلاص، الوكيل يقدر ينفذ ليك هسي. ارجع وقول ليهو طلبك.</p>`);
}


// ---------- public status ----------
async function handleStatus(env) {
  let db = false; let health = {};
  try {
    await ensureSchema(env);
    await env.DB.prepare('SELECT 1').first();
    db = true;
    const rows = await env.DB.prepare('SELECT * FROM provider_health').all();
    health = Object.fromEntries(rows.results.map((r) => [r.provider_id, r]));
  } catch { db = false; }
  const count = (list) => {
    const c = { total: list.length, live: 0, configured: 0, needs_key: 0, external: 0 };
    for (const p of list) c[activationOf(env, p, health[p.id])]++;
    return c;
  };
  const providers = count([...PROVIDERS, ...BUILTIN_PROVIDERS]);
  const extraTools = count(EXTRA_TOOLS.map((t) => ({ ...t, envKey: t.envKey })));
  return json({
    ok: true, service: 'taker-agent', version: VERSION,
    uptime_seconds: Math.floor((Date.now() - (FIRST_SEEN_MS || (FIRST_SEEN_MS = Date.now()))) / 1000),
    uptime_note_ar: 'تقريبي: من أول طلب وصل لنسخة الـWorker دي (كل isolate ليه عدّاده)',
    first_seen_at: new Date(FIRST_SEEN_MS).toISOString(),
    providers, providers_live: providers.live,
    extra_tools: extraTools, db,
    cron: 'كل دقيقة (scheduled) — تنفيذ المهام المتكررة والتذكيرات المستحقة بتوقيت الخرطوم',
    time: nowIso(),
  });
}

// ---------- SPA + router ----------
function serveSpa() {
  // CSP tradeoff: the SPA is one embedded HTML file with an inline <script>
  // and <style>, so script-src/style-src need 'unsafe-inline' (a nonce/hash
  // would require rewriting the SPA at build time). Everything else stays
  // tight: connect-src 'self' only (SPA fetches relative /api paths),
  // img-src https:/data: for generated image URLs, no frames/objects.
  const html = SPA_HTML || '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>وكيل TAKER</title></head><body><h1>وكيل TAKER</h1><p>الواجهة لسه ما اتبنت في النسخة دي، لكن الـAPI شغال.</p></body></html>';
  return new Response(html, {
    headers: {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache',
      ...SECURITY_HEADERS,
      'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; connect-src 'self'; font-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self' https://github.com",
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    try {
      if (path === '/health') {
        let db = false;
        try { await ensureSchema(env); await env.DB.prepare('SELECT 1').first(); db = true; } catch { db = false; }
        return json({ ok: true, service: 'taker-agent', version: VERSION, db, time: nowIso() });
      }
      if (path === '/status' && request.method === 'GET') return handleStatus(env);
      if (path === '/webhooks/whatsapp') { await ensureSchema(env); return handleWhatsAppWebhook(env, request, url); }
      // Public connect / webhook / MCP / OAuth routes (not SPA, not /api).
      const origin = url.origin;
      const seg = path.split('/').filter(Boolean);
      if (seg[0] === 'connect' && seg[1]) {
        await ensureSchema(env);
        if (seg.length === 2 && request.method === 'GET') return handleConnectPage(env, seg[1], origin);
        if (seg.length === 3 && seg[2] === 'complete' && request.method === 'POST') {
          return handleConnectComplete(env, request, seg[1], origin);
        }
        return err('غير موجود', 404);
      }
      if (seg[0] === 'hooks' && seg[1] && request.method === 'POST') {
        await ensureSchema(env);
        return handleHook(env, request, seg[1]);
      }
      if (path === '/mcp') {
        if (request.method !== 'POST') return err('MCP بيشتغل بـPOST JSON-RPC مع Authorization: Bearer <token>', 405);
        await ensureSchema(env);
        return handleMcp(env, request);
      }
      if (path === '/auth/google/login-callback' && request.method === 'GET' && url.searchParams.get('code')) {
        await ensureSchema(env);
        return handleOAuthCallback(env, 'google', url, origin);
      }
      if (path === '/auth/github/setup-callback' && request.method === 'GET') {
        await ensureSchema(env);
        return handleGithubSetupCallback(env, url, origin);
      }
      if (path === '/auth/google/login' || path === '/auth/google/login/status' ||
          path === '/auth/google/login-callback' || path === '/auth/google/internal-setup' ||
          path === '/auth/google/direct-setup') {
        return err('التسجيل برقم التلفون فقط', 410);
      }
      if (path === '/v1/models' && request.method === 'GET') return json({ object: 'list', data: [{ id: 'taker-agent', object: 'model', owned_by: 'taker' }] });
      if (path === '/v1/chat/completions' && request.method === 'POST') { await ensureSchema(env); return handleV1Chat(env, request); }
      if (seg[0] === 'auth' && seg[1] && seg[2] === 'start' && request.method === 'GET') {
        await ensureSchema(env);
        return handleOAuthStart(env, request, seg[1], url, origin);
      }
      if (seg[0] === 'auth' && seg[1] && seg[2] === 'callback' && request.method === 'GET') {
        await ensureSchema(env);
        return handleOAuthCallback(env, seg[1], url, origin);
      }
      if (!path.startsWith('/api/')) {
        if (request.method !== 'GET') return err('غير موجود', 404);
        return serveSpa();
      }
      await ensureSchema(env);
      const parts = path.split('/').filter(Boolean).slice(1); // after 'api'
      const [head, ...rest] = parts;
      const method = request.method;

      if (head === 'register' && rest[0] === 'phone' && rest[1] === 'status' && method === 'POST') return handlePhoneStatus(env, request);
      if (head === 'register' && rest[0] === 'phone' && method === 'POST') return handlePhoneRegister(env, request);
      if (head === 'phone' && rest[0] === 'telegram-confirm' && method === 'POST') return handleTelegramConfirm(env, request);
      if (head === 'internal' && rest[0] === 'wa-lookup' && method === 'POST') return handleWaLookup(env, request);
      if (head === 'internal' && rest[0] === 'telegram-chat' && method === 'POST') return handleTelegramChat(env, request);
      if (head === 'register' && method === 'POST') return handleRegister(env, request);
      if (head === 'login' && method === 'POST') return handleLogin(env, request);
      if (head === 'logout' && method === 'POST') return handleLogout(env, request);
      if (head === 'admin') return handleAdmin(env, request, rest);

      const { user, error } = await requireUser(env, request);
      if (error) return error;

      if (head === 'me' && method === 'GET') {
        return json({ user: publicUser(user), usage: usageView(user, await usageToday(env, user.id)) });
      }
      if (head === 'chat' && rest.length === 0 && method === 'POST') return handleChat(env, request, user);
      if (head === 'chat' && rest[0] === 'history' && method === 'GET') {
        const rows = await env.DB.prepare(
          'SELECT id,role,content,model,created_at FROM conversations WHERE user_id=? ORDER BY id DESC LIMIT 100')
          .bind(user.id).all();
        return json({ messages: rows.results.reverse() });
      }
      if (head === 'tools' && rest.length === 0) return handleTools(env, request, user);
      if (head === 'connections') return handleConnections(env, request, user, rest, url.origin);
      if (head === 'api-keys') return handleApiKeys(env, request, user, rest);
      if (head === 'invites' && method === 'GET') return handleMyInvites(env, request, user);
      if (head === 'tasks') return handleTasks(env, request, user, url, rest);
      if (head === 'files') return handleFiles(env, request, user, url, rest[0]);
      if (head === 'byok') return handleByok(env, request, user, rest[0]);
      if (head === 'account' && rest[0] === 'password' && method === 'POST') return handlePassword(env, request, user);
      return err('غير موجود', 404);
    } catch {
      return err('حصل خطأ داخلي، حاول مرة أخرى', 500);
    }
  },

  // Cron: runs every minute; executes due recurring tasks (Khartoum time).
  // Only tasks users created themselves run — nothing autonomous beyond that.
  async scheduled(event, env, ctx) {
    await ensureSchema(env);
    const rows = await env.DB.prepare(
      'SELECT * FROM tasks WHERE enabled=1 AND running=0 ORDER BY id LIMIT 50').all();
    const due = rows.results.filter((t) => {
      const parsed = parseCron(t.cron);
      return parsed && cronDue(parsed, new Date(event.scheduledTime || Date.now()));
    });
    for (const task of due) {
      ctx.waitUntil(executeTask(env, task));
    }
  },
};

// Pure-ish helpers exported for smoke tests; Workers ignores extra exports.
export const __test = { normalizePhone,
  parseConnectCommand, normalizeArabic, parseCsv, toolCsvAnalyze,
  toolDocumentRead, toolImageGenerate, executeExtraTool, extraToolViews,
  isPrivateHost, validatePublicUrl, mcpToolList, formatToolReply,
  createConnectLink, handleStatus, waExtractMessages,
};
