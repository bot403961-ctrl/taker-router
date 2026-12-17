'use strict';
// Agent core. ON-DEMAND RULE (TAKER's order): the agent acts only when the
// user asks, or when a recurring task the user himself created comes due.
// Every run must carry a valid origin or it is rejected.
const VALID_ORIGINS = ['user_request', 'user_scheduled_task'];

const SYSTEM = `You are TAKER AGT, a smart programming and tasks agent with your own cloud computer.
You act ONLY on the user's request. Reply in the user's language (Sudanese Arabic if he writes Arabic).
You have tools: web_search, fetch_url, generate_image, shell, run_code, list_files, read_file,
write_file, edit_file, delete_file, start_process, stop_process, list_processes, process_log,
transcribe, composio_execute, azure_translate, assetfeed_analyze, claix_query, plus extra tools:
weather, prayer_times, currency, news_search, translate, csv_analyze, document_read,
memory_save/recall/list/delete, calendar_add/list/delete, reminder_create, places_search,
image_edit_hook, ocr_image, text_to_speech, speech_to_text, video_transcription,
email_search/draft/send, telegram_notify, github_repos/file/issues/create_issue,
webhook_send, mcp_tools_list, mcp_call. Memory/calendar/reminders are per-user.
reminder_create creates a real recurring task for the user automatically.
Your cloud computer is a jailed workspace: home/, projects/, downloads/, memory/.
Use tools when needed to actually do the task, then report honestly what you did.
Plan: free and almost unlimited — 1000 messages/week for registered users, refills weekly, chat never hard-stops; guests 5 trial messages/day. There is NO 10-requests-per-day limit. Never invent results. If a tool needs an API key that is missing, say exactly which key.`;

class Agent {
  constructor({ router, tools, store, toolsForUser = null }) { this.router = router; this.tools = tools; this.store = store; this.toolsForUser = toolsForUser; }
  async run({ prompt, userId = 'taker', origin, maxSteps = 8, history = true }) {
    if (!VALID_ORIGINS.includes(origin)) {
      const err = new Error('مرفوض: الوكيل بيشتغل حسب طلب المستخدم فقط (origin غير صالح)');
      err.code = 'on_demand_guard';
      throw err;
    }
    const tools = this.toolsForUser ? this.toolsForUser(userId) : this.tools;
    const messages = [{ role: 'system', content: SYSTEM }];
    if (history && this.store) messages.push(...this.store.history(userId, 10));
    messages.push({ role: 'user', content: prompt });
    const steps = [];
    for (let step = 0; step < maxSteps; step++) {
      // Pass the real userId so plan limits + BYOK are enforced in
      // Router.chat; recordHistory:false because the agent records the
      // final prompt/reply itself (avoids duplicate/intermediate rows).
      const data = await this.router.chat(
        { model: 'auto', messages, tools: tools.definitions(), task_type: undefined },
        { userId, recordHistory: false },
      );
      const msg = data.choices?.[0]?.message || {};
      const nativeCalls = msg.tool_calls || [];
      let calls = nativeCalls.map((c) => {
        let args = {};
        try { args = JSON.parse(c.function.arguments || '{}'); } catch { /* keep empty */ }
        return { id: c.id || `call_${step}`, name: c.function.name, args, native: true };
      });
      if (!calls.length && typeof msg.content === 'string') {
        // ReAct-style fallback for models without function calling:
        // ACTION: {"tool":"web_search","args":{"query":"..."}}
        const m = msg.content.match(/ACTION:\s*(\{[\s\S]*?\})\s*(?:\n|$)/);
        if (m) {
          try {
            const parsed = JSON.parse(m[1]);
            if (parsed.tool) calls = [{ id: `react_${step}`, name: parsed.tool, args: parsed.args || {}, native: false }];
          } catch { /* not a valid action */ }
        }
      }
      if (!calls.length) {
        const reply = msg.content || '';
        if (this.store) { this.store.addMessage(userId, 'user', prompt); this.store.addMessage(userId, 'assistant', reply); }
        return { reply, steps, provider: data.taker_router?.provider, model: data.model, origin };
      }
      messages.push({ role: 'assistant', content: msg.content || '', tool_calls: nativeCalls.length ? nativeCalls : undefined });
      for (const call of calls) {
        let result;
        try { result = await tools.execute(call.name, call.args, userId); }
        catch (e) { result = { error: e.message }; }
        const text = JSON.stringify(result).slice(0, 8000);
        steps.push({ tool: call.name, args: call.args, result: text.slice(0, 1000) });
        if (call.native) messages.push({ role: 'tool', tool_call_id: call.id, content: text });
        else messages.push({ role: 'user', content: `OBSERVATION (${call.name}): ${text}\nContinue. If done, reply with the final answer only (no ACTION).` });
      }
    }
    return { reply: 'وصلت لحد الخطوات الأقصى بدون نتيجة نهائية. جرّب تقسيم المهمة.', steps, origin, exhausted: true };
  }
}

// --- Scheduler: only user-created recurring tasks. Tick checks due tasks;
// idle = idle, no other background work, no quota burn. ---
const PRESETS = {
  '@hourly': '0 * * * *', '@daily': '0 8 * * *', '@weekly': '0 8 * * 1', '@monthly': '0 8 1 * *',
  'كل ساعة': '0 * * * *', 'يومياً': '0 8 * * *', 'كل يوم': '0 8 * * *',
  'أسبوعياً': '0 8 * * 1', 'كل أسبوع': '0 8 * * 1', 'شهرياً': '0 8 1 * *', 'كل شهر': '0 8 1 * *',
};
function parseCron(expr) {
  const raw = String(expr || '').trim();
  const normalized = PRESETS[raw] || raw;
  const parts = normalized.split(/\s+/);
  if (parts.length !== 5) throw new Error('صيغة الجدولة: cron من 5 خانات (دقيقة ساعة يوم شهر يوم-أسبوع) أو: يومياً / أسبوعياً / شهرياً / كل ساعة');
  const fields = parts.map((part, i) => {
    const max = [59, 23, 31, 12, 6][i];
    const set = new Set();
    for (const piece of part.split(',')) {
      const [range, stepRaw] = piece.split('/');
      const step = stepRaw ? Number(stepRaw) : 1;
      let lo; let hi;
      if (range === '*') { lo = i === 2 || i === 3 ? 1 : 0; hi = max; }
      else if (range.includes('-')) { [lo, hi] = range.split('-').map(Number); }
      else { lo = hi = Number(range); }
      if ([lo, hi, step].some(Number.isNaN) || lo < 0 || hi > max || step < 1) throw new Error(`قيمة جدولة غير صالحة: ${part}`);
      for (let v = lo; v <= hi; v += step) set.add(v);
    }
    return set;
  });
  return { expr: normalized, fields };
}
function cronDue(parsed, date = new Date()) {
  // Africa/Khartoum wall clock
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Khartoum', minute: 'numeric', hour: 'numeric', day: 'numeric', month: 'numeric', weekday: 'short', hour12: false,
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const dowMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const vals = [Number(get('minute')), Number(get('hour')) % 24, Number(get('day')), Number(get('month')), dowMap[get('weekday')]];
  const [min, hour, dom, mon, dow] = parsed.fields;
  if (!min.has(vals[0]) || !hour.has(vals[1]) || !mon.has(vals[3])) return false;
  const domAny = dom.size >= 31; const dowAny = dow.size >= 7;
  if (domAny && dowAny) return true;
  if (domAny) return dow.has(vals[4]);
  if (dowAny) return dom.has(vals[2]);
  return dom.has(vals[2]) || dow.has(vals[4]);
}

class Scheduler {
  constructor({ store, agent, deliveryHook = null }) {
    this.store = store; this.agent = agent;
    this.deliveryHook = deliveryHook; // e.g. WhatsApp sender, wired later; null = store only
    this.timer = null; this.lastMinute = null; this.running = new Set();
    this.taskTimeoutMs = Number(process.env.TASK_TIMEOUT_MS || 300000);
  }
  // Delivery hook interface: async (task, resultText) => void. Not faked:
  // without a hook, results are stored and readable via the API only.
  setDeliveryHook(fn) { this.deliveryHook = fn; }
  async tick(now = new Date()) {
    const minuteKey = now.toISOString().slice(0, 16);
    if (this.lastMinute === minuteKey) return [];
    this.lastMinute = minuteKey;
    const ran = [];
    for (const task of this.store.listTasks()) {
      if (!task.enabled) continue;
      if (this.store.getUser?.(task.user_id)?.suspended) continue;
      let parsed;
      try { parsed = parseCron(task.cron); } catch { continue; }
      if (!cronDue(parsed, now)) continue;
      if (task.last_run && now.getTime() - task.last_run < 55000) continue;
      ran.push(await this.runTask(task));
    }
    return ran;
  }
  async runTask(task) {
    if (this.running.has(task.id)) return { task: task.id, status: 'skipped-overlap' };
    this.running.add(task.id);
    const started = Date.now();
    try {
      const out = await Promise.race([
        this.agent.run({ prompt: task.prompt, userId: task.user_id, origin: 'user_scheduled_task' }),
        new Promise((_, reject) => { const t = setTimeout(() => reject(new Error('المهمة أخدت وقت أطول من المسموح واتوقفت')), this.taskTimeoutMs); t.unref?.(); }),
      ]);
      this.store.recordRun(task.id, started, 'ok', out.reply);
      if (this.deliveryHook) await this.deliveryHook(task, out.reply);
      return { task: task.id, status: 'ok', reply: out.reply };
    } catch (e) {
      const msg = e.code === 'no_provider_available'
        ? 'ما قدرت أنفذ المهمة: كل مزودي النماذج خلصت حصتهم أو ما في مفتاح جاهز. النتيجة محفوظة في السجل.'
        : `فشلت المهمة: ${e.message}`;
      this.store.recordRun(task.id, started, 'error', msg);
      return { task: task.id, status: 'error', error: msg };
    } finally {
      this.running.delete(task.id);
    }
  }
  start(intervalMs = 30000) {
    if (this.timer) return;
    this.timer = setInterval(() => { this.tick().catch(() => {}); }, intervalMs);
    this.timer.unref?.();
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }
}

module.exports = { Agent, Scheduler, parseCron, cronDue, PRESETS, VALID_ORIGINS };
