'use strict';
// Recurring tasks, first-class: natural Arabic/English phrasing -> schedule.
// On-demand rule still holds: tasks exist only because the user created them.
const { parseCron, cronDue } = require('./agent');

const WEEKDAYS = {
  'الأحد': 0, 'الاحد': 0, 'الاثنين': 1, 'الإثنين': 1, 'الثلاثاء': 2, 'الأربعاء': 3, 'الاربعاء': 3,
  'الخميس': 4, 'الجمعة': 5, 'السبت': 6,
  'أحد': 0, 'احد': 0, 'اثنين': 1, 'ثلاثاء': 2, 'أربعاء': 3, 'اربعاء': 3, 'خميس': 4, 'جمعة': 5, 'سبت': 6,
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
};
const WEEKDAY_AR = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

function parseTime(text) {
  let m = text.match(/(\d{1,2})(?::(\d{2}))?\s*(صباحًا|صباحا|صباح|مساءً|مساء|ظهرًا|ظهرا|am|pm)?/i);
  if (!m) return null;
  let hour = Number(m[1]); const minute = Number(m[2] || 0);
  const suffix = (m[3] || '').toLowerCase();
  if (/مساء|pm/.test(suffix) && hour < 12) hour += 12;
  if (/صباح|am/.test(suffix) && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return null;
  return { hour, minute, raw: m[0] };
}

// Returns {cron, prompt, description} or null if not a scheduling phrase.
function parseNaturalTask(text) {
  const t = String(text || '').trim();
  let cron = null; let description = ''; let rest = t;
  const strip = (re) => { rest = rest.replace(re, ' ').replace(/\s+/g, ' ').trim(); };

  let m;
  if ((m = t.match(/كل\s+(\d+)\s*(دقيقة|دقائق|دقيقه)/))) {
    const n = Number(m[1]); if (n < 1 || n > 59) return null;
    cron = `*/${n} * * * *`; description = `كل ${n} دقيقة`; strip(m[0]);
  } else if ((m = t.match(/كل\s+(\d+)\s*(ساعة|ساعات)/))) {
    const n = Number(m[1]); if (n < 1 || n > 23) return null;
    cron = `0 */${n} * * *`; description = `كل ${n} ساعة`; strip(m[0]);
  } else if (/كل\s+ساعة|every\s+hour/i.test(t)) {
    cron = '0 * * * *'; description = 'كل ساعة'; strip(/كل\s+ساعة|every\s+hour/i);
  } else if ((m = t.match(new RegExp(`كل\\s+(${Object.keys(WEEKDAYS).join('|')})`, 'i')))) {
    const dow = WEEKDAYS[m[1].toLowerCase()] ?? WEEKDAYS[m[1]];
    strip(m[0]);
    const time = parseTime(rest) || { hour: 8, minute: 0 };
    if (time.raw) strip(new RegExp(time.raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    cron = `${time.minute} ${time.hour} * * ${dow}`;
    description = `كل ${WEEKDAY_AR[dow]} الساعة ${String(time.hour).padStart(2, '0')}:${String(time.minute).padStart(2, '0')}`;
  } else if (/كل\s+يوم|يومياً|يوميًا|يوميا|every\s+day|daily/i.test(t)) {
    strip(/كل\s+يوم|يومياً|يوميًا|يوميا|every\s+day|daily/i);
    const time = parseTime(rest) || { hour: 8, minute: 0 };
    if (time.raw) strip(new RegExp(time.raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    cron = `${time.minute} ${time.hour} * * *`;
    description = `كل يوم الساعة ${String(time.hour).padStart(2, '0')}:${String(time.minute).padStart(2, '0')}`;
  } else if (/كل\s+شهر|شهرياً|شهريًا|شهريا|monthly/i.test(t)) {
    strip(/كل\s+شهر|شهرياً|شهريًا|شهريا|monthly/i);
    const time = parseTime(rest) || { hour: 8, minute: 0 };
    if (time.raw) strip(new RegExp(time.raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    cron = `${time.minute} ${time.hour} 1 * *`;
    description = `أول كل شهر الساعة ${String(time.hour).padStart(2, '0')}:${String(time.minute).padStart(2, '0')}`;
  } else if (/كل\s+أسبوع|كل\s+اسبوع|أسبوعياً|اسبوعيا|weekly/i.test(t)) {
    strip(/كل\s+أسبوع|كل\s+اسبوع|أسبوعياً|اسبوعيا|weekly/i);
    const time = parseTime(rest) || { hour: 8, minute: 0 };
    if (time.raw) strip(new RegExp(time.raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    cron = `${time.minute} ${time.hour} * * 1`;
    description = `كل اثنين الساعة ${String(time.hour).padStart(2, '0')}:${String(time.minute).padStart(2, '0')}`;
  } else {
    return null;
  }
  const prompt = rest.replace(/^(لخص|اعمل|شيك|ابعت|أرسل|ارسل)\s+لي\s+/, '$1 ').trim() || rest;
  if (!prompt) return null;
  parseCron(cron); // validate
  return { cron, prompt, description };
}

function nextRun(cronExpr, from = new Date()) {
  const parsed = parseCron(cronExpr);
  const start = new Date(from.getTime());
  start.setSeconds(0, 0);
  start.setMinutes(start.getMinutes() + 1);
  for (let i = 0; i < 60 * 24 * 40; i++) {
    const candidate = new Date(start.getTime() + i * 60000);
    if (cronDue(parsed, candidate)) return candidate;
  }
  return null;
}
function formatKhartoum(date) {
  if (!date) return 'غير معروف';
  return new Intl.DateTimeFormat('ar-SD', {
    timeZone: 'Africa/Khartoum', weekday: 'long', day: 'numeric', month: 'long',
    hour: 'numeric', minute: '2-digit', hour12: true,
  }).format(date) + ' (بتوقيت الخرطوم)';
}

// Chat management commands (deterministic, no LLM needed):
// returns {action, ...} or null.
function parseChatCommand(text) {
  const t = String(text || '').trim();
  if (/^(وريني|اعرض|شوف)\s+(نتائج|نتايج)\s+مهامي/.test(t) || /^نتائج مهامي/.test(t)) return { action: 'results' };
  if (/^(وريني|اعرض|شوف|قائمة)\s+مهامي/.test(t) || /^مهامي$/.test(t)) return { action: 'list' };
  let m = t.match(/^(أوقف|اوقف|وقف|عطّل|عطل)\s+مهمة\s+(.+)$/);
  if (m) return { action: 'pause', ref: m[2].trim() };
  m = t.match(/^(شغّل|شغل|فعّل|فعل)\s+مهمة\s+(.+)$/);
  if (m) return { action: 'resume', ref: m[2].trim() };
  m = t.match(/^(احذف|امسح|شيل)\s+مهمة\s+(.+)$/);
  if (m) return { action: 'delete', ref: m[2].trim() };
  m = t.match(/^(نفّذ|نفذ|شغّل هسي|شغل هسي)\s+مهمة\s+(.+)$/);
  if (m) return { action: 'run_now', ref: m[2].trim() };
  const natural = parseNaturalTask(t);
  if (natural) return { action: 'create', ...natural };
  return null;
}

module.exports = { parseNaturalTask, parseChatCommand, nextRun, formatKhartoum, WEEKDAY_AR };
