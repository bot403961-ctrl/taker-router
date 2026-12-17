'use strict';
// وكيل TAKER <-> WhatsApp self-chat loop (Phase 1, owner only).
// Reads ONLY the bridge's self-messages.json (his own «مراسلة نفسك» chat).
// Answers ANY self-chat message he sends (no «بوت:» prefix needed; the old
// prefix is still accepted and stripped). Loop safety: replies go through
// the bridge send-to-self path (destination forced in the bridge to his own
// account) and start with «🤖 وكيل TAKER:» — any captured message starting
// with 🤖 or «وكيل TAKER:» is ignored, and every message id is processed
// at most once (persisted state; first run marks history as processed).
// Customer chats are never read or answered here.
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PRIV = process.env.WA_BRIDGE_PRIVATE_DIR
  || path.join(process.env.HOME || '/home/hatch', 'workspace/goals/wa-whatsapp-management-setup/hidden_files/wa-bridge-private');
const SELF_FILE = path.join(PRIV, 'self-messages.json');
const SEND_REQ = path.join(PRIV, 'send-self-request.json');
const SEND_RES = path.join(PRIV, 'send-self-result.json');
const STATE_FILE = path.join(ROOT, 'data', 'wa-loop-state.json');
const HEARTBEAT_FILE = process.env.WA_HEARTBEAT_FILE || path.join(ROOT, 'logs', 'wa-heartbeat.json');
// Liveness heartbeat for /status + watchdog: tiny JSON, rewritten every 30s.
// Contains no message content, only pid + timestamp.
function writeHeartbeat() {
  try {
    fs.mkdirSync(path.dirname(HEARTBEAT_FILE), { recursive: true });
    fs.writeFileSync(HEARTBEAT_FILE, JSON.stringify({
      ts: new Date().toISOString(), pid: process.pid, dryrun: DRYRUN,
    }), { mode: 0o600 });
  } catch { /* heartbeat must never break the loop */ }
}
const DRYRUN = process.env.WA_LOOP_DRYRUN === '1';
const REPLY_PREFIX = '🤖 TAKER AGT:\n';
const TRIGGERS = [/^\s*بوت\s*[:：]\s*/, /^\s*bot\s*:\s*/i, /^\s*\/bot\s+/i];

function loadEnv() {
  const f = path.join(ROOT, '.env');
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
loadEnv();

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function loadState() {
  const s = readJson(STATE_FILE, null);
  if (s && Array.isArray(s.processed)) return s;
  // First run: mark everything already captured as processed (no old replies).
  const existing = readJson(SELF_FILE, []);
  const state = { processed: existing.map((m) => m.id).filter(Boolean), initializedAt: new Date().toISOString() };
  saveState(state);
  return state;
}
function saveState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  state.processed = state.processed.slice(-500);
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 });
}
function promptFrom(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  // The bot's own replies (captured back into self-messages.json) start
  // with the reply prefix — never answer them, or the loop self-triggers.
  if (t.startsWith('🤖') || /^(وكيل TAKER|TAKER AGT|TAKER Router)\s*:/i.test(t)) return null;
  for (const re of TRIGGERS) if (re.test(t)) return t.replace(re, '').trim() || null;
  return t;
}
async function askRouter(prompt) {
  const port = process.env.PORT || 8787;
  const res = await fetch(`http://127.0.0.1:${port}/v1/agent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.ROUTER_API_KEY || ''}` },
    body: JSON.stringify({ prompt, user: 'taker' }),
    signal: AbortSignal.timeout(180000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `router HTTP ${res.status}`);
  return data.reply || data.result || JSON.stringify(data).slice(0, 1000);
}
async function sendSelf(text) {
  if (DRYRUN) {
    fs.writeFileSync(path.join(ROOT, 'data', 'wa-loop-dryrun-reply.txt'), text, { mode: 0o600 });
    return { dryrun: true };
  }
  const id = `router-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(SEND_REQ, JSON.stringify({ id, text: text.slice(0, 3900) }), { mode: 0o600 });
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const res = readJson(SEND_RES, null);
    if (res && res.requestId === id) return res;
  }
  return { ok: false, error: 'send-self result timeout' };
}
// Core loop, injectable for tests with simulated messages. Dedupe by
// message id (persisted via save), ignore own replies, answer the rest.
async function processMessages(msgs, state, { ask = askRouter, send = sendSelf, save = saveState, log = console.log } = {}) {
  const answered = []; const ignored = [];
  for (const m of msgs) {
    if (!m.id || state.processed.includes(m.id)) { if (m.id) ignored.push(m.id); continue; }
    state.processed.push(m.id);
    save(state);
    const prompt = promptFrom(m.text);
    if (!prompt) { ignored.push(m.id); continue; }
    log(new Date().toISOString(), 'self-chat message, asking router');
    try {
      const reply = await ask(prompt);
      const sent = await send(REPLY_PREFIX + reply);
      answered.push(m.id);
      log(new Date().toISOString(), 'replied to self-chat', JSON.stringify(sent).slice(0, 160));
    } catch (e) {
      log(new Date().toISOString(), 'router error:', e.message);
      await send(REPLY_PREFIX + 'حصلت مشكلة مؤقتة: ' + e.message).catch(() => {});
      answered.push(m.id);
    }
  }
  return { answered, ignored };
}
async function tick() {
  return processMessages(readJson(SELF_FILE, []), loadState());
}
if (require.main === module) {
  if (process.argv.includes('--once')) {
    tick().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
  } else {
    console.log(new Date().toISOString(), 'wa-loop started, self-chat only, any message (no prefix needed)');
    writeHeartbeat();
    setInterval(writeHeartbeat, 30000).unref?.();
    tick().catch((e) => console.log('tick error', e.message));
    setInterval(() => tick().catch((e) => console.log('tick error', e.message)), 3000);
  }
}
module.exports = { promptFrom, tick, processMessages, REPLY_PREFIX, writeHeartbeat, HEARTBEAT_FILE };
