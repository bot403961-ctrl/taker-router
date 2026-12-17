'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/server');
const auth = require('../src/auth');
const wa = require('../src/whatsapp-loop');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'taker-phase2-')); }
function jsonRes(obj, status = 200) {
  return {
    ok: status < 300, status, headers: { get: () => null },
    text: async () => JSON.stringify(obj), json: async () => obj,
  };
}
function chatRes(content) {
  return jsonRes({ choices: [{ message: { role: 'assistant', content } }] });
}

// Boots an app on an ephemeral port with a mocked model fetch + DNS lookup.
async function boot(t, { env = {}, fetchImpl } = {}) {
  const dir = tmp();
  const calls = [];
  const app = createApp({
    env: {
      ROUTER_API_KEY: 'owner-key', GROQ_API_KEY: 'groq-test',
      BYOK_ENCRYPTION_KEY: 'test-encryption-secret',
      RATE_LIMIT_PER_MIN: '10000', REGISTER_LIMIT_PER_HOUR: '1000',
      ...env,
    },
    dbFile: path.join(dir, 'r.db'),
    computerRoot: path.join(dir, 'computer'),
    publicDir: path.join(dir, 'public'),
    lookupImpl: async () => [{ address: '93.184.216.34' }],
    fetchImpl: fetchImpl || (async (url, opts) => { calls.push({ url: String(url), opts }); return chatRes('رد النموذج'); }),
  });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(() => app.server.close());
  async function req(method, p, { body, cookie, headers = {} } = {}) {
    const res = await fetch(base + p, {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* html */ }
    const setCookie = res.headers.get('set-cookie');
    return {
      status: res.status, json, text, headers: res.headers, setCookie,
      cookie: setCookie ? setCookie.split(';')[0] : cookie,
    };
  }
  async function register(username, extra = {}) {
    const r = await req('POST', '/api/register', {
      body: { username, email: `${username}@example.com`, password: 'password123', terms: true, ...extra },
    });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r;
  }
  return { app, base, req, register, calls, dir };
}

test('auth primitives: scrypt hash/verify, validation, disposable block', async () => {
  const hash = await auth.hashPassword('password123');
  assert.ok(hash.startsWith('scrypt$'));
  assert.ok(!hash.includes('password123'));
  assert.equal(await auth.verifyPassword('password123', hash), true);
  assert.equal(await auth.verifyPassword('wrong-password', hash), false);
  assert.equal(await auth.verifyPassword('password123', 'garbage'), false);
  assert.ok(auth.validateUsername('ab').error);
  assert.ok(auth.validateUsername('Bad Name!').error);
  assert.ok(auth.validateUsername('taker').error); // reserved
  assert.equal(auth.validateUsername('Sudan_Dev9').value, 'sudan_dev9');
  assert.ok(auth.validateEmail('not-an-email').error);
  assert.ok(auth.validateEmail('x@mailinator.com').error);
  assert.ok(auth.validatePassword('short').error);
  const token = auth.generateSessionToken();
  assert.notEqual(auth.hashSessionToken(token), token);
  assert.equal(auth.hashSessionToken(token).length, 64);
});

test('register: validation, honeypot, duplicate, terms, disposable', async (t) => {
  const { req, app } = await boot(t);
  const bad = await req('POST', '/api/register', { body: { username: 'ab', email: 'bad', password: 'short' } });
  assert.equal(bad.status, 400);
  assert.ok(bad.json.errors.username && bad.json.errors.email && bad.json.errors.password && bad.json.errors.terms);

  const disposable = await req('POST', '/api/register', {
    body: { username: 'botuser1', email: 'x@yopmail.com', password: 'password123', terms: true },
  });
  assert.equal(disposable.status, 400);
  assert.ok(disposable.json.errors.email);

  const honeypot = await req('POST', '/api/register', {
    body: { username: 'spammy', email: 'spammy@example.com', password: 'password123', terms: true, website: 'http://spam.example' },
  });
  assert.equal(honeypot.status, 201); // fake success
  assert.equal(app.store.getUserByLogin('spammy'), null); // nothing created
  assert.equal(honeypot.setCookie, null);

  const ok = await req('POST', '/api/register', {
    body: { username: 'Ahmed_SD', email: 'Ahmed@Example.com', password: 'password123', terms: true, display_name: 'أحمد' },
  });
  assert.equal(ok.status, 201);
  assert.equal(ok.json.user.username, 'ahmed_sd');
  assert.equal(ok.json.user.email, 'ahmed@example.com');
  assert.equal(ok.json.user.plan, 'free');
  assert.equal(ok.json.limit, 1000);
  assert.equal(ok.json.remaining, 1000);
  assert.match(ok.setCookie, /HttpOnly/);
  assert.match(ok.setCookie, /SameSite=Lax/);
  assert.ok(!ok.setCookie.includes('Secure')); // plain http in test

  const dupUser = await req('POST', '/api/register', {
    body: { username: 'AHMED_sd', email: 'other@example.com', password: 'password123', terms: true },
  });
  assert.equal(dupUser.status, 409);
  const dupEmail = await req('POST', '/api/register', {
    body: { username: 'someone_else', email: 'ahmed@example.COM', password: 'password123', terms: true },
  });
  assert.equal(dupEmail.status, 409);
});

test('login/session cookie: me, logout, login by email, wrong password, lockout', async (t) => {
  const { req, register } = await boot(t, { env: { LOGIN_MAX_FAILURES: '3' } });
  const reg = await register('sara_dev');
  const me = await req('GET', '/api/me', { cookie: reg.cookie });
  assert.equal(me.status, 200);
  assert.equal(me.json.user.username, 'sara_dev');
  assert.equal(me.json.byok.configured, false);

  assert.equal((await req('GET', '/api/me')).status, 401);
  assert.equal((await req('GET', '/api/me', { cookie: 'taker_session=forged-token' })).status, 401);

  await req('POST', '/api/logout', { cookie: reg.cookie });
  assert.equal((await req('GET', '/api/me', { cookie: reg.cookie })).status, 401);

  const wrong = await req('POST', '/api/login', { body: { identifier: 'sara_dev', password: 'wrong-password' } });
  assert.equal(wrong.status, 401);
  const byEmail = await req('POST', '/api/login', { body: { identifier: 'SARA_DEV@example.com', password: 'password123' } });
  assert.equal(byEmail.status, 200);
  assert.ok(byEmail.cookie.includes('taker_session='));

  // lockout after repeated failures (fresh identifier key)
  for (let i = 0; i < 3; i++) {
    await req('POST', '/api/login', { body: { identifier: 'ghost_user', password: 'nope-nope' } });
  }
  const locked = await req('POST', '/api/login', { body: { identifier: 'ghost_user', password: 'nope-nope' } });
  assert.equal(locked.status, 429);
});

test('chat: agent reply + usage, task command, history', async (t) => {
  const { req, register } = await boot(t);
  const a = await register('chat_user');
  const cmd = await req('POST', '/api/chat', {
    cookie: a.cookie, body: { prompt: 'كل يوم 8 صباحًا لخص لي أخبار التقنية' },
  });
  assert.equal(cmd.status, 200);
  assert.match(cmd.json.reply, /التشغيل الجاي/);
  assert.equal(cmd.json.usage.usage_today, 0); // command = no model call, no charge

  const chat = await req('POST', '/api/chat', { cookie: a.cookie, body: { prompt: 'سلام، كيف حالك؟' } });
  assert.equal(chat.status, 200);
  assert.equal(chat.json.reply, 'رد النموذج');
  assert.equal(chat.json.usage.usage_today, 1);
  assert.equal(chat.json.usage.remaining, 999);

  const history = await req('GET', '/api/chat/history', { cookie: a.cookie });
  assert.equal(history.json.messages.length, 2); // user + assistant, no duplicates
  assert.equal(history.json.messages[0].role, 'user');
  assert.equal(history.json.messages[1].content, 'رد النموذج');

  assert.equal((await req('POST', '/api/chat', { body: { prompt: 'hi' } })).status, 401);
});

test('isolation: user B cannot see/delete user A tasks or files', async (t) => {
  const { req, register } = await boot(t);
  const a = await register('user_alpha');
  const b = await register('user_beta');

  const created = await req('POST', '/api/tasks', {
    cookie: a.cookie, body: { phrase: 'كل جمعة ابعت تقرير' },
  });
  assert.equal(created.status, 201);
  const taskId = created.json.task.id;

  assert.equal((await req('GET', '/api/tasks', { cookie: b.cookie })).json.tasks.length, 0);
  assert.equal((await req('POST', `/api/tasks/${taskId}/pause`, { cookie: b.cookie })).status, 404);
  assert.equal((await req('POST', `/api/tasks/${taskId}/run`, { cookie: b.cookie })).status, 404);
  assert.equal((await req('GET', `/api/tasks/${taskId}/runs`, { cookie: b.cookie })).status, 404);
  assert.equal((await req('DELETE', `/api/tasks/${taskId}`, { cookie: b.cookie })).status, 404);
  assert.equal((await req('GET', '/api/tasks', { cookie: a.cookie })).json.tasks.length, 1);

  // own task lifecycle works
  assert.equal((await req('POST', `/api/tasks/${taskId}/pause`, { cookie: a.cookie })).json.task.enabled, false);
  assert.equal((await req('POST', `/api/tasks/${taskId}/resume`, { cookie: a.cookie })).json.task.enabled, true);
  const ran = await req('POST', `/api/tasks/${taskId}/run`, { cookie: a.cookie });
  assert.equal(ran.json.status, 'ok');
  assert.equal((await req('GET', `/api/tasks/${taskId}/runs`, { cookie: a.cookie })).json.runs.length, 1);
  assert.equal((await req('DELETE', `/api/tasks/${taskId}`, { cookie: a.cookie })).json.deleted, true);

  // files
  const put = await req('PUT', '/api/files/content', {
    cookie: a.cookie, body: { path: 'home/secret.txt', content: 'A only' },
  });
  assert.equal(put.status, 200);
  const bFiles = await req('GET', '/api/files?path=home', { cookie: b.cookie });
  assert.ok(!bFiles.json.files.some((f) => f.name === 'secret.txt'));
  assert.notEqual((await req('GET', '/api/files/content?path=home/secret.txt', { cookie: b.cookie })).status, 200);
  assert.equal((await req('DELETE', '/api/files/content?path=home/secret.txt', { cookie: b.cookie })).status, 400);
  // path escape attempt stays in B's jail
  assert.notEqual((await req('GET', '/api/files/content?path=../user_alpha/home/secret.txt', { cookie: b.cookie })).status, 200);
  const aRead = await req('GET', '/api/files/content?path=home/secret.txt', { cookie: a.cookie });
  assert.equal(aRead.json.content, 'A only');
});

test('weekly cap never hard-stops chat (Pally-style)', async (t) => {
  const { req, register, app } = await boot(t);
  const a = await register('limited_user');
  app.store.chargeUser(a.json.user.id, 1000); // at weekly free cap
  const chat = await req('POST', '/api/chat', { cookie: a.cookie, body: { prompt: 'سلام' } });
  assert.equal(chat.status, 200); // chat keeps working at cap
  const me = await req('GET', '/api/me', { cookie: a.cookie });
  assert.equal(me.json.remaining, 0);
  assert.equal(me.json.usage.at_cap, true);
});

test('BYOK: save masked, test endpoint, bypasses plan limit, delete', async (t) => {
  const { req, register, app, calls } = await boot(t);
  const a = await register('byok_user');
  app.store.chargeUser(a.json.user.id, 1000); // at weekly free cap

  const badUrl = await req('PUT', '/api/byok', {
    cookie: a.cookie, body: { base_url: 'http://api.example.com/v1', api_key: 'sk-x', model: 'm1' },
  });
  assert.equal(badUrl.status, 400);
  const privateUrl = await req('PUT', '/api/byok', {
    cookie: a.cookie, body: { base_url: 'https://127.0.0.1/v1', api_key: 'sk-x', model: 'm1' },
  });
  assert.equal(privateUrl.status, 400);

  const saved = await req('PUT', '/api/byok', {
    cookie: a.cookie,
    body: { base_url: 'https://api.example.com/v1', api_key: 'sk-secret-9876', model: 'm1' },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.masked, '••••9876');
  assert.ok(!JSON.stringify(saved.json).includes('sk-secret'));
  const me = await req('GET', '/api/me', { cookie: a.cookie });
  assert.equal(me.json.byok.configured, true);
  assert.equal(me.json.byok.masked, '••••9876');
  assert.equal(me.json.byok.model, 'm1');
  assert.ok(!JSON.stringify(me.json).includes('sk-secret'));

  // SSRF guard on test: private target blocked before any fetch
  const ssrf = await req('POST', '/api/byok/test', {
    cookie: a.cookie,
    body: { base_url: 'https://169.254.169.254/v1', api_key: 'sk-x', model: 'm1' },
  });
  assert.equal(ssrf.json.ok, false);
  const ping = await req('POST', '/api/byok/test', { cookie: a.cookie, body: {} });
  assert.equal(ping.json.ok, true);
  assert.ok(calls.some((c) => c.url === 'https://api.example.com/v1/chat/completions'));

  // chat works at plan limit via own key, no plan charge
  const chat = await req('POST', '/api/chat', { cookie: a.cookie, body: { prompt: 'سلام' } });
  assert.equal(chat.status, 200);
  assert.equal(chat.json.reply, 'رد النموذج');
  assert.equal(chat.json.usage.usage_today, 1000);
  const byokCall = calls.filter((c) => c.url.includes('api.example.com')).pop();
  assert.equal(byokCall.opts.headers.authorization, 'Bearer sk-secret-9876');

  assert.equal((await req('DELETE', '/api/byok', { cookie: a.cookie })).json.deleted, true);
  assert.equal((await req('GET', '/api/me', { cookie: a.cookie })).json.byok.configured, false);
});

test('admin gating, suspend, plan change', async (t) => {
  const { req, register, app } = await boot(t);
  const admin = await register('boss_user');
  const victim = await register('victim_user');
  assert.equal((await req('GET', '/api/admin/users', { cookie: admin.cookie })).status, 403);
  assert.equal((await req('GET', '/api/admin/users')).status, 401);

  app.store.setRole(admin.json.user.id, 'admin'); // promotion path (SQL in prod)
  const list = await req('GET', '/api/admin/users', { cookie: admin.cookie });
  assert.equal(list.status, 200);
  assert.ok(list.json.users.some((u) => u.username === 'victim_user'));
  assert.ok(!JSON.stringify(list.json).includes('password_hash'));

  const suspended = await req('POST', `/api/admin/users/${victim.json.user.id}/suspend`, {
    cookie: admin.cookie, body: { suspended: true },
  });
  assert.equal(suspended.json.user.suspended, true);
  const blocked = await req('POST', '/api/chat', { cookie: victim.cookie, body: { prompt: 'سلام' } });
  assert.equal(blocked.status, 403);
  const meSuspended = await req('GET', '/api/me', { cookie: victim.cookie });
  assert.equal(meSuspended.json.user.suspended, true);
  const loginBlocked = await req('POST', '/api/login', { body: { identifier: 'victim_user', password: 'password123' } });
  assert.equal(loginBlocked.status, 403);

  await req('POST', `/api/admin/users/${victim.json.user.id}/suspend`, { cookie: admin.cookie, body: { suspended: false } });
  const plan = await req('POST', `/api/admin/users/${victim.json.user.id}/plan`, {
    cookie: admin.cookie, body: { plan: 'starter' },
  });
  assert.equal(plan.json.user.plan, 'starter');
  assert.equal((await req('GET', '/api/me', { cookie: victim.cookie })).json.limit, 3000);
  assert.equal((await req('POST', `/api/admin/users/${victim.json.user.id}/plan`, {
    cookie: admin.cookie, body: { plan: 'gold' },
  })).status, 400);
  // cannot suspend owner
  assert.equal((await req('POST', '/api/admin/users/taker/suspend', {
    cookie: admin.cookie, body: { suspended: true },
  })).status, 400);
});

test('password change: wrong current rejected, old password dies', async (t) => {
  const { req, register } = await boot(t);
  const a = await register('pass_user');
  const wrong = await req('POST', '/api/account/password', {
    cookie: a.cookie, body: { current_password: 'not-the-password', new_password: 'newpassword456' },
  });
  assert.equal(wrong.status, 401);
  const short = await req('POST', '/api/account/password', {
    cookie: a.cookie, body: { current_password: 'password123', new_password: 'short' },
  });
  assert.equal(short.status, 400);
  const ok = await req('POST', '/api/account/password', {
    cookie: a.cookie, body: { current_password: 'password123', new_password: 'newpassword456' },
  });
  assert.equal(ok.status, 200);
  await req('POST', '/api/logout', { cookie: a.cookie });
  assert.equal((await req('POST', '/api/login', { body: { identifier: 'pass_user', password: 'password123' } })).status, 401);
  assert.equal((await req('POST', '/api/login', { body: { identifier: 'pass_user', password: 'newpassword456' } })).status, 200);
});

test('static site + SPA fallback + security headers', async (t) => {
  const { req, dir, base } = await boot(t);
  // no public/index.html yet: honest JSON note, API still works
  const root = await req('GET', '/');
  assert.equal(root.status, 200);
  assert.match(root.json.note, /public/);

  fs.mkdirSync(path.join(dir, 'public'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'public', 'index.html'), '<!doctype html><title>وكيل TAKER</title>');
  fs.writeFileSync(path.join(dir, 'public', 'app.js'), 'console.log(1)');
  const home = await fetch(base + '/');
  assert.equal(home.status, 200);
  assert.match(await home.text(), /وكيل TAKER/);
  assert.match(home.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(home.headers.get('x-frame-options'), 'DENY');
  const spa = await fetch(base + '/dashboard/tasks');
  assert.equal(spa.status, 200);
  assert.match(await spa.text(), /وكيل TAKER/);
  assert.equal((await fetch(base + '/app.js')).status, 200);
  assert.equal((await fetch(base + '/missing.js')).status, 404);
  assert.equal((await fetch(base + '/../src/server.js')).status, 404);
  const api404 = await req('GET', '/api/nope');
  assert.equal(api404.status, 404);
  assert.ok(api404.json.error);
});

test('admin providers: activation classification + health test stored', async (t) => {
  const { req, register, app } = await boot(t, { env: { ADMIN_TOKEN: 'admin-secret-token' } });
  assert.equal((await req('GET', '/api/admin/providers')).status, 401);
  const normal = await register('plain_user');
  assert.equal((await req('GET', '/api/admin/providers', { cookie: normal.cookie })).status, 403);

  const list = await req('GET', '/api/admin/providers', { headers: { 'x-admin-token': 'admin-secret-token' } });
  assert.equal(list.status, 200);
  // 45 registry providers + 32 extra agent tools (category agent-tool-extra)
  assert.equal(list.json.providers.length, 78);
  assert.equal(list.json.summary.total, 78);
  assert.equal(list.json.providers.filter((p) => p.category === 'agent-tool-extra').length, 32);
  const byId = Object.fromEntries(list.json.providers.map((p) => [p.id, p]));
  assert.equal(byId.groq.activation, 'live'); // key configured in test env
  assert.equal(byId.openrouter.activation, 'needs_key');
  assert.equal(byId['google-colab'].activation, 'external');
  assert.equal(byId.langfuse.activation, 'external'); // hook-only
  assert.equal(byId.pollinations.activation, 'live'); // no-key
  assert.equal(byId.groq.health, null); // never checked

  // model provider: real tiny ping via mocked fetch, result stored
  const groqTest = await req('POST', '/api/admin/providers/groq/test', { headers: { 'x-admin-token': 'admin-secret-token' } });
  assert.equal(groqTest.json.ok, true);
  assert.equal(groqTest.json.activation, 'live');
  assert.ok(groqTest.json.checked_at > 0);
  assert.equal(app.store.getProviderHealth('groq').ok, true);

  // needs_key: honest, no fake success
  const orTest = await req('POST', '/api/admin/providers/openrouter/test', { headers: { 'x-admin-token': 'admin-secret-token' } });
  assert.equal(orTest.json.ok, false);
  assert.match(orTest.json.error, /محتاج مفتاح/);
  assert.match(orTest.json.error, /OPENROUTER_API_KEY/);

  // external: honest
  const extTest = await req('POST', '/api/admin/providers/google-colab/test', { headers: { 'x-admin-token': 'admin-secret-token' } });
  assert.equal(extTest.json.ok, false);
  assert.equal(extTest.json.activation, 'external');

  // tool provider probe (pollinations image fetch mocked as chat JSON 200)
  const polTest = await req('POST', '/api/admin/providers/pollinations/test', { headers: { 'x-admin-token': 'admin-secret-token' } });
  assert.equal(polTest.json.ok, true);

  const after = await req('GET', '/api/admin/providers', { headers: { 'x-admin-token': 'admin-secret-token' } });
  const afterById = Object.fromEntries(after.json.providers.map((p) => [p.id, p]));
  assert.equal(afterById.groq.health.ok, true);
  assert.equal(afterById.openrouter.health.ok, false);
  assert.ok(after.json.summary.healthy >= 2);
  assert.ok(!JSON.stringify(after.json).includes('groq-test')); // no secrets
  assert.equal((await req('POST', '/api/admin/providers/nope/test', { headers: { 'x-admin-token': 'admin-secret-token' } })).status, 404);
});

test('whatsapp loop: no prefix needed, own reply ignored, duplicate id ignored', async () => {
  assert.equal(wa.promptFrom('سلام، وريني مهامي'), 'سلام، وريني مهامي');
  assert.equal(wa.promptFrom('بوت: وريني مهامي'), 'وريني مهامي'); // old prefix still stripped
  assert.equal(wa.promptFrom('bot: hello'), 'hello');
  assert.equal(wa.promptFrom('🤖 وكيل TAKER:\nأهلًا بيك'), null);
  assert.equal(wa.promptFrom('وكيل TAKER: أهلًا'), null);
  assert.equal(wa.promptFrom('   '), null);
  assert.equal(wa.promptFrom(''), null);

  const state = { processed: [] };
  const sent = []; const asked = [];
  const deps = {
    ask: async (p) => { asked.push(p); return `رد على: ${p}`; },
    send: async (text) => { sent.push(text); return { ok: true }; },
    save: () => {}, log: () => {},
  };
  const msgs = [
    { id: 'm1', text: 'كل يوم 8 صباحًا لخص لي الأخبار' }, // normal, no prefix
    { id: 'm2', text: '🤖 وكيل TAKER:\nتمام ✅ عملت ليك مهمة' }, // own reply captured back
    { id: 'm1', text: 'كل يوم 8 صباحًا لخص لي الأخبار' }, // duplicate id
    { id: 'm3', text: 'وكيل TAKER: رد قديم' },
    { id: 'm4', text: 'بوت: وريني مهامي' },
  ];
  const out = await wa.processMessages(msgs, state, deps);
  assert.deepEqual(out.answered, ['m1', 'm4']);
  assert.deepEqual(asked, ['كل يوم 8 صباحًا لخص لي الأخبار', 'وريني مهامي']);
  assert.equal(sent.length, 2);
  assert.ok(sent.every((s) => s.startsWith('🤖 وكيل TAKER:')));
  // second tick over the same capture: everything already processed
  const again = await wa.processMessages(msgs, state, deps);
  assert.deepEqual(again.answered, []);
  assert.equal(sent.length, 2);
});
