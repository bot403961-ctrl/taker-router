'use strict';
// Phase 2 integration: extra tools in agent, connect-link routes, webhook,
// MCP endpoint, REST connectors, CSP, /status — all over real HTTP with a
// mocked model/external fetch (no network, no live services touched).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createApp } = require('../src/server');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'taker-integration-')); }
function jsonRes(obj, status = 200) {
  return {
    ok: status < 300, status, headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(obj), json: async () => obj,
  };
}
function chatRes(content, toolCalls) {
  const message = { role: 'assistant', content };
  if (toolCalls) message.tool_calls = toolCalls;
  return jsonRes({ choices: [{ message }], model: 'mock-model' });
}

// Default external-fetch mock: model chat + Open-Meteo + example REST API.
function defaultFetch(chatHandler) {
  return async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('geocoding-api.open-meteo.com')) {
      return jsonRes({ results: [{ name: 'الخرطوم', country: 'السودان', latitude: 15.5, longitude: 32.5 }] });
    }
    if (u.includes('api.open-meteo.com')) {
      return jsonRes({
        current: { temperature_2m: 41, apparent_temperature: 43, relative_humidity_2m: 12, weather_code: 0, wind_speed_10m: 9, time: '2026-12-17T12:00' },
        daily: { time: ['2026-12-17'], temperature_2m_max: [42], temperature_2m_min: [24], precipitation_probability_max: [0] },
      });
    }
    if (u.startsWith('https://api.example.com')) return jsonRes({ items: [1, 2], path: new URL(u).pathname });
    if (u.includes('/chat/completions')) {
      return chatHandler ? chatHandler(u, opts) : chatRes('رد النموذج');
    }
    return jsonRes({ error: `unexpected fetch ${u}` }, 404);
  };
}

async function boot(t, { env = {}, chatHandler } = {}) {
  const dir = tmp();
  const app = createApp({
    env: {
      ROUTER_API_KEY: 'test-router-key',
      TAKER_ROUTER_AI_KEY: 'test-ai-key',
      BYOK_ENCRYPTION_KEY: 'test-encryption-secret',
      CONNECT_SECRET: 'test-connect-secret',
      ADMIN_TOKEN: 'test-admin-token',
      RATE_LIMIT_PER_MIN: '10000', REGISTER_LIMIT_PER_HOUR: '1000',
      ...env,
    },
    dbFile: path.join(dir, 'r.db'),
    computerRoot: path.join(dir, 'computer'),
    publicDir: path.join(__dirname, '..', 'public'),
    heartbeatFile: path.join(dir, 'wa-heartbeat.json'),
    lookupImpl: async () => [{ address: '93.184.216.34' }],
    fetchImpl: defaultFetch(chatHandler),
  });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(() => app.server.close());
  async function req(method, p, { body, cookie, headers = {}, raw } = {}) {
    const res = await fetch(base + p, {
      method,
      headers: {
        ...(raw !== undefined ? {} : { 'content-type': 'application/json' }),
        ...(cookie ? { cookie } : {}), ...headers,
      },
      body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
    });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* html */ }
    const setCookie = res.headers.get('set-cookie');
    return {
      status: res.status, json, text, headers: res.headers,
      cookie: setCookie ? setCookie.split(';')[0] : cookie,
    };
  }
  async function register(username) {
    const r = await req('POST', '/api/register', {
      body: { username, email: `${username}@example.com`, password: 'password123', terms: true },
    });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r;
  }
  return { app, base, req, register, dir };
}

test('CSP allows SPA inline script; landing loads; /status shape + heartbeat', async (t) => {
  const { req, dir } = await boot(t);
  const home = await req('GET', '/');
  assert.equal(home.status, 200);
  const csp = home.headers.get('content-security-policy');
  assert.match(csp, /script-src 'self' 'unsafe-inline'/);
  assert.match(csp, /style-src 'self' 'unsafe-inline'/);
  assert.match(csp, /img-src 'self' data: https:/);
  assert.match(csp, /connect-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(home.text, /<script>/);
  assert.match(home.text, /tabConnections/); // connections tab shipped in SPA

  let st = await req('GET', '/status');
  assert.equal(st.status, 200);
  assert.equal(st.json.ok, true);
  assert.equal(st.json.service, 'taker-router');
  assert.ok(st.json.version);
  assert.equal(typeof st.json.uptime_seconds, 'number');
  assert.ok(st.json.providers.total >= 41);
  assert.equal(typeof st.json.providers.ready, 'number');
  assert.equal(st.json.extra_tools.total, 32);
  assert.ok(st.json.extra_tools.ready > 0);
  assert.equal(typeof st.json.scheduler.running, 'boolean');
  assert.equal(st.json.computer.ok, true);
  assert.equal(st.json.db.ok, true);
  assert.equal(st.json.whatsapp.heartbeat_age_seconds, null);
  assert.equal(st.json.whatsapp.alive, false);

  fs.writeFileSync(path.join(dir, 'wa-heartbeat.json'),
    JSON.stringify({ ts: new Date().toISOString(), pid: 123 }));
  st = await req('GET', '/status');
  assert.ok(st.json.whatsapp.heartbeat_age_seconds <= 5);
  assert.equal(st.json.whatsapp.alive, true);
});

test('connect link api_key: create -> page -> complete (single-use) -> list/audit', async (t) => {
  const { req, register } = await boot(t);
  const u = await register('conn_user1');

  const link = await req('POST', '/api/connections/link', {
    cookie: u.cookie, body: { type: 'api_key', service: 'openrouter', ttlMinutes: 15 },
  });
  assert.equal(link.status, 201, JSON.stringify(link.json));
  assert.match(link.json.url, /\/connect\/[A-Z0-9]{8}$/);
  assert.equal(link.json.qr_payload, link.json.url);
  assert.ok(link.json.code && link.json.expires_at);

  const page = await req('GET', `/connect/${link.json.code}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /dir="rtl"/);
  assert.match(page.text, /أوبن راوتر/);
  assert.match(page.text, /type="password"/);
  assert.match(page.text, /استعمال واحد/);

  const done = await req('POST', `/connect/${link.json.code}/complete`, {
    body: { apiKey: 'sk-or-secret-1234', model: 'deepseek/deepseek-r1:free' },
  });
  assert.equal(done.status, 200, JSON.stringify(done.json));
  assert.equal(done.json.connection.status, 'connected');
  assert.equal(done.json.connection.masked_key, '••••1234');
  assert.ok(!JSON.stringify(done.json).includes('sk-or-secret'));

  // single-use enforced
  const again = await req('POST', `/connect/${link.json.code}/complete`, {
    body: { apiKey: 'sk-or-other-9999' },
  });
  assert.equal(again.status, 400);
  const pageAgain = await req('GET', `/connect/${link.json.code}`);
  assert.equal(pageAgain.status, 410);

  const list = await req('GET', '/api/connections', { cookie: u.cookie });
  assert.equal(list.json.connections.length, 1);
  assert.equal(list.json.connections[0].service, 'openrouter');
  assert.ok(list.json.services.some((s) => s.service === 'github' && s.type === 'oauth'));

  const audit = await req('GET', '/api/connections/audit', { cookie: u.cookie });
  assert.ok(audit.json.audit.some((a) => a.event === 'connect' && a.service === 'openrouter'));
  assert.ok(!JSON.stringify(audit.json).includes('sk-or-secret'));

  const bad = await req('GET', '/connect/ZZZZZZZZ');
  assert.equal(bad.status, 410);
  const unauth = await req('GET', '/api/connections');
  assert.equal(unauth.status, 401);
});

test('connections isolation: other user sees nothing, cannot delete', async (t) => {
  const { req, register } = await boot(t);
  const a = await register('iso_a');
  const b = await register('iso_b');
  const wh = await req('POST', '/api/connections/webhook', { cookie: a.cookie, body: { name: 'hook-a' } });
  assert.equal(wh.status, 201);
  assert.ok(wh.json.secret.startsWith('whsec_'));
  assert.match(wh.json.url, /\/hooks\//);

  const listB = await req('GET', '/api/connections', { cookie: b.cookie });
  assert.equal(listB.json.connections.length, 0);
  const delB = await req('DELETE', `/api/connections/${wh.json.id}`, { cookie: b.cookie });
  assert.equal(delB.status, 404);
  const auditB = await req('GET', '/api/connections/audit', { cookie: b.cookie });
  assert.equal(auditB.json.audit.length, 0);

  const listA = await req('GET', '/api/connections', { cookie: a.cookie });
  assert.equal(listA.json.connections.length, 1);
  assert.ok(!JSON.stringify(listA.json).includes(wh.json.secret)); // shown once only
  const delA = await req('DELETE', `/api/connections/${wh.json.id}`, { cookie: a.cookie });
  assert.equal(delA.status, 200);
});

test('webhook inbound: HMAC signature verified over HTTP, event recorded', async (t) => {
  const { req, register } = await boot(t);
  const u = await register('hook_user');
  const wh = await req('POST', '/api/connections/webhook', { cookie: u.cookie, body: { name: 'ci' } });
  const hookPath = new URL(wh.json.url).pathname;
  const payload = JSON.stringify({ event: 'push', ref: 'main' });
  const sig = crypto.createHmac('sha256', wh.json.secret).update(payload).digest('hex');

  const bad = await req('POST', hookPath, { raw: payload, headers: { 'x-taker-signature': 'deadbeef' } });
  assert.equal(bad.status, 401);
  const noSig = await req('POST', hookPath, { raw: payload });
  assert.equal(noSig.status, 401);

  const ok = await req('POST', hookPath, { raw: payload, headers: { 'x-taker-signature': sig } });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json, { ok: true });

  const list = await req('GET', '/api/connections', { cookie: u.cookie });
  assert.ok(list.json.connections[0].last_event_at);
  const audit = await req('GET', '/api/connections/audit', { cookie: u.cookie });
  assert.ok(audit.json.audit.some((a) => a.event === 'webhook_event'));
});

test('MCP endpoint: bearer auth, tools/list incl extra tools, tools/call scoped to owner', async (t) => {
  const { req, register } = await boot(t);
  const a = await register('mcp_a');
  const b = await register('mcp_b');
  const mcpA = await req('POST', '/api/connections/mcp', { cookie: a.cookie, body: {} });
  assert.equal(mcpA.status, 201);
  assert.ok(mcpA.json.token.startsWith('tkmcp_'));
  assert.match(mcpA.json.url, /\/mcp$/);
  const mcpB = await req('POST', '/api/connections/mcp', { cookie: b.cookie, body: {} });

  const rpc = (token, method, params) => req('POST', '/mcp', {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    body: { jsonrpc: '2.0', id: 1, method, params },
  });

  assert.equal((await rpc(null, 'tools/list')).status, 401);
  assert.equal((await rpc('tkmcp_wrong', 'tools/list')).status, 401);

  const list = await rpc(mcpA.json.token, 'tools/list');
  assert.equal(list.status, 200);
  const names = list.json.result.tools.map((x) => x.name);
  assert.ok(names.includes('weather') && names.includes('memory_save') && names.includes('chat'));
  assert.ok(!names.includes('shell')); // extra tools only, no computer access via MCP

  const weather = await rpc(mcpA.json.token, 'tools/call', { name: 'weather', arguments: { city: 'الخرطوم' } });
  assert.equal(weather.json.result.isError, false);
  assert.match(weather.json.result.content[0].text, /41/);

  // per-owner scoping: A saves memory, B's token cannot see it
  await rpc(mcpA.json.token, 'tools/call', { name: 'memory_save', arguments: { text: 'سر خاص بـ A' } });
  const recallB = await rpc(mcpB.json.token, 'tools/call', { name: 'memory_list', arguments: {} });
  assert.ok(!recallB.json.result.content[0].text.includes('سر خاص'));
  const recallA = await rpc(mcpA.json.token, 'tools/call', { name: 'memory_list', arguments: {} });
  assert.ok(recallA.json.result.content[0].text.includes('سر خاص'));

  const denied = await rpc(mcpA.json.token, 'tools/call', { name: 'shell', arguments: { command: 'id' } });
  assert.ok(denied.json.error);
});

test('extra tool via agent: weather tool_call routed, definitions merged', async (t) => {
  let chatCalls = 0;
  const { app, req, register } = await boot(t, {
    chatHandler: () => {
      chatCalls++;
      if (chatCalls === 1) {
        return chatRes('', [{ id: 'c1', function: { name: 'weather', arguments: JSON.stringify({ city: 'الخرطوم' }) } }]);
      }
      return chatRes('الجو في الخرطوم 41 درجة وصافي.');
    },
  });
  assert.ok(app.tools.definitions().length >= 19 + 32);
  assert.ok(app.tools.definitions().some((d) => d.function.name === 'weather'));

  const u = await register('agent_user');
  const out = await req('POST', '/api/chat', { cookie: u.cookie, body: { prompt: 'طقس الخرطوم شنو؟' } });
  assert.equal(out.status, 200, JSON.stringify(out.json));
  assert.match(out.json.reply, /41/);
  assert.equal(chatCalls, 2);
});

test('reminder_create via tools creates a real recurring task for the user', async (t) => {
  const { app, req, register } = await boot(t);
  const u = await register('remind_user');
  const when = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
  const out = await req('POST', '/v1/tools', {
    headers: { authorization: 'Bearer test-router-key' },
    body: { tool: 'reminder_create', args: { text: 'اشرب موية', time: when, repeat: 'daily' }, user: u.json.user.id },
  });
  assert.equal(out.status, 200, JSON.stringify(out.json));
  assert.ok(out.json.result.task_created, 'task_created attached');
  assert.ok(out.json.result.task_created.id);
  const tasks = await req('GET', '/api/tasks', { cookie: u.cookie });
  assert.equal(tasks.json.tasks.length, 1);
  assert.match(tasks.json.tasks[0].prompt, /اشرب موية/);
  assert.equal(app.store.listTasks(u.json.user.id).length, 1);
});

test('chat connect command: dashboard session + WhatsApp owner (/v1/agent)', async (t) => {
  const { req, register } = await boot(t);
  const u = await register('cmd_user');
  const out = await req('POST', '/api/chat', { cookie: u.cookie, body: { prompt: 'اصنع لي رابط ربط GitHub' } });
  assert.equal(out.status, 200, JSON.stringify(out.json));
  assert.match(out.json.reply, /\/connect\/[A-Z0-9]{8}/);
  assert.ok(out.json.link.url);

  const wa = await req('POST', '/v1/agent', {
    headers: { authorization: 'Bearer test-router-key' },
    body: { prompt: 'اربطني بي Tavily', user: 'taker' },
  });
  assert.equal(wa.status, 200, JSON.stringify(wa.json));
  assert.match(wa.json.reply, /\/connect\/[A-Z0-9]{8}/);

  const wh = await req('POST', '/v1/agent', {
    headers: { authorization: 'Bearer test-router-key' },
    body: { prompt: 'اصنع لي رابط ربط ويبهوك', user: 'taker' },
  });
  assert.match(wh.json.reply, /\/hooks\//);
  assert.match(wh.json.reply, /whsec_/);
});

test('REST connector: create/test/call over HTTP + isolation', async (t) => {
  const { req, register } = await boot(t);
  const a = await register('rest_a');
  const b = await register('rest_b');
  const created = await req('POST', '/api/connections/rest', {
    cookie: a.cookie,
    body: {
      name: 'example-api', base_url: 'https://api.example.com',
      auth_type: 'bearer', auth_value: 'secret-token-xyz',
      endpoints: [{ name: 'list_items', method: 'GET', path: '/items' }],
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const id = created.json.connection.id;
  assert.ok(!JSON.stringify(created.json).includes('secret-token-xyz'));

  const testRes = await req('POST', `/api/connections/rest/${id}/test`, { cookie: a.cookie, body: {} });
  assert.equal(testRes.status, 200);
  assert.equal(testRes.json.ok, true);
  assert.equal(testRes.json.live, true);

  const call = await req('POST', `/api/connections/rest/${id}/call`, {
    cookie: a.cookie, body: { endpoint: 'list_items', params: {} },
  });
  assert.equal(call.status, 200, JSON.stringify(call.json));
  assert.equal(call.json.ok, true);
  assert.deepEqual(call.json.data.items, [1, 2]);

  const callB = await req('POST', `/api/connections/rest/${id}/call`, {
    cookie: b.cookie, body: { endpoint: 'list_items', params: {} },
  });
  assert.equal(callB.status, 404);
});

test('OAuth: connect page button + honest setup error when client not configured', async (t) => {
  const { req, register } = await boot(t);
  const u = await register('oauth_user');
  const link = await req('POST', '/api/connections/link', {
    cookie: u.cookie, body: { service: 'github' },
  });
  assert.equal(link.status, 201);
  assert.equal(link.json.type, 'oauth');
  const page = await req('GET', `/connect/${link.json.code}`);
  assert.match(page.text, new RegExp(`/auth/github/start\\?code=${link.json.code}`));
  const start = await req('GET', `/auth/github/start?code=${link.json.code}`);
  assert.equal(start.status, 503);
  assert.match(start.text, /GITHUB_CLIENT_ID/);
  assert.match(start.text, /\/auth\/github\/callback/);
});

test('admin providers include extra-tools registry entries with ready status', async (t) => {
  const { req } = await boot(t);
  const out = await req('GET', '/api/admin/providers', { headers: { 'x-admin-token': 'test-admin-token' } });
  assert.equal(out.status, 200);
  const extra = out.json.providers.filter((p) => p.category === 'agent-tool-extra');
  assert.equal(extra.length, 32);
  const weather = extra.find((p) => p.id === 'weather');
  assert.equal(weather.ready, true);
  assert.equal(weather.activation, 'live');
  const ocr = extra.find((p) => p.id === 'ocr_image');
  assert.equal(ocr.ready, false);
  assert.deepEqual(ocr.missing, ['OCR_API_KEY']);
  assert.equal(out.json.summary.total, out.json.providers.length);

  const probe = await req('POST', '/api/admin/providers/weather/test', {
    headers: { 'x-admin-token': 'test-admin-token' }, body: {},
  });
  assert.equal(probe.json.ok, true);
});
