'use strict';
// TAKER Router <-> WhatsApp self-chat loop (Phase 1, owner only).
// Reads ONLY the bridge's self-messages.json (his own «مراسلة نفسك» chat).
// Answers ONLY messages starting with a trigger prefix («بوت:» / "bot:" / "/bot").
// Replies go through the bridge send-to-self path (destination forced in the
// bridge to his own account) and start with 🤖 so the loop ignores its own
// replies. Customer chats are never read or answered here.
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PRIV = process.env.WA_BRIDGE_PRIVATE_DIR
  || path.join(process.env.HOME || '/home/hatch', 'workspace/goals/wa-whatsapp-management-setup/hidden_files/wa-bridge-private');
const SELF_FILE = path.join(PRIV, 'self-messages.json');
const SEND_REQ = path.join(PRIV, 'send-self-request.json');
const SEND_RES = path.join(PRIV, 'send-self-result.json');
const STATE_FILE = path.join(ROOT, 'data', 'wa-loop-state.json');
const DRYRUN = process.env.WA_LOOP_DRYRUN === '1';
const REPLY_PREFIX = '🤖 TAKER Router:\n';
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
  if (!text || text.startsWith('🤖')) return null;
  for (const re of TRIGGERS) if (re.test(text)) return text.replace(re, '').trim() || null;
  return null;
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
async function tick() {
  const state = loadState();
  const msgs = readJson(SELF_FILE, []);
  for (const m of msgs) {
    if (!m.id || state.processed.includes(m.id)) continue;
    state.processed.push(m.id);
    saveState(state);
    const prompt = promptFrom(m.text);
    if (!prompt) continue;
    console.log(new Date().toISOString(), 'self-chat trigger, asking router');
    try {
      const reply = await askRouter(prompt);
      const sent = await sendSelf(REPLY_PREFIX + reply);
      console.log(new Date().toISOString(), 'replied to self-chat', JSON.stringify(sent).slice(0, 160));
    } catch (e) {
      console.log(new Date().toISOString(), 'router error:', e.message);
      await sendSelf(REPLY_PREFIX + 'حصلت مشكلة مؤقتة: ' + e.message).catch(() => {});
    }
  }
}
if (require.main === module) {
  if (process.argv.includes('--once')) {
    tick().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
  } else {
    console.log(new Date().toISOString(), 'wa-loop started, self-chat only, trigger «بوت:»');
    tick().catch((e) => console.log('tick error', e.message));
    setInterval(() => tick().catch((e) => console.log('tick error', e.message)), 3000);
  }
}
module.exports = { promptFrom, tick };
