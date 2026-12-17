'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { ConnectSystem, parseConnectCommand, SERVICE_CATALOG } = require('../src/connect');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'taker-connect-')); }
function jsonRes(obj, status = 200) {
  return {
    ok: status < 300, status,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(obj),
    json: async () => obj,
  };
}
function makeSystem(extra = {}) {
  const storeDir = tmp();
  const sys = new ConnectSystem({
    env: { CONNECT_SECRET: 'test-connect-secret', TELEGRAM_BOT_USERNAME: 'TakerRouterBot', ...(extra.env || {}) },
    fetchImpl: extra.fetchImpl,
    storeDir,
    baseUrl: 'https://router.example.com',
    dnsLookup: extra.dnsLookup || (async () => [{ address: '93.184.216.34', family: 4 }]),
  });
  return { sys, storeDir };
}

test('link: create + redeem by code and token, signed token rejects tampering', () => {
  const { sys } = makeSystem();
  const link = sys.createLink({ userId: 'u1', type: 'api_key', service: 'tavily' });
  assert.match(link.code, /^[A-Z2-9]{8}$/);
  assert.strictEqual(link.url, `https://router.example.com/connect/${link.code}`);
  assert.strictEqual(link.qr_payload, link.url);
  const byCode = sys.redeemLink(link.code);
  assert.strictEqual(byCode.service, 'tavily');
  assert.strictEqual(byCode.userId, 'u1');
  const byToken = sys.redeemLink(link.token);
  assert.strictEqual(byToken.id, byCode.id);
  const tampered = link.token.slice(0, -2) + 'xx';
  assert.throws(() => sys.redeemLink(tampered), /غير موجود أو غير صالح/);
});

test('link expiry enforced (Arabic error)', () => {
  const { sys } = makeSystem();
  const link = sys.createLink({ userId: 'u1', type: 'api_key', service: 'groq', ttlMinutes: -1 });
  assert.throws(() => sys.redeemLink(link.code), /انتهت صلاحية/);
  assert.throws(
    () => sys.completeApiKeyConnect(link.token, { apiKey: 'gsk_secret1234' }),
    /انتهت صلاحية/);
});

test('single-use: api_key link consumed on completion', () => {
  const { sys } = makeSystem();
  const link = sys.createLink({ userId: 'u1', type: 'api_key', service: 'groq' });
  const conn = sys.completeApiKeyConnect(link.token, { apiKey: 'gsk_abcdef1234' });
  assert.strictEqual(conn.status, 'connected');
  assert.throws(() => sys.redeemLink(link.code), /مستخدم من قبل/);
  assert.throws(
    () => sys.completeApiKeyConnect(link.token, { apiKey: 'gsk_other9999' }),
    /مستخدم من قبل/);
});

test('revokeLink blocks redemption; other user cannot revoke', () => {
  const { sys } = makeSystem();
  const link = sys.createLink({ userId: 'u1', type: 'oauth', service: 'github' });
  assert.throws(() => sys.revokeLink(link.code, 'u2'), /غير موجود/);
  sys.revokeLink(link.code, 'u1');
  assert.throws(() => sys.redeemLink(link.code), /إلغاء/);
});

test('api key encrypted at rest, masked in returns, isolated per user', () => {
  const { sys, storeDir } = makeSystem();
  const link = sys.createLink({ userId: 'u1', type: 'api_key', service: 'openrouter' });
  const conn = sys.completeApiKeyConnect(link.token, {
    apiKey: 'sk-or-v1-supersecretvalue42', model: 'free-model',
  });
  assert.strictEqual(conn.masked_key, '••••ue42');
  assert.ok(!JSON.stringify(conn).includes('supersecretvalue'));
  const onDisk = fs.readFileSync(path.join(storeDir, 'connections.json'), 'utf8');
  assert.ok(!onDisk.includes('supersecretvalue'), 'plaintext key must not be on disk');
  assert.ok(onDisk.includes('aes-256-gcm'));
  const mode = fs.statSync(path.join(storeDir, 'connections.json')).mode & 0o777;
  assert.strictEqual(mode, 0o600);
  assert.strictEqual(sys.listConnections('u1').length, 1);
  assert.strictEqual(sys.listConnections('u2').length, 0);
  assert.throws(() => sys.disconnect('u2', conn.id), /غير موجود/);
  sys.disconnect('u1', conn.id);
  assert.strictEqual(sys.listConnections('u1').length, 0);
});

test('generated CONNECT_SECRET persists 0600 and links survive restart', () => {
  const storeDir = tmp();
  const a = new ConnectSystem({ env: {}, storeDir, baseUrl: 'https://r.example.com' });
  const link = a.createLink({ userId: 'u1', type: 'api_key', service: 'tavily' });
  const secretFile = path.join(storeDir, '.connect-secret');
  assert.strictEqual(fs.statSync(secretFile).mode & 0o777, 0o600);
  const b = new ConnectSystem({ env: {}, storeDir, baseUrl: 'https://r.example.com' });
  assert.strictEqual(b.redeemLink(link.token).service, 'tavily');
});

test('webhook: secret shown once, signature good/bad, events recorded', () => {
  const { sys } = makeSystem();
  const hook = sys.createWebhook({ userId: 'u1', name: 'تنبيهات' });
  assert.strictEqual(hook.url, `https://router.example.com/hooks/${hook.id}`);
  assert.ok(hook.secret.startsWith('whsec_'));
  const body = JSON.stringify({ hello: 'world' });
  const sig = 'sha256=' + crypto.createHmac('sha256', hook.secret).update(body).digest('hex');
  assert.strictEqual(sys.verifyWebhook(hook.id, body, sig), true);
  assert.strictEqual(sys.verifyWebhook(hook.id, body, sig.replace(/.$/, '0')), false);
  assert.strictEqual(sys.verifyWebhook(hook.id, '{"tampered":1}', sig), false);
  assert.strictEqual(sys.verifyWebhook(hook.id, body, null), false);
  sys.recordEvent(hook.id, { hello: 'world' });
  const listed = sys.listConnections('u1');
  assert.strictEqual(listed[0].url, hook.url);
  assert.ok(!JSON.stringify(listed).includes(hook.secret), 'secret must not reappear');
});

test('mcp endpoint: token shown once, verify works, manifest present', () => {
  const { sys } = makeSystem();
  const ep = sys.createMcpEndpoint({ userId: 'u1' });
  assert.strictEqual(ep.url, 'https://router.example.com/mcp');
  assert.ok(ep.token.startsWith('tkmcp_'));
  assert.strictEqual(ep.manifest.transport, 'streamable-http');
  assert.deepStrictEqual(sys.verifyMcpToken(ep.token).userId, 'u1');
  assert.strictEqual(sys.verifyMcpToken('tkmcp_wrong'), null);
  assert.ok(!JSON.stringify(sys.listConnections('u1')).includes(ep.token));
});

test('external MCP JSON-RPC call via mock fetch + SSRF block', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    return jsonRes({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'x' }] } });
  };
  const { sys } = makeSystem({ fetchImpl });
  const result = await sys.callExternalMcp('https://mcp.example.com/rpc', 'tools/list', {}, 'tok123');
  assert.strictEqual(result.tools[0].name, 'x');
  const sent = JSON.parse(calls[0].opts.body);
  assert.strictEqual(sent.method, 'tools/list');
  assert.strictEqual(calls[0].opts.headers.authorization, 'Bearer tok123');
  await assert.rejects(
    () => sys.callExternalMcp('http://127.0.0.1:8080/rpc', 'tools/list'),
    /محظور/);
});

test('rest connector: create (auth encrypted), call mock, path+query params', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url: String(url), opts });
    return jsonRes({ ok: true, echo: String(url) });
  };
  const { sys, storeDir } = makeSystem({ fetchImpl });
  const conn = await sys.createRestConnector({
    userId: 'u1', name: 'weather', baseUrl: 'https://api.example.com/v1',
    authType: 'bearer', authValue: 'rest-secret-token-777',
    endpoints: [
      { name: 'city', method: 'GET', path: '/cities/{id}', description: 'مدينة' },
      { name: 'report', method: 'POST', path: '/reports' },
    ],
  });
  assert.ok(!JSON.stringify(conn).includes('rest-secret-token'));
  assert.ok(!fs.readFileSync(path.join(storeDir, 'connections.json'), 'utf8').includes('rest-secret-token'));
  const res = await sys.callRestTool('u1', 'weather', 'city', { id: 'khartoum', units: 'metric' });
  assert.strictEqual(res.ok, true);
  assert.ok(calls[0].url.includes('/v1/cities/khartoum'));
  assert.ok(calls[0].url.includes('units=metric'));
  assert.strictEqual(calls[0].opts.headers.authorization, 'Bearer rest-secret-token-777');
  await sys.callRestTool('u1', 'weather', 'report', { title: 'x' });
  assert.strictEqual(JSON.parse(calls[1].opts.body).title, 'x');
  await assert.rejects(() => sys.callRestTool('u2', 'weather', 'city', { id: '1' }), /غير موجود/);
  const probe = await sys.testConnection('u1', conn.id);
  assert.strictEqual(probe.ok, true);
  assert.strictEqual(probe.live, true);
});

test('SSRF: private/localhost/metadata URLs blocked at create and call', async () => {
  const { sys } = makeSystem({ fetchImpl: async () => jsonRes({}) });
  for (const bad of [
    'http://localhost:3000', 'http://127.0.0.1/admin', 'http://10.0.0.5',
    'http://192.168.1.1', 'http://169.254.169.254/latest/meta-data',
    'http://[::1]/', 'https://metadata.google.internal', 'file:///etc/passwd',
  ]) {
    await assert.rejects(
      () => sys.createRestConnector({
        userId: 'u1', name: 'bad', baseUrl: bad,
        endpoints: [{ name: 'x', method: 'GET', path: '/x' }],
      }),
      /محظور|http/, `expected block for ${bad}`);
  }
  // Hostname resolving to a private address is blocked too.
  const { sys: sys2 } = makeSystem({
    fetchImpl: async () => jsonRes({}),
    dnsLookup: async () => [{ address: '10.1.2.3', family: 4 }],
  });
  await assert.rejects(
    () => sys2.createRestConnector({
      userId: 'u1', name: 'rebind', baseUrl: 'https://evil.example.com',
      endpoints: [{ name: 'x', method: 'GET', path: '/x' }],
    }),
    /محظور/);
});

test('oauth: authorize URL generation + missing-secret honest error', () => {
  const { sys } = makeSystem({
    env: { GOOGLE_CLIENT_ID: 'gid-123', GITHUB_CLIENT_ID: 'ghid-456' },
  });
  const g = new URL(sys.oauthStart('google', 'https://router.example.com/auth/google/callback', { userId: 'u1' }));
  assert.strictEqual(g.origin + g.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.strictEqual(g.searchParams.get('client_id'), 'gid-123');
  assert.strictEqual(g.searchParams.get('redirect_uri'), 'https://router.example.com/auth/google/callback');
  assert.ok(g.searchParams.get('state'));
  const gh = new URL(sys.oauthStart('github', 'https://router.example.com/auth/github/callback'));
  assert.strictEqual(gh.searchParams.get('client_id'), 'ghid-456');

  const { sys: bare } = makeSystem();
  assert.throws(
    () => bare.oauthStart('google', 'https://router.example.com/cb'),
    /GOOGLE_CLIENT_ID.*Google Cloud Console/s);
});

test('oauth callback exchanges code via mock fetch, stores tokens encrypted', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url: String(url), opts });
    return jsonRes({ access_token: 'gho_liveTokenValue99', scope: 'read:user,user:email', token_type: 'bearer' });
  };
  const { sys, storeDir } = makeSystem({
    fetchImpl,
    env: { GITHUB_CLIENT_ID: 'ghid', GITHUB_CLIENT_SECRET: 'ghsecret' },
  });
  const authUrl = new URL(sys.oauthStart('github', 'https://router.example.com/cb', { userId: 'u1' }));
  const conn = await sys.oauthCallback(
    'github', 'code-abc', 'https://router.example.com/cb', 'u1',
    { state: authUrl.searchParams.get('state') });
  assert.strictEqual(conn.type, 'oauth');
  assert.deepStrictEqual(conn.scopes, ['read:user', 'user:email']);
  assert.ok(!JSON.stringify(conn).includes('liveTokenValue'));
  assert.ok(!fs.readFileSync(path.join(storeDir, 'connections.json'), 'utf8').includes('liveTokenValue'));
  assert.ok(calls[0].opts.body.includes('client_secret=ghsecret'));
  // Missing secret -> honest setup error, no fake connection.
  const { sys: noSecret } = makeSystem({ env: { GITHUB_CLIENT_ID: 'ghid' } });
  await assert.rejects(
    () => noSecret.oauthCallback('github', 'c', 'https://router.example.com/cb', 'u1'),
    /GITHUB_CLIENT_SECRET/);
});

test('telegram pairing: deep link + confirm consumes code', () => {
  const { sys } = makeSystem();
  const pairing = sys.channelPairing({ userId: 'u1', channel: 'telegram' });
  assert.strictEqual(pairing.url, `https://t.me/TakerRouterBot?start=${pairing.pairing_code}`);
  const conn = sys.confirmPairing(pairing.pairing_code, '123456789');
  assert.strictEqual(conn.type, 'channel');
  assert.strictEqual(conn.service, 'telegram');
  assert.strictEqual(conn.status, 'connected');
  assert.throws(() => sys.confirmPairing(pairing.pairing_code, '123456789'), /مستخدم من قبل/);
});

test('whatsapp pairing: owner-only warning, no fake connection', () => {
  const { sys } = makeSystem();
  const pairing = sys.channelPairing({ userId: 'u1', channel: 'whatsapp' });
  assert.strictEqual(pairing.status, 'manual_only');
  assert.strictEqual(pairing.owner_only, true);
  assert.match(pairing.warning, /للحظر/);
  assert.strictEqual(sys.listConnections('u1').length, 0);
  assert.throws(() => sys.confirmPairing(pairing.pairing_code, '249900000000'), /يدوي للمالك فقط/);
});

test('audit log records events and contains no secrets', async () => {
  const { sys } = makeSystem({ fetchImpl: async () => jsonRes({ ok: true }) });
  const link = sys.createLink({ userId: 'u1', type: 'api_key', service: 'tavily' });
  sys.redeemLink(link.code);
  const conn = sys.completeApiKeyConnect(link.token, { apiKey: 'tvly-verysecretkey55' });
  const hook = sys.createWebhook({ userId: 'u1', name: 'h' });
  await sys.testConnection('u1', conn.id);
  sys.disconnect('u1', hook.id);
  const log = sys.auditLog('u1');
  const events = log.map((a) => a.event);
  for (const expected of ['create', 'redeem', 'connect', 'test', 'disconnect']) {
    assert.ok(events.includes(expected), `audit missing ${expected}`);
  }
  const serialized = JSON.stringify(log);
  assert.ok(!serialized.includes('verysecretkey'));
  assert.ok(!serialized.includes(hook.secret));
  assert.strictEqual(sys.auditLog('u2').length, 0);
});

test('parse Arabic connect commands + catalog completeness', () => {
  assert.deepStrictEqual(parseConnectCommand('اصنع لي رابط ربط GitHub'), { type: 'oauth', service: 'github' });
  assert.deepStrictEqual(parseConnectCommand('رابط ربط ويبهوك'), { type: 'webhook', service: 'webhook' });
  assert.deepStrictEqual(parseConnectCommand('اربطني بي Tavily'), { type: 'api_key', service: 'tavily' });
  assert.deepStrictEqual(parseConnectCommand('اربطني بجوجل'), { type: 'oauth', service: 'google' });
  assert.deepStrictEqual(parseConnectCommand('عايز رابط ربط تيليجرام'), { type: 'channel', service: 'telegram' });
  assert.deepStrictEqual(parseConnectCommand('اربطني بواتساب'), { type: 'channel', service: 'whatsapp' });
  assert.deepStrictEqual(parseConnectCommand('اصنع رابط ربط MCP'), { type: 'mcp', service: 'mcp' });
  assert.strictEqual(parseConnectCommand('شنو الطقس اليوم؟'), null);
  assert.strictEqual(parseConnectCommand(''), null);
  for (const svc of ['github', 'google', 'openrouter', 'groq', 'tavily', 'firecrawl',
    'telegram', 'whatsapp', 'webhook', 'mcp', 'custom-rest']) {
    assert.ok(SERVICE_CATALOG[svc], `catalog missing ${svc}`);
    assert.ok(SERVICE_CATALOG[svc].name_ar && SERVICE_CATALOG[svc].note);
  }
});
