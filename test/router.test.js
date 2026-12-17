'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { REGISTRY, Store, Router, assertPublicUrl, classifyTask } = require('../src/core');
const { CloudComputer } = require('../src/computer');
const { Tools } = require('../src/tools');
const { Agent, Scheduler, parseCron, cronDue } = require('../src/agent');
const { parseNaturalTask, parseChatCommand, nextRun } = require('../src/recurring');
const { createApp } = require('../src/server');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'taker-router-')); }
function mockFetch(handler) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    calls.push({ url: String(url), opts });
    return handler(String(url), opts, calls);
  };
  fn.calls = calls;
  return fn;
}
function jsonRes(obj, status = 200) {
  return { ok: status < 300, status, headers: { get: () => null }, text: async () => JSON.stringify(obj), json: async () => obj };
}
function chatRes(content, extra = {}) {
  return jsonRes({ choices: [{ message: { role: 'assistant', content, ...extra } }] });
}

test('registry completeness: 41 extracted + 4 extras, classified', () => {
  const extracted = REGISTRY.providers.filter((p) => !p.extra);
  assert.equal(extracted.length, 41);
  assert.equal(REGISTRY.providers.length, 46);
  for (const p of REGISTRY.providers) {
    assert.ok(p.id && p.name && p.category && p.status && p.signup, p.id);
    assert.ok(['model', 'gateway', 'agent-tool', 'observability', 'compute'].includes(p.category), p.id);
  }
  const ids = new Set(REGISTRY.providers.map((p) => p.id));
  for (const id of ['google-ai-studio', 'openrouter', 'gonka-broker', 'onomeo', 'mediaworkbench', 'lumenfall', 'pollinations',
    'huggingface', 'azure-cognitive', 'portkey', 'respan', 'future-agi', 'weflayr', 'app-ai-gateway', 'cohesivity',
    'tavily', 'firecrawl', 'brave-search', 'composio', 'transcript-lol', 'assetfeed', 'claix',
    'langfuse', 'arize-ax', 'braintrust', 'langwatch', 'latitude', 'maxim', 'comet-opik', 'evalship',
    'telemetry-dev', 'zenable', 'reportgpt', 'clair', 'maxim-ai',
    'kaggle', 'google-colab', 'deepnote', 'datalore', 'paperspace', 'cometml',
    'cloudflare-workers-ai', 'groq', 'deepseek']) assert.ok(ids.has(id), id);
  assert.equal(REGISTRY.providers.filter((p) => p.category === 'compute').every((p) => p.status === 'documented-only'), true);
});

test('routing: code task prefers coder model; fallback on provider error', async () => {
  const fetchImpl = mockFetch((url) => {
    if (url.includes('cloudflare')) return jsonRes({ error: { message: 'boom' } }, 500);
    return chatRes('ok from fallback');
  });
  const env = { CLOUDFLARE_API_TOKEN: 'x', CLOUDFLARE_ACCOUNT_ID: 'acct', GROQ_API_KEY: 'y' };
  const router = new Router({ env, store: new Store(), fetchImpl });
  const out = await router.chat({ model: 'auto', messages: [{ role: 'user', content: 'اكتب كود python' }] });
  assert.equal(out.choices[0].message.content, 'ok from fallback');
  assert.equal(out.taker_router.task_type, 'code');
  assert.ok(out.taker_router.attempts.length >= 1);
  // first attempt was cloudflare coder model
  assert.match(fetchImpl.calls[0].opts.body, /qwen2.5-coder/);
});

test('quota: exhausted provider skipped', async () => {
  const store = new Store();
  const env = { GROQ_API_KEY: 'y' };
  const router = new Router({ env, store, fetchImpl: mockFetch(() => chatRes('hi')) });
  const groq = REGISTRY.providers.find((p) => p.id === 'groq');
  for (let i = 0; i < groq.dailyLimit; i++) store.bumpUsage('groq');
  await assert.rejects(() => router.chat({ messages: [{ role: 'user', content: 'hi' }] }),
    (e) => e.code === 'no_provider_available' && e.attempts.some((a) => a.error === 'quota-exhausted'));
});

test('no keys: Arabic error lists missing keys + signup links', async () => {
  const router = new Router({ env: {}, store: new Store(), fetchImpl: mockFetch(() => chatRes('x')) });
  await assert.rejects(() => router.chat({ messages: [{ role: 'user', content: 'hi' }] }), (e) => {
    assert.match(e.message, /مفتاح/);
    assert.ok(e.missingKeys.some((m) => m.provider === 'openrouter' && m.signup.includes('openrouter')));
    return true;
  });
});

test('classifyTask vision/code/general', () => {
  assert.equal(classifyTask([{ role: 'user', content: [{ type: 'image_url', image_url: {} }] }]), 'vision');
  assert.equal(classifyTask([{ role: 'user', content: 'debug this python error' }]), 'code');
  assert.equal(classifyTask([{ role: 'user', content: 'كيف حالك' }]), 'general');
});

test('SSRF guard blocks private/metadata, allows public', async () => {
  const lookup = async (host) => [{ address: host === 'evil.example' ? '10.0.0.5' : '93.184.216.34' }];
  await assert.rejects(() => assertPublicUrl('http://127.0.0.1/admin', lookup));
  await assert.rejects(() => assertPublicUrl('http://169.254.169.254/latest/meta-data', lookup));
  await assert.rejects(() => assertPublicUrl('http://evil.example/', lookup));
  await assert.rejects(() => assertPublicUrl('file:///etc/passwd', lookup));
  const ok = await assertPublicUrl('https://example.com/page', lookup);
  assert.equal(ok.hostname, 'example.com');
});

test('cloud computer: jail confinement, file CRUD, trash backup', async () => {
  const c = new CloudComputer({ root: tmp() });
  assert.throws(() => c.resolve('../outside'));
  assert.throws(() => c.read('../../etc/passwd'));
  c.write('home/note.txt', 'hello');
  assert.equal(c.read('home/note.txt').content, 'hello');
  c.edit('home/note.txt', 'hello', 'salam');
  assert.equal(c.read('home/note.txt').content, 'salam');
  const del = c.remove('home/note.txt');
  assert.ok(del.trash && fs.existsSync(path.join(c.root, del.trash)));
  assert.ok(c.list('home').length >= 0);
  for (const d of ['home', 'projects', 'downloads', 'memory']) assert.ok(fs.existsSync(path.join(c.root, d)), d);
});

test('shell: timeout, output cap, denylist, env has no secrets', async () => {
  const c = new CloudComputer({ root: tmp(), env: { ...process.env, SECRET_X: 'should-not-leak' } });
  const envOut = await c.runShell('echo "SECRET_X=$SECRET_X HOME=$HOME"');
  assert.match(envOut.output, /SECRET_X= /);
  assert.match(envOut.output, /HOME=\//);
  const capped = await c.runShell('python3 -c "print(\'x\'*50000)"', { maxOutput: 1000 });
  assert.ok(capped.output.length <= 1000);
  const slow = await c.runShell('sleep 5', { timeoutMs: 300 });
  assert.equal(slow.timedOut, true);
  await assert.rejects(() => c.runShell('sudo rm -rf /'));
  const code = await c.runCode('python', 'print(6*7)');
  assert.match(code.output, /42/);
  const node = await c.runCode('node', 'console.log("hi from node")');
  assert.match(node.output, /hi from node/);
});

test('process manager: start/stop/log', async () => {
  const c = new CloudComputer({ root: tmp() });
  const p = c.startProcess('ticker', 'while true; do echo tick; sleep 0.2; done');
  assert.ok(p.pid > 0);
  await new Promise((r) => setTimeout(r, 700));
  assert.match(c.processLog('ticker').log, /tick/);
  assert.equal(c.listProcesses()[0].running, true);
  c.stopProcess('ticker');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(c.listProcesses()[0].running, false);
});

test('persistence across restart: files + tasks survive new instance', async () => {
  const dir = tmp();
  const db = path.join(dir, 'router.db');
  const home = path.join(dir, 'computer');
  const app1 = createApp({ env: {}, dbFile: db, computerRoot: home });
  app1.computer.write('memory/fact.txt', 'TAKER likes routers');
  const task = app1.store.createTask({ userId: 'taker', name: 'daily', cron: '0 8 * * *', prompt: 'لخص الأخبار' });
  const app2 = createApp({ env: {}, dbFile: db, computerRoot: home });
  assert.equal(app2.computer.read('memory/fact.txt').content, 'TAKER likes routers');
  assert.equal(app2.store.getTask(task.id).prompt, 'لخص الأخبار');
});

test('on-demand guard: agent rejects runs without valid origin', async () => {
  const agent = new Agent({ router: { chat: async () => chatRes('x') }, tools: { definitions: () => [] }, store: new Store() });
  await assert.rejects(() => agent.run({ prompt: 'hi' }), (e) => e.code === 'on_demand_guard');
  await assert.rejects(() => agent.run({ prompt: 'hi', origin: 'background' }), (e) => e.code === 'on_demand_guard');
});

test('agent tool loop: native tool_calls and ReAct fallback', async () => {
  const computer = new CloudComputer({ root: tmp() });
  const tools = new Tools({ env: {}, computer, fetchImpl: mockFetch(() => jsonRes({})) });
  let n = 0;
  const routerNative = {
    chat: async () => (++n === 1
      ? { choices: [{ message: { content: '', tool_calls: [{ id: 'c1', function: { name: 'write_file', arguments: JSON.stringify({ path: 'home/a.txt', content: 'done' }) } }] } }], taker_router: { provider: 'mock' } }
      : { choices: [{ message: { content: 'كتبت الملف' } }], taker_router: { provider: 'mock' } }),
  };
  const agent = new Agent({ router: routerNative, tools, store: new Store() });
  const out = await agent.run({ prompt: 'اكتب ملف', origin: 'user_request' });
  assert.equal(out.reply, 'كتبت الملف');
  assert.equal(computer.read('home/a.txt').content, 'done');

  let m = 0;
  const routerReact = {
    chat: async () => (++m === 1
      ? { choices: [{ message: { content: 'ACTION: {"tool":"run_code","args":{"language":"python","code":"print(2+2)"}}' } }], taker_router: { provider: 'mock' } }
      : { choices: [{ message: { content: 'النتيجة 4' } }], taker_router: { provider: 'mock' } }),
  };
  const agent2 = new Agent({ router: routerReact, tools, store: new Store() });
  const out2 = await agent2.run({ prompt: 'احسب 2+2', origin: 'user_request' });
  assert.equal(out2.reply, 'النتيجة 4');
  assert.match(out2.steps[0].result, /4/);
});

test('Arabic natural task parsing', () => {
  assert.deepEqual(parseNaturalTask('كل يوم 8 صباحًا لخص لي أخبار التقنية'),
    { cron: '0 8 * * *', prompt: 'لخص أخبار التقنية', description: 'كل يوم الساعة 08:00' });
  assert.equal(parseNaturalTask('كل ساعة شيك على موقعي').cron, '0 * * * *');
  assert.equal(parseNaturalTask('كل جمعة ابعت تقرير').cron, '0 8 * * 5');
  assert.equal(parseNaturalTask('كل 30 دقيقة شيك على السيرفر').cron, '*/30 * * * *');
  assert.equal(parseNaturalTask('كل يوم 9 مساءً ذكرني بالصلاة').cron, '0 21 * * *');
  assert.equal(parseNaturalTask('كل شهر اعمل نسخة احتياطية').cron, '0 8 1 * *');
  assert.equal(parseNaturalTask('كيف حالك اليوم'), null);
});

test('chat commands: list/results/pause/delete/run-now/create', () => {
  assert.equal(parseChatCommand('وريني مهامي').action, 'list');
  assert.equal(parseChatCommand('وريني نتائج مهامي').action, 'results');
  assert.equal(parseChatCommand('أوقف مهمة الأخبار').action, 'pause');
  assert.equal(parseChatCommand('احذف مهمة الأخبار').action, 'delete');
  assert.equal(parseChatCommand('نفذ مهمة الأخبار').action, 'run_now');
  assert.equal(parseChatCommand('كل يوم 8 صباحًا لخص لي أخبار التقنية').action, 'create');
});

test('next run in Khartoum time', () => {
  // 2026-12-17 05:00 UTC = 07:00 Khartoum; daily 08:00 Khartoum = 06:00 UTC same day
  const next = nextRun('0 8 * * *', new Date('2026-12-17T05:00:00Z'));
  assert.equal(next.toISOString(), '2026-12-17T06:00:00.000Z');
  assert.equal(cronDue(parseCron('0 8 * * *'), new Date('2026-12-17T06:00:00Z')), true);
  assert.equal(cronDue(parseCron('0 8 * * *'), new Date('2026-12-17T08:00:00Z')), false);
});

test('scheduler: pause/delete/run-now/overlap/missed catch-up', async () => {
  const dir = tmp();
  const app = createApp({
    env: { GROQ_API_KEY: 'y' }, dbFile: path.join(dir, 'r.db'), computerRoot: path.join(dir, 'computer'),
    fetchImpl: mockFetch(() => chatRes('نتيجة المهمة')),
  });
  const created = await app.handleChatCommand(parseChatCommand('كل يوم 8 صباحًا لخص لي أخبار التقنية'), 'taker');
  assert.match(created.reply, /التشغيل الجاي/);
  const task = created.task;
  const paused = await app.handleChatCommand({ action: 'pause', ref: task.name }, 'taker');
  assert.match(paused.reply, /وقفت/);
  assert.equal(app.store.getTask(task.id).enabled, 0);
  const resumed = await app.handleChatCommand({ action: 'resume', ref: task.name }, 'taker');
  assert.match(resumed.reply, /شغّلت/);
  const ranNow = await app.handleChatCommand({ action: 'run_now', ref: task.name }, 'taker');
  assert.match(ranNow.reply, /نتيجة المهمة/);
  // overlap guard
  const slow = app.scheduler.runTask(app.store.getTask(task.id));
  const overlap = await app.scheduler.runTask(app.store.getTask(task.id));
  assert.equal(overlap.status, 'skipped-overlap');
  await slow;
  // missed-run catch-up: task created long ago, never run, due in past
  const old = app.store.createTask({ userId: 'taker', name: 'old', cron: '0 8 * * *', prompt: 'شيك' });
  app.store.db.prepare('UPDATE tasks SET created_at=? WHERE id=?').run(Date.now() - 3 * 86400000, old.id);
  const caught = await app.catchUpMissed();
  assert.ok(caught.some((r) => r.task === old.id && r.status === 'ok'));
  const del = await app.handleChatCommand({ action: 'delete', ref: task.name }, 'taker');
  assert.match(del.reply, /حذفت/);
  assert.equal(app.store.getTask(task.id), null);
});

test('HTTP API: auth, health, models, chat, tasks CRUD', async () => {
  const dir = tmp();
  const app = createApp({
    env: { ROUTER_API_KEY: 'test-key', GROQ_API_KEY: 'y' },
    dbFile: path.join(dir, 'r.db'), computerRoot: path.join(dir, 'computer'),
    fetchImpl: mockFetch(() => chatRes('أهلًا')),
  });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.equal((await fetch(`${base}/v1/models`)).status, 401);
    const auth = { authorization: 'Bearer test-key', 'content-type': 'application/json' };
    const models = await (await fetch(`${base}/v1/models`, { headers: auth })).json();
    assert.ok(models.data.some((m) => m.id === 'auto'));
    const chat = await (await fetch(`${base}/v1/chat/completions`, {
      method: 'POST', headers: auth, body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'سلام' }] }),
    })).json();
    assert.equal(chat.choices[0].message.content, 'أهلًا');
    const created = await (await fetch(`${base}/v1/tasks`, {
      method: 'POST', headers: auth, body: JSON.stringify({ phrase: 'كل جمعة ابعت تقرير' }),
    })).json();
    assert.equal(created.task.cron, '0 8 * * 5');
    assert.ok(created.task.next_run);
    const list = await (await fetch(`${base}/v1/tasks`, { headers: auth })).json();
    assert.equal(list.tasks.length, 1);
    const paused = await (await fetch(`${base}/v1/tasks/${created.task.id}/pause`, { method: 'POST', headers: auth })).json();
    assert.equal(paused.task.enabled, false);
  } finally { app.server.close(); }
});

test('tools: image URL no-key, DDG parse with mock', async () => {
  const tools = new Tools({
    env: {}, computer: new CloudComputer({ root: tmp() }),
    fetchImpl: mockFetch(async () => ({
      ok: true, status: 200, headers: { get: () => null },
      text: async () => `<a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpage&amp;rut=x" class='result-link'>Example</a>`,
    })),
  });
  const img = tools.generateImage('red apple');
  assert.match(img.url, /image\.pollinations\.ai\/prompt\/red%20apple/);
  const search = await tools.webSearch('example');
  assert.equal(search.engine, 'duckduckgo-lite');
  assert.equal(search.results[0].url, 'https://example.com/page');
});

test('phase2: plan limits, BYOK encrypted + bypasses limit, user isolation', async () => {
  const { encryptByok, decryptByok } = require('../src/byok');
  const env = { BYOK_ENCRYPTION_KEY: 'test-encryption-secret', GROQ_API_KEY: 'y' };
  const enc = encryptByok(env, { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-secret-1234', model: 'm1' });
  assert.ok(!enc.includes('sk-secret'));
  assert.equal(decryptByok(env, enc).apiKey, 'sk-secret-1234');

  const store = new Store();
  store.ensureUser('free-user', 'free-user', 'user', 'free');
  assert.equal(store.planLimit('free', 'user'), 1000);
  assert.equal(store.planLimit('starter', 'user'), 3000);
  assert.equal(store.planLimit('starter-plus', 'user'), 6000);
  assert.equal(store.planLimit('pro', 'user'), 12000);
  assert.equal(store.planLimit('free', 'owner'), Infinity);
  store.chargeUser('free-user', 1000); // at weekly cap: chat still works
  const router = new Router({ env, store, fetchImpl: mockFetch(() => chatRes('hi')) });
  const capped = await router.chat({ messages: [{ role: 'user', content: 'hi' }] }, { userId: 'free-user' });
  assert.equal(capped.choices[0].message.content, 'hi');
  // BYOK user: own key first, no plan charge
  store.setByok('free-user', enc);
  const seen = [];
  const router2 = new Router({ env, store, fetchImpl: mockFetch((url, opts) => { seen.push({ url, auth: opts.headers.authorization }); return chatRes('byok ok'); }) });
  const out = await router2.chat({ messages: [{ role: 'user', content: 'hi' }] }, { userId: 'free-user' });
  assert.equal(out.choices[0].message.content, 'byok ok');
  assert.equal(seen[0].url, 'https://api.example.com/v1/chat/completions');
  assert.equal(seen[0].auth, 'Bearer sk-secret-1234');
  assert.equal(store.userUsageToday('free-user'), 1001);
});

test('phase2: per-user computer isolation', async () => {
  const dir = tmp();
  const app = createApp({ env: {}, dbFile: path.join(dir, 'r.db'), computerRoot: path.join(dir, 'computer') });
  const toolsA = app.agent.toolsForUser('user-a');
  const toolsB = app.agent.toolsForUser('user-b');
  await toolsA.execute('write_file', { path: 'home/secret.txt', content: 'A only' });
  await assert.rejects(() => toolsB.execute('read_file', { path: 'home/secret.txt' }));
  assert.equal((await toolsA.execute('read_file', { path: 'home/secret.txt' })).content, 'A only');
});
