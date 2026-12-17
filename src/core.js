'use strict';
const fs = require('node:fs');
const path = require('node:path');
const dns = require('node:dns').promises;
const net = require('node:net');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const REGISTRY = JSON.parse(fs.readFileSync(path.join(ROOT, 'providers.json'), 'utf8'));

function redact(text) {
  return String(text ?? '')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(password|passwd|token|secret|api[_-]?key)\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,}|gsk_[A-Za-z0-9_-]{16,})\b/g, '[redacted-api-key]');
}
function khartoumDay(now = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Khartoum', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
}
function isPrivateIp(ip) {
  if (!net.isIP(ip)) return false;
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const low = ip.toLowerCase();
  return low === '::1' || low.startsWith('fe80') || low.startsWith('fc') || low.startsWith('fd') || low.startsWith('::ffff:127.') || low.startsWith('::ffff:10.') || low.startsWith('::ffff:192.168.');
}
async function assertPublicUrl(raw, lookup = dns.lookup) {
  let u;
  try { u = new URL(raw); } catch { throw new Error('رابط غير صالح'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('مسموح http/https فقط');
  if (u.username || u.password) throw new Error('روابط فيها بيانات دخول ممنوعة');
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host === 'metadata.google.internal') throw new Error('ممنوع: عنوان داخلي');
  if (net.isIP(host)) { if (isPrivateIp(host)) throw new Error('ممنوع: عنوان IP خاص'); return u; }
  const records = await lookup(host, { all: true });
  if (!records.length || records.some((r) => isPrivateIp(r.address))) throw new Error('ممنوع: النطاق بيحل لعنوان خاص');
  return u;
}

class Store {
  constructor(file) {
    this.db = new DatabaseSync(file || ':memory:');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS usage(provider TEXT, day TEXT, count INTEGER DEFAULT 0, PRIMARY KEY(provider,day));
      CREATE TABLE IF NOT EXISTS conversations(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, role TEXT, content TEXT, at INTEGER);
      CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, user_id TEXT, name TEXT, cron TEXT, prompt TEXT, enabled INTEGER DEFAULT 1, created_at INTEGER, last_run INTEGER);
      CREATE TABLE IF NOT EXISTS task_runs(id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, started_at INTEGER, finished_at INTEGER, status TEXT, result TEXT);
      CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, username TEXT UNIQUE, role TEXT DEFAULT 'user', plan TEXT DEFAULT 'free', byok TEXT, created_at INTEGER);
      CREATE TABLE IF NOT EXISTS user_usage(user_id TEXT, day TEXT, cost INTEGER DEFAULT 0, PRIMARY KEY(user_id,day));
    `);
    this.ensureUser('taker', 'taker', 'owner', 'pro');
  }
  // Phase 2 multi-tenant model (built now, public registration later):
  // isolated workspace/memory/tasks per user, BYOK encrypted at rest,
  // per-plan daily limits mirroring TAKER HOST (free 10/starter 50/plus 100/pro 200, code=3).
  ensureUser(id, username, role = 'user', plan = 'free') {
    this.db.prepare('INSERT OR IGNORE INTO users(id,username,role,plan,created_at) VALUES(?,?,?,?,?)')
      .run(id, username || id, role, plan, Date.now());
    return this.getUser(id);
  }
  getUser(id) { return this.db.prepare('SELECT id,username,role,plan,created_at,(byok IS NOT NULL) AS has_byok FROM users WHERE id=?').get(id) || null; }
  setByok(userId, encryptedJson) { this.db.prepare('UPDATE users SET byok=? WHERE id=?').run(encryptedJson, userId); }
  getByokRaw(userId) { const r = this.db.prepare('SELECT byok FROM users WHERE id=?').get(userId); return r ? r.byok : null; }
  planLimit(plan, role) {
    if (role === 'owner' || role === 'admin') return Infinity;
    return { free: 10, starter: 50, 'starter-plus': 100, pro: 200 }[plan] ?? 10;
  }
  userUsageToday(userId, day = khartoumDay()) {
    const r = this.db.prepare('SELECT cost FROM user_usage WHERE user_id=? AND day=?').get(userId, day);
    return r ? r.cost : 0;
  }
  chargeUser(userId, cost, day = khartoumDay()) {
    this.db.prepare('INSERT INTO user_usage(user_id,day,cost) VALUES(?,?,?) ON CONFLICT(user_id,day) DO UPDATE SET cost=cost+excluded.cost')
      .run(userId, day, cost);
    return this.userUsageToday(userId, day);
  }
  usageToday(provider, day = khartoumDay()) {
    const row = this.db.prepare('SELECT count FROM usage WHERE provider=? AND day=?').get(provider, day);
    return row ? row.count : 0;
  }
  bumpUsage(provider, day = khartoumDay()) {
    this.db.prepare('INSERT INTO usage(provider,day,count) VALUES(?,?,1) ON CONFLICT(provider,day) DO UPDATE SET count=count+1').run(provider, day);
    return this.usageToday(provider, day);
  }
  addMessage(userId, role, content, cap = 50) {
    this.db.prepare('INSERT INTO conversations(user_id,role,content,at) VALUES(?,?,?,?)').run(userId, role, String(content).slice(0, 20000), Date.now());
    this.db.prepare(`DELETE FROM conversations WHERE user_id=? AND id NOT IN (SELECT id FROM conversations WHERE user_id=? ORDER BY id DESC LIMIT ?)`).run(userId, userId, cap);
  }
  history(userId, limit = 20) {
    return this.db.prepare('SELECT role,content FROM conversations WHERE user_id=? ORDER BY id DESC LIMIT ?').all(userId, limit).reverse();
  }
  createTask(t) {
    const id = crypto.randomUUID();
    this.db.prepare('INSERT INTO tasks(id,user_id,name,cron,prompt,enabled,created_at) VALUES(?,?,?,?,?,1,?)')
      .run(id, t.userId || 'taker', t.name || 'مهمة', t.cron, t.prompt, Date.now());
    return this.getTask(id);
  }
  getTask(id) { return this.db.prepare('SELECT * FROM tasks WHERE id=?').get(id) || null; }
  listTasks(userId) {
    return userId ? this.db.prepare('SELECT * FROM tasks WHERE user_id=? ORDER BY created_at DESC').all(userId)
      : this.db.prepare('SELECT * FROM tasks ORDER BY created_at DESC').all();
  }
  deleteTask(id) { return this.db.prepare('DELETE FROM tasks WHERE id=?').run(id).changes > 0; }
  setTaskEnabled(id, enabled) {
    this.db.prepare('UPDATE tasks SET enabled=? WHERE id=?').run(enabled ? 1 : 0, id);
    return this.getTask(id);
  }
  updateTask(id, { name, cron, prompt }) {
    const cur = this.getTask(id); if (!cur) return null;
    this.db.prepare('UPDATE tasks SET name=?, cron=?, prompt=? WHERE id=?')
      .run(name ?? cur.name, cron ?? cur.cron, prompt ?? cur.prompt, id);
    return this.getTask(id);
  }
  findTask(userId, ref) {
    const tasks = this.listTasks(userId);
    return tasks.find((t) => t.id === ref) || tasks.find((t) => t.name === ref)
      || tasks.find((t) => t.prompt.includes(ref) || t.name.includes(ref)) || null;
  }
  recordRun(taskId, startedAt, status, result) {
    this.db.prepare('INSERT INTO task_runs(task_id,started_at,finished_at,status,result) VALUES(?,?,?,?,?)')
      .run(taskId, startedAt, Date.now(), status, String(result).slice(0, 20000));
    this.db.prepare('UPDATE tasks SET last_run=? WHERE id=?').run(startedAt, taskId);
  }
  listRuns(taskId, limit = 20) {
    return taskId ? this.db.prepare('SELECT * FROM task_runs WHERE task_id=? ORDER BY id DESC LIMIT ?').all(taskId, limit)
      : this.db.prepare('SELECT * FROM task_runs ORDER BY id DESC LIMIT ?').all(limit);
  }
}

function providerBase(p, env) {
  if (p.baseUrlTemplate) {
    const acct = env[p.envAccount];
    return acct ? p.baseUrlTemplate.replace('{account}', acct) : null;
  }
  if (p.envBaseUrl && env[p.envBaseUrl]) return env[p.envBaseUrl].replace(/\/$/, '');
  return p.baseUrl || null;
}
function providerReady(p, env) {
  if (p.status === 'live-no-key') return true;
  if (p.status !== 'key-gated') return false;
  if (p.envKey && !env[p.envKey]) return false;
  if (p.envAccount && !env[p.envAccount]) return false;
  if (!providerBase(p, env)) return false;
  return true;
}
function missingFor(p, env) {
  const missing = [];
  if (p.envKey && !env[p.envKey]) missing.push(p.envKey);
  if (p.envAccount && !env[p.envAccount]) missing.push(p.envAccount);
  if (p.status === 'key-gated' && !providerBase(p, env) && p.envBaseUrl) missing.push(p.envBaseUrl);
  return missing;
}
function classifyTask(messages, explicit) {
  if (explicit && ['code', 'general', 'vision'].includes(explicit)) return explicit;
  const text = messages.map((m) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join(' ');
  if (messages.some((m) => Array.isArray(m.content) && m.content.some((c) => c.type === 'image_url'))) return 'vision';
  if (/(كود|برمج|خطأ|error|bug|function|python|javascript|node\.?js|sql|api|script|debug|compile|class\s|def\s)/i.test(text)) return 'code';
  return 'general';
}

class Router {
  constructor({ env = process.env, store = new Store(), fetchImpl = fetch, registry = REGISTRY, tracer = null } = {}) {
    this.env = env; this.store = store; this.fetch = fetchImpl; this.registry = registry; this.tracer = tracer;
  }
  chatProviders() { return this.registry.providers.filter((p) => ['model', 'gateway'].includes(p.category) && (p.models || []).length); }
  candidates(kind, requestedModel) {
    let list = this.chatProviders().filter((p) => providerReady(p, this.env));
    if (requestedModel && requestedModel.includes('/')) {
      const [pid, ...rest] = requestedModel.split('/');
      const p = list.find((x) => x.id === pid);
      return p ? [{ provider: p, model: rest.join('/') }] : [];
    }
    const scored = [];
    for (const p of list) {
      for (const m of p.models) {
        if (m.kind === 'image') continue;
        let score = p.priority || 50;
        if (m.kind === kind) score -= 100;
        else if (kind === 'vision' && m.kind !== 'vision') score += 500;
        else if (kind === 'code' && m.kind === 'general') score += 30;
        scored.push({ provider: p, model: this.env[`${p.id.replace(/-/g, '_').toUpperCase()}_MODEL`] || m.id, score });
      }
    }
    // one candidate per provider first (best model), then rest as deeper fallback
    scored.sort((a, b) => a.score - b.score);
    const seen = new Set(); const first = []; const rest = [];
    for (const c of scored) { if (!seen.has(c.provider.id)) { seen.add(c.provider.id); first.push(c); } else rest.push(c); }
    return [...first, ...rest];
  }
  async callProvider(provider, model, body, keyOverride = null) {
    const base = providerBase(provider, this.env);
    const headers = { 'content-type': 'application/json' };
    const key = keyOverride || (provider.envKey && this.env[provider.envKey]);
    if (key) headers.authorization = `Bearer ${key}`;
    if (provider.extraHeadersEnv && this.env[provider.extraHeadersEnv]) {
      try { Object.assign(headers, JSON.parse(this.env[provider.extraHeadersEnv])); } catch { /* ignore bad json */ }
    }
    if (provider.id === 'openrouter') { headers['http-referer'] = 'https://takerhost.eu.cc'; headers['x-title'] = 'TAKER Router'; }
    const timeoutMs = Number(this.env.PROVIDER_TIMEOUT_MS || 60000);
    const res = await this.fetch(`${base}/chat/completions`, {
      method: 'POST', headers,
      body: JSON.stringify({ ...body, model }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = null; }
    if (!res.ok || !data || data.error) {
      const msg = redact(data?.error?.message || text || `HTTP ${res.status}`).slice(0, 300);
      const err = new Error(`${provider.id}: ${msg}`); err.status = res.status; throw err;
    }
    return data;
  }
  async chat(body, { userId = null } = {}) {
    const messages = body.messages || [];
    const kind = classifyTask(messages, body.task_type);
    // Per-plan daily limit (Phase 2 model; owner/admin unlimited).
    // BYOK messages do not count against the plan limit.
    let user = null; let byok = null;
    if (userId && this.store.getUser) {
      user = this.store.ensureUser(userId, userId);
      try {
        const { decryptByok } = require('./byok');
        byok = decryptByok(this.env, this.store.getByokRaw(userId));
      } catch { byok = null; }
      if (!byok) {
        const cost = kind === 'code' ? 3 : 1;
        const limit = this.store.planLimit(user.plan, user.role);
        if (this.store.userUsageToday(userId) + cost > limit) {
          const err = new Error(`خلصت حدك اليومي (${limit} رسالة، إصلاح الكود = 3). بيتجدد بكرة بتوقيت الخرطوم، أو ضيف مفتاحك الخاص BYOK.`);
          err.code = 'plan_limit';
          throw err;
        }
      }
    }
    const candidates = this.candidates(kind, body.model && body.model !== 'auto' ? body.model : null);
    if (byok && byok.baseUrl && byok.apiKey && byok.model) {
      candidates.unshift({
        provider: { id: 'byok', name: 'BYOK', envKey: null, baseUrl: byok.baseUrl.replace(/\/$/, ''), dailyLimit: 100000 },
        model: byok.model, byokKey: byok.apiKey,
      });
    }
    const attempts = [];
    for (const { provider, model, byokKey } of candidates) {
      const limit = provider.dailyLimit || 100000;
      if (this.store.usageToday(provider.id) >= limit) { attempts.push({ provider: provider.id, model, error: 'quota-exhausted' }); continue; }
      try {
        const data = await this.callProvider(provider, model, body, byokKey);
        this.store.bumpUsage(provider.id);
        if (userId && !byok) this.store.chargeUser(userId, kind === 'code' ? 3 : 1);
        const content = data.choices?.[0]?.message?.content || '';
        if (this.tracer) this.tracer.trace({ provider: provider.id, model, kind, ok: true }).catch(() => {});
        if (userId) {
          const lastUser = [...messages].reverse().find((m) => m.role === 'user');
          if (lastUser && typeof lastUser.content === 'string') this.store.addMessage(userId, 'user', lastUser.content);
          if (content) this.store.addMessage(userId, 'assistant', content);
        }
        return { ...data, model: `${provider.id}/${model}`, taker_router: { provider: provider.id, upstream_model: model, task_type: kind, attempts } };
      } catch (e) {
        attempts.push({ provider: provider.id, model, error: redact(e.message).slice(0, 200) });
        if (this.tracer) this.tracer.trace({ provider: provider.id, model, kind, ok: false, error: redact(e.message).slice(0, 200) }).catch(() => {});
      }
    }
    const missing = this.chatProviders().filter((p) => !providerReady(p, this.env))
      .map((p) => ({ provider: p.id, name: p.name, missing: missingFor(p, this.env), signup: p.signup }));
    const err = new Error(candidates.length
      ? 'كل المزودين المتاحين فشلوا أو خلصت حصتهم اليومية. شوف attempts، ولو عايز بدائل أكتر ضيف مفاتيح مزودين تانيين.'
      : 'ما في أي مزود نماذج جاهز هسي — ضيف مفتاح واحد على الأقل (الأسهل: OpenRouter أو Google AI Studio أو Cloudflare) في ملف .env وأعد التشغيل.');
    err.code = 'no_provider_available'; err.attempts = attempts; err.missingKeys = missing;
    throw err;
  }
  modelsList() {
    const out = [{ id: 'auto', object: 'model', owned_by: 'taker-router' },
      { id: 'auto-code', object: 'model', owned_by: 'taker-router' },
      { id: 'auto-general', object: 'model', owned_by: 'taker-router' },
      { id: 'auto-vision', object: 'model', owned_by: 'taker-router' }];
    for (const p of this.chatProviders()) for (const m of p.models) {
      out.push({ id: `${p.id}/${m.id}`, object: 'model', owned_by: p.id, kind: m.kind, ready: providerReady(p, this.env) });
    }
    return out;
  }
  status() {
    return this.registry.providers.map((p) => ({
      id: p.id, name: p.name, category: p.category, status: p.status, extra: !!p.extra,
      ready: providerReady(p, this.env), missing: missingFor(p, this.env),
      usageToday: this.store.usageToday(p.id), dailyLimit: p.dailyLimit || null,
      signup: p.signup, free: p.free, hook: p.hook || null, note: p.note || null,
    }));
  }
}

module.exports = { REGISTRY, Store, Router, redact, khartoumDay, isPrivateIp, assertPublicUrl, providerReady, providerBase, missingFor, classifyTask };
