'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { EXTRA_TOOLS, ExtraTools, mcpServerManifest } = require('../src/extra-tools');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'taker-extra-')); }
function jsonRes(obj, status = 200, headers = {}) {
  return { ok: status < 300, status,
    headers: { get: (k) => headers[k.toLowerCase()] || null },
    text: async () => JSON.stringify(obj), json: async () => obj };
}
function textRes(text, status = 200, headers = {}) {
  return { ok: status < 300, status,
    headers: { get: (k) => headers[k.toLowerCase()] || null },
    text: async () => text, json: async () => JSON.parse(text) };
}
function mockFetch(handler) {
  const calls = [];
  const fn = async (url, opts = {}) => { calls.push({ url: String(url), opts }); return handler(String(url), opts); };
  fn.calls = calls;
  return fn;
}
const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
function make(env = {}, handler = async () => jsonRes({})) {
  const fetchImpl = mockFetch(handler);
  const tools = new ExtraTools({ env, fetchImpl, storeDir: tmp(), lookupImpl: publicLookup });
  return { tools, fetchImpl };
}

test('registry completeness: >=18, all fields, required categories, honest statuses', () => {
  assert.ok(EXTRA_TOOLS.length >= 18, EXTRA_TOOLS.length);
  const ids = new Set();
  for (const t of EXTRA_TOOLS) {
    for (const f of ['id', 'name_ar', 'name_en', 'category', 'status', 'envKey', 'signup', 'free', 'description_ar']) {
      assert.ok(f in t, `${t.id} missing ${f}`);
    }
    assert.ok(t.name_ar && t.description_ar, t.id);
    assert.ok(['live-no-key', 'key-gated', 'external'].includes(t.status), t.id);
    if (t.status === 'key-gated') assert.ok(t.envKey && t.signup, t.id);
    assert.ok(!ids.has(t.id), `dup ${t.id}`); ids.add(t.id);
  }
  const cats = new Set(EXTRA_TOOLS.map((t) => t.category));
  for (const c of ['email', 'calendar', 'telegram', 'github', 'voice-stt', 'voice-tts',
    'translation', 'ocr', 'documents', 'weather', 'news', 'currency', 'prayer', 'maps',
    'image-edit', 'video-transcription', 'webhooks', 'mcp', 'memory']) {
    assert.ok(cats.has(c), `category ${c}`);
  }
  const { tools } = make({ GITHUB_TOKEN: 'x' });
  const listed = tools.list();
  assert.equal(listed.find((t) => t.id === 'weather').ready, true);
  assert.equal(listed.find((t) => t.id === 'github_repos').ready, true);
  assert.equal(listed.find((t) => t.id === 'ocr_image').ready, false);
});

test('weather: geocode + forecast parse', async () => {
  const { tools, fetchImpl } = make({}, async (url) => {
    if (url.includes('geocoding-api')) return jsonRes({ results: [{ name: 'الخرطوم', country: 'السودان', latitude: 15.5, longitude: 32.53 }] });
    return jsonRes({ current: { temperature_2m: 41, apparent_temperature: 42, relative_humidity_2m: 12, weather_code: 0, wind_speed_10m: 14, time: '2026-12-17T15:00' },
      daily: { time: ['2026-12-17'], temperature_2m_max: [42], temperature_2m_min: [24], precipitation_probability_max: [0] } });
  });
  const r = await tools.execute('weather', {}, 'u1');
  assert.equal(r.now.temperature_c, 41);
  assert.equal(r.now.condition_ar, 'صافي');
  assert.equal(r.daily[0].max_c, 42);
  assert.ok(fetchImpl.calls[0].url.includes('Khartoum'));
});

test('prayer_times: city parse', async () => {
  const { tools } = make({}, async () => jsonRes({ data: {
    timings: { Fajr: '04:50', Sunrise: '06:10', Dhuhr: '12:00', Asr: '15:20', Maghrib: '17:45', Isha: '19:05', Imsak: '04:40' },
    date: { readable: '17 Dec 2026', hijri: { date: '07-07-1448' } }, meta: { timezone: 'Africa/Khartoum' } } }));
  const r = await tools.execute('prayer_times', { city: 'Khartoum', country: 'Sudan', method: 5 }, 'u1');
  assert.equal(r.timings.Fajr, '04:50');
  assert.equal(r.method, 5);
  assert.ok(!('Imsak' in r.timings));
});

test('currency: Frankfurter pair + SDG honest manual rate', async () => {
  const { tools } = make({}, async (url) => {
    assert.ok(url.includes('frankfurter'));
    return jsonRes({ amount: 1, base: 'USD', date: '2026-12-17', rates: { EUR: 0.92 } });
  });
  const eur = await tools.execute('currency', { amount: 100, from: 'USD', to: 'EUR' }, 'u1');
  assert.equal(eur.result, 92);
  const sdg = await tools.execute('currency', { amount: 10, from: 'USD', to: 'SDG' }, 'u1');
  assert.equal(sdg.result, 125000);
  assert.match(sdg.source, /SDG_PER_USD=12500/);
  const back = await tools.execute('currency', { amount: 12500, from: 'SDG', to: 'EUR' }, 'u1');
  assert.equal(back.result, 0.92);
  const { tools: t2 } = make({ SDG_PER_USD: '13000' });
  const custom = await t2.execute('currency', { amount: 1, from: 'USD', to: 'SDG' }, 'u1');
  assert.equal(custom.result, 13000);
});

test('translate: MyMemory parse + quota error honesty', async () => {
  const { tools } = make({}, async () => jsonRes({
    responseData: { translatedText: 'مرحباً بالعالم', match: 1 }, responseStatus: 200 }));
  const r = await tools.execute('translate', { text: 'Hello world', from: 'en', to: 'ar' }, 'u1');
  assert.equal(r.translated, 'مرحباً بالعالم');
  const { tools: t2 } = make({}, async () => jsonRes({
    responseData: { translatedText: '' }, responseStatus: 403, responseDetails: 'QUOTA FINISHED' }));
  await assert.rejects(() => t2.execute('translate', { text: 'x', to: 'ar' }, 'u1'), /QUOTA/);
});

test('news_search: DuckDuckGo lite + RSS parse', async () => {
  const ddg = `<a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa" class='result-link'>خبر أول</a>` +
    `<td class='result-snippet'>ملخص الخبر</td>`;
  const { tools } = make({}, async (url) => url.includes('duckduckgo') ? textRes(ddg)
    : textRes('<rss><channel><item><title>عنوان</title><link>https://example.com/1</link><pubDate>Thu, 17 Dec 2026</pubDate><description>وصف</description></item></channel></rss>'));
  const r = await tools.execute('news_search', { query: 'السودان' }, 'u1');
  assert.equal(r.results[0].url, 'https://example.com/a');
  assert.equal(r.results[0].snippet, 'ملخص الخبر');
  const rss = await tools.execute('news_search', { feedUrl: 'https://example.com/feed.xml' }, 'u1');
  assert.equal(rss.results[0].title, 'عنوان');
});

test('csv_analyze: numeric stats + top text values + quoted cells', async () => {
  const { tools } = make();
  const r = await tools.execute('csv_analyze',
    { content: 'name,amount,city\n"أحمد, أ",100,الخرطوم\nسارة,300,الخرطوم\nعلي,200,أم درمان\n' }, 'u1');
  assert.equal(r.rows, 3);
  const amount = r.columns.find((c) => c.name === 'amount');
  assert.deepEqual([amount.sum, amount.average, amount.min, amount.max], [600, 200, 100, 300]);
  const city = r.columns.find((c) => c.name === 'city');
  assert.equal(city.top_values[0].value, 'الخرطوم');
  assert.equal(city.top_values[0].count, 2);
});

test('document_read: html strip, json, pdf inflated stream, scanned pdf honesty', async () => {
  const { tools } = make();
  const html = await tools.execute('document_read',
    { content: '<html><body><h1>عنوان</h1><p>نص &amp; أكثر</p><script>x()</script></body></html>', format: 'html' }, 'u1');
  assert.match(html.text, /عنوان/); assert.ok(!html.text.includes('x()'));
  const stream = zlib.deflateSync(Buffer.from('BT (Hello PDF) Tj [(TA) 10 (KER)] TJ ET'));
  const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n1 0 obj<</Filter/FlateDecode>>stream\n'),
    stream, Buffer.from('\nendstream endobj')]);
  const doc = await tools.execute('document_read',
    { contentBase64: pdf.toString('base64'), filename: 'a.pdf' }, 'u1');
  assert.equal(doc.extracted, true);
  assert.match(doc.text, /Hello PDF/); assert.match(doc.text, /TAKER/);
  const scanned = await tools.execute('document_read',
    { contentBase64: Buffer.from('%PDF-1.4 no text here').toString('base64'), filename: 's.pdf' }, 'u1');
  assert.equal(scanned.extracted, false);
  assert.match(scanned.error_ar, /ما قدرنا/);
});

test('memory: save/recall/list/delete + per-user isolation', async () => {
  const { tools } = make();
  const s = await tools.execute('memory_save', { text: 'أحب الشاي بالنعناع', tags: ['ذوق'] }, 'user-a');
  await tools.execute('memory_save', { text: 'سر مستخدم آخر' }, 'user-b');
  const recall = await tools.execute('memory_recall', { query: 'شاي' }, 'user-a');
  assert.equal(recall.count, 1);
  const other = await tools.execute('memory_list', {}, 'user-b');
  assert.equal(other.count, 1);
  assert.ok(!JSON.stringify(other).includes('نعناع'));
  await tools.execute('memory_delete', { id: s.entry.id }, 'user-a');
  assert.equal((await tools.execute('memory_list', {}, 'user-a')).count, 0);
  await assert.rejects(() => tools.execute('memory_delete', { id: 'nope' }, 'user-a'), /ما في ملاحظة/);
});

test('calendar CRUD + reminder spec (Khartoum cron)', async () => {
  const { tools } = make();
  const a = await tools.execute('calendar_add',
    { title: 'اجتماع', time: '2026-12-20T09:00:00+02:00', note: 'مهم' }, 'u1');
  assert.equal((await tools.execute('calendar_list', {}, 'u1')).count, 1);
  await tools.execute('calendar_delete', { id: a.event.id }, 'u1');
  assert.equal((await tools.execute('calendar_list', {}, 'u1')).count, 0);
  const rem = await tools.execute('reminder_create',
    { text: 'اشرب موية', time: '2026-12-20T07:30:00Z', repeat: 'daily' }, 'u1');
  assert.equal(rem.task_spec.cron, '30 9 * * *'); // 07:30Z = 09:30 Khartoum
  assert.match(rem.task_spec.prompt, /اشرب موية/);
  assert.equal(rem.task_spec.once, false);
  const once = await tools.execute('reminder_create',
    { text: 'مرة', time: '2026-12-25T10:00:00+02:00' }, 'u1');
  assert.equal(once.task_spec.cron, '0 10 25 12 *');
  assert.equal(once.task_spec.once, true);
  await assert.rejects(() => tools.execute('calendar_add', { title: 'x', time: 'غداً' }, 'u1'), /غير صالح/);
});

test('email: send confirmation guard, then real send + draft + search mocks', async () => {
  const { tools, fetchImpl } = make({ GMAIL_ACCESS_TOKEN: 'tok' }, async (url, opts) => {
    if (url.includes('/messages/send')) return jsonRes({ id: 'm1' });
    if (url.includes('/drafts')) return jsonRes({ id: 'd1' });
    if (url.includes('format=metadata')) return jsonRes({ snippet: 'hi', payload: { headers: [
      { name: 'Subject', value: 'موضوع' }, { name: 'From', value: 'a@b.c' }] } });
    if (url.includes('/messages?q=')) return jsonRes({ messages: [{ id: 'm9' }] });
    throw new Error('unexpected ' + url);
  });
  const preview = await tools.execute('email_send',
    { to: 'x@y.z', subject: 'سلام', body: 'نص' }, 'u1');
  assert.equal(preview.sent, false);
  assert.equal(preview.needs_confirmation, true);
  assert.equal(fetchImpl.calls.length, 0); // nothing sent without confirmation
  const sent = await tools.execute('email_send',
    { to: 'x@y.z', subject: 'سلام', body: 'نص', confirmed: true }, 'u1');
  assert.equal(sent.sent, true); assert.equal(sent.message_id, 'm1');
  const raw = JSON.parse(fetchImpl.calls[0].opts.body).raw;
  assert.match(Buffer.from(raw, 'base64url').toString(), /To: x@y\.z/);
  const draft = await tools.execute('email_draft', { to: 'x@y.z', subject: 's', body: 'b' }, 'u1');
  assert.equal(draft.draft_id, 'd1');
  const found = await tools.execute('email_search', { query: 'سلام' }, 'u1');
  assert.equal(found.results[0].subject, 'موضوع');
  const { tools: noKey } = make();
  await assert.rejects(() => noKey.execute('email_search', { query: 'x' }, 'u1'),
    (e) => e.code === 'KEY_GATED' && e.envKey === 'GMAIL_ACCESS_TOKEN');
});

test('github: read mocks, BYOK token, create-issue confirmation guard', async () => {
  const { tools, fetchImpl } = make({}, async (url) => {
    if (url.includes('/contents/')) return jsonRes({ type: 'file', path: 'README.md', size: 5, sha: 'abc',
      encoding: 'base64', content: Buffer.from('hello').toString('base64') });
    if (url.endsWith('/issues?state=open&per_page=30')) return jsonRes([
      { number: 3, title: 'مشكلة', state: 'open', html_url: 'https://github.com/o/r/issues/3', created_at: '2026-12-17' },
      { number: 4, title: 'PR', pull_request: {} }]);
    if (url.includes('/issues')) return jsonRes({ number: 5, html_url: 'https://github.com/o/r/issues/5' }, 201);
    return jsonRes([{ full_name: 'o/r', private: false, description: 'd', html_url: 'https://github.com/o/r', updated_at: '2026-12-17' }]);
  });
  const repos = await tools.execute('github_repos', { owner: 'o', token: 'byok' }, 'u1');
  assert.equal(repos.repos[0].name, 'o/r');
  assert.equal(fetchImpl.calls[0].opts.headers.authorization, 'Bearer byok');
  const file = await tools.execute('github_file', { owner: 'o', repo: 'r', path: 'README.md', token: 'byok' }, 'u1');
  assert.equal(file.text, 'hello');
  const issues = await tools.execute('github_issues', { owner: 'o', repo: 'r', token: 'byok' }, 'u1');
  assert.equal(issues.issues.length, 1);
  const before = fetchImpl.calls.length;
  const preview = await tools.execute('github_create_issue',
    { owner: 'o', repo: 'r', title: 'جديدة', token: 'byok' }, 'u1');
  assert.equal(preview.created, false);
  assert.equal(fetchImpl.calls.length, before);
  const created = await tools.execute('github_create_issue',
    { owner: 'o', repo: 'r', title: 'جديدة', confirmed: true, token: 'byok' }, 'u1');
  assert.equal(created.number, 5);
  await assert.rejects(() => tools.execute('github_repos', {}, 'u1'),
    (e) => e.code === 'KEY_GATED');
});

test('webhook_send: SSRF blocks private/localhost/metadata, public POST works', async () => {
  const { tools, fetchImpl } = make({}, async () => textRes('ok'));
  for (const url of ['http://127.0.0.1/hook', 'http://localhost/hook', 'http://10.0.0.5/x',
    'http://169.254.169.254/latest/meta-data', 'http://[::1]/x', 'ftp://example.com/x',
    'https://user:pass@example.com/x']) {
    await assert.rejects(() => tools.execute('webhook_send', { url, payload: {} }, 'u1'), /ممنوع/, url);
  }
  assert.equal(fetchImpl.calls.length, 0);
  const r = await tools.execute('webhook_send',
    { url: 'https://example.com/hook', payload: { a: 1 } }, 'u1');
  assert.equal(r.status, 200); assert.equal(r.ok, true);
  assert.equal(fetchImpl.calls[0].opts.body, '{"a":1}');
  // DNS rebinding: public name resolving to private IP is blocked
  const rebinding = new ExtraTools({ env: {}, fetchImpl, storeDir: tmp(),
    lookupImpl: async () => [{ address: '192.168.1.1', family: 4 }] });
  await assert.rejects(() => rebinding.execute('webhook_send',
    { url: 'https://evil.example.com/x', payload: {} }, 'u1'), /SSRF/);
});

test('mcp: tools/list + tools/call JSON-RPC, SSE reply, manifest', async () => {
  const { tools } = make({}, async (url, opts) => {
    const body = JSON.parse(opts.body);
    if (body.method === 'tools/list') return jsonRes({ jsonrpc: '2.0', id: 1, result: { tools: [
      { name: 'echo', description: 'echoes', inputSchema: { type: 'object' } }] } });
    return textRes('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"hi"}]}}\n\n');
  });
  const list = await tools.execute('mcp_tools_list', { url: 'https://mcp.example.com/rpc' }, 'u1');
  assert.equal(list.tools[0].name, 'echo');
  const call = await tools.execute('mcp_call',
    { url: 'https://mcp.example.com/rpc', tool: 'echo', arguments: { x: 1 } }, 'u1');
  assert.equal(call.result.content[0].text, 'hi');
  await assert.rejects(() => tools.execute('mcp_tools_list', { url: 'http://127.0.0.1:9/rpc' }, 'u1'), /ممنوع/);
  const manifest = mcpServerManifest();
  assert.equal(manifest.name, 'taker-router-extra-tools');
  assert.ok(manifest.tools.length >= 30);
  assert.ok(manifest.tools.every((t) => t.name && t.inputSchema));
  assert.equal(manifest.registry.length, EXTRA_TOOLS.length);
});

test('places, image hook, telegram, ocr/tts/stt honest key + success paths', async () => {
  const { tools } = make({ TELEGRAM_BOT_TOKEN: 'bot-token', OCR_API_KEY: 'k', GROQ_API_KEY: 'g' },
    async (url, opts) => {
      if (url.includes('nominatim')) {
        assert.match(opts.headers['user-agent'], /TAKER-Router/);
        return jsonRes([{ display_name: 'سوق أم درمان', type: 'marketplace', lat: '15.64', lon: '32.48', address: {} }]);
      }
      if (url.includes('api.telegram.org')) return jsonRes({ ok: true, result: { message_id: 7 } });
      if (url.includes('ocr.space')) return jsonRes({ ParsedResults: [{ ParsedText: 'نص مقروء' }] });
      if (url.includes('pollinations')) return textRes('audio-bytes', 200, { 'content-type': 'audio/mpeg' });
      if (url.includes('groq.com')) {
        assert.ok(opts.body instanceof FormData);
        return jsonRes({ text: 'تفريغ صوتي', language: 'ar' });
      }
      throw new Error('unexpected ' + url);
    });
  const places = await tools.execute('places_search', { query: 'سوق أم درمان' }, 'u1');
  assert.equal(places.results[0].latitude, 15.64);
  const img = await tools.execute('image_edit_hook', { prompt: 'نيل الخرطوم', seed: 42 }, 'u1');
  assert.match(img.url, /image\.pollinations\.ai\/prompt\//);
  assert.match(img.url, /seed=42/);
  assert.equal(img.upscale.status, 'key-gated');
  const tg = await tools.execute('telegram_notify', { chat_id: '123', text: 'تنبيه' }, 'u1');
  assert.equal(tg.message_id, 7);
  assert.ok(!JSON.stringify(tg).includes('bot-token'));
  const ocr = await tools.execute('ocr_image', { imageUrl: 'https://example.com/a.png' }, 'u1');
  assert.equal(ocr.text, 'نص مقروء');
  const tts = await tools.execute('text_to_speech', { text: 'مرحباً' }, 'u1');
  assert.equal(tts.verified, true);
  const stt = await tools.execute('speech_to_text',
    { audioBase64: Buffer.from('fake-audio').toString('base64') }, 'u1');
  assert.equal(stt.text, 'تفريغ صوتي');

  const { tools: bare } = make({}, async () => textRes('<html>blocked</html>', 403, { 'content-type': 'text/html' }));
  await assert.rejects(() => bare.execute('ocr_image', { imageUrl: 'https://x/y.png' }, 'u1'),
    (e) => e.code === 'KEY_GATED' && /ocr\.space/.test(e.message));
  await assert.rejects(() => bare.execute('speech_to_text', { audioBase64: 'AA==' }, 'u1'),
    (e) => e.code === 'KEY_GATED' && e.envKey === 'GROQ_API_KEY');
  await assert.rejects(() => bare.execute('telegram_notify', { chat_id: '1', text: 'x' }, 'u1'),
    (e) => e.code === 'KEY_GATED');
  await assert.rejects(() => bare.execute('text_to_speech', { text: 'x' }, 'u1'), /ما رجّع صوت حقيقي/);
  await assert.rejects(() => bare.execute('nope', {}, 'u1'), /غير معروفة/);
});

test('definitions cover every registry tool', () => {
  const { tools } = make();
  const defs = new Set(tools.definitions().map((d) => d.function.name));
  for (const t of EXTRA_TOOLS) assert.ok(defs.has(t.id), t.id);
});
