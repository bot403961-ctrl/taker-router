'use strict';
// Cloud computer layer: a persistent jailed workspace on the TAKER HOST server.
// Honest limits: this is NOT a separate VM/container. Isolation = path jail +
// env allowlist + timeouts + output caps + command denylist, running as the
// same OS user as the router process. It does not provide kernel isolation.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');

const DENY = [
  /\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)\s+(\/|~|\$HOME|\.\.)/,
  /\bmkfs\b/, /\bdd\s+.*of=\/dev\//, /\b(shutdown|reboot|poweroff|halt)\b/,
  /\b(useradd|userdel|usermod|passwd|visudo)\b/, /\bsudo\b/, /\bsu\s+-/,
  /\b(chmod|chown)\s+(-R\s+)?[0-7]*\s+\//, />\s*\/etc\//, /\biptables\b/, /\bsystemctl\b/,
  /\bkill\s+-9\s+1\b/, /:\(\)\s*\{/, /\bcurl\b[^|]*\|\s*(sh|bash)/, /\bwget\b[^|]*\|\s*(sh|bash)/,
];

class CloudComputer {
  constructor({ root, env = process.env } = {}) {
    this.root = path.resolve(root || env.ROUTER_HOME || path.join(__dirname, '..', 'computer'));
    this.env = env;
    this.processes = new Map();
    for (const d of ['home', 'projects', 'downloads', 'memory', '.trash', 'logs']) {
      fs.mkdirSync(path.join(this.root, d), { recursive: true });
    }
  }
  resolve(rel = '.') {
    const clean = String(rel).replace(/^\/+/, '');
    const abs = path.resolve(this.root, clean);
    if (abs !== this.root && !abs.startsWith(this.root + path.sep)) throw new Error('ممنوع: المسار برا كمبيوتر الوكيل');
    return abs;
  }
  relOf(abs) { return path.relative(this.root, abs) || '.'; }
  list(rel = 'home') {
    const abs = this.resolve(rel);
    return fs.readdirSync(abs, { withFileTypes: true }).map((e) => {
      const st = fs.statSync(path.join(abs, e.name));
      return { name: e.name, path: this.relOf(path.join(abs, e.name)), dir: e.isDirectory(), size: st.size, modified: st.mtime.toISOString() };
    });
  }
  read(rel, maxBytes = 200000) {
    const abs = this.resolve(rel);
    const st = fs.statSync(abs);
    if (st.isDirectory()) throw new Error('ده مجلد، ما ملف');
    const buf = fs.readFileSync(abs);
    return { path: this.relOf(abs), size: st.size, truncated: buf.length > maxBytes, content: buf.subarray(0, maxBytes).toString('utf8') };
  }
  write(rel, content) {
    const abs = this.resolve(rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const backup = fs.existsSync(abs) ? this.backup(abs) : null;
    fs.writeFileSync(abs, String(content));
    return { path: this.relOf(abs), size: Buffer.byteLength(String(content)), backup };
  }
  edit(rel, find, replace) {
    const cur = this.read(rel, 2000000).content;
    if (!cur.includes(find)) throw new Error('النص المطلوب ما موجود في الملف');
    return this.write(rel, cur.replace(find, replace));
  }
  backup(abs) {
    const name = `${Date.now()}-${path.basename(abs)}`;
    const dest = path.join(this.root, '.trash', name);
    fs.copyFileSync(abs, dest);
    return this.relOf(dest);
  }
  remove(rel) {
    const abs = this.resolve(rel);
    if (abs === this.root) throw new Error('ممنوع حذف الجذر');
    const st = fs.statSync(abs);
    let trash = null;
    if (!st.isDirectory()) trash = this.backup(abs);
    fs.rmSync(abs, { recursive: true, force: true });
    return { deleted: this.relOf(abs), trash };
  }
  safeEnv() {
    const allow = ['PATH', 'LANG', 'LC_ALL', 'TZ'];
    const out = { HOME: path.join(this.root, 'home'), ROUTER_HOME: this.root, TERM: 'dumb' };
    for (const k of allow) if (this.env[k]) out[k] = this.env[k];
    return out;
  }
  checkCommand(cmd) {
    for (const re of DENY) if (re.test(cmd)) throw new Error('أمر ممنوع في كمبيوتر الوكيل (حماية من التدمير)');
  }
  async runShell(command, { cwd = 'home', timeoutMs = 30000, maxOutput = 20000 } = {}) {
    this.checkCommand(String(command));
    const workdir = this.resolve(cwd);
    fs.mkdirSync(workdir, { recursive: true });
    return new Promise((resolve) => {
      const child = spawn('/bin/bash', ['-lc', String(command)], {
        cwd: workdir, env: this.safeEnv(), timeout: Math.min(timeoutMs, 120000),
        maxBuffer: maxOutput * 4,
      });
      let out = ''; let truncated = false;
      const cap = (chunk) => {
        if (out.length < maxOutput) out += chunk.toString().slice(0, maxOutput - out.length);
        else truncated = true;
      };
      child.stdout.on('data', cap); child.stderr.on('data', cap);
      child.on('error', (e) => resolve({ exitCode: -1, output: out, truncated, error: e.message }));
      child.on('close', (code, signal) => resolve({
        exitCode: code, signal: signal || null, output: out, truncated,
        timedOut: signal === 'SIGTERM' && code === null,
      }));
    });
  }
  async runCode(language, code, opts = {}) {
    const ext = { node: 'js', javascript: 'js', python: 'py', python3: 'py' }[String(language).toLowerCase()];
    if (!ext) throw new Error('اللغة المدعومة: node أو python (أو استخدم shell)');
    const dir = path.join(this.root, 'home', '.runs');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `run-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.${ext}`);
    fs.writeFileSync(file, String(code));
    const bin = ext === 'js' ? 'node' : 'python3';
    try {
      return await this.runShell(`${bin} ${JSON.stringify(file)}`, { timeoutMs: opts.timeoutMs || 15000, maxOutput: opts.maxOutput || 20000 });
    } finally { try { fs.unlinkSync(file); } catch { /* ignore */ } }
  }
  startProcess(name, command, { cwd = 'home' } = {}) {
    this.checkCommand(String(command));
    if (this.processes.has(name) && this.processes.get(name).child.exitCode === null) throw new Error(`عملية ${name} شغالة أصلًا`);
    const workdir = this.resolve(cwd);
    fs.mkdirSync(workdir, { recursive: true });
    const logFile = path.join(this.root, 'logs', `${name.replace(/[^\w.-]/g, '_')}.log`);
    const log = fs.createWriteStream(logFile, { flags: 'a' });
    const child = spawn('/bin/bash', ['-lc', String(command)], { cwd: workdir, env: this.safeEnv(), detached: true });
    child.stdout.pipe(log); child.stderr.pipe(log);
    const rec = { name, command: String(command), pid: child.pid, startedAt: new Date().toISOString(), child, logFile };
    this.processes.set(name, rec);
    child.on('close', (code) => { rec.exitCode = code; log.end(); });
    return { name, pid: child.pid, startedAt: rec.startedAt, log: this.relOf(logFile) };
  }
  stopProcess(name) {
    const rec = this.processes.get(name);
    if (!rec) throw new Error('ما في عملية بالاسم ده');
    rec.stopped = true;
    if (rec.child.exitCode === null) { try { process.kill(-rec.child.pid, 'SIGTERM'); } catch { rec.child.kill('SIGTERM'); } }
    return { name, stopped: true, pid: rec.pid };
  }
  listProcesses() {
    return [...this.processes.values()].map((r) => ({
      name: r.name, pid: r.pid, command: r.command, startedAt: r.startedAt,
      running: r.child.exitCode === null && !r.stopped, exitCode: r.child.exitCode,
    }));
  }
  processLog(name, maxBytes = 20000) {
    const rec = this.processes.get(name);
    const logFile = rec ? rec.logFile : path.join(this.root, 'logs', `${String(name).replace(/[^\w.-]/g, '_')}.log`);
    if (!fs.existsSync(logFile)) return { name, log: '' };
    const buf = fs.readFileSync(logFile);
    return { name, log: buf.subarray(Math.max(0, buf.length - maxBytes)).toString('utf8') };
  }
  info() {
    return {
      root: this.root, layout: ['home/', 'projects/', 'downloads/', 'memory/', 'logs/', '.trash/'],
      isolation: 'jailed workspace on TAKER HOST server (path jail + env allowlist + timeouts + denylist); NOT a separate VM/container, no kernel isolation, network not OS-blocked',
      processes: this.listProcesses(),
    };
  }
}

module.exports = { CloudComputer };
