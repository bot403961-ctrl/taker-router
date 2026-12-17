'use strict';
// Optional observability hooks, env-gated, off by default.
// - Langfuse: native trace export via its ingestion API (public+secret key).
// - Generic webhook sink (TRACE_WEBHOOK_URL): feeds Arize/Braintrust/LangWatch/
//   Latitude/Maxim/Opik/evalship/telemetry.dev/Future AGI via their webhook or
//   collector endpoints, or any custom receiver. Each tool's own SDK is NOT
//   bundled (small-RAM, zero deps); status is documented in README honestly.
class Tracer {
  constructor({ env = process.env, fetchImpl = fetch } = {}) {
    this.env = env; this.fetch = fetchImpl;
  }
  get enabled() {
    return Boolean(this.env.TRACE_WEBHOOK_URL || (this.env.LANGFUSE_PUBLIC_KEY && this.env.LANGFUSE_SECRET_KEY));
  }
  async trace(event) {
    if (!this.enabled) return { skipped: true };
    const payload = { service: 'taker-router', at: new Date().toISOString(), ...event };
    const jobs = [];
    if (this.env.TRACE_WEBHOOK_URL) {
      jobs.push(this.fetch(this.env.TRACE_WEBHOOK_URL, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload), signal: AbortSignal.timeout(10000),
      }));
    }
    if (this.env.LANGFUSE_PUBLIC_KEY && this.env.LANGFUSE_SECRET_KEY) {
      const host = (this.env.LANGFUSE_HOST || 'https://cloud.langfuse.com').replace(/\/$/, '');
      const auth = Buffer.from(`${this.env.LANGFUSE_PUBLIC_KEY}:${this.env.LANGFUSE_SECRET_KEY}`).toString('base64');
      jobs.push(this.fetch(`${host}/api/public/ingestion`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Basic ${auth}` },
        body: JSON.stringify({
          batch: [{
            id: `evt-${Date.now()}`, type: 'trace-create', timestamp: payload.at,
            body: { id: `trace-${Date.now()}`, name: 'taker-router-chat', metadata: payload },
          }],
        }),
        signal: AbortSignal.timeout(10000),
      }));
    }
    await Promise.allSettled(jobs);
    return { sent: jobs.length };
  }
}
module.exports = { Tracer };
