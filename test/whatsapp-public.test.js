'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const wa = require('../src/whatsapp-public.js');

test('classify: public 1-1 replies, groups/status/fromMe ignored', () => {
  assert.equal(wa.classify('249900000000@s.whatsapp.net', { text: 'سلام' }).action, 'reply');
  assert.equal(wa.classify('123@g.us', { text: 'سلام' }).reason, 'group');
  assert.equal(wa.classify('status@broadcast', { text: 'x' }).reason, 'broadcast');
  assert.equal(wa.classify('1@newsletter', { text: 'x' }).reason, 'broadcast');
  assert.equal(wa.classify('249900000000@s.whatsapp.net', { fromMe: true, text: 'x' }).reason, 'fromMe-or-empty');
  assert.equal(wa.classify('249900000000@s.whatsapp.net', { text: '🤖 رد' }).reason, 'own-reply');
  assert.equal(wa.classify('249900000000@s.whatsapp.net', { text: '  ' }).reason, 'no-text');
});

test('quota: guest 5/day, registered plan limits, day rollover', () => {
  const state = { processed: [], usage: {}, lastReplyAt: {} };
  assert.equal(wa.quotaFor({ registered: false }), 5);
  assert.equal(wa.quotaFor({ registered: true, plan: 'pro' }), 12000);
  for (let i = 0; i < 5; i++) wa.charge(state, '249900000000', '2026-12-17');
  assert.equal(wa.checkQuota(state, '249900000000', { registered: false }, '2026-12-17').ok, false);
  assert.equal(wa.checkQuota(state, '249900000000', { registered: false }, '2026-12-18').ok, true);
  assert.equal(wa.checkQuota(state, '249900000000', { registered: true, plan: 'free' }, '2026-12-17').ok, true);
  // registered at weekly cap: never hard-stops, warns instead
  const st2 = { processed: [], usage: { '249922222222': { day: 'week:2026-12-14', count: 1000 } }, lastReplyAt: {} };
  const q = wa.checkQuota(st2, '249922222222', { registered: true, plan: 'free' }, 'week:2026-12-14');
  assert.equal(q.ok, true); assert.equal(q.atCap, true);
  assert.match(wa.usageNotice(q), /المحادثة شغالة/);
});

test('handleMessage: guest gets reply + registration footer, duplicate ignored', async () => {
  const state = { processed: [], usage: {}, lastReplyAt: {} };
  const sent = [];
  const m = { key: { remoteJid: '249900000000@s.whatsapp.net', id: 'M1', fromMe: false }, message: { conversation: 'شنو تقدر تعمل؟' } };
  const deps = { lookup: async () => ({ registered: false }), ask: async () => 'أقدر أبحث وأعمل مهام', send: async (t) => sent.push(t) };
  const r1 = await wa.handleMessage(null, m, state, deps);
  assert.equal(r1.action, 'replied');
  assert.match(sent[0], /بالدعوة فقط/);
  const r2 = await wa.handleMessage(null, m, state, deps);
  assert.equal(r2.reason, 'duplicate');
  assert.equal(sent.length, 1);
});

test('handleMessage: registered sender uses plan userId, no guest footer', async () => {
  const state = { processed: [], usage: {}, lastReplyAt: {} };
  const sent = []; let askedUser = null;
  const m = { key: { remoteJid: '249911111111@s.whatsapp.net', id: 'M2', fromMe: false }, message: { conversation: 'وريني مهامي' } };
  const deps = {
    lookup: async () => ({ registered: true, plan: 'starter', userId: 'u249911111111' }),
    ask: async (p, u) => { askedUser = u; return 'مهامك: ...'; },
    send: async (t) => sent.push(t),
  };
  const r = await wa.handleMessage(null, m, state, deps);
  assert.equal(r.registered, true);
  assert.equal(askedUser, 'u249911111111');
  assert.doesNotMatch(sent[0], /تجريبية/);
});
