'use strict';
const { assertPublicUrl, redact, providerBase, REGISTRY } = require('./core');

function stripHtml(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ').trim();
}
function provider(id) { return REGISTRY.providers.find((p) => p.id === id); }

class Tools {
  // extra: optional ExtraTools instance (weather/memory/calendar/...).
  // onTaskSpec(taskSpec, args, userId): optional callback that turns a
  // reminder_create result into a real recurring task (wired in server.js).
  constructor({ env = process.env, fetchImpl = fetch, computer, extra = null, onTaskSpec = null }) {
    this.env = env; this.fetch = fetchImpl; this.computer = computer;
    this.extra = extra; this.onTaskSpec = onTaskSpec;
    this.extraNames = new Set(extra ? extra.definitions().map((d) => d.function.name) : []);
  }
  async webSearch(query, max = 5) {
    if (this.env.TAVILY_API_KEY) {
      const res = await this.fetch('https://api.tavily.com/search', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${this.env.TAVILY_API_KEY}` },
        body: JSON.stringify({ query, max_results: max }), signal: AbortSignal.timeout(30000),
      });
      if (res.ok) {
        const d = await res.json();
        return { engine: 'tavily', results: (d.results || []).map((r) => ({ title: r.title, url: r.url, snippet: (r.content || '').slice(0, 300) })) };
      }
    }
    if (this.env.BRAVE_SEARCH_API_KEY) {
      const res = await this.fetch(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${max}`, {
        headers: { 'x-subscription-token': this.env.BRAVE_SEARCH_API_KEY, accept: 'application/json' }, signal: AbortSignal.timeout(30000),
      });
      if (res.ok) {
        const d = await res.json();
        return { engine: 'brave', results: (d.web?.results || []).map((r) => ({ title: r.title, url: r.url, snippet: stripHtml(r.description || '').slice(0, 300) })) };
      }
    }
    // DuckDuckGo Lite fallback, no key
    const res = await this.fetch(`https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`, {
      headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36', accept: 'text/html', 'accept-language': 'ar,en;q=0.9' },
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw new Error(`بحث DuckDuckGo فشل: HTTP ${res.status}`);
    const html = await res.text();
    const results = [];
    const re = /<a[^>]+href="([^"]+)"[^>]*class='result-link'[^>]*>([^<]+)<\/a>/g;
    let m;
    while ((m = re.exec(html)) && results.length < max) {
      let url = m[1].replace(/&amp;/g, '&');
      const uddg = url.match(/uddg=([^&]+)/);
      if (uddg) url = decodeURIComponent(uddg[1]);
      else if (url.startsWith('//')) url = 'https:' + url;
      results.push({ title: stripHtml(m[2]), url, snippet: '' });
    }
    return { engine: 'duckduckgo-lite', results };
  }
  async fetchUrl(url, maxChars = 12000) {
    if (this.env.FIRECRAWL_API_KEY) {
      const res = await this.fetch('https://api.firecrawl.dev/v1/scrape', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${this.env.FIRECRAWL_API_KEY}` },
        body: JSON.stringify({ url, formats: ['markdown'] }), signal: AbortSignal.timeout(60000),
      });
      if (res.ok) {
        const d = await res.json();
        const md = d.data?.markdown || '';
        if (md) return { url, engine: 'firecrawl', text: md.slice(0, maxChars), truncated: md.length > maxChars };
      }
    }
    let current = url;
    for (let hop = 0; hop < 4; hop++) {
      const u = await assertPublicUrl(current);
      const res = await this.fetch(u, {
        headers: { 'user-agent': 'TAKER-Router/1.0 (+https://takerhost.eu.cc)' },
        redirect: 'manual', signal: AbortSignal.timeout(30000),
      });
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers.get('location');
        if (!loc) throw new Error('تحويل بدون وجهة');
        current = new URL(loc, u).toString();
        continue;
      }
      if (!res.ok) throw new Error(`جلب الرابط فشل: HTTP ${res.status}`);
      const html = (await res.text()).slice(0, 2000000);
      const title = stripHtml((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '');
      const text = stripHtml(html);
      return { url: current, engine: 'direct-fetch', title, text: text.slice(0, maxChars), truncated: text.length > maxChars };
    }
    throw new Error('تحويلات كتيرة');
  }
  generateImage(prompt, { width = 1024, height = 1024 } = {}) {
    // Pollinations: live, no key. Lumenfall used when key+base configured.
    const p = provider('lumenfall');
    if (this.env.LUMENFALL_API_KEY && providerBase(p, this.env)) {
      return { engine: 'lumenfall', note: 'configured; image returned via OpenAI-compatible images endpoint', prompt };
    }
    const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=${width}&height=${height}&nologo=true`;
    return { engine: 'pollinations', url, prompt };
  }
  async genericKeyTool(id, pathSuffix, payload) {
    const p = provider(id);
    const base = providerBase(p, this.env);
    if (!p.envKey || !this.env[p.envKey] || !base) {
      throw new Error(`${p.name} محتاج ${[p.envKey, p.envBaseUrl].filter(Boolean).join(' + ')} في .env (تسجيل: ${p.signup})`);
    }
    const res = await this.fetch(`${base}${pathSuffix}`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${this.env[p.envKey]}` },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(60000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${p.name}: HTTP ${res.status} ${redact(text).slice(0, 200)}`);
    try { return JSON.parse(text); } catch { return { text: text.slice(0, 5000) }; }
  }
  definitions() {
    const fn = (name, description, properties, required = []) => ({
      type: 'function', function: { name, description, parameters: { type: 'object', properties, required } },
    });
    const s = { type: 'string' };
    return [
      fn('web_search', 'Search the web (Tavily/Brave if keyed, else DuckDuckGo)', { query: s }, ['query']),
      fn('fetch_url', 'Fetch a public URL and return readable text', { url: s }, ['url']),
      fn('generate_image', 'Generate an image from a prompt (Pollinations free, no key)', { prompt: s }, ['prompt']),
      fn('shell', 'Run a shell command on the agent cloud computer (jailed workspace)', { command: s, cwd: s }, ['command']),
      fn('run_code', 'Run node or python code on the cloud computer', { language: s, code: s }, ['language', 'code']),
      fn('list_files', 'List files in the cloud computer', { path: s }),
      fn('read_file', 'Read a file from the cloud computer', { path: s }, ['path']),
      fn('write_file', 'Write a file on the cloud computer (backs up existing)', { path: s, content: s }, ['path', 'content']),
      fn('edit_file', 'Replace text in a file on the cloud computer', { path: s, find: s, replace: s }, ['path', 'find', 'replace']),
      fn('delete_file', 'Delete a file (moved to trash backup first)', { path: s }, ['path']),
      fn('start_process', 'Start a long-running process (bot/server) on the cloud computer', { name: s, command: s }, ['name', 'command']),
      fn('stop_process', 'Stop a running process', { name: s }, ['name']),
      fn('list_processes', 'List processes on the cloud computer', {}),
      fn('process_log', 'Read a process log', { name: s }, ['name']),
      fn('transcribe', 'Transcribe audio/video URL (Transcript LOL, key-gated)', { url: s }, ['url']),
      fn('composio_execute', 'Execute a Composio tool action (key-gated, needs connected account)', { tool: s, arguments: { type: 'object' } }, ['tool']),
      fn('azure_translate', 'Translate text (Azure Cognitive, key-gated)', { text: s, to: s }, ['text', 'to']),
      fn('assetfeed_analyze', 'AssetFeed text models: detection/OCR/embeddings (key-gated)', { text: s }, ['text']),
      fn('claix_query', 'Claix guarded database query (key-gated)', { query: s }, ['query']),
      ...(this.extra ? this.extra.definitions() : []),
    ];
  }
  async execute(name, args = {}, userId = 'taker') {
    if (this.extra && this.extraNames.has(name)) {
      const result = await this.extra.execute(name, args, userId);
      // reminder_create returns a task_spec: turn it into a REAL recurring
      // task for this user right away (server wires onTaskSpec to the store).
      if (name === 'reminder_create' && result && result.task_spec && this.onTaskSpec) {
        try {
          result.task_created = await this.onTaskSpec(result.task_spec, args, userId);
          result.note_ar = 'اتعمل التذكير كمهمة متكررة حقيقية وحيتنفذ في وقتو (تقدر توقفها من مهامك).';
        } catch (e) { result.task_error = e.message; }
      }
      return result;
    }
    const c = this.computer;
    switch (name) {
      case 'web_search': return this.webSearch(args.query);
      case 'fetch_url': return this.fetchUrl(args.url);
      case 'generate_image': return this.generateImage(args.prompt, args);
      case 'shell': return c.runShell(args.command, { cwd: args.cwd || 'home' });
      case 'run_code': return c.runCode(args.language, args.code);
      case 'list_files': return c.list(args.path || 'home');
      case 'read_file': return c.read(args.path);
      case 'write_file': return c.write(args.path, args.content);
      case 'edit_file': return c.edit(args.path, args.find, args.replace);
      case 'delete_file': return c.remove(args.path);
      case 'start_process': return c.startProcess(args.name, args.command);
      case 'stop_process': return c.stopProcess(args.name);
      case 'list_processes': return c.listProcesses();
      case 'process_log': return c.processLog(args.name);
      case 'transcribe': return this.genericKeyTool('transcript-lol', '/transcribe', { url: args.url });
      case 'composio_execute': return this.genericKeyTool('composio', `/tools/execute/${encodeURIComponent(args.tool)}`, { arguments: args.arguments || {} });
      case 'azure_translate': {
        const p = provider('azure-cognitive');
        const endpoint = this.env.AZURE_COGNITIVE_ENDPOINT;
        if (!this.env.AZURE_COGNITIVE_KEY || !endpoint) throw new Error(`Azure Cognitive محتاج AZURE_COGNITIVE_KEY + AZURE_COGNITIVE_ENDPOINT (تسجيل: ${p.signup})`);
        const res = await this.fetch(`${endpoint.replace(/\/$/, '')}/translate?api-version=3.0&to=${encodeURIComponent(args.to)}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'ocp-apim-subscription-key': this.env.AZURE_COGNITIVE_KEY, ...(this.env.AZURE_COGNITIVE_REGION ? { 'ocp-apim-subscription-region': this.env.AZURE_COGNITIVE_REGION } : {}) },
          body: JSON.stringify([{ text: args.text }]), signal: AbortSignal.timeout(30000),
        });
        if (!res.ok) throw new Error(`Azure translate: HTTP ${res.status}`);
        return res.json();
      }
      case 'assetfeed_analyze': return this.genericKeyTool('assetfeed', '/analyze', { text: args.text });
      case 'claix_query': return this.genericKeyTool('claix', '/query', { query: args.query });
      default: throw new Error(`أداة غير معروفة: ${name}`);
    }
  }
}

module.exports = { Tools, stripHtml };
