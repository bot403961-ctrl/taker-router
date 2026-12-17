'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Store, Router, redact, assertPublicUrl, REGISTRY } = require('./core');
const { Tools } = require('./tools');
const { CloudComputer } = require('./computer');
const { Agent, Scheduler, parseCron } = require('./agent');
const { parseNaturalTask, parseChatCommand, nextRun, formatKhartoum } = require('./recurring');
const { Tracer } = require('./tracing');
const auth = require('./auth');
const { encryptByok, decryptByok, maskKey } = require('./byok');
const { ExtraTools } = require('./extra-tools');
const { ConnectSystem, SERVICE_CATALOG, parseConnectCommand } = require('./connect');

const SESSION_COOKIE = 'taker_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PLANS = ['free', 'starter', 'starter-plus', 'pro'];
const SECURITY_HEADERS = {
  // CSP tradeoff (documented in README): the SPA in public/index.html is a
  // single file with an inline <script> and inline styles, so script-src /
  // style-src need 'unsafe-inline' or the landing page is dead. Everything
  // else stays locked down: no external scripts/styles/frames, connect-src
  // 'self' only (no exfiltration to third-party origins), frame-ancestors
  // 'none', form-action 'self'. User content is escaped in the SPA (esc())
  // and in server-rendered connect pages (escHtml). Moving the SPA JS to an
  // external file + nonces would let us drop 'unsafe-inline' later.
  'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; font-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
};
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.ico': 'image/x-icon', '.webp': 'image/webp',
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

function createApp({ env = process.env, fetchImpl = fetch, dbFile, computerRoot, publicDir, lookupImpl, connectDir, heartbeatFile } = {}) {
  const startedAt = Date.now();
  const store = new Store(dbFile || env.ROUTER_DB || path.join(__dirname, '..', 'data', 'router.db'));
  const computer = new CloudComputer({ root: computerRoot, env });
  const tracer = new Tracer({ env, fetchImpl });
  const router = new Router({ env, store, fetchImpl, tracer });
  const dataDir = env.ROUTER_DATA_DIR
    || (dbFile ? path.dirname(path.resolve(dbFile)) : path.join(__dirname, '..', 'data'));
  const extra = new ExtraTools({
    env, fetchImpl, lookupImpl,
    storeDir: env.EXTRA_TOOLS_DIR || path.join(dataDir, 'extra-tools'),
  });
  const connect = new ConnectSystem({
    env, fetchImpl, dnsLookup: lookupImpl,
    storeDir: connectDir || env.CONNECT_STORE_DIR || path.join(dataDir, 'connect'),
    baseUrl: env.PUBLIC_BASE_URL || env.CONNECT_BASE_URL || undefined,
  });
  const waHeartbeatFile = heartbeatFile || env.WA_HEARTBEAT_FILE
    || path.join(__dirname, '..', 'logs', 'wa-heartbeat.json');
  // reminder_create -> real recurring task for that user (agent + dashboard
  // + MCP all go through Tools.execute, so this one callback covers all).
  function onTaskSpec(spec, args, userId) {
    parseCron(spec.cron);
    store.ensureUser(userId, userId);
    const task = store.createTask({
      userId, cron: spec.cron, prompt: spec.prompt,
      name: `تذكير: ${String(args.text || args.title || spec.prompt).slice(0, 50)}`,
    });
    return taskView(task);
  }
  const tools = new Tools({ env, fetchImpl, computer, extra, onTaskSpec });
  const publicRoot = publicDir || path.join(__dirname, '..', 'public');
  const userComputers = new Map();
  function computerFor(userId) {
    if (!userId || userId === 'taker') return computer;
    if (!userComputers.has(userId)) {
      userComputers.set(userId, new CloudComputer({ root: path.join(computer.root, 'users', String(userId).replace(/[^\w.-]/g, '_')), env }));
    }
    return userComputers.get(userId);
  }
  const agent = new Agent({ router, tools, store, toolsForUser: (userId) => new Tools({ env, fetchImpl, computer: computerFor(userId), extra, onTaskSpec }) });
  const scheduler = new Scheduler({ store, agent });
  const rate = new Map();
  const oauthPending = new Map(); // oauth state -> {code,userId,service,exp}
  function rateLimited(req) {
    const key = `${clientIp(req)}:${Math.floor(Date.now() / 60000)}`;
    rate.set(key, (rate.get(key) || 0) + 1);
    return rate.get(key) > Number(env.RATE_LIMIT_PER_MIN || 120);
  }
  const registerHits = new Map(); // ip -> [timestamps]
  const loginFailures = new Map(); // ip|identifier -> {count, lockedUntil}

  function taskView(t) {
    const next = t.enabled ? nextRun(t.cron) : null;
    return { ...t, enabled: !!t.enabled, next_run: next ? next.toISOString() : null, next_run_ar: next ? formatKhartoum(next) : null };
  }
  async function handleChatCommand(cmd, userId) {
    if (cmd.action === 'create') {
      const task = store.createTask({ userId, name: cmd.prompt.slice(0, 60), cron: cmd.cron, prompt: cmd.prompt });
      const next = nextRun(task.cron);
      return { reply: `تمام ✅ عملت ليك مهمة متكررة: ${cmd.description} — «${cmd.prompt}»\nالتشغيل الجاي: ${formatKhartoum(next)}\nتقدر تقول «وريني مهامي» أو «أوقف مهمة ${task.name}» في أي وقت.`, task: taskView(task) };
    }
    if (cmd.action === 'list') {
      const tasks = store.listTasks(userId);
      if (!tasks.length) return { reply: 'ما عندك مهام متكررة هسي. قول لي مثلًا: «كل يوم 8 صباحًا لخص لي أخبار التقنية».', tasks: [] };
      const lines = tasks.map((t, i) => `${i + 1}. ${t.enabled ? '🟢' : '⏸️'} ${t.name} — ${t.cron} — الجاي: ${t.enabled ? formatKhartoum(nextRun(t.cron)) : 'موقوفة'}`);
      return { reply: `مهامك المتكررة:\n${lines.join('\n')}`, tasks: tasks.map(taskView) };
    }
    if (cmd.action === 'results') {
      const runs = store.userRuns(userId, 10);
      if (!runs.length) return { reply: 'لسه ما في نتائج مهام. أول ما مهمة تشتغل، نتيجتها بتظهر هنا.', runs: [] };
      const lines = runs.map((r) => `• ${new Date(r.started_at).toLocaleString('ar-SD', { timeZone: 'Africa/Khartoum' })} [${r.status === 'ok' ? 'نجحت' : 'فشلت'}] ${String(r.result).slice(0, 300)}`);
      return { reply: `آخر نتائج مهامك:\n${lines.join('\n')}`, runs };
    }
    const task = store.findTask(userId, cmd.ref);
    if (!task) return { reply: `ما لقيت مهمة باسم «${cmd.ref}». قول «وريني مهامي» عشان تشوف القائمة.` };
    if (cmd.action === 'pause') { store.setTaskEnabled(task.id, false); return { reply: `⏸️ وقفت مهمة «${task.name}». ما حتشتغل تاني لحدي ما تقول «شغّل مهمة ${task.name}».`, task: taskView(store.getTask(task.id)) }; }
    if (cmd.action === 'resume') { store.setTaskEnabled(task.id, true); return { reply: `🟢 شغّلت مهمة «${task.name}» تاني. التشغيل الجاي: ${formatKhartoum(nextRun(task.cron))}`, task: taskView(store.getTask(task.id)) }; }
    if (cmd.action === 'delete') { store.deleteTask(task.id); return { reply: `🗑️ حذفت مهمة «${task.name}» نهائيًا.` }; }
    if (cmd.action === 'run_now') {
      const out = await scheduler.runTask(task);
      return { reply: out.status === 'ok' ? `نفذت «${task.name}» هسي:\n${out.reply}` : `حاولت أنفذ «${task.name}»: ${out.error || out.status}`, run: out };
    }
    return null;
  }

  // ---------- connect-link chat command (dashboard + WhatsApp owner) ----------
  function refreshConnectBase(req) {
    // PUBLIC_BASE_URL wins; otherwise derive from the request host so links
    // are correct behind whatever domain/tunnel the request came through.
    if (env.PUBLIC_BASE_URL || env.CONNECT_BASE_URL) return connect.baseUrl;
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim()
      || (req.socket.encrypted ? 'https' : 'http');
    if (req.headers.host) connect.baseUrl = `${proto}://${req.headers.host}`;
    return connect.baseUrl;
  }
  async function handleConnectCommand(cmd, userId, req) {
    if (req) refreshConnectBase(req);
    store.ensureUser(userId, userId);
    const info = SERVICE_CATALOG[cmd.service] || {};
    const nameAr = info.name_ar || cmd.service;
    if (cmd.type === 'webhook') {
      const wh = connect.createWebhook({ userId, name: 'ويبهوك' });
      return {
        reply: `تمام ✅ عملت ليك ويبهوك:\nالرابط: ${wh.url}\nالسر (بيظهر مرة واحدة بس، احفظو): ${wh.secret}\nوقّع الطلبات بـ HMAC-SHA256 وحط التوقيع في هيدر x-taker-signature.`,
        connection: { id: wh.id, url: wh.url },
      };
    }
    if (cmd.type === 'mcp') {
      const m = connect.createMcpEndpoint({ userId });
      return {
        reply: `تمام ✅ نقطة MCP الخاصة بيك:\nالرابط: ${m.url}\nالتوكن (بيظهر مرة واحدة بس، احفظو): ${m.token}\nاستخدم هيدر Authorization: Bearer <token>.`,
        connection: { id: m.id, url: m.url },
      };
    }
    const link = connect.createLink({ userId, type: cmd.type, service: cmd.service, ttlMinutes: 15 });
    return {
      reply: `تمام ✅ رابط ربط ${nameAr} (صالح 15 دقيقة${cmd.type === 'api_key' || cmd.type === 'oauth' ? '، استعمال واحد' : ''}):\n${link.url}\nالكود: ${link.code}${info.note ? `\n${info.note}` : ''}`,
      link: { url: link.url, code: link.code, expires_at: link.expires_at, qr_payload: link.qr_payload },
    };
  }

  function escHtml(v) {
    return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function connectPageHtml({ title, body }) {
    return `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#071426"><title>${escHtml(title)} — وكيل TAKER</title>
<style>body{margin:0;background:#071426;color:#eef6ff;font-family:system-ui,-apple-system,"Segoe UI",Tahoma,Arial,sans-serif;line-height:1.7}
main{max-width:480px;margin:40px auto;padding:0 16px}.card{background:#0d2442;border:1px solid #1c3d63;border-radius:18px;padding:26px}
h1{font-size:23px;margin:0 0 8px}.muted{color:#a9c0d8;font-size:14px}.chip{display:inline-block;border:1px solid #1c3d63;border-radius:999px;padding:3px 11px;font-size:13px;color:#a5f3fc;margin:2px}
label{display:block;font-weight:800;font-size:14px;margin:14px 0 6px}input{width:100%;box-sizing:border-box;background:#081a30;border:1px solid #1c3d63;border-radius:11px;padding:11px 12px;color:#eef6ff}
button,.btn{display:inline-flex;align-items:center;justify-content:center;gap:7px;width:100%;box-sizing:border-box;margin-top:18px;border:0;border-radius:11px;padding:12px;background:linear-gradient(135deg,#22d3ee,#34d399);color:#04202b;font-weight:900;font-size:15px;cursor:pointer;text-decoration:none}
.err{background:rgba(251,113,133,.12);border:1px solid #5b2436;color:#fecdd3;border-radius:11px;padding:10px 13px;font-size:14px;display:none;margin-top:14px}
.ok{background:rgba(52,211,153,.12);border:1px solid #14532d;color:#bbf7d0;border-radius:11px;padding:10px 13px;font-size:14px;display:none;margin-top:14px}
code{word-break:break-all}</style></head><body><main><div class="card">${body}</div>
<p class="muted" style="text-align:center">وكيل TAKER — رابط ربط آمن، لا تشاركه مع أي شخص.</p></main></body></html>`;
  }
  function sendHtml(res, status, html) {
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...SECURITY_HEADERS, 'cache-control': 'no-store' });
    res.end(html);
  }
  function statusPayload() {
    const provs = router.status();
    const extraList = extra.list();
    let dbOk = true;
    try { store.getUser('taker'); } catch { dbOk = false; }
    let computerOk = true;
    try { computer.info(); } catch { computerOk = false; }
    let heartbeatAge = null;
    try {
      const hb = JSON.parse(fs.readFileSync(waHeartbeatFile, 'utf8'));
      const ts = Date.parse(hb.ts || hb.at || '');
      if (Number.isFinite(ts)) heartbeatAge = Math.max(0, Math.round((Date.now() - ts) / 1000));
    } catch { /* no heartbeat file yet */ }
    return {
      ok: dbOk && computerOk, service: 'taker-agent', version: '1.0.0',
      uptime_seconds: Math.round((Date.now() - startedAt) / 1000),
      started_at: new Date(startedAt).toISOString(),
      providers: { ready: provs.filter((p) => p.ready).length, total: provs.length },
      extra_tools: { ready: extraList.filter((t) => t.ready).length, total: extraList.length },
      scheduler: { running: !!scheduler.timer, tasks_enabled: store.listTasks().filter((t) => t.enabled).length },
      computer: { ok: computerOk },
      db: { ok: dbOk },
      whatsapp: { heartbeat_age_seconds: heartbeatAge, alive: heartbeatAge !== null && heartbeatAge < 90 },
      time: new Date().toISOString(),
    };
  }

  async function catchUpMissed() {
    if (env.TASK_CATCHUP === '0') return [];
    const ran = [];
    for (const task of store.listTasks()) {
      if (!task.enabled) continue;
      if (store.getUser(task.user_id)?.suspended) continue;
      const since = new Date(task.last_run || task.created_at);
      const due = nextRun(task.cron, since);
      if (due && due.getTime() < Date.now() - 60000) ran.push(await scheduler.runTask(task));
    }
    return ran;
  }

  // ---------- generic helpers ----------
  function send(res, status, obj, extraHeaders = {}) {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...SECURITY_HEADERS, ...extraHeaders });
    res.end(body);
  }
  function httpError(status, message, code) {
    const e = new Error(message); e.status = status; if (code) e.code = code; return e;
  }
  function authed(req) {
    if (!env.ROUTER_API_KEY) return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
    return req.headers.authorization === `Bearer ${env.ROUTER_API_KEY}`;
  }
  function clientIp(req) {
    if (env.TRUST_PROXY === '1' && req.headers['x-forwarded-for']) {
      return String(req.headers['x-forwarded-for']).split(',')[0].trim();
    }
    return req.socket.remoteAddress || 'unknown';
  }
  async function readBody(req) {
    const chunks = []; let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 1024 * 1024) throw httpError(413, 'الطلب كبير شديد (الحد 1MB)');
      chunks.push(chunk);
    }
    if (!chunks.length) return {};
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw httpError(400, 'جسم الطلب ما JSON صالح'); }
  }
  async function readRawBody(req, limit = 1024 * 1024) {
    const chunks = []; let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) throw httpError(413, 'الطلب كبير شديد (الحد 1MB)');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  function parseCookies(req) {
    const out = {};
    for (const part of String(req.headers.cookie || '').split(';')) {
      const i = part.indexOf('=');
      if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    }
    return out;
  }
  function sessionCookie(req, token, maxAgeSec) {
    const secure = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' ? '; Secure' : '';
    return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`;
  }
  function startSession(req, res, userId) {
    const token = auth.generateSessionToken();
    store.createSession(userId, auth.hashSessionToken(token), Date.now() + SESSION_TTL_MS);
    res.setHeader('set-cookie', sessionCookie(req, token, Math.floor(SESSION_TTL_MS / 1000)));
    return token;
  }
  function sessionUser(req) {
    const token = parseCookies(req)[SESSION_COOKIE];
    if (!token) return null;
    const session = store.getSession(auth.hashSessionToken(token));
    if (!session) return null;
    const user = store.getUser(session.user_id);
    return user ? { user, token } : null;
  }
  function requireUser(req, { allowSuspended = false } = {}) {
    const s = sessionUser(req);
    if (!s) throw httpError(401, 'سجل دخول أول', 'unauthorized');
    if (s.user.suspended && !allowSuspended) throw httpError(403, 'حسابك موقوف. تواصل مع الدعم.', 'suspended');
    return s;
  }
  function requireAdmin(req) {
    const { user } = requireUser(req);
    if (!['admin', 'owner'].includes(user.role)) throw httpError(403, 'للأدمن فقط', 'forbidden');
    return user;
  }
  function adminTokenOk(req) {
    return !!env.ADMIN_TOKEN && !!req.headers['x-admin-token']
      && auth.timingSafeEqualStr(req.headers['x-admin-token'], env.ADMIN_TOKEN);
  }
  function publicUser(u) {
    return {
      id: u.id, username: u.username, email: u.email || null,
      display_name: u.display_name || null, role: u.role, plan: u.plan,
      suspended: !!u.suspended, created_at: u.created_at,
    };
  }
  function byokView(userId) {
    const raw = store.getByokRaw(userId);
    if (!raw) return { configured: false, masked: null, model: null, base_url: null };
    try {
      const b = decryptByok(env, raw);
      if (!b) return { configured: true, masked: null, model: null, base_url: null };
      return { configured: true, masked: maskKey(b.apiKey), model: b.model || null, base_url: b.baseUrl || null };
    } catch { return { configured: true, masked: null, model: null, base_url: null }; }
  }
  function usageView(user) {
    const limit = store.planLimit(user.plan, user.role);
    const used = store.userUsageToday(user.id);
    const remaining = Number.isFinite(limit) ? Math.max(0, limit - used) : null;
    return {
      usage_today: used, used_week: used, period: 'week',
      limit: Number.isFinite(limit) ? limit : null,
      remaining,
      warn: remaining !== null && remaining <= limit * 0.2 && remaining > 0,
      at_cap: Number.isFinite(limit) && used >= limit,
    };
  }
  function mePayload(user) {
    const usage = usageView(user);
    return { ok: true, user: publicUser(user), ...usage, usage, byok: byokView(user.id) };
  }
  function checkCsrf(req) {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
    const origin = req.headers.origin;
    if (origin) {
      let host = null;
      try { host = new URL(origin).host; } catch { /* malformed */ }
      if (!host || host !== req.headers.host) throw httpError(403, 'طلب من مصدر غير مسموح', 'csrf');
    }
    if (req.headers['sec-fetch-site'] === 'cross-site') throw httpError(403, 'طلب من مصدر غير مسموح', 'csrf');
  }

  // ---------- static site (Phase 2 frontend in public/, built separately) ----------
  function serveStatic(req, res, url) {
    const indexFile = path.join(publicRoot, 'index.html');
    let rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
    let file = rel ? path.resolve(publicRoot, rel) : indexFile;
    const inside = file === publicRoot || file.startsWith(path.resolve(publicRoot) + path.sep);
    if (!inside || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      // SPA fallback for extension-less routes; missing assets 404 honestly.
      if (path.extname(url.pathname) || !fs.existsSync(indexFile)) return false;
      file = indexFile;
    }
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const body = fs.readFileSync(file);
    res.writeHead(200, {
      'content-type': type, 'content-length': body.length, ...SECURITY_HEADERS,
      'cache-control': path.extname(file) === '.html' ? 'no-cache' : 'public, max-age=3600',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
    return true;
  }

  // ---------- provider activation / health (admin panel) ----------
  function activationOf(statusRow) {
    if (statusRow.ready) return 'live';
    if (statusRow.status === 'documented-only' || statusRow.status === 'hook') return 'external';
    return 'needs_key';
  }
  function providersPayload() {
    const health = new Map(store.listProviderHealth().map((h) => [h.provider_id, h]));
    const providers = router.status().map((p) => {
      const h = health.get(p.id) || null;
      return {
        ...p, activation: activationOf(p),
        health: h ? { ok: h.ok, checked_at: h.checked_at, latency_ms: h.latency_ms, detail: h.detail } : null,
      };
    });
    for (const t of extra.list()) {
      providers.push({
        id: t.id, name: `${t.name_ar} (${t.name_en})`, category: 'agent-tool-extra',
        status: t.status, ready: t.ready, signup: t.signup || null, free: t.free,
        description_ar: t.description_ar,
        missing: !t.ready && t.envKey ? [t.envKey] : [],
        activation: t.ready ? 'live' : t.status === 'external' ? 'external' : 'needs_key',
        health: null,
      });
    }
    const summary = { total: providers.length, live: 0, needs_key: 0, external: 0, healthy: 0, unhealthy: 0, unchecked: 0 };
    for (const p of providers) {
      summary[p.activation]++;
      if (!p.health) summary.unchecked++;
      else if (p.health.ok) summary.healthy++;
      else summary.unhealthy++;
    }
    return { providers, summary };
  }
  async function testProvider(id) {
    const started = Date.now();
    const extraTool = extra.list().find((t) => t.id === id);
    if (extraTool) {
      const ok = extraTool.ready;
      const detail = ok
        ? (extraTool.status === 'external' ? 'أداة خارجية: بتشتغل على خادم/رابط يوفّرو المستخدم' : 'جاهزة للوكيل الآن')
        : `محتاجة مفتاح ${extraTool.envKey} (تسجيل: ${extraTool.signup})`;
      const health = store.recordProviderHealth(id, { ok, latencyMs: Date.now() - started, detail });
      return {
        ok, provider: id, activation: ok ? 'live' : 'needs_key',
        latency_ms: Date.now() - started, checked_at: health.checked_at, detail,
        ...(ok ? {} : { error: detail }),
      };
    }
    const statusRow = router.status().find((p) => p.id === id);
    if (!statusRow) throw httpError(404, 'المزود ما موجود');
    const reg = REGISTRY.providers.find((p) => p.id === id);
    const activation = activationOf(statusRow);
    let ok = false; let detail = '';
    try {
      if (activation === 'external') {
        detail = statusRow.status === 'hook'
          ? 'خارجي: خطاف مراقبة اختياري، ما بيتنادى كمزود تشغيل'
          : 'خارجي: موثّق فقط، ما في تكامل تشغيل';
      } else if (activation === 'needs_key') {
        detail = `محتاج مفتاح: ${(statusRow.missing || []).join(' + ') || reg.envKey || ''} (تسجيل: ${statusRow.signup})`;
      } else if (['model', 'gateway'].includes(reg.category)) {
        const model = env[`${reg.id.replace(/-/g, '_').toUpperCase()}_MODEL`]
          || (reg.models || []).find((m) => m.kind !== 'image')?.id;
        if (!model) detail = 'ما في نموذج محادثة مسجل للمزود ده';
        else {
          const data = await router.callProvider(reg, model, {
            messages: [{ role: 'user', content: 'ping' }], max_tokens: 16,
          });
          ok = !!data.choices?.[0]?.message;
          detail = ok ? `رد النموذج ${model}` : 'رد بدون رسالة';
        }
      } else if (reg.id === 'pollinations') {
        const img = tools.generateImage('ping', { width: 64, height: 64 });
        const res = await fetchImpl(img.url, { signal: AbortSignal.timeout(30000) });
        ok = res.ok;
        detail = ok ? `صورة رجعت HTTP ${res.status}` : `HTTP ${res.status}`;
        if (res.body?.cancel) await res.body.cancel().catch(() => {});
      } else if (reg.id === 'tavily' || reg.id === 'brave-search') {
        const out = await tools.webSearch('ping', 1);
        const want = reg.id === 'tavily' ? 'tavily' : 'brave';
        ok = out.engine === want && out.results.length > 0;
        detail = ok ? `بحث ${want} رجع نتائج` : `المحرك الفعلي ${out.engine} (المفتاح ما اشتغل)`;
      } else if (reg.id === 'firecrawl') {
        const out = await tools.fetchUrl('https://example.com/', 200);
        ok = out.engine === 'firecrawl';
        detail = ok ? 'Firecrawl جاب الصفحة' : `المحرك الفعلي ${out.engine} (المفتاح ما اشتغل)`;
      } else if (reg.id === 'azure-cognitive') {
        const out = await tools.execute('azure_translate', { text: 'hello', to: 'ar' });
        ok = Array.isArray(out) && !!out[0]?.translations?.length;
        detail = ok ? 'الترجمة رجعت' : 'رد ترجمة غير متوقع';
      } else {
        // Key is configured but there is no no-cost/safe probe endpoint we
        // can call honestly (unknown payload/billing) — say so, don't fake.
        detail = 'المفتاح مضبوط، لكن ما في فحص مجاني آمن للمزود ده';
      }
    } catch (e) {
      ok = false;
      detail = redact(e.message).slice(0, 300);
    }
    const latencyMs = Date.now() - started;
    const health = store.recordProviderHealth(id, { ok, latencyMs, detail });
    return {
      ok, provider: id, activation, latency_ms: latencyMs,
      checked_at: health.checked_at, detail,
      ...(ok ? {} : { error: detail }),
    };
  }

  // ---------- Phase 2 JSON API (/api/*, cookie session) ----------
  async function handleApi(req, res, url) {
    const route = `${req.method} ${url.pathname}`;
    checkCsrf(req);

    // NOTE: email verification is NOT implemented (no SMTP in this service).
    // Registration validates format + blocks disposable domains only; the
    // address is not proven to belong to the registrant. See README.
    if (route === 'POST /api/register') {
      const body = await readBody(req);
      if (String(body.website || '').trim()) {
        // Honeypot filled = bot. Fake success, create nothing.
        return send(res, 201, { ok: true, user: { username: String(body.username || '').toLowerCase() } });
      }
      const ip = clientIp(req);
      const limit = Number(env.REGISTER_LIMIT_PER_HOUR || 20);
      const now = Date.now();
      const hits = (registerHits.get(ip) || []).filter((t) => now - t < 3600000);
      if (hits.length >= limit) return send(res, 429, { error: 'تسجيلات كتيرة من نفس العنوان، استنى شوية' });
      hits.push(now); registerHits.set(ip, hits);
      const { errors, values } = auth.validateRegistration(body);
      if (errors) return send(res, 400, { error: Object.values(errors)[0], errors });
      let user;
      try {
        user = store.createAccount({
          username: values.username, email: values.email,
          passwordHash: await auth.hashPassword(values.password),
          displayName: values.displayName,
        });
      } catch (e) {
        if (e.code === 'duplicate') return send(res, 409, { error: e.message, errors: e.field ? { [e.field]: e.message } : undefined });
        throw e;
      }
      startSession(req, res, user.id);
      return send(res, 201, mePayload(user));
    }

    if (route === 'POST /api/login') {
      const body = await readBody(req);
      const identifier = String(body.identifier ?? body.username ?? body.email ?? '').trim().toLowerCase();
      const password = String(body.password ?? '');
      if (!identifier || !password) return send(res, 400, { error: 'اكتب اسم المستخدم/الإيميل وكلمة السر' });
      const key = `${clientIp(req)}|${identifier}`;
      const rec = loginFailures.get(key);
      if (rec?.lockedUntil > Date.now()) {
        return send(res, 429, { error: 'محاولات كتيرة غلط، الحساب مقفول مؤقتًا. استنى 15 دقيقة' });
      }
      const row = store.getUserByLogin(identifier);
      const ok = await auth.verifyPassword(password, row?.password_hash || await auth.dummyHash());
      if (!row || !row.password_hash || !ok) {
        const count = (rec?.count || 0) + 1;
        const max = Number(env.LOGIN_MAX_FAILURES || 5);
        loginFailures.set(key, { count, lockedUntil: count >= max ? Date.now() + 15 * 60000 : 0 });
        return send(res, 401, { error: 'بيانات الدخول غلط' });
      }
      loginFailures.delete(key);
      const user = store.getUser(row.id);
      if (user.suspended) return send(res, 403, { error: 'حسابك موقوف. تواصل مع الدعم.' });
      startSession(req, res, user.id);
      return send(res, 200, mePayload(user));
    }

    if (route === 'POST /api/logout') {
      const token = parseCookies(req)[SESSION_COOKIE];
      if (token) store.deleteSession(auth.hashSessionToken(token));
      res.setHeader('set-cookie', sessionCookie(req, '', 0));
      return send(res, 200, { ok: true });
    }

    if (route === 'GET /api/me') {
      const { user } = requireUser(req, { allowSuspended: true });
      return send(res, 200, mePayload(user));
    }

    if (route === 'POST /api/chat') {
      const { user } = requireUser(req);
      const body = await readBody(req);
      const prompt = String(body.prompt ?? body.message ?? body.content ?? '').trim();
      if (!prompt) return send(res, 400, { error: 'اكتب رسالتك' });
      if (prompt.length > 20000) return send(res, 400, { error: 'الرسالة طويلة شديد' });
      const connectCmd = parseConnectCommand(prompt);
      if (connectCmd) {
        const out = await handleConnectCommand(connectCmd, user.id, req);
        return send(res, 200, { ...out, usage: usageView(user) });
      }
      const cmd = parseChatCommand(prompt);
      if (cmd) {
        const out = await handleChatCommand(cmd, user.id);
        return send(res, 200, { ...out, usage: usageView(user) });
      }
      const out = await agent.run({ prompt, userId: user.id, origin: 'user_request', maxSteps: body.max_steps || 8 });
      return send(res, 200, {
        reply: out.reply, provider: out.provider || null, model: out.model || null,
        steps: (out.steps || []).length, usage: usageView(store.getUser(user.id)),
      });
    }
    if (route === 'GET /api/chat/history') {
      const { user } = requireUser(req, { allowSuspended: true });
      const messages = store.history(user.id, 50);
      return send(res, 200, { messages, history: messages });
    }

    // --- tasks, scoped to the session user (ownership = 404, no leaking) ---
    if (route === 'GET /api/tasks') {
      const { user } = requireUser(req, { allowSuspended: true });
      return send(res, 200, { tasks: store.listTasks(user.id).map(taskView) });
    }
    if (route === 'POST /api/tasks') {
      const { user } = requireUser(req);
      const body = await readBody(req);
      let { cron, prompt, name } = body;
      if (!cron && body.phrase) {
        const parsed = parseNaturalTask(body.phrase);
        if (!parsed) return send(res, 400, { error: 'ما فهمت صيغة الجدولة. جرّب: «كل يوم 8 صباحًا لخص لي أخبار التقنية»' });
        cron = parsed.cron; prompt = prompt || parsed.prompt;
      }
      if (!cron || !prompt) return send(res, 400, { error: 'محتاج cron + prompt أو phrase بالعربي' });
      parseCron(cron);
      const task = store.createTask({ userId: user.id, name: name || String(prompt).slice(0, 60), cron, prompt });
      return send(res, 201, { task: taskView(task), confirmation_ar: `اتعملت المهمة. التشغيل الجاي: ${formatKhartoum(nextRun(task.cron))}` });
    }
    const taskMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)(\/(pause|resume|run|runs))?$/);
    if (taskMatch) {
      const [, id, , action] = taskMatch;
      const { user } = requireUser(req, { allowSuspended: req.method === 'GET' });
      const task = store.getTask(decodeURIComponent(id));
      if (!task || task.user_id !== user.id) return send(res, 404, { error: 'المهمة ما موجودة' });
      if (req.method === 'GET' && !action) return send(res, 200, { task: taskView(task) });
      if (req.method === 'DELETE' && !action) { store.deleteTask(task.id); return send(res, 200, { deleted: true }); }
      if (req.method === 'PATCH' && !action) {
        const body = await readBody(req);
        if (body.cron) parseCron(body.cron);
        return send(res, 200, { task: taskView(store.updateTask(task.id, body)) });
      }
      if (req.method === 'POST' && action === 'pause') return send(res, 200, { task: taskView(store.setTaskEnabled(task.id, false)) });
      if (req.method === 'POST' && action === 'resume') return send(res, 200, { task: taskView(store.setTaskEnabled(task.id, true)) });
      if (req.method === 'POST' && action === 'run') return send(res, 200, await scheduler.runTask(task));
      if (req.method === 'GET' && action === 'runs') return send(res, 200, { runs: store.listRuns(task.id) });
      return send(res, 404, { error: 'مسار غير موجود', route });
    }

    // --- files, jailed to the user's own computer ---
    if (route === 'GET /api/files') {
      const { user } = requireUser(req, { allowSuspended: true });
      const dir = url.searchParams.get('path') || 'home';
      return send(res, 200, { path: dir, files: computerFor(user.id).list(dir) });
    }
    if (route === 'GET /api/files/content') {
      const { user } = requireUser(req, { allowSuspended: true });
      const p = url.searchParams.get('path');
      if (!p) return send(res, 400, { error: 'path مطلوب' });
      return send(res, 200, computerFor(user.id).read(p));
    }
    if (route === 'PUT /api/files/content') {
      const { user } = requireUser(req);
      const body = await readBody(req);
      if (!body.path || body.content === undefined) return send(res, 400, { error: 'path وcontent مطلوبين' });
      return send(res, 200, computerFor(user.id).write(body.path, body.content));
    }
    if (route === 'DELETE /api/files/content') {
      const { user } = requireUser(req);
      const body = await readBody(req).catch(() => ({}));
      const p = url.searchParams.get('path') || body.path;
      if (!p) return send(res, 400, { error: 'path مطلوب' });
      if (['.', 'home', 'projects', 'downloads', 'memory', 'logs'].includes(String(p).replace(/^\/+|\/+$/g, ''))) {
        return send(res, 400, { error: 'ممنوع حذف المجلدات الأساسية' });
      }
      return send(res, 200, computerFor(user.id).remove(p));
    }

    // --- BYOK ---
    if (route === 'GET /api/byok') {
      const { user } = requireUser(req, { allowSuspended: true });
      return send(res, 200, { byok: byokView(user.id) });
    }
    if (route === 'PUT /api/byok') {
      const { user } = requireUser(req);
      const body = await readBody(req);
      const baseUrl = String(body.base_url ?? body.baseUrl ?? '').trim().replace(/\/$/, '');
      const apiKey = String(body.api_key ?? body.apiKey ?? '').trim();
      const model = String(body.model ?? '').trim();
      if (!baseUrl || !apiKey || !model) return send(res, 400, { error: 'محتاج base_url وapi_key وmodel' });
      let u;
      try { u = new URL(baseUrl); } catch { return send(res, 400, { error: 'رابط base_url غير صالح' }); }
      if (u.protocol !== 'https:') return send(res, 400, { error: 'base_url لازم https' });
      if (u.username || u.password) return send(res, 400, { error: 'روابط فيها بيانات دخول ممنوعة' });
      // Literal private/local hosts are rejected at save time; full DNS
      // SSRF check runs on /api/byok/test before any request is made.
      const { isPrivateIp } = require('./core');
      const net = require('node:net');
      if (u.hostname === 'localhost' || u.hostname.endsWith('.local')
        || (net.isIP(u.hostname) && isPrivateIp(u.hostname))) {
        return send(res, 400, { error: 'ممنوع: عنوان داخلي' });
      }
      if (!env.BYOK_ENCRYPTION_KEY) return send(res, 503, { error: 'BYOK ما مضبوط في السيرفر (BYOK_ENCRYPTION_KEY)' });
      store.setByok(user.id, encryptByok(env, { baseUrl, apiKey, model }));
      const view = byokView(user.id);
      return send(res, 200, { saved: true, masked: view.masked, model: view.model, byok: view });
    }
    if (route === 'DELETE /api/byok') {
      const { user } = requireUser(req);
      store.setByok(user.id, null);
      return send(res, 200, { deleted: true, byok: byokView(user.id) });
    }
    if (route === 'POST /api/byok/test') {
      const { user } = requireUser(req);
      const body = await readBody(req);
      let cfg = null;
      if (body.base_url || body.baseUrl || body.api_key || body.apiKey) {
        cfg = {
          baseUrl: String(body.base_url ?? body.baseUrl ?? '').trim().replace(/\/$/, ''),
          apiKey: String(body.api_key ?? body.apiKey ?? '').trim(),
          model: String(body.model ?? '').trim(),
        };
      } else {
        try { cfg = decryptByok(env, store.getByokRaw(user.id)); } catch { cfg = null; }
      }
      if (!cfg?.baseUrl || !cfg?.apiKey || !cfg?.model) {
        return send(res, 400, { ok: false, error: 'ما في مفتاح BYOK محفوظ أو مرسل للفحص' });
      }
      try {
        const u = await assertPublicUrl(cfg.baseUrl, lookupImpl);
        if (u.protocol !== 'https:') return send(res, 400, { ok: false, error: 'base_url لازم https عام' });
        const res2 = await fetchImpl(`${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
          body: JSON.stringify({ model: cfg.model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 }),
          signal: AbortSignal.timeout(20000),
        });
        const text = await res2.text();
        let data = null; try { data = JSON.parse(text); } catch { /* keep null */ }
        if (!res2.ok || data?.error) {
          return send(res, 200, { ok: false, error: redact(data?.error?.message || text || `HTTP ${res2.status}`).slice(0, 300) });
        }
        return send(res, 200, { ok: true, model: cfg.model, masked: maskKey(cfg.apiKey) });
      } catch (e) {
        return send(res, 200, { ok: false, error: redact(e.message).slice(0, 300) });
      }
    }

    if (route === 'POST /api/account/password') {
      const { user, token } = requireUser(req, { allowSuspended: true });
      const body = await readBody(req);
      const current = String(body.current_password ?? body.currentPassword ?? '');
      const next = auth.validatePassword(body.new_password ?? body.newPassword ?? '');
      if (next.error) return send(res, 400, { error: next.error, errors: { new_password: next.error } });
      const row = store.getUserAuth(user.id);
      if (!row?.password_hash || !(await auth.verifyPassword(current, row.password_hash))) {
        return send(res, 401, { error: 'كلمة السر الحالية غلط' });
      }
      store.setPasswordHash(user.id, await auth.hashPassword(next.value));
      store.deleteUserSessions(user.id, auth.hashSessionToken(token));
      return send(res, 200, { ok: true });
    }

    // --- connections (connect-link system, scoped to session user) ---
    if (route === 'POST /api/connections/link') {
      const { user } = requireUser(req);
      const body = await readBody(req);
      refreshConnectBase(req);
      const service = String(body.service || '').trim() || undefined;
      const type = String(body.type || (service && SERVICE_CATALOG[service]?.type) || '').trim();
      if (!type) return send(res, 400, { error: 'محتاج type أو service معروف' });
      if (service && !SERVICE_CATALOG[service] && !['webhook', 'mcp', 'custom-rest'].includes(service)) {
        return send(res, 400, { error: `خدمة غير معروفة: ${service}` });
      }
      const ttl = Math.min(Math.max(Number(body.ttlMinutes ?? body.ttl_minutes ?? 15) || 15, 1), 1440);
      const link = connect.createLink({
        userId: user.id, type, service,
        scopes: Array.isArray(body.scopes) ? body.scopes : [],
        ttlMinutes: ttl,
      });
      return send(res, 201, {
        ok: true, url: link.url, link: link.url, code: link.code,
        expires_at: link.expires_at, qr_payload: link.qr_payload, type, service: service || type,
      });
    }
    if (route === 'GET /api/connections') {
      const { user } = requireUser(req, { allowSuspended: true });
      refreshConnectBase(req);
      return send(res, 200, {
        connections: connect.listConnections(user.id),
        services: Object.entries(SERVICE_CATALOG).map(([service, v]) => ({ service, name_ar: v.name_ar, type: v.type, note: v.note })),
      });
    }
    if (route === 'GET /api/connections/audit') {
      const { user } = requireUser(req, { allowSuspended: true });
      return send(res, 200, { audit: connect.auditLog(user.id).slice(-100).reverse() });
    }
    if (route === 'POST /api/connections/webhook') {
      const { user } = requireUser(req);
      const body = await readBody(req);
      refreshConnectBase(req);
      const wh = connect.createWebhook({ userId: user.id, name: String(body.name || '').trim() || undefined });
      return send(res, 201, { ok: true, ...wh, note_ar: 'السر بيظهر مرة واحدة بس — احفظو هسي.' });
    }
    if (route === 'POST /api/connections/mcp') {
      const { user } = requireUser(req);
      await readBody(req).catch(() => ({}));
      refreshConnectBase(req);
      const m = connect.createMcpEndpoint({ userId: user.id });
      return send(res, 201, { ok: true, ...m, note_ar: 'التوكن بيظهر مرة واحدة بس — احفظو هسي.' });
    }
    if (route === 'POST /api/connections/rest') {
      const { user } = requireUser(req);
      const body = await readBody(req);
      refreshConnectBase(req);
      const conn = await connect.createRestConnector({
        userId: user.id,
        name: String(body.name || '').trim(),
        baseUrl: body.baseUrl ?? body.base_url,
        authType: body.authType ?? body.auth_type ?? 'none',
        authValue: body.authValue ?? body.auth_value,
        authHeaderName: body.authHeaderName ?? body.auth_header_name,
        headers: body.headers || {},
        endpoints: body.endpoints || [],
      });
      return send(res, 201, { ok: true, connection: conn });
    }
    const restMatch = url.pathname.match(/^\/api\/connections\/rest\/([^/]+)\/(test|call)$/);
    if (restMatch && req.method === 'POST') {
      const { user } = requireUser(req);
      const id = decodeURIComponent(restMatch[1]);
      try {
        if (restMatch[2] === 'test') {
          await readBody(req).catch(() => ({}));
          return send(res, 200, await connect.testConnection(user.id, id));
        }
        const body = await readBody(req);
        if (!body.endpoint) return send(res, 400, { error: 'endpoint مطلوب' });
        return send(res, 200, await connect.callRestTool(user.id, id, body.endpoint, body.params || {}));
      } catch (e) {
        if (/غير موجود/.test(e.message)) return send(res, 404, { error: e.message });
        throw e;
      }
    }
    const connMatch = url.pathname.match(/^\/api\/connections\/([^/]+)$/);
    if (connMatch && req.method === 'DELETE') {
      const { user } = requireUser(req);
      try {
        return send(res, 200, connect.disconnect(user.id, decodeURIComponent(connMatch[1])));
      } catch (e) {
        return send(res, 404, { error: e.message });
      }
    }

    // --- admin ---
    if (route === 'GET /api/admin/providers' || /^POST \/api\/admin\/providers\/[^/]+\/test$/.test(route)) {
      if (!adminTokenOk(req)) requireAdmin(req);
      if (route === 'GET /api/admin/providers') return send(res, 200, providersPayload());
      const id = decodeURIComponent(url.pathname.split('/')[4]);
      return send(res, 200, await testProvider(id));
    }
    if (route === 'GET /api/admin/users') {
      requireAdmin(req);
      const users = store.listUsers().map((u) => ({
        ...publicUser(u), has_byok: u.has_byok, usage_today: u.usage_today,
        limit: Number.isFinite(store.planLimit(u.plan, u.role)) ? store.planLimit(u.plan, u.role) : null,
      }));
      return send(res, 200, { users });
    }
    const adminMatch = url.pathname.match(/^\/api\/admin\/users\/([^/]+)\/(suspend|plan)$/);
    if (adminMatch && req.method === 'POST') {
      const admin = requireAdmin(req);
      const target = store.getUser(decodeURIComponent(adminMatch[1]));
      if (!target) return send(res, 404, { error: 'المستخدم ما موجود' });
      const body = await readBody(req);
      if (adminMatch[2] === 'suspend') {
        const suspended = body.suspended === undefined ? true : !!body.suspended;
        if (suspended && (target.role === 'owner' || target.id === admin.id)) {
          return send(res, 400, { error: 'ما تقدر توقف المالك أو نفسك' });
        }
        const updated = store.setSuspended(target.id, suspended);
        return send(res, 200, { ok: true, user: publicUser(updated) });
      }
      if (!PLANS.includes(body.plan)) return send(res, 400, { error: `الخطة لازم واحدة من: ${PLANS.join(', ')}` });
      const updated = store.setPlan(target.id, body.plan);
      return send(res, 200, { ok: true, user: publicUser(updated) });
    }

    return send(res, 404, { error: 'مسار غير موجود', route });
  }

  // ---------- public connect surfaces (no session: link code / signature /
  // MCP bearer token / OAuth state are the credentials) ----------
  async function handlePublicConnect(req, res, url) {
    const route = `${req.method} ${url.pathname}`;
    refreshConnectBase(req);

    if (route === 'GET /status') return send(res, 200, statusPayload());

    const connectMatch = url.pathname.match(/^\/connect\/([A-Za-z0-9]+)$/);
    if (connectMatch && req.method === 'GET') {
      const code = connectMatch[1].toUpperCase();
      let info;
      try { info = connect.redeemLink(code); }
      catch (e) {
        return sendHtml(res, 410, connectPageHtml({
          title: 'رابط الربط',
          body: `<h1>الرابط ما شغال</h1><p class="muted">${escHtml(e.message)}</p><p class="muted">اطلب رابط ربط جديد من لوحة التحكم أو من المحادثة: «اصنع لي رابط ربط …».</p>`,
        }));
      }
      const head = `<h1>ربط ${escHtml(info.service_ar)}</h1>
        <p><span class="chip">${escHtml(info.type)}</span><span class="chip">ينتهي: ${escHtml(new Date(info.expires_at).toLocaleString('ar-SD', { timeZone: 'Africa/Khartoum' }))}</span>${info.single_use ? '<span class="chip">استعمال واحد</span>' : ''}</p>
        ${info.scopes?.length ? `<p class="muted">الصلاحيات: ${info.scopes.map(escHtml).join('، ')}</p>` : ''}
        ${info.note ? `<p class="muted">${escHtml(info.note)}</p>` : ''}`;
      let body = head;
      if (info.type === 'api_key') {
        body += `<form id="f"><label for="k">مفتاح API</label>
          <input id="k" type="password" dir="ltr" autocomplete="off" required placeholder="الصق المفتاح هنا">
          <label for="b">رابط الخدمة Base URL (اختياري)</label>
          <input id="b" dir="ltr" autocomplete="off" placeholder="https://…/v1">
          <label for="m">النموذج (اختياري)</label>
          <input id="m" dir="ltr" autocomplete="off">
          <button type="submit" id="btn">ربط وحفظ مشفّر</button>
          <div class="err" id="err"></div><div class="ok" id="ok"></div></form>
          <p class="muted">المفتاح بيتحفظ مشفّر (AES-256-GCM) وما بيظهر تاني أبداً إلا مقنّع. الرابط ده استعمال واحد وبينتهي بعد الاستخدام.</p>
          <script>
          document.getElementById('f').onsubmit=async function(e){e.preventDefault();
          var btn=document.getElementById('btn'),err=document.getElementById('err'),ok=document.getElementById('ok');
          btn.disabled=true;err.style.display='none';
          try{var r=await fetch(location.pathname+'/complete',{method:'POST',headers:{'content-type':'application/json'},
          body:JSON.stringify({apiKey:document.getElementById('k').value.trim(),baseUrl:document.getElementById('b').value.trim()||undefined,model:document.getElementById('m').value.trim()||undefined})});
          var d=await r.json().catch(function(){return{}});
          if(!r.ok)throw new Error(d.error||'حصلت مشكلة');
          ok.textContent='تمام ✅ اتربطت الخدمة وحُفظ المفتاح مشفّر. تقدر تقفل الصفحة دي.';
          ok.style.display='block';document.getElementById('k').value='';btn.style.display='none';}
          catch(ex){err.textContent=ex.message;err.style.display='block';btn.disabled=false;}};
          </script>`;
      } else if (info.type === 'oauth') {
        body += `<p class="muted">حتتحول لصفحة تسجيل دخول ${escHtml(info.service_ar)} الرسمية للموافقة، وبعدها ترجع هنا. ما بنشوف كلمة سرك أبداً.</p>
          <a class="btn" href="/auth/${encodeURIComponent(info.service)}/start?code=${encodeURIComponent(code)}">المتابعة لتسجيل الدخول</a>`;
      } else if (info.type === 'webhook') {
        body += `<p class="muted">الويبهوك بيتنشئ من تبويب «الاتصالات» في لوحة التحكم أو بقولك في المحادثة «اصنع لي رابط ربط ويبهوك» — هناك بيظهر ليك رابط الاستقبال والسر مرة واحدة. الرابط الحالي صالح لحدي وقت الانتهاء الفوق.</p>`;
      } else if (info.type === 'mcp') {
        body += `<p class="muted">نقطة MCP بتتنشئ من تبويب «الاتصالات» في لوحة التحكم أو بقولك في المحادثة «اصنع لي رابط ربط MCP» — هناك بيظهر ليك الرابط والتوكن مرة واحدة.</p>`;
      } else if (info.type === 'rest') {
        body += `<p class="muted">موصّل REST المخصص بيتنشئ من تبويب «الاتصالات» في لوحة التحكم: الاسم، رابط الخدمة، ونقاط الاتصال — وبيتحول لأدوات يستدعيها الوكيل.</p>`;
      } else if (info.type === 'channel') {
        body += `<p class="muted">ربط القنوات بيتم من لوحة التحكم/المحادثة. واتساب: ربط يدوي للمالك فقط من «الأجهزة المرتبطة» الرسمية — الأتمتة غير الرسمية ممكن تحظر الرقم.</p>`;
      }
      return sendHtml(res, 200, connectPageHtml({ title: `ربط ${info.service_ar}`, body }));
    }

    const completeMatch = url.pathname.match(/^\/connect\/([A-Za-z0-9]+)\/complete$/);
    if (completeMatch && req.method === 'POST') {
      checkCsrf(req);
      const body = await readBody(req);
      try {
        const connection = connect.completeApiKeyConnect(completeMatch[1].toUpperCase(), {
          apiKey: body.apiKey ?? body.api_key,
          baseUrl: body.baseUrl ?? body.base_url,
          model: body.model,
        });
        return send(res, 200, { ok: true, connection });
      } catch (e) {
        return send(res, 400, { error: redact(e.message) });
      }
    }

    const hookMatch = url.pathname.match(/^\/hooks\/([^/]+)$/);
    if (hookMatch && req.method === 'POST') {
      const id = decodeURIComponent(hookMatch[1]);
      const raw = await readRawBody(req);
      const signature = req.headers['x-taker-signature'] || req.headers['x-hub-signature-256'] || req.headers['x-signature'];
      if (!connect.verifyWebhook(id, raw, signature)) {
        return send(res, 401, { ok: false, error: 'توقيع الويبهوك غلط أو ناقص (x-taker-signature: HMAC-SHA256 hex)' });
      }
      let event;
      try { event = JSON.parse(raw.toString('utf8')); }
      catch { event = { raw: raw.toString('utf8').slice(0, 4000) }; }
      connect.recordEvent(id, event);
      return send(res, 200, { ok: true });
    }

    if (route === 'POST /mcp') {
      const body = await readBody(req);
      const rpcId = body.id ?? null;
      const rpcError = (status, code, message) => send(res, status, { jsonrpc: '2.0', id: rpcId, error: { code, message } });
      const authz = String(req.headers.authorization || '');
      const token = authz.startsWith('Bearer ') ? authz.slice(7).trim() : '';
      const owner = connect.verifyMcpToken(token);
      if (!owner) return rpcError(401, -32001, 'توكن MCP غلط أو ناقص (Authorization: Bearer <token>)');
      const method = body.method;
      const params = body.params || {};
      if (method === 'initialize') {
        return send(res, 200, { jsonrpc: '2.0', id: rpcId, result: {
          protocolVersion: params.protocolVersion || '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'وكيل TAKER MCP', version: '1.0.0' },
        } });
      }
      if (method === 'ping') return send(res, 200, { jsonrpc: '2.0', id: rpcId, result: {} });
      if (method === 'tools/list') {
        const list = [
          { name: 'chat', description: 'إرسال رسالة لوكيل TAKER والحصول على الرد', inputSchema: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] } },
          { name: 'list_connections', description: 'عرض خدمات صاحب التوكن المرتبطة (مقنّعة)', inputSchema: { type: 'object', properties: {} } },
          { name: 'call_rest_tool', description: 'استدعاء نقطة من موصّل REST عرّفه صاحب التوكن', inputSchema: { type: 'object', properties: { connector: { type: 'string' }, endpoint: { type: 'string' }, params: { type: 'object' } }, required: ['connector', 'endpoint'] } },
          ...extra.definitions().map((d) => ({
            name: d.function.name, description: d.function.description, inputSchema: d.function.parameters,
          })),
        ];
        return send(res, 200, { jsonrpc: '2.0', id: rpcId, result: { tools: list } });
      }
      if (method === 'tools/call') {
        const name = params.name;
        const args = params.arguments || {};
        try {
          let result;
          if (name === 'chat') {
            const out = await agent.run({ prompt: String(args.prompt || args.message || ''), userId: owner.userId, origin: 'user_request' });
            result = { reply: out.reply, provider: out.provider || null, model: out.model || null };
          } else if (name === 'list_connections') {
            result = { connections: connect.listConnections(owner.userId) };
          } else if (name === 'call_rest_tool') {
            result = await connect.callRestTool(owner.userId, args.connector, args.endpoint, args.params || {});
          } else if (tools.extraNames.has(name)) {
            // Extra tools only, scoped to the token owner (memory/calendar/
            // reminders are per-user; reminder_create makes a real task).
            result = await tools.execute(name, args, owner.userId);
          } else {
            return rpcError(200, -32602, `أداة غير متاحة عبر MCP: ${name}`);
          }
          return send(res, 200, { jsonrpc: '2.0', id: rpcId, result: {
            content: [{ type: 'text', text: JSON.stringify(result) }],
            structuredContent: result, isError: false,
          } });
        } catch (e) {
          return send(res, 200, { jsonrpc: '2.0', id: rpcId, result: {
            content: [{ type: 'text', text: redact(e.message) }], isError: true,
          } });
        }
      }
      return rpcError(200, -32601, `طريقة MCP غير مدعومة: ${method}`);
    }

    const authStart = url.pathname.match(/^\/auth\/([a-z]+)\/start$/);
    if (authStart && req.method === 'GET') {
      const service = authStart[1];
      const code = String(url.searchParams.get('code') || '').toUpperCase();
      if (!code) {
        return sendHtml(res, 400, connectPageHtml({ title: 'ربط OAuth', body: '<h1>ناقص كود الربط</h1><p class="muted">اطلب رابط ربط جديد من لوحة التحكم أو المحادثة.</p>' }));
      }
      let info;
      try { info = connect.redeemLink(code); }
      catch (e) {
        return sendHtml(res, 410, connectPageHtml({ title: 'ربط OAuth', body: `<h1>الرابط ما شغال</h1><p class="muted">${escHtml(e.message)}</p>` }));
      }
      if (info.type !== 'oauth' || info.service !== service) {
        return sendHtml(res, 400, connectPageHtml({ title: 'ربط OAuth', body: '<h1>رابط غير مطابق</h1><p class="muted">الكود ده ما حق خدمة OAuth دي. اطلب رابط جديد.</p>' }));
      }
      const redirectUri = `${connect.baseUrl}/auth/${service}/callback`;
      let authorizeUrl;
      try {
        authorizeUrl = connect.oauthStart(service, redirectUri, { userId: info.userId, scopes: info.scopes });
      } catch (e) {
        // Honest setup error (missing client id/secret etc.) — no fake flow.
        return sendHtml(res, 503, connectPageHtml({
          title: 'ربط OAuth',
          body: `<h1>الربط لسه ما مفعّل</h1><p class="muted">${escHtml(e.message)}</p><p class="muted">رابط الرجوع المطلوب إضافته في تطبيق OAuth: <code dir="ltr">${escHtml(redirectUri)}</code></p>`,
        }));
      }
      const state = new URL(authorizeUrl).searchParams.get('state');
      if (state) oauthPending.set(state, { code, userId: info.userId, service, exp: Date.now() + 15 * 60000 });
      res.writeHead(302, { location: authorizeUrl, ...SECURITY_HEADERS, 'cache-control': 'no-store' });
      return res.end();
    }

    const authCallback = url.pathname.match(/^\/auth\/([a-z]+)\/callback$/);
    if (authCallback && req.method === 'GET') {
      const service = authCallback[1];
      const providerError = url.searchParams.get('error');
      if (providerError) {
        return sendHtml(res, 400, connectPageHtml({ title: 'ربط OAuth', body: `<h1>ما تم الربط</h1><p class="muted">${escHtml(url.searchParams.get('error_description') || providerError)}</p>` }));
      }
      const state = url.searchParams.get('state') || '';
      const pending = oauthPending.get(state);
      if (!pending || pending.service !== service || pending.exp < Date.now()) {
        return sendHtml(res, 400, connectPageHtml({ title: 'ربط OAuth', body: '<h1>جلسة الربط انتهت</h1><p class="muted">اطلب رابط ربط جديد وابدأ من الأول (ممكن السيرفر اتعاد تشغيلو أثناء الربط).</p>' }));
      }
      oauthPending.delete(state);
      try {
        const redirectUri = `${connect.baseUrl}/auth/${service}/callback`;
        const connection = await connect.oauthCallback(
          service, url.searchParams.get('code') || '', redirectUri, pending.userId, { state });
        // Enforce single-use of the connect link after a successful OAuth.
        try { connect.revokeLink(pending.code, pending.userId); } catch { /* already consumed */ }
        return sendHtml(res, 200, connectPageHtml({
          title: 'تم الربط',
          body: `<h1>تمام ✅ اتربط ${escHtml(SERVICE_CATALOG[service]?.name_ar || service)}</h1><p class="muted">الحالة: ${escHtml(connection.status)}${connection.masked_key ? ` · التوكن مقنّع ${escHtml(connection.masked_key)}` : ''}. تقدر تقفل الصفحة دي وتشوف الاتصال في لوحة التحكم.</p>`,
        }));
      } catch (e) {
        return sendHtml(res, 502, connectPageHtml({ title: 'ربط OAuth', body: `<h1>فشل إكمال الربط</h1><p class="muted">${escHtml(redact(e.message))}</p>` }));
      }
    }

    return send(res, 404, { error: 'مسار غير موجود', route });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const route = `${req.method} ${url.pathname}`;
    try {
      if (route === 'GET /health') {
        const ready = router.status().filter((p) => p.ready).map((p) => p.id);
        return send(res, 200, { ok: true, service: 'taker-agent', version: '1.0.0', on_demand_only: true, ready_providers: ready, computer: computer.info().layout });
      }
      if (url.pathname === '/status' || url.pathname === '/mcp'
        || url.pathname.startsWith('/connect/') || url.pathname.startsWith('/hooks/')
        || url.pathname.startsWith('/auth/')) {
        if (url.pathname !== '/status' && rateLimited(req)) return send(res, 429, { error: 'طلبات كتيرة، استنى شوية' });
        return await handlePublicConnect(req, res, url);
      }
      // Phase 2 site: static + SPA fallback for non-API GET/HEAD.
      if (['GET', 'HEAD'].includes(req.method)
        && !url.pathname.startsWith('/api/') && !url.pathname.startsWith('/v1/')) {
        if (serveStatic(req, res, url)) return;
        if (url.pathname === '/') {
          return send(res, 200, { ok: true, service: 'taker-agent', note: 'الواجهة لسه ما اتبنت (public/index.html غير موجود)' });
        }
        return send(res, 404, { error: 'مسار غير موجود', route });
      }
      // rate limit (API surfaces only; static/health exempt)
      if (rateLimited(req)) return send(res, 429, { error: 'طلبات كتيرة، استنى شوية' });

      if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);

      // Phase 1 owner API-key surface, unchanged.
      if (!authed(req)) return send(res, 401, { error: 'مفتاح API غلط أو ناقص (Authorization: Bearer ROUTER_API_KEY)' });

      if (route === 'GET /v1/models') return send(res, 200, { object: 'list', data: router.modelsList() });
      if (route === 'GET /v1/providers') return send(res, 200, { providers: router.status() });
      if (route === 'POST /v1/chat/completions') {
        const body = await readBody(req);
        if (!Array.isArray(body.messages) || !body.messages.length) return send(res, 400, { error: 'messages مطلوبة' });
        if (body.model === 'auto-code') body.task_type = 'code';
        if (body.model === 'auto-general') body.task_type = 'general';
        if (body.model === 'auto-vision') body.task_type = 'vision';
        if (String(body.model || '').startsWith('auto')) body.model = 'auto';
        const data = await router.chat(body, { userId: body.user || null });
        return send(res, 200, data);
      }
      if (route === 'POST /v1/agent') {
        const body = await readBody(req);
        const userId = body.user || 'taker';
        const connectCmd = parseConnectCommand(body.prompt || '');
        if (connectCmd) return send(res, 200, await handleConnectCommand(connectCmd, userId, req));
        const cmd = parseChatCommand(body.prompt || '');
        if (cmd) return send(res, 200, await handleChatCommand(cmd, userId));
        const out = await agent.run({ prompt: body.prompt, userId, origin: 'user_request', maxSteps: body.max_steps || 8 });
        return send(res, 200, out);
      }
      if (route === 'POST /v1/tools') {
        const body = await readBody(req);
        return send(res, 200, { result: await tools.execute(body.tool, body.args || {}, body.user || 'taker') });
      }
      // recurring tasks API
      if (route === 'GET /v1/tasks') return send(res, 200, { tasks: store.listTasks(url.searchParams.get('user') || undefined).map(taskView) });
      if (route === 'POST /v1/tasks') {
        const body = await readBody(req);
        let { cron, prompt, name } = body;
        if (!cron && body.phrase) {
          const parsed = parseNaturalTask(body.phrase);
          if (!parsed) return send(res, 400, { error: 'ما فهمت صيغة الجدولة. جرّب: «كل يوم 8 صباحًا لخص لي أخبار التقنية»' });
          cron = parsed.cron; prompt = parsed.prompt;
        }
        if (!cron || !prompt) return send(res, 400, { error: 'محتاج cron + prompt أو phrase بالعربي' });
        parseCron(cron);
        const task = store.createTask({ userId: body.user || 'taker', name: name || prompt.slice(0, 60), cron, prompt });
        return send(res, 201, { task: taskView(task), confirmation_ar: `اتعملت المهمة. التشغيل الجاي: ${formatKhartoum(nextRun(task.cron))}` });
      }
      const taskMatch = url.pathname.match(/^\/v1\/tasks\/([^/]+)(\/(pause|resume|run|runs))?$/);
      if (taskMatch) {
        const [, id, , action] = taskMatch;
        const task = store.getTask(id);
        if (!task) return send(res, 404, { error: 'المهمة ما موجودة' });
        if (req.method === 'DELETE' && !action) { store.deleteTask(id); return send(res, 200, { deleted: true }); }
        if (req.method === 'PATCH' && !action) {
          const body = await readBody(req);
          if (body.cron) parseCron(body.cron);
          return send(res, 200, { task: taskView(store.updateTask(id, body)) });
        }
        if (req.method === 'POST' && action === 'pause') return send(res, 200, { task: taskView(store.setTaskEnabled(id, false)) });
        if (req.method === 'POST' && action === 'resume') return send(res, 200, { task: taskView(store.setTaskEnabled(id, true)) });
        if (req.method === 'POST' && action === 'run') return send(res, 200, await scheduler.runTask(task));
        if (req.method === 'GET' && action === 'runs') return send(res, 200, { runs: store.listRuns(id) });
      }
      if (route === 'POST /v1/users') {
        const b = await readBody(req);
        if (!b.id) return send(res, 400, { error: 'id مطلوب' });
        return send(res, 201, { user: store.ensureUser(b.id, b.username || b.id, b.role || 'user', b.plan || 'free') });
      }
      const byokMatch = url.pathname.match(/^\/v1\/users\/([^/]+)\/byok$/);
      if (byokMatch && req.method === 'PUT') {
        const b = await readBody(req);
        store.ensureUser(byokMatch[1], byokMatch[1]);
        store.setByok(byokMatch[1], encryptByok(env, { baseUrl: b.base_url, apiKey: b.api_key, model: b.model }));
        return send(res, 200, { saved: true, masked: maskKey(b.api_key), model: b.model });
      }
      if (route === 'GET /v1/task-runs') return send(res, 200, { runs: store.listRuns(null, 20) });
      // cloud computer API
      if (route === 'GET /v1/computer') return send(res, 200, computer.info());
      if (route === 'GET /v1/computer/files') return send(res, 200, { files: computer.list(url.searchParams.get('path') || 'home') });
      if (route === 'GET /v1/computer/file') return send(res, 200, computer.read(url.searchParams.get('path')));
      if (route === 'PUT /v1/computer/file') { const b = await readBody(req); return send(res, 200, computer.write(b.path, b.content)); }
      if (route === 'DELETE /v1/computer/file') return send(res, 200, computer.remove(url.searchParams.get('path')));
      if (route === 'POST /v1/computer/shell') { const b = await readBody(req); return send(res, 200, await computer.runShell(b.command, { cwd: b.cwd || 'home', timeoutMs: b.timeout_ms || 30000 })); }
      if (route === 'GET /v1/computer/processes') return send(res, 200, { processes: computer.listProcesses() });
      if (route === 'POST /v1/computer/processes') { const b = await readBody(req); return send(res, 201, computer.startProcess(b.name, b.command, { cwd: b.cwd || 'home' })); }
      const procMatch = url.pathname.match(/^\/v1\/computer\/processes\/([^/]+)(\/log)?$/);
      if (procMatch && req.method === 'DELETE') return send(res, 200, computer.stopProcess(decodeURIComponent(procMatch[1])));
      if (procMatch && req.method === 'GET' && procMatch[2]) return send(res, 200, computer.processLog(decodeURIComponent(procMatch[1])));
      if (route === 'GET /v1/computer/download') {
        const file = computer.read(url.searchParams.get('path'), 10 * 1024 * 1024);
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${path.basename(file.path)}"`, ...SECURITY_HEADERS });
        return res.end(file.content);
      }
      return send(res, 404, { error: 'مسار غير موجود', route });
    } catch (e) {
      const status = e.status
        || (e.code === 'no_provider_available' ? 503
          : e.code === 'on_demand_guard' || e.code === 'suspended' ? 403
            : e.code === 'plan_limit' ? 429
              : e.code === 'duplicate' ? 409 : 400);
      if (!res.headersSent) {
        return send(res, status, { error: redact(e.message), code: e.code || null, attempts: e.attempts || undefined, missing_keys: e.missingKeys || undefined });
      }
      return res.end();
    }
  });

  return { server, store, router, tools, extra, connect, agent, scheduler, computer, catchUpMissed, handleChatCommand, handleConnectCommand, statusPayload, testProvider, providersPayload };
}

if (require.main === module) {
  // minimal .env loader (no deps)
  const envFile = path.join(__dirname, '..', '.env');
  if (fs.existsSync(envFile)) {
    for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
  fs.mkdirSync(path.join(__dirname, '..', 'data'), { recursive: true });
  const app = createApp();
  const port = Number(process.env.PORT || 8787);
  app.server.listen(port, () => {
    console.log(`وكيل TAKER listening on :${port} (on-demand only; scheduler checks user tasks)`);
    app.scheduler.start();
    app.catchUpMissed().catch(() => {});
  });
}

module.exports = { createApp };
