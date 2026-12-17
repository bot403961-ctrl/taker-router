// TAKER Router AI gateway — Cloudflare Worker with Workers AI binding.
// Why: the connected Cloudflare OAuth session cannot mint API tokens, so the
// router reaches Workers AI through this Worker instead of a raw API token.
// Auth: Authorization: Bearer <ROUTER_SHARED_SECRET> (Worker secret, never in code).
// Endpoint: POST /v1/chat/completions (OpenAI-compatible), GET /health.
const ALLOWED_MODELS = new Set([
  '@cf/qwen/qwen2.5-coder-32b-instruct',
  '@cf/openai/gpt-oss-120b',
  '@cf/meta/llama-3.2-11b-vision-instruct',
]);

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/health') return json({ ok: true, service: 'taker-router-ai' });
    if (url.pathname !== '/v1/chat/completions' || request.method !== 'POST') {
      return json({ error: { message: 'not found' } }, 404);
    }
    if (!env.ROUTER_SHARED_SECRET || request.headers.get('authorization') !== `Bearer ${env.ROUTER_SHARED_SECRET}`) {
      return json({ error: { message: 'unauthorized' } }, 401);
    }
    let body;
    try { body = await request.json(); } catch { return json({ error: { message: 'bad json' } }, 400); }
    const model = body.model;
    if (!ALLOWED_MODELS.has(model)) return json({ error: { message: `model not allowed: ${model}` } }, 400);
    const input = { messages: body.messages || [] };
    if (body.max_tokens) input.max_tokens = Math.min(Number(body.max_tokens) || 1024, 4096);
    if (body.temperature !== undefined) input.temperature = body.temperature;
    if (Array.isArray(body.tools) && body.tools.length) input.tools = body.tools;
    if (body.tool_choice) input.tool_choice = body.tool_choice;
    try {
      const out = await env.AI.run(model, input);
      if (out && Array.isArray(out.choices)) return json(out);
      const content = (out && (out.response ?? out.result)) || '';
      const toolCalls = out && out.tool_calls ? out.tool_calls.map((t, i) => ({
        id: t.id || `call_${i}`, type: 'function',
        function: { name: t.name || t.function?.name, arguments: typeof t.arguments === 'string' ? t.arguments : JSON.stringify(t.arguments || t.function?.arguments || {}) },
      })) : undefined;
      return json({
        id: 'chatcmpl-taker-router-ai', object: 'chat.completion', model,
        choices: [{ index: 0, message: { role: 'assistant', content: content || null, ...(toolCalls ? { tool_calls: toolCalls } : {}) }, finish_reason: toolCalls ? 'tool_calls' : 'stop' }],
        usage: out && out.usage ? out.usage : undefined,
      });
    } catch (e) {
      return json({ error: { message: String(e && e.message || e).slice(0, 300) } }, 502);
    }
  },
};
