'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Store, Router, redact } = require('./core');
const { Tools } = require('./tools');
const { CloudComputer } = require('./computer');
const { Agent, Scheduler, parseCron } = require('./agent');
const { parseNaturalTask, parseChatCommand, nextRun, formatKhartoum } = require('./recurring');
const { Tracer } = require('./tracing');

function createApp({ env = process.env, fetchImpl = fetch, dbFile, computerRoot } = {}) {
  const store = new Store(dbFile || env.ROUTER_DB || path.join(__dirname, '..', 'data', 'router.db'));
  const computer = new CloudComputer({ root: computerRoot, env });
  const tracer = new Tracer({ env, fetchImpl });
  const router = new Router({ env, store, fetchImpl, tracer });
  const tools = new Tools({ env, fetchImpl, computer });
  const userComputers = new Map();
  function computerFor(userId) {
    if (!userId || userId === 'taker') return computer;
    if (!userComputers.has(userId)) {
      userComputers.set(userId, new CloudComputer({ root: path.join(computer.root, 'users', String(userId).replace(/[^\w.-]/g, '_')), env }));
    }
    return userComputers.get(userId);
  }
  const agent = new Agent({ router, tools, store, toolsForUser: (userId) => new Tools({ env, fetchImpl, computer: computerFor(userId) }) });
  const scheduler = new Scheduler({ store, agent });
  const rate = new Map();

  function taskView(t) {
    const next = t.enabled ? nextRun(t.cron) : null;
    return { ...t, enabled: !!t.enabled, next_run: next ? next.toISOString() : null, next_run_ar: next ? formatKhartoum(next) : null };
  }
  async function handleChatCommand(cmd, userId) {
    if (cmd.action === 'create') {
      const task = store.createTask({ userId, name: cmd.prompt.slice(0, 60), cron: cmd.cron, prompt: cmd.prompt });
      const next = nextRun(task.cron);
      return { reply: `تمام يا TAKER ✅ عملت ليك مهمة متكررة: ${cmd.description} — «${cmd.prompt}»\nالتشغيل الجاي: ${formatKhartoum(next)}\nتقدر تقول «وريني مهامي» أو «أوقف مهمة ${task.name}» في أي وقت.`, task: taskView(task) };
    }
    if (cmd.action === 'list') {
      const tasks = store.listTasks(userId);
      if (!tasks.length) return { reply: 'ما عندك مهام متكررة هسي. قول لي مثلًا: «كل يوم 8 صباحًا لخص لي أخبار التقنية».', tasks: [] };
      const lines = tasks.map((t, i) => `${i + 1}. ${t.enabled ? '🟢' : '⏸️'} ${t.name} — ${t.cron} — الجاي: ${t.enabled ? formatKhartoum(nextRun(t.cron)) : 'موقوفة'}`);
      return { reply: `مهامك المتكررة:\n${lines.join('\n')}`, tasks: tasks.map(taskView) };
    }
    if (cmd.action === 'results') {
      const runs = store.listRuns(null, 10);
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

  async function catchUpMissed() {
    if (env.TASK_CATCHUP === '0') return [];
    const ran = [];
    for (const task of store.listTasks()) {
      if (!task.enabled) continue;
      const since = new Date(task.last_run || task.created_at);
      const due = nextRun(task.cron, since);
      if (due && due.getTime() < Date.now() - 60000) ran.push(await scheduler.runTask(task));
    }
    return ran;
  }

  function send(res, status, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(body);
  }
  function authed(req) {
    if (!env.ROUTER_API_KEY) return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
    return req.headers.authorization === `Bearer ${env.ROUTER_API_KEY}`;
  }
  async function readBody(req) {
    const chunks = []; let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 1024 * 1024) throw new Error('الطلب كبير شديد (الحد 1MB)');
      chunks.push(chunk);
    }
    if (!chunks.length) return {};
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const route = `${req.method} ${url.pathname}`;
    try {
      if (route === 'GET /health') {
        const ready = router.status().filter((p) => p.ready).map((p) => p.id);
        return send(res, 200, { ok: true, service: 'taker-router', version: '1.0.0', on_demand_only: true, ready_providers: ready, computer: computer.info().layout });
      }
      // rate limit
      const ip = req.socket.remoteAddress || 'unknown';
      const nowMin = Math.floor(Date.now() / 60000);
      const key = `${ip}:${nowMin}`;
      rate.set(key, (rate.get(key) || 0) + 1);
      if (rate.get(key) > Number(env.RATE_LIMIT_PER_MIN || 120)) return send(res, 429, { error: 'طلبات كتيرة، استنى شوية' });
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
        const cmd = parseChatCommand(body.prompt || '');
        if (cmd) return send(res, 200, await handleChatCommand(cmd, userId));
        const out = await agent.run({ prompt: body.prompt, userId, origin: 'user_request', maxSteps: body.max_steps || 8 });
        return send(res, 200, out);
      }
      if (route === 'POST /v1/tools') {
        const body = await readBody(req);
        return send(res, 200, { result: await tools.execute(body.tool, body.args || {}) });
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
        const { encryptByok, maskKey } = require('./byok');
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
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${path.basename(file.path)}"` });
        return res.end(file.content);
      }
      return send(res, 404, { error: 'مسار غير موجود', route });
    } catch (e) {
      const status = e.code === 'no_provider_available' ? 503 : e.code === 'on_demand_guard' ? 403 : 400;
      return send(res, status, { error: redact(e.message), code: e.code || null, attempts: e.attempts || undefined, missing_keys: e.missingKeys || undefined });
    }
  });

  return { server, store, router, tools, agent, scheduler, computer, catchUpMissed, handleChatCommand };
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
    console.log(`TAKER Router listening on :${port} (on-demand only; scheduler checks user tasks)`);
    app.scheduler.start();
    app.catchUpMissed().catch(() => {});
  });
}

module.exports = { createApp };
