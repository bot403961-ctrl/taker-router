'use strict';
/**
 * TAKER Router — EXTRA agent tools (Pally-like completeness).
 * Self-contained, zero deps, Node >= 22. No secrets in code/logs:
 * every key comes from the `env` object passed to the constructor
 * (or a per-call BYOK token arg where noted).
 *
 * Integration: const { ExtraTools, EXTRA_TOOLS, mcpServerManifest } =
 *   require('./extra-tools');
 *   const extra = new ExtraTools({ env, fetchImpl: fetch, storeDir });
 *   extra.definitions()  -> OpenAI-style function definitions for the agent
 *   extra.execute(name, args, userId) -> result object (throws Arabic errors)
 *   extra.list()         -> registry + ready flag per tool (admin UI)
 */
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const dns = require('node:dns');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const UA = 'TAKER-Router/1.0 (+https://takerhost.eu.cc)';

// ---------------------------------------------------------------- registry
// status: 'live-no-key' | 'key-gated' | 'external'
const T = (id, name_ar, name_en, category, status, envKey, signup, free, description_ar) =>
  ({ id, name_ar, name_en, category, status, envKey, signup, free, description_ar });

const EXTRA_TOOLS = [
  T('weather', 'الطقس', 'Weather', 'weather', 'live-no-key', null, 'https://open-meteo.com', 'مجاني بدون مفتاح', 'طقس أي مدينة (عربي/إنجليزي) من Open-Meteo، الافتراضي الخرطوم'),
  T('prayer_times', 'مواقيت الصلاة', 'Prayer Times', 'prayer', 'live-no-key', null, 'https://aladhan.com/prayer-times-api', 'مجاني بدون مفتاح', 'مواقيت الصلاة بالمدينة والدولة أو الإحداثيات من Aladhan'),
  T('currency', 'تحويل العملات', 'Currency Converter', 'currency', 'live-no-key', null, 'https://www.frankfurter.app', 'مجاني بدون مفتاح', 'أسعار Frankfurter + تحويل الجنيه السوداني بسعر الإعدادات SDG_PER_USD (افتراضي 12500) لأن الجنيه غير مدعوم في المصدر'),
  T('news_search', 'بحث الأخبار', 'News Search', 'news', 'live-no-key', null, 'https://duckduckgo.com', 'مجاني بدون مفتاح', 'بحث أخبار عبر DuckDuckGo Lite أو قراءة خلاصة RSS من رابط تعطيه'),
  T('translate', 'الترجمة', 'Translation', 'translation', 'live-no-key', null, 'https://mymemory.translated.net', 'مجاني بدون مفتاح (حد يومي؛ بريد اختياري MYMEMORY_EMAIL يرفع الحد)', 'ترجمة نص بين اللغات عبر MyMemory'),
  T('csv_analyze', 'تحليل CSV', 'CSV Analyzer', 'documents', 'live-no-key', null, '', 'محلي، بدون مفتاح', 'تحليل جدول CSV: صفوف/أعمدة/مجاميع/متوسطات/أعلى وأدنى قيم'),
  T('document_read', 'قراءة المستندات', 'Document Reader', 'documents', 'live-no-key', null, '', 'محلي، بدون مفتاح', 'استخراج نص من txt/md/csv/json/html وPDF (فك ضغط التيارات محلياً؛ إن تعذّر يرجع خطأ صريح)'),
  T('memory_save', 'حفظ في الذاكرة', 'Memory Save', 'memory', 'live-no-key', null, '', 'محلي، بدون مفتاح', 'حفظ ملاحظة طويلة الأمد لكل مستخدم على حدة'),
  T('memory_recall', 'استرجاع الذاكرة', 'Memory Recall', 'memory', 'live-no-key', null, '', 'محلي، بدون مفتاح', 'بحث في ذاكرة المستخدم المحفوظة'),
  T('memory_list', 'قائمة الذاكرة', 'Memory List', 'memory', 'live-no-key', null, '', 'محلي، بدون مفتاح', 'عرض كل ملاحظات ذاكرة المستخدم'),
  T('memory_delete', 'حذف من الذاكرة', 'Memory Delete', 'memory', 'live-no-key', null, '', 'محلي، بدون مفتاح', 'حذف ملاحظة من ذاكرة المستخدم'),
  T('calendar_add', 'إضافة حدث', 'Calendar Add', 'calendar', 'live-no-key', null, '', 'محلي، بدون مفتاح', 'إضافة حدث/موعد داخل النظام لكل مستخدم'),
  T('calendar_list', 'عرض المواعيد', 'Calendar List', 'calendar', 'live-no-key', null, '', 'محلي، بدون مفتاح', 'عرض أحداث ومواعيد المستخدم'),
  T('calendar_delete', 'حذف حدث', 'Calendar Delete', 'calendar', 'live-no-key', null, '', 'محلي، بدون مفتاح', 'حذف حدث من تقويم المستخدم'),
  T('reminder_create', 'إنشاء تذكير', 'Reminder Create', 'calendar', 'live-no-key', null, '', 'محلي، بدون مفتاح', 'تذكير مرة واحدة أو يومي/أسبوعي، يرجع مواصفة مهمة متكررة {cron,prompt}'),
  T('places_search', 'بحث الأماكن والخرائط', 'Places / Maps Search', 'maps', 'live-no-key', null, 'https://nominatim.org', 'مجاني بدون مفتاح (سياسة Nominatim: طلب/ثانية كحد أقصى)', 'بحث أماكن وعناوين عبر OpenStreetMap Nominatim'),
  T('image_edit_hook', 'توليد/تعديل صورة بالوصف', 'Image Generate/Edit by Prompt', 'image-edit', 'live-no-key', null, 'https://pollinations.ai', 'مجاني بدون مفتاح؛ التكبير Upscale خارجي بمفتاح', 'رابط صورة Pollinations من وصف + بذرة؛ التعديل بالوصف فقط والتكبير يحتاج خدمة خارجية'),
  T('ocr_image', 'قراءة نص من صورة OCR', 'OCR', 'ocr', 'key-gated', 'OCR_API_KEY', 'https://ocr.space/ocrapi/freekey', 'مفتاح مجاني من ocr.space', 'استخراج النص من صورة عبر ocr.space؛ بدون مفتاح يرجع خطأ صريح (أو استخدم نموذج الرؤية في الراوتر)'),
  T('text_to_speech', 'تحويل النص لصوت', 'Text to Speech', 'voice-tts', 'live-no-key', null, 'https://pollinations.ai', 'تجريبي مجاني بدون مفتاح؛ بديل بمفتاح: ElevenLabs', 'نطق النص عبر Pollinations audio مع التحقق من نوع المحتوى؛ إن فشل يرجع خطأ صريح لا صوت وهمي'),
  T('speech_to_text', 'تحويل الصوت لنص', 'Speech to Text', 'voice-stt', 'key-gated', 'GROQ_API_KEY', 'https://console.groq.com/keys', 'مفتاح Groq المجاني (Whisper)', 'تفريغ صوت base64 عبر Groq Whisper المتوافق مع OpenAI'),
  T('video_transcription', 'تفريغ فيديو', 'Video Transcription', 'video-transcription', 'key-gated', 'GROQ_API_KEY', 'https://console.groq.com/keys', 'مفتاح Groq المجاني (Whisper)', 'تفريغ صوت/فيديو مرسل base64 عبر Groq Whisper؛ الفيديو الطويل يحتاج استخراج صوته أولاً في الكمبيوتر السحابي'),
  T('email_search', 'بحث البريد', 'Email Search (Gmail)', 'email', 'key-gated', 'GMAIL_ACCESS_TOKEN', 'https://console.cloud.google.com/apis/credentials', 'توكن OAuth من حساب المستخدم', 'بحث في Gmail عبر Gmail API بتوكن OAuth من الإعدادات'),
  T('email_draft', 'مسودة بريد', 'Email Draft (Gmail)', 'email', 'key-gated', 'GMAIL_ACCESS_TOKEN', 'https://console.cloud.google.com/apis/credentials', 'توكن OAuth من حساب المستخدم', 'إنشاء مسودة في Gmail بدون إرسال'),
  T('email_send', 'إرسال بريد', 'Email Send (Gmail)', 'email', 'key-gated', 'GMAIL_ACCESS_TOKEN', 'https://console.cloud.google.com/apis/credentials', 'توكن OAuth من حساب المستخدم', 'إرسال بريد عبر Gmail — لا يُرسل إلا بتأكيد صريح confirmed=true وإلا يرجع معاينة فقط'),
  T('telegram_notify', 'تنبيه تيليغرام', 'Telegram Notify', 'telegram', 'key-gated', 'TELEGRAM_BOT_TOKEN', 'https://t.me/BotFather', 'بوت مجاني من BotFather', 'إرسال رسالة تيليغرام عبر Bot API لمعرّف محادثة تعطيه (توكن البوت من الإعدادات فقط)'),
  T('github_repos', 'مستودعات GitHub', 'GitHub Repos', 'github', 'key-gated', 'GITHUB_TOKEN', 'https://github.com/settings/tokens', 'توكن مجاني؛ أو توكن المستخدم لكل طلب BYOK', 'قائمة مستودعات GitHub'),
  T('github_file', 'قراءة ملف GitHub', 'GitHub File', 'github', 'key-gated', 'GITHUB_TOKEN', 'https://github.com/settings/tokens', 'توكن مجاني؛ أو BYOK', 'قراءة ملف من مستودع GitHub وفك ترميزه'),
  T('github_issues', 'قضايا GitHub', 'GitHub Issues', 'github', 'key-gated', 'GITHUB_TOKEN', 'https://github.com/settings/tokens', 'توكن مجاني؛ أو BYOK', 'قائمة قضايا مستودع GitHub'),
  T('github_create_issue', 'فتح قضية GitHub', 'GitHub Create Issue', 'github', 'key-gated', 'GITHUB_TOKEN', 'https://github.com/settings/tokens', 'توكن مجاني؛ أو BYOK', 'فتح قضية جديدة — كتابة، تحتاج تأكيد confirmed=true وإلا معاينة فقط'),
  T('webhook_send', 'إرسال Webhook', 'Webhook Send', 'webhooks', 'live-no-key', null, '', 'بدون مفتاح؛ حماية SSRF مدمجة', 'POST JSON لرابط المستخدم مع حظر العناوين الخاصة/المحلية/الميتاداتا'),
  T('mcp_tools_list', 'أدوات خادم MCP', 'MCP Tools List', 'mcp', 'external', null, 'https://modelcontextprotocol.io', 'خادم MCP يوفّره المستخدم', 'جلب قائمة أدوات خادم MCP خارجي (JSON-RPC tools/list) مع حماية SSRF'),
  T('mcp_call', 'استدعاء أداة MCP', 'MCP Tool Call', 'mcp', 'external', null, 'https://modelcontextprotocol.io', 'خادم MCP يوفّره المستخدم', 'استدعاء أداة في خادم MCP خارجي (JSON-RPC tools/call) مع حماية SSRF'),
];

// ---------------------------------------------------------------- helpers
function keyError(envKey, signup, nameAr) {
  const e = new Error(`${nameAr} محتاج مفتاح ${envKey} في الإعدادات. التسجيل المجاني: ${signup}`);
  e.code = 'KEY_GATED'; e.envKey = envKey; e.signup = signup;
  return e;
}
function stripHtml(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
}
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const h = ip.toLowerCase();
  return h === '::1' || h === '::' || h.startsWith('fe8') || h.startsWith('fe9') ||
    h.startsWith('fea') || h.startsWith('feb') || h.startsWith('fc') || h.startsWith('fd') ||
    h.startsWith('::ffff:127.') || h.startsWith('::ffff:10.') || h.startsWith('::ffff:192.168.');
}
/** SSRF guard for user-supplied URLs (webhook / MCP / RSS). */
async function assertPublicUrl(raw, lookupImpl) {
  let u;
  try { u = new URL(raw); } catch { throw new Error('رابط غير صالح'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('ممنوع: مسموح http/https فقط');
  if (u.username || u.password) throw new Error('ممنوع: رابط فيه بيانات دخول');
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') ||
      host === 'metadata.google.internal' || host === 'metadata') {
    throw new Error('ممنوع (SSRF): عنوان داخلي/محلي');
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error('ممنوع (SSRF): عنوان IP خاص/محلي');
    return u;
  }
  const lookup = lookupImpl || ((h, o) => dns.promises.lookup(h, o));
  let records;
  try { records = await lookup(host, { all: true }); }
  catch { throw new Error(`تعذّر حل اسم النطاق: ${host}`); }
  if (!records.length || records.some((r) => isPrivateIp(r.address))) {
    throw new Error('ممنوع (SSRF): النطاق يحل لعنوان خاص');
  }
  return u;
}
function parseCsv(text) {
  const firstLine = String(text).split(/\r?\n/, 1)[0] || '';
  const delim = ['\t', ';', ','].sort((a, b) =>
    firstLine.split(b).length - firstLine.split(a).length)[0];
  const rows = []; let row = [], cur = '', inQ = false;
  const s = String(text).replace(/\r\n/g, '\n');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQ) {
      if (c === '"') { if (s[i + 1] === '"') { cur += '"'; i++; } else inQ = false; }
      else cur += c;
    } else if (c === '"') inQ = true;
    else if (c === delim) { row.push(cur); cur = ''; }
    else if (c === '\n') { row.push(cur); cur = ''; rows.push(row); row = []; }
    else cur += c;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
}
const num = (v) => {
  const n = Number(String(v).replace(/[, ]/g, ''));
  return String(v).trim() !== '' && Number.isFinite(n) ? n : null;
};
function pdfText(buf) {
  const raw = buf.toString('latin1');
  const chunks = [raw];
  const re = /stream\r?\n([\s\S]*?)\r?\nendstream/g; let m;
  while ((m = re.exec(raw))) {
    try { chunks.push(zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1')); }
    catch { /* uncompressed or unsupported filter: raw chunk already kept */ }
  }
  const out = [];
  const decode = (str) => str
    .replace(/\\n/g, '\n').replace(/\\r/g, '').replace(/\\t/g, ' ')
    .replace(/\\([()\\])/g, '$1').replace(/\\(\d{1,3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
  for (const chunk of chunks) {
    if (!chunk.includes('BT') && !chunk.includes('Tj') && !chunk.includes('TJ')) continue;
    const tj = /\((?:\\.|[^()\\])*\)\s*Tj/g; let t;
    while ((t = tj.exec(chunk))) out.push(decode(t[0].slice(1, t[0].lastIndexOf(')'))));
    const tjArr = /\[([\s\S]*?)\]\s*TJ/g;
    while ((t = tjArr.exec(chunk))) {
      const parts = [...t[1].matchAll(/\((?:\\.|[^()\\])*\)/g)]
        .map((p) => decode(p[0].slice(1, -1)));
      if (parts.length) out.push(parts.join(''));
    }
    const hex = /<([0-9A-Fa-f\s]{4,})>\s*Tj/g;
    while ((t = hex.exec(chunk))) {
      const bytes = Buffer.from(t[1].replace(/\s/g, ''), 'hex');
      out.push(bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff
        ? bytes.subarray(2).swap16().toString('utf16le') : bytes.toString('latin1'));
    }
  }
  return out.join('\n').replace(/[ \t]+/g, ' ').trim();
}
const WEATHER_AR = {
  0: 'صافي', 1: 'صافي غالباً', 2: 'غائم جزئياً', 3: 'غائم', 45: 'ضباب', 48: 'ضباب متجمد',
  51: 'رذاذ خفيف', 53: 'رذاذ', 55: 'رذاذ كثيف', 61: 'مطر خفيف', 63: 'مطر', 65: 'مطر غزير',
  71: 'ثلج خفيف', 73: 'ثلج', 75: 'ثلج كثيف', 80: 'زخات خفيفة', 81: 'زخات', 82: 'زخات عنيفة',
  95: 'عاصفة رعدية', 96: 'عاصفة مع برد', 99: 'عاصفة مع برد كثيف',
};

// ---------------------------------------------------------------- class
const SD_CITIES={'الخرطوم':'Khartoum','أم درمان':'Omdurman','ام درمان':'Omdurman','بحري':'Khartoum Bahri','بورتسودان':'Port Sudan','مدني':'Wad Madani','ود مدني':'Wad Madani','الأبيض':'El Obeid','كسلا':'Kassala','عطبرة':'Atbara','نيالا':'Nyala','الفاشر':'El Fasher','القضارف':'Gedaref','كوستي':'Kosti','دنقلا':'Dongola','شندي':'Shendi','حلفا':'Wadi Halfa','الدمازين':'Ed Damazin','سنار':'Sennar','الجنينة':'Geneina','زالنجي':'Zalingei'};
class ExtraTools {
  constructor({ env = process.env, fetchImpl = fetch, storeDir = null, lookupImpl = null } = {}) {
    this.env = env; this.fetch = fetchImpl; this.storeDir = storeDir; this.lookupImpl = lookupImpl;
  }
  list() {
    return EXTRA_TOOLS.map((t) => ({
      ...t,
      ready: t.status === 'live-no-key' ? true
        : t.envKey ? Boolean(this.env[t.envKey]) : t.status === 'external',
    }));
  }
  definitions() {
    const s = { type: 'string' }, n = { type: 'number' }, b = { type: 'boolean' }, o = { type: 'object' };
    const fn = (name, description, properties, required = []) =>
      ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } });
    return [
      fn('weather', 'Weather for a city (Arabic/English), default Khartoum', { city: s, latitude: n, longitude: n }),
      fn('prayer_times', 'Prayer times by city/country or lat/lng', { city: s, country: s, latitude: n, longitude: n, method: n }),
      fn('currency', 'Convert currency amount; SDG supported via configured rate', { amount: n, from: s, to: s }),
      fn('news_search', 'Search news (DuckDuckGo) or read an RSS feed URL', { query: s, feedUrl: s, max: n }),
      fn('translate', 'Translate text (MyMemory, free)', { text: s, from: s, to: s }, ['text', 'to']),
      fn('csv_analyze', 'Analyze CSV text: stats per column', { content: s }, ['content']),
      fn('document_read', 'Extract text from a document content (txt/md/csv/json/html/pdf base64)', { content: s, contentBase64: s, filename: s, format: s }),
      fn('memory_save', 'Save a long-term note for this user', { text: s, tags: { type: 'array', items: s } }, ['text']),
      fn('memory_recall', 'Search this user saved memory', { query: s }, ['query']),
      fn('memory_list', 'List this user saved memory', {}),
      fn('memory_delete', 'Delete a memory note by id', { id: s }, ['id']),
      fn('calendar_add', 'Add a calendar event (ISO time)', { title: s, time: s, note: s }, ['title', 'time']),
      fn('calendar_list', 'List calendar events', {}),
      fn('calendar_delete', 'Delete a calendar event by id', { id: s }, ['id']),
      fn('reminder_create', 'Create a reminder; returns recurring-task spec {cron,prompt}', { text: s, time: s, repeat: s }, ['text', 'time']),
      fn('places_search', 'Search places/addresses (OpenStreetMap)', { query: s, limit: n }, ['query']),
      fn('image_edit_hook', 'Generate/edit image by prompt (Pollinations URL)', { prompt: s, seed: n, width: n, height: n, imageUrl: s }, ['prompt']),
      fn('ocr_image', 'OCR text from image URL/base64 (key-gated ocr.space)', { imageUrl: s, imageBase64: s, language: s }),
      fn('text_to_speech', 'Text to speech audio URL (experimental free)', { text: s, voice: s, lang: s }, ['text']),
      fn('speech_to_text', 'Transcribe base64 audio (Groq Whisper, key-gated)', { audioBase64: s, filename: s, language: s }, ['audioBase64']),
      fn('video_transcription', 'Transcribe base64 audio/video (Groq Whisper, key-gated)', { audioBase64: s, filename: s, language: s }, ['audioBase64']),
      fn('email_search', 'Search Gmail (key-gated OAuth token)', { query: s, max: n }, ['query']),
      fn('email_draft', 'Create Gmail draft (key-gated)', { to: s, subject: s, body: s }, ['to', 'subject', 'body']),
      fn('email_send', 'Send email via Gmail; needs confirmed=true else preview only', { to: s, subject: s, body: s, confirmed: b }, ['to', 'subject', 'body']),
      fn('telegram_notify', 'Send Telegram message via bot (key-gated)', { chat_id: s, text: s }, ['chat_id', 'text']),
      fn('github_repos', 'List GitHub repos (token env or BYOK arg)', { owner: s, token: s }),
      fn('github_file', 'Read a GitHub repo file', { owner: s, repo: s, path: s, token: s }, ['owner', 'repo', 'path']),
      fn('github_issues', 'List GitHub repo issues', { owner: s, repo: s, token: s }, ['owner', 'repo']),
      fn('github_create_issue', 'Create GitHub issue; needs confirmed=true else preview', { owner: s, repo: s, title: s, body: s, confirmed: b, token: s }, ['owner', 'repo', 'title']),
      fn('webhook_send', 'POST JSON to a public webhook URL (SSRF-guarded)', { url: s, payload: o, headers: o }, ['url']),
      fn('mcp_tools_list', 'List tools of an external MCP server URL', { url: s }, ['url']),
      fn('mcp_call', 'Call a tool on an external MCP server', { url: s, tool: s, arguments: o }, ['url', 'tool']),
    ];
  }
  async execute(tool, args = {}, userId = 'default') {
    const m = this[`tool_${tool}`];
    if (!m) throw new Error(`أداة غير معروفة: ${tool}`);
    return m.call(this, args || {}, String(userId || 'default'));
  }
  async getJson(url, opts = {}, what = 'الطلب') {
    const res = await this.fetch(url, {
      ...opts,
      headers: { 'user-agent': UA, accept: 'application/json', ...(opts.headers || {}) },
      signal: AbortSignal.timeout(opts.timeoutMs || 30000),
    });
    if (!res.ok) throw new Error(`${what} فشل: HTTP ${res.status}`);
    return res.json();
  }

  // ---- per-user JSON store (memory + calendar), isolated by userId
  storeFile(userId) {
    if (!this.storeDir) throw new Error('الذاكرة/التقويم محتاجة storeDir في إعدادات ExtraTools');
    const safe = String(userId).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'default';
    return path.join(this.storeDir, `extra-${safe}.json`);
  }
  loadStore(userId) {
    const file = this.storeFile(userId);
    try { const d = JSON.parse(fs.readFileSync(file, 'utf8')); return { memory: d.memory || [], events: d.events || [] }; }
    catch { return { memory: [], events: [] }; }
  }
  saveStore(userId, data) {
    const file = this.storeFile(userId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 1));
    fs.renameSync(tmp, file);
  }

  // ---- live no-key tools
  async tool_weather(args) {
    let { latitude, longitude, city } = args;
    let place = city || 'الخرطوم';
    if (latitude == null || longitude == null) {
      const q = SD_CITIES[city] || city || 'Khartoum';
      const geo = await this.getJson(
        `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=10&language=ar&format=json`,
        {}, 'بحث المدينة');
      const hit = (geo.results || []).find((r) => r.country_code === 'SD') || (geo.results || []).sort((a,b)=>(b.population||0)-(a.population||0))[0];
      if (!hit) throw new Error(`ما لقينا مدينة باسم: ${q}`);
      latitude = hit.latitude; longitude = hit.longitude;
      place = [hit.name, hit.country].filter(Boolean).join('، ');
    }
    const d = await this.getJson(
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
  async tool_prayer_times(args) {
    const method = args.method ?? 3;
    const now = new Date();
    const dd = `${String(now.getDate()).padStart(2, '0')}-${String(now.getMonth() + 1).padStart(2, '0')}-${now.getFullYear()}`;
    const url = (args.latitude != null && args.longitude != null)
      ? `https://api.aladhan.com/v1/timings/${dd}?latitude=${args.latitude}&longitude=${args.longitude}&method=${method}`
      : `https://api.aladhan.com/v1/timingsByCity?city=${encodeURIComponent(args.city || 'Khartoum')}&country=${encodeURIComponent(args.country || 'Sudan')}&method=${method}`;
    const d = await this.getJson(url, {}, 'جلب مواقيت الصلاة');
    const t = d.data?.timings || {};
    const pick = {};
    for (const k of ['Fajr', 'Sunrise', 'Dhuhr', 'Asr', 'Maghrib', 'Isha']) pick[k] = t[k];
    return {
      source: 'Aladhan (مجاني بدون مفتاح)', method,
      place: args.city || `${args.latitude},${args.longitude}`,
      date: d.data?.date?.readable, hijri: d.data?.date?.hijri?.date,
      timezone: d.data?.meta?.timezone, timings: pick,
    };
  }
  async tool_currency(args) {
    const amount = Number(args.amount ?? 1);
    const from = String(args.from || 'USD').toUpperCase();
    const to = String(args.to || 'SDG').toUpperCase();
    if (!Number.isFinite(amount)) throw new Error('المبلغ غير صالح');
    if (from === to) return { amount, from, to, result: amount, rate: 1, source: 'نفس العملة' };
    const sdgPerUsd = Number(this.env.SDG_PER_USD) || 12500;
    const frank = async (f, t) => {
      const d = await this.getJson(
        `https://api.frankfurter.app/latest?from=${f}&to=${t}`, {}, 'جلب سعر العملة');
      const rate = d.rates?.[t];
      if (!rate) throw new Error(`Frankfurter ما بيدعم ${f}->${t}`);
      return { rate, date: d.date };
    };
    let rate, source, date = null;
    if (from === 'SDG' || to === 'SDG') {
      const other = from === 'SDG' ? to : from;
      const usdToOther = other === 'USD' ? { rate: 1 } : await frank('USD', other);
      date = usdToOther.date || null;
      // 1 USD = sdgPerUsd SDG = usdToOther.rate `other`
      rate = to === 'SDG' ? sdgPerUsd / usdToOther.rate : usdToOther.rate / sdgPerUsd;
      source = `الجنيه غير مدعوم في Frankfurter: سعر يدوي من الإعدادات SDG_PER_USD=${sdgPerUsd}` +
        (other !== 'USD' ? ` + سعر USD/${other} من Frankfurter` : '');
    } else {
      const r = await frank(from, to); rate = r.rate; date = r.date;
      source = 'Frankfurter (أسعار البنك المركزي الأوروبي)';
    }
    return { amount, from, to, rate, result: Math.round(amount * rate * 100) / 100, date, source };
  }
  async tool_news_search(args) {
    const max = Math.min(Number(args.max) || 8, 20);
    if (args.feedUrl) {
      const u = await assertPublicUrl(args.feedUrl, this.lookupImpl);
      const res = await this.fetch(u, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error(`جلب خلاصة RSS فشل: HTTP ${res.status}`);
      const xml = await res.text();
      const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, max).map(([, it]) => {
        const grab = (tag) => {
          const mm = it.match(new RegExp(`<${tag}[^>]*>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</${tag}>`));
          return mm ? stripHtml(mm[1]) : '';
        };
        return { title: grab('title'), url: grab('link'), published: grab('pubDate'),
                 snippet: grab('description').slice(0, 300) };
      });
      return { source: 'RSS', feedUrl: args.feedUrl, results: items };
    }
    if (!args.query) throw new Error('اديني query أو feedUrl');
    const res = await this.fetch(
      `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(args.query)}`,
      { headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36', accept: 'text/html', 'accept-language': 'ar,en;q=0.9' },
        signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`بحث الأخبار فشل: HTTP ${res.status}`);
    const html = await res.text();
    const results = [];
    const re = /<a[^>]+href="([^"]+)"[^>]*class='result-link'[^>]*>([^<]+)<\/a>/g;
    let m;
    while ((m = re.exec(html)) && results.length < max) {
      let url = m[1].replace(/&amp;/g, '&');
      const uddg = url.match(/uddg=([^&]+)/);
      if (uddg) url = decodeURIComponent(uddg[1]);
      else if (url.startsWith('//')) url = 'https:' + url;
      const after = html.slice(re.lastIndex, re.lastIndex + 1200);
      const snip = after.match(/class='result-snippet'[^>]*>([\s\S]*?)<\/td>/);
      results.push({ title: stripHtml(m[2]), url,
                     snippet: stripHtml(snip ? snip[1] : '').slice(0, 300) });
    }
    return { source: 'DuckDuckGo Lite (مجاني بدون مفتاح)', query: args.query, results };
  }
  async tool_translate(args) {
    if (!args.text || !args.to) throw new Error('محتاج text و to');
    const from = args.from || 'autodetect';
    let url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(String(args.text).slice(0, 500))}` +
      `&langpair=${encodeURIComponent(from)}|${encodeURIComponent(args.to)}`;
    if (this.env.MYMEMORY_EMAIL) url += `&de=${encodeURIComponent(this.env.MYMEMORY_EMAIL)}`;
    const d = await this.getJson(url, {}, 'الترجمة');
    const text = d.responseData?.translatedText;
    if (!text || Number(d.responseStatus) >= 400) {
      throw new Error(`MyMemory رفض الترجمة: ${d.responseDetails || d.responseStatus || 'بدون تفاصيل'} (قد يكون الحد اليومي المجاني خلص)`);
    }
    return { source: 'MyMemory (مجاني بدون مفتاح)', from, to: args.to,
             original: args.text, translated: text, match: d.responseData.match ?? null };
  }
  async tool_csv_analyze(args) {
    if (!args.content) throw new Error('محتاج content فيه نص CSV');
    const rows = parseCsv(args.content);
    if (!rows.length) throw new Error('CSV فاضي');
    const headerIsText = rows[0].some((c) => num(c) === null && String(c).trim() !== '');
    const headers = headerIsText ? rows[0].map((h, i) => String(h).trim() || `col_${i + 1}`)
      : rows[0].map((_, i) => `col_${i + 1}`);
    const data = headerIsText ? rows.slice(1) : rows;
    const columns = headers.map((name, i) => {
      const cells = data.map((r) => (r[i] ?? '').trim());
      const nums = cells.map(num).filter((v) => v !== null);
      const col = { name, filled: cells.filter(Boolean).length, empty: cells.filter((c) => !c).length };
      if (nums.length && nums.length >= cells.filter(Boolean).length / 2) {
        const sum = nums.reduce((a, b) => a + b, 0);
        Object.assign(col, { type: 'number', count: nums.length, sum,
          average: Math.round((sum / nums.length) * 1000) / 1000,
          min: Math.min(...nums), max: Math.max(...nums) });
      } else {
        const freq = {};
        for (const c of cells) if (c) freq[c] = (freq[c] || 0) + 1;
        col.type = 'text';
        col.top_values = Object.entries(freq).sort((a, b) => b[1] - a[1]).slice(0, 5)
          .map(([value, count]) => ({ value, count }));
      }
      return col;
    });
    return { rows: data.length, columns_count: headers.length, headers, columns,
             preview: data.slice(0, 5) };
  }
  async tool_document_read(args) {
    const fmt = String(args.format || (args.filename || '').split('.').pop() || 'txt').toLowerCase();
    if (fmt === 'pdf') {
      const buf = args.contentBase64 ? Buffer.from(args.contentBase64, 'base64')
        : args.content ? Buffer.from(String(args.content), 'latin1') : null;
      if (!buf) throw new Error('PDF محتاج contentBase64');
      const text = pdfText(buf);
      if (!text) {
        return { format: 'pdf', extracted: false,
          error_ar: 'ما قدرنا نستخرج نص من الـPDF ده (قد يكون صور ممسوحة أو ترميز خطوط خاص) — جرّب OCR أو نموذج رؤية، ما حنخترع نص' };
      }
      return { format: 'pdf', extracted: true, chars: text.length, text: text.slice(0, 20000) };
    }
    const content = args.contentBase64
      ? Buffer.from(args.contentBase64, 'base64').toString('utf8') : String(args.content || '');
    if (!content) throw new Error('محتاج content أو contentBase64');
    let text;
    if (fmt === 'html' || fmt === 'htm') text = stripHtml(content);
    else if (fmt === 'json') {
      try { text = JSON.stringify(JSON.parse(content), null, 1); }
      catch { throw new Error('JSON غير صالح'); }
    } else if (fmt === 'csv') {
      const a = await this.tool_csv_analyze({ content });
      text = content.slice(0, 20000);
      return { format: fmt, extracted: true, chars: text.length, text, analysis: a };
    } else text = content;
    return { format: fmt, extracted: true, chars: text.length, text: text.slice(0, 20000) };
  }
  async tool_places_search(args) {
    if (!args.query) throw new Error('محتاج query');
    const limit = Math.min(Number(args.limit) || 5, 10);
    const d = await this.getJson(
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
  async tool_image_edit_hook(args) {
    if (!args.prompt) throw new Error('محتاج prompt وصف الصورة');
    const seed = args.seed ?? Math.floor(Math.random() * 1e9);
    const w = Math.min(Number(args.width) || 1024, 2048);
    const h = Math.min(Number(args.height) || 1024, 2048);
    const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(args.prompt)}` +
      `?width=${w}&height=${h}&seed=${seed}&model=flux&nologo=true`;
    return {
      source: 'Pollinations (مجاني بدون مفتاح)', url, seed, width: w, height: h,
      note_ar: args.imageUrl
        ? 'التعديل هنا بالوصف فقط (توليد صورة جديدة من الوصف)؛ تعديل صورة موجودة بكسل-ببكسل والتكبير Upscale خدمات خارجية بمفتاح، ما بنوعد بيها هنا'
        : 'صورة مولّدة من الوصف؛ التكبير Upscale خدمة خارجية بمفتاح',
      upscale: { status: 'key-gated', note_ar: 'تكبير الصور يحتاج خدمة خارجية بمفتاح (مثل Replicate/Clipdrop)' },
    };
  }

  // ---- memory + calendar (per-user, persisted JSON)
  async tool_memory_save(args, userId) {
    const text = String(args.text || '').trim();
    if (!text) throw new Error('محتاج text');
    const data = this.loadStore(userId);
    if (data.memory.length >= 500) throw new Error('ذاكرة المستخدم وصلت الحد (500 ملاحظة) — احذف قديم أول');
    const entry = { id: crypto.randomBytes(6).toString('hex'), text: text.slice(0, 4000),
      tags: Array.isArray(args.tags) ? args.tags.slice(0, 10) : [], at: new Date().toISOString() };
    data.memory.push(entry); this.saveStore(userId, data);
    return { saved: true, entry, total: data.memory.length };
  }
  async tool_memory_recall(args, userId) {
    const q = String(args.query || '').toLowerCase();
    const { memory } = this.loadStore(userId);
    const hits = q ? memory.filter((e) => e.text.toLowerCase().includes(q) ||
      (e.tags || []).some((t) => String(t).toLowerCase().includes(q))) : memory;
    return { query: args.query, count: hits.length, results: hits.slice(-20) };
  }
  async tool_memory_list(args, userId) {
    const { memory } = this.loadStore(userId);
    return { count: memory.length, results: memory.slice(-50) };
  }
  async tool_memory_delete(args, userId) {
    const data = this.loadStore(userId);
    const before = data.memory.length;
    data.memory = data.memory.filter((e) => e.id !== args.id);
    if (data.memory.length === before) throw new Error(`ما في ملاحظة بالمعرّف ${args.id}`);
    this.saveStore(userId, data);
    return { deleted: true, id: args.id, total: data.memory.length };
  }
  async tool_calendar_add(args, userId) {
    if (!args.title || !args.time) throw new Error('محتاج title و time (ISO)');
    const when = new Date(args.time);
    if (Number.isNaN(when.getTime())) throw new Error('الوقت غير صالح — استخدم ISO مثل 2026-12-20T09:00:00+02:00');
    const data = this.loadStore(userId);
    if (data.events.length >= 1000) throw new Error('تقويم المستخدم وصل الحد (1000 حدث)');
    const event = { id: crypto.randomBytes(6).toString('hex'), title: String(args.title).slice(0, 300),
      time: when.toISOString(), note: String(args.note || '').slice(0, 1000), at: new Date().toISOString() };
    data.events.push(event);
    data.events.sort((a, b) => a.time.localeCompare(b.time));
    this.saveStore(userId, data);
    return { added: true, event, total: data.events.length };
  }
  async tool_calendar_list(args, userId) {
    const { events } = this.loadStore(userId);
    const from = args.from ? new Date(args.from).toISOString() : null;
    const list = from ? events.filter((e) => e.time >= from) : events;
    return { count: list.length, events: list.slice(0, 100) };
  }
  async tool_calendar_delete(args, userId) {
    const data = this.loadStore(userId);
    const before = data.events.length;
    data.events = data.events.filter((e) => e.id !== args.id);
    if (data.events.length === before) throw new Error(`ما في حدث بالمعرّف ${args.id}`);
    this.saveStore(userId, data);
    return { deleted: true, id: args.id, total: data.events.length };
  }
  async tool_reminder_create(args, userId) {
    const text = String(args.text || args.title || '').trim();
    if (!text || !args.time) throw new Error('محتاج text و time (ISO)');
    const when = new Date(args.time);
    if (Number.isNaN(when.getTime())) throw new Error('الوقت غير صالح — استخدم ISO');
    const repeat = ['once', 'daily', 'weekly'].includes(args.repeat) ? args.repeat : 'once';
    // Cron fields are taken in Africa/Khartoum local time (UTC+2, no DST).
    const local = new Date(when.getTime() + 2 * 3600 * 1000);
    const cron = repeat === 'daily'
      ? `${local.getUTCMinutes()} ${local.getUTCHours()} * * *`
      : repeat === 'weekly'
        ? `${local.getUTCMinutes()} ${local.getUTCHours()} * * ${local.getUTCDay()}`
        : `${local.getUTCMinutes()} ${local.getUTCHours()} ${local.getUTCDate()} ${local.getUTCMonth() + 1} *`;
    const prompt = `ذكّر المستخدم: ${text}`;
    const added = await this.tool_calendar_add(
      { title: `تذكير: ${text}`, time: when.toISOString(), note: `repeat=${repeat}` }, userId);
    return {
      created: true, event: added.event, repeat,
      task_spec: { cron, prompt, once: repeat === 'once', run_at: when.toISOString(),
        timezone: 'Africa/Khartoum' },
      note_ar: 'مرّر task_spec لنظام المهام المتكررة (recurring) عشان التذكير يتنفذ فعلاً؛ الحدث اتحفظ في التقويم',
    };
  }

  // ---- OCR / voice
  async tool_ocr_image(args) {
    const key = this.env.OCR_API_KEY;
    if (!key) {
      const e = keyError('OCR_API_KEY', 'https://ocr.space/ocrapi/freekey', 'OCR');
      e.message += ' — أو استخدم نموذج رؤية من الراوتر لقراءة الصورة';
      throw e;
    }
    if (!args.imageUrl && !args.imageBase64) throw new Error('محتاج imageUrl أو imageBase64');
    const body = new URLSearchParams({
      apikey: key, OCREngine: '2', isOverlayRequired: 'false',
      language: args.language || 'ara',
      ...(args.imageUrl ? { url: args.imageUrl }
        : { base64Image: `data:image/png;base64,${args.imageBase64}` }),
    });
    const d = await this.getJson('https://api.ocr.space/parse/image', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(), timeoutMs: 60000,
    }, 'OCR');
    const parsed = d.ParsedResults?.[0];
    if (!parsed || d.IsErroredOnProcessing) {
      throw new Error(`OCR فشل: ${[].concat(d.ErrorMessage || 'بدون تفاصيل').join('; ')}`);
    }
    return { source: 'ocr.space', text: (parsed.ParsedText || '').trim() };
  }
  async tool_text_to_speech(args) {
    if (!args.text) throw new Error('محتاج text');
    const voice = args.voice || 'alloy';
    const url = `https://text.pollinations.ai/${encodeURIComponent(String(args.text).slice(0, 500))}` +
      `?model=openai-audio&voice=${encodeURIComponent(voice)}`;
    let res;
    try {
      res = await this.fetch(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(60000) });
    } catch (err) {
      throw new Error(`تحويل النص لصوت فشل (Pollinations تجريبي): ${err.message}. بديل بمفتاح مجاني: ElevenLabs https://elevenlabs.io`);
    }
    const type = (res.headers?.get?.('content-type') || '').toLowerCase();
    if (!res.ok || !type.startsWith('audio')) {
      throw new Error(`تحويل النص لصوت ما رجّع صوت حقيقي (HTTP ${res.status}, ${type || 'بدون نوع'}) — ما حنرجع رابط وهمي. بديل بمفتاح مجاني: ElevenLabs https://elevenlabs.io`);
    }
    return { source: 'Pollinations audio (تجريبي مجاني بدون مفتاح)', audio_url: url,
             content_type: type, voice, verified: true };
  }
  async transcribe(args, kind) {
    const key = this.env.GROQ_API_KEY;
    if (!key) throw keyError('GROQ_API_KEY', 'https://console.groq.com/keys', kind);
    if (!args.audioBase64) throw new Error('محتاج audioBase64');
    const buf = Buffer.from(args.audioBase64, 'base64');
    if (!buf.length) throw new Error('الملف الصوتي فاضي');
    if (buf.length > 25 * 1024 * 1024) throw new Error('الملف أكبر من حد Groq المجاني (25MB) — قسّمه أو استخرج الصوت أول');
    const form = new FormData();
    form.append('file', new Blob([buf]), args.filename || 'audio.ogg');
    form.append('model', args.model || 'whisper-large-v3-turbo');
    if (args.language) form.append('language', args.language);
    form.append('response_format', 'json');
    const d = await this.getJson('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST', headers: { authorization: `Bearer ${key}` }, body: form, timeoutMs: 120000,
    }, kind);
    return { source: 'Groq Whisper', text: d.text || '', language: d.language || args.language || null };
  }
  async tool_speech_to_text(args) { return this.transcribe(args, 'تحويل الصوت لنص'); }
  async tool_video_transcription(args) {
    const r = await this.transcribe(args, 'تفريغ الفيديو');
    return { ...r, note_ar: 'اتفرّغ المسار الصوتي المرسل؛ فيديو طويل/كبير يحتاج استخراج صوته في الكمبيوتر السحابي أول' };
  }

  // ---- email (Gmail API, OAuth token from env)
  gmailToken() {
    const token = this.env.GMAIL_ACCESS_TOKEN;
    if (!token) throw keyError('GMAIL_ACCESS_TOKEN', 'https://console.cloud.google.com/apis/credentials', 'البريد');
    return token;
  }
  gmailRaw({ to, subject, body }) {
    const msg = [`To: ${to}`, `Subject: =?UTF-8?B?${Buffer.from(subject).toString('base64')}?=`,
      'Content-Type: text/plain; charset="UTF-8"', '', body].join('\r\n');
    return Buffer.from(msg).toString('base64url');
  }
  async tool_email_search(args) {
    const token = this.gmailToken();
    if (!args.query) throw new Error('محتاج query بحث');
    const max = Math.min(Number(args.max) || 5, 10);
    const base = 'https://gmail.googleapis.com/gmail/v1/users/me';
    const headers = { authorization: `Bearer ${token}` };
    const list = await this.getJson(
      `${base}/messages?q=${encodeURIComponent(args.query)}&maxResults=${max}`, { headers }, 'بحث Gmail');
    const results = [];
    for (const m of list.messages || []) {
      const d = await this.getJson(
        `${base}/messages/${m.id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`,
        { headers }, 'قراءة رسالة Gmail');
      const h = {};
      for (const x of d.payload?.headers || []) h[x.name.toLowerCase()] = x.value;
      results.push({ id: m.id, subject: h.subject || '', from: h.from || '', date: h.date || '',
                     snippet: d.snippet || '' });
    }
    return { source: 'Gmail API', query: args.query, count: results.length, results };
  }
  async tool_email_draft(args) {
    const token = this.gmailToken();
    if (!args.to || !args.subject || !args.body) throw new Error('محتاج to و subject و body');
    const d = await this.getJson('https://gmail.googleapis.com/gmail/v1/users/me/drafts', {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ message: { raw: this.gmailRaw(args) } }),
    }, 'إنشاء مسودة Gmail');
    return { drafted: true, draft_id: d.id, to: args.to, subject: args.subject };
  }
  async tool_email_send(args) {
    if (!args.to || !args.subject || !args.body) throw new Error('محتاج to و subject و body');
    if (args.confirmed !== true) {
      return { sent: false, needs_confirmation: true,
        preview: { to: args.to, subject: args.subject, body: args.body },
        note_ar: 'ما اتبعت شيء — دي معاينة فقط. للإرسال الفعلي أكّد confirmed=true' };
    }
    const token = this.gmailToken();
    const d = await this.getJson('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ raw: this.gmailRaw(args) }),
    }, 'إرسال Gmail');
    return { sent: true, message_id: d.id, to: args.to, subject: args.subject };
  }

  // ---- telegram notify (token from env only, never echoed)
  async tool_telegram_notify(args) {
    const token = this.env.TELEGRAM_BOT_TOKEN;
    if (!token) throw keyError('TELEGRAM_BOT_TOKEN', 'https://t.me/BotFather', 'تنبيه تيليغرام');
    if (!args.chat_id || !args.text) throw new Error('محتاج chat_id و text');
    const d = await this.getJson(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: args.chat_id, text: String(args.text).slice(0, 4096) }),
    }, 'إرسال تيليغرام');
    if (!d.ok) throw new Error(`تيليغرام رفض: ${d.description || 'بدون تفاصيل'}`);
    return { sent: true, message_id: d.result?.message_id, chat_id: String(args.chat_id) };
  }

  // ---- github (env token or per-call BYOK)
  githubHeaders(args) {
    const token = args.token || this.env.GITHUB_TOKEN;
    if (!token) throw keyError('GITHUB_TOKEN', 'https://github.com/settings/tokens', 'GitHub');
    return { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json',
             'x-github-api-version': '2022-11-28' };
  }
  async tool_github_repos(args) {
    const headers = this.githubHeaders(args);
    const url = args.owner
      ? `https://api.github.com/users/${encodeURIComponent(args.owner)}/repos?per_page=30&sort=updated`
      : 'https://api.github.com/user/repos?per_page=30&sort=updated';
    const d = await this.getJson(url, { headers }, 'جلب مستودعات GitHub');
    return { count: d.length, repos: d.map((r) => ({ name: r.full_name, private: r.private,
      description: r.description, url: r.html_url, updated_at: r.updated_at })) };
  }
  async tool_github_file(args) {
    const headers = this.githubHeaders(args);
    if (!args.owner || !args.repo || !args.path) throw new Error('محتاج owner و repo و path');
    const d = await this.getJson(
      `https://api.github.com/repos/${encodeURIComponent(args.owner)}/${encodeURIComponent(args.repo)}` +
      `/contents/${args.path.split('/').map(encodeURIComponent).join('/')}`,
      { headers }, 'قراءة ملف GitHub');
    if (Array.isArray(d)) return { type: 'dir', entries: d.map((e) => ({ name: e.name, type: e.type, path: e.path })) };
    const text = d.encoding === 'base64'
      ? Buffer.from(String(d.content || '').replace(/\n/g, ''), 'base64').toString('utf8') : '';
    return { type: 'file', path: d.path, size: d.size, sha: d.sha, text: text.slice(0, 20000) };
  }
  async tool_github_issues(args) {
    const headers = this.githubHeaders(args);
    if (!args.owner || !args.repo) throw new Error('محتاج owner و repo');
    const d = await this.getJson(
      `https://api.github.com/repos/${encodeURIComponent(args.owner)}/${encodeURIComponent(args.repo)}/issues?state=open&per_page=30`,
      { headers }, 'جلب قضايا GitHub');
    return { count: d.length, issues: d.filter((i) => !i.pull_request).map((i) => ({
      number: i.number, title: i.title, state: i.state, url: i.html_url, created_at: i.created_at })) };
  }
  async tool_github_create_issue(args) {
    if (!args.owner || !args.repo || !args.title) throw new Error('محتاج owner و repo و title');
    if (args.confirmed !== true) {
      return { created: false, needs_confirmation: true,
        preview: { repo: `${args.owner}/${args.repo}`, title: args.title, body: args.body || '' },
        note_ar: 'ما اتفتحت قضية — معاينة فقط. للتأكيد confirmed=true' };
    }
    const headers = this.githubHeaders(args);
    const d = await this.getJson(
      `https://api.github.com/repos/${encodeURIComponent(args.owner)}/${encodeURIComponent(args.repo)}/issues`,
      { method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ title: args.title, body: args.body || '' }) },
      'فتح قضية GitHub');
    return { created: true, number: d.number, url: d.html_url };
  }

  // ---- webhook + MCP (SSRF-guarded)
  async tool_webhook_send(args) {
    if (!args.url) throw new Error('محتاج url');
    const u = await assertPublicUrl(args.url, this.lookupImpl);
    const headers = { 'content-type': 'application/json' };
    for (const [k, v] of Object.entries(args.headers || {})) {
      if (!/^(host|content-length|connection)$/i.test(k)) headers[k.toLowerCase()] = String(v);
    }
    const res = await this.fetch(u, {
      method: 'POST', headers, body: JSON.stringify(args.payload ?? {}),
      redirect: 'manual', signal: AbortSignal.timeout(30000),
    });
    const text = (await res.text()).slice(0, 1000);
    return { sent: true, url: u.toString(), status: res.status, ok: res.ok,
             response_snippet: text,
             ...(u.protocol === 'http:' ? { warning_ar: 'الرابط http غير مشفّر — الأفضل https' } : {}) };
  }
  async mcpRpc(url, method, params) {
    const u = await assertPublicUrl(url, this.lookupImpl);
    const res = await this.fetch(u, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: params || {} }),
      redirect: 'manual', signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) throw new Error(`خادم MCP رد HTTP ${res.status}`);
    const text = await res.text();
    let payload;
    try { payload = JSON.parse(text); }
    catch {
      const line = text.split(/\r?\n/).find((l) => l.startsWith('data:'));
      if (!line) throw new Error('رد MCP غير مفهوم (لا JSON ولا SSE)');
      payload = JSON.parse(line.slice(5).trim());
    }
    if (payload.error) throw new Error(`MCP خطأ: ${payload.error.message || JSON.stringify(payload.error)}`);
    return payload.result;
  }
  async tool_mcp_tools_list(args) {
    if (!args.url) throw new Error('محتاج url خادم MCP');
    const result = await this.mcpRpc(args.url, 'tools/list', {});
    const tools = (result?.tools || []).map((t) => ({
      name: t.name, description: t.description || '', inputSchema: t.inputSchema || null }));
    return { server: args.url, count: tools.length, tools };
  }
  async tool_mcp_call(args) {
    if (!args.url || !args.tool) throw new Error('محتاج url و tool');
    const result = await this.mcpRpc(args.url, 'tools/call',
      { name: args.tool, arguments: args.arguments || {} });
    return { server: args.url, tool: args.tool, result };
  }
}

/** Manifest describing this router's extra tools for external MCP plug-in. */
function mcpServerManifest() {
  const extra = new ExtraTools({ env: {} });
  return {
    name: 'taker-router-extra-tools', version: '1.0.0',
    protocol: 'mcp-style-jsonrpc', transport: 'http',
    description_ar: 'أدوات TAKER Router الإضافية بصيغة MCP: tools/list و tools/call عبر JSON-RPC 2.0',
    methods: ['tools/list', 'tools/call'],
    tools: extra.definitions().map((d) => ({
      name: d.function.name, description: d.function.description,
      inputSchema: d.function.parameters,
    })),
    registry: EXTRA_TOOLS,
  };
}

module.exports = { EXTRA_TOOLS, ExtraTools, mcpServerManifest, assertPublicUrl, parseCsv };
