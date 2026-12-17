'use strict';
// وكيل TAKER — public WhatsApp presence (separate number/session).
// Anyone who messages the agent number gets an on-demand reply.
// NEVER initiates conversations, no bulk, groups/status/newsletters ignored.
// Separate auth dir/process from the owner's Business bridge — untouched.
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PRIV = process.env.WA_PUBLIC_PRIVATE_DIR || path.join(ROOT, 'data', 'wa-public-private');
const AUTH_DIR = path.join(PRIV, 'auth');
const STATE_FILE = path.join(PRIV, 'state.json');
const STATUS_FILE = path.join(PRIV, 'status.json');
const PAIRING_FILE = path.join(PRIV, 'pairing-code.json');
const QR_FILE = path.join(PRIV, 'pairing-qr.png');
const SITE = 'https://agent.takerhost.eu.cc';
const GUEST_DAILY = 5;
const PLAN_LIMITS = { free: 1000, starter: 3000, 'starter-plus': 6000, pro: 12000 }; // weekly, Pally-style
const MIN_GAP_MS = 3000;

function loadEnv() {
  for (const f of [path.join(ROOT, '.env'), path.join(PRIV, 'agent-number.env')]) {
    if (!fs.existsSync(f)) continue;
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
}
fs.mkdirSync(AUTH_DIR, { recursive: true, mode: 0o700 });
loadEnv();

const mask = (num = '') => { const d = String(num).replace(/\D/g, ''); return d.length > 4 ? d.slice(0, 3) + '***' + d.slice(-2) : '***'; };
const khartoumDay = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Khartoum' });
function readJson(f, fb) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fb; } }
function writeJson(f, v) { fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 }); fs.writeFileSync(f, JSON.stringify(v, null, 2), { mode: 0o600 }); }
function loadState() { const s = readJson(STATE_FILE, null); return s && Array.isArray(s.processed) ? s : { processed: [], usage: {}, lastReplyAt: {} }; }
function saveState(s) { s.processed = s.processed.slice(-1000); writeJson(STATE_FILE, s); }
function writeStatus(s) { writeJson(STATUS_FILE, { ...s, updatedAt: new Date().toISOString() }); }

// Pure routing decision, unit-tested.
function classify(jid, { fromMe = false, text = '' } = {}) {
  if (!jid || fromMe) return { action: 'ignore', reason: 'fromMe-or-empty' };
  if (jid === 'status@broadcast' || jid.endsWith('@newsletter')) return { action: 'ignore', reason: 'broadcast' };
  if (jid.endsWith('@g.us')) return { action: 'ignore', reason: 'group' };
  if (!jid.endsWith('@s.whatsapp.net') && !jid.endsWith('@lid')) return { action: 'ignore', reason: 'unknown-jid' };
  const t = String(text || '').trim();
  if (!t) return { action: 'ignore', reason: 'no-text' };
  if (t.startsWith('🤖')) return { action: 'ignore', reason: 'own-reply' };
  return { action: 'reply', prompt: t.slice(0, 2000) };
}
function quotaFor(account) { return account?.registered ? (PLAN_LIMITS[account.plan] ?? 1000) : GUEST_DAILY; }
function khartoumWeekKey() {
  const d = new Date(Date.now() + 2 * 60 * 60 * 1000);
  const dow = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - dow);
  return 'week:' + d.toISOString().slice(0, 10);
}
function checkQuota(state, digits, account, day = null) {
  const key = day || (account?.registered ? khartoumWeekKey() : khartoumDay());
  const used = state.usage[digits]?.day === key ? state.usage[digits].count : 0;
  const limit = quotaFor(account);
  // Registered: never hard-stop (Pally-style); warn near cap. Guest: 5/day.
  const ok = account?.registered ? true : used < limit;
  return { ok, used, limit, remaining: Math.max(0, limit - used), key,
    warn: !!account?.registered && used >= limit * 0.8 && used < limit,
    atCap: !!account?.registered && used >= limit };
}
function charge(state, digits, day = khartoumDay()) {
  const cur = state.usage[digits]?.day === day ? state.usage[digits].count : 0;
  state.usage[digits] = { day, count: cur + 1 };
  return state.usage[digits].count;
}
function usageNotice(quota) {
  if (!quota) return '';
  if (quota.atCap) return '\n\n—\n⚠️ وصلت حد الاستخدام الأسبوعي، لكن المحادثة شغالة بنموذج أخف لحدي ما يتجدد الحد بداية الأسبوع.';
  if (quota.warn) return `\n\n—\n⚠️ قربت من حد الاستخدام الأسبوعي (باقي ${quota.remaining}). الحد بيتجدد بداية الأسبوع، والمحادثة ما بتقيف.`;
  return '';
}
function guestFooter(remaining) {
  return `\n\n—\n🤖 TAKER AGT · باقي ليك ${remaining} رسالة تجريبية اليوم. التسجيل بالدعوة فقط — اطلب دعوتك: https://t.me/TAKERHOSTSupportbot?start=request_invite`;
}
const QUOTA_MSG = `خلصت رسايلك التجريبية لليوم 🙏\nسجل برقم تلفونك في وكيل TAKER عشان تكمل بحدود أكبر وتربط أدواتك ومهامك:\n${SITE}`;

// Registered-account lookup: optional internal endpoint (site D1 users by
// phone). Absent/failing lookup = guest limits, never a fake "registered".
async function lookupAccount(digits) {
  const url = process.env.WA_REGISTERED_LOOKUP_URL;
  const local = readJson(path.join(PRIV, 'registered.json'), {});
  if (local[digits]) return { registered: true, plan: local[digits].plan || 'free', userId: local[digits].userId || `wa-${digits}` };
  if (!url) return { registered: false };
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'taker-wa-bridge/1.0', 'x-agent-internal': process.env.WA_LOOKUP_SECRET || '' },
      body: JSON.stringify({ phone: '+' + digits }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return { registered: false };
    const d = await res.json().catch(() => ({}));
    return d.registered ? { registered: true, plan: d.plan || 'free', userId: d.userId || `wa-${digits}` } : { registered: false };
  } catch { return { registered: false }; }
}

async function askAgent(prompt, userId) {
  const port = process.env.PORT || 8787;
  const res = await fetch(`http://127.0.0.1:${port}/v1/agent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.ROUTER_API_KEY || ''}` },
    body: JSON.stringify({ prompt, user: userId }),
    signal: AbortSignal.timeout(180000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `agent HTTP ${res.status}`);
  return String(data.reply || data.result || '').slice(0, 3500);
}

function messageText(m) {
  const msg = m?.message || {};
  const inner = msg.ephemeralMessage?.message || msg.viewOnceMessage?.message || msg;
  return inner.conversation || inner.extendedTextMessage?.text
    || inner.imageMessage?.caption || inner.videoMessage?.caption
    || inner.documentMessage?.caption || null;
}

async function handleMessage(sock, m, state, deps = {}) {
  const jid = m.key?.remoteJid;
  const text = messageText(m);
  const decision = classify(jid, { fromMe: !!m.key?.fromMe, text });
  if (decision.action !== 'reply') return decision;
  const id = m.key.id;
  if (id && state.processed.includes(id)) return { action: 'ignore', reason: 'duplicate' };
  if (id) { state.processed.push(id); saveState(state); }
  const digits = String(jid).split('@')[0].split(':')[0].replace(/\D/g, '');
  const now = Date.now();
  if (now - (state.lastReplyAt[digits] || 0) < MIN_GAP_MS) return { action: 'ignore', reason: 'rate-gap' };
  const account = await (deps.lookup || lookupAccount)(digits);
  const quota = checkQuota(state, digits, account);
  const send = deps.send || ((t) => sock.sendMessage(jid, { text: t }));
  if (!quota.ok) {
    state.lastReplyAt[digits] = now; saveState(state);
    await send(QUOTA_MSG);
    return { action: 'quota-reply', digits: mask(digits) };
  }
  charge(state, digits, quota.key);
  state.lastReplyAt[digits] = now;
  saveState(state);
  try { await sock.sendPresenceUpdate?.('composing', jid); } catch {}
  try {
    const reply = await (deps.ask || askAgent)(decision.prompt, account.userId || `wa-${digits}`);
    const remaining = quota.remaining - 1;
    await send(account.registered ? reply + usageNotice(quota) : reply + guestFooter(remaining));
    return { action: 'replied', digits: mask(digits), registered: !!account.registered };
  } catch (e) {
    await send('حصلت مشكلة مؤقتة، حاول تاني بعد شوية 🙏').catch(() => {});
    return { action: 'error-reply', digits: mask(digits), error: e.message };
  } finally {
    try { await sock.sendPresenceUpdate?.('paused', jid); } catch {}
  }
}

async function setProfile(sock) {
  const results = {};
  try { await sock.updateProfileName('TAKER AGT'); results.name = true; } catch (e) { results.name = e.message; }
  try { await sock.updateProfileStatus(`TAKER AGT · وكيلك الذكي — اربطه بأي حاجة · ${SITE}`); results.status = true; } catch (e) { results.status = e.message; }
  try {
    const logo = path.join(ROOT, 'assets', 'logo.png');
    if (fs.existsSync(logo) && sock.user?.id) {
      await sock.updateProfilePicture(sock.user.id, fs.readFileSync(logo));
      results.picture = true;
    }
  } catch (e) { results.picture = e.message; }
  return results;
}

async function start() {
  const baileysPath = process.env.BAILEYS_MODULE
    || path.join(process.env.HOME || '/home/hatch', 'workspace/goals/wa-whatsapp-management-setup/files/wa-bridge/node_modules/@whiskeysockets/baileys/lib/index.js');
  const baileys = await import(baileysPath);
  const makeWASocket = baileys.default;
  const { useMultiFileAuthState, DisconnectReason, fetchLatestWaWebVersion, Browsers } = baileys;
  let agent;
  const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy;
  if (proxyUrl) {
    const { HttpsProxyAgent } = await import(path.join(path.dirname(baileysPath), '../../../https-proxy-agent/dist/index.js')).catch(() => ({}));
    if (HttpsProxyAgent) agent = new HttpsProxyAgent(proxyUrl);
  }
  let QRCode = null;
  try { QRCode = (await import(path.join(path.dirname(baileysPath), '../../../qrcode/lib/server.js'))).default; } catch {}
  let pino = null;
  try { pino = (await import(path.join(path.dirname(baileysPath), '../../../pino/pino.js'))).default; } catch {}

  const { state: authState, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  let version;
  try { ({ version } = await fetchLatestWaWebVersion({})); } catch { version = undefined; }
  const sock = makeWASocket({
    version, auth: authState, agent, fetchAgent: agent,
    logger: pino ? pino({ level: 'silent' }) : undefined,
    browser: Browsers.ubuntu('Chrome'),
    qrTimeout: 120000,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    maxMsgRetryCount: 2,
    shouldIgnoreJid: (jid) => jid === 'status@broadcast' || String(jid).endsWith('@newsletter'),
  });
  sock.ev.on('creds.update', saveCreds);
  const pairNumber = (process.env.WA_AGENT_NUMBER || '').replace(/\D/g, '');
  let pairingRequested = false;
  async function requestPairingOnce() {
    if (!pairNumber || authState.creds.registered || pairingRequested) return;
    pairingRequested = true;
    try {
      const code = await sock.requestPairingCode(pairNumber);
      const formatted = code?.match(/.{1,4}/g)?.join('-') || code;
      writeJson(PAIRING_FILE, { code: formatted, numberMasked: mask(pairNumber), requestedAt: new Date().toISOString() });
      writeStatus({ state: 'waiting_pairing_code_entry', numberMasked: mask(pairNumber), codeRequestedAt: new Date().toISOString() });
      console.log(new Date().toISOString(), 'PAIRING CODE ready for', mask(pairNumber));
    } catch (e) {
      pairingRequested = false;
      writeStatus({ state: 'pairing_code_failed', error: e.message });
      console.log(new Date().toISOString(), 'pairing code failed:', e.message);
    }
  }
  sock.ev.on('connection.update', async (u) => {
    const { connection, lastDisconnect, qr } = u;
    if (qr) {
      if (QRCode) { try { await QRCode.toFile(QR_FILE, qr, { width: 640, margin: 2 }); } catch {} }
      await requestPairingOnce();
    }
    if (connection === 'open') {
      const profile = await setProfile(sock);
      writeStatus({ state: 'connected', numberMasked: mask(sock.user?.phoneNumber || process.env.WA_AGENT_NUMBER || sock.user?.id), accountName: sock.user?.name || null, profile });
      console.log(new Date().toISOString(), 'CONNECTED public agent', mask(sock.user?.phoneNumber || process.env.WA_AGENT_NUMBER || sock.user?.id), JSON.stringify(profile));
      // Profile name uses app-state sync, which may not be ready right
      // after pairing ("App state key not present!"). Retry with backoff
      // until it applies; status/picture already applied above.
      if (profile.name !== true) {
        let delay = 30000;
        const retryName = async () => {
          try {
            await sock.updateProfileName('TAKER AGT');
            profile.name = true;
            writeStatus({ state: 'connected', numberMasked: mask(sock.user?.phoneNumber || process.env.WA_AGENT_NUMBER || sock.user?.id), accountName: 'TAKER AGT', profile });
            console.log(new Date().toISOString(), 'PROFILE name applied TAKER AGT');
          } catch (e) {
            profile.name = e.message;
            writeStatus({ state: 'connected', numberMasked: mask(sock.user?.phoneNumber || process.env.WA_AGENT_NUMBER || sock.user?.id), accountName: sock.user?.name || null, profile });
            console.log(new Date().toISOString(), 'profile name retry failed:', e.message);
            delay = Math.min(delay * 2, 900000);
            setTimeout(retryName, delay).unref?.();
          }
        };
        setTimeout(retryName, delay).unref?.();
      }
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = code === DisconnectReason.loggedOut;
      writeStatus({ state: loggedOut ? 'logged_out' : 'disconnected', code: code || null });
      console.log(new Date().toISOString(), 'CLOSED code=', code);
      if (!loggedOut) setTimeout(() => start().catch((e) => console.log('restart error', e.message)), 3000);
      else process.exit(0); // watchdog restarts; fresh pairing code generated
    }
  });
  const state = loadState();
  sock.ev.on('messages.upsert', ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const m of messages || []) {
      handleMessage(sock, m, state)
        .then((r) => { if (r.action !== 'ignore') console.log(new Date().toISOString(), r.action, r.digits || ''); })
        .catch((e) => console.log(new Date().toISOString(), 'handler error', e.message));
    }
  });
  return sock;
}

if (require.main === module) {
  process.on('unhandledRejection', (e) => console.log(new Date().toISOString(), 'ignored unhandled rejection:', e?.message || String(e)));
  process.on('uncaughtException', (e) => console.log(new Date().toISOString(), 'ignored uncaught exception:', e?.message || String(e)));
  writeStatus({ state: 'starting', numberMasked: mask(process.env.WA_AGENT_NUMBER || '') });
  start().catch((e) => { console.error('fatal', e.message); process.exit(1); });
}
module.exports = { classify, quotaFor, checkQuota, charge, guestFooter, usageNotice, QUOTA_MSG, handleMessage, mask, GUEST_DAILY, PLAN_LIMITS, SITE };
