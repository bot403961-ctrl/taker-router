#!/usr/bin/env node
// Build the single-file Cloudflare Worker bundle:
//   worker/router-site.js + public/index.html (embedded SPA)
//   + providers.json summary (embedded registry)
//   + extra-tools.json summary (embedded extra-tools registry)
//   -> dist-worker/router-site.bundle.js
// Usage: node scripts/build-worker.mjs [path-to-index.html]
// The optional arg / SPA_HTML_PATH env override exists only for testing the
// build before the real frontend lands; production builds use public/index.html.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const workerSrc = join(root, 'worker', 'router-site.js');
const spaPath = process.argv[2] || process.env.SPA_HTML_PATH || join(root, 'public', 'index.html');
const providersPath = join(root, 'providers.json');
const extraToolsPath = join(root, 'extra-tools.json');
const outDir = join(root, 'dist-worker');
const outFile = join(outDir, 'router-site.bundle.js');

function fail(msg) {
  console.error(`✗ build-worker: ${msg}`);
  process.exit(1);
}

if (!existsSync(workerSrc)) fail(`missing ${workerSrc}`);
if (!existsSync(spaPath)) {
  fail(`missing frontend: ${spaPath}\n  الواجهة (public/index.html) لسه ما موجودة — ابنها أول، بعدين شغّل البناء تاني.`);
}
if (!existsSync(providersPath)) fail(`missing ${providersPath} (providers registry)`);
if (!existsSync(extraToolsPath)) fail(`missing ${extraToolsPath} (extra-tools registry)`);

let src = readFileSync(workerSrc, 'utf8');
const spa = readFileSync(spaPath, 'utf8');
if (!spa.trim()) fail(`${spaPath} is empty`);

const registry = JSON.parse(readFileSync(providersPath, 'utf8'));
const list = Array.isArray(registry) ? registry : registry.providers;
if (!Array.isArray(list) || !list.length) fail('providers.json has no providers array');
// Summary only: no secret values exist in providers.json; envKey is a NAME.
const summary = list.map((p) => ({
  id: p.id, name: p.name, category: p.category, status: p.status,
  signup: p.signup || null, free: p.free || null, envKey: p.envKey || null,
  baseUrl: p.baseUrl || null,
  models: (p.models || []).map((m) => ({ id: m.id, kind: m.kind })),
}));

const extraRegistry = JSON.parse(readFileSync(extraToolsPath, 'utf8'));
const extraList = Array.isArray(extraRegistry) ? extraRegistry : extraRegistry.tools;
if (!Array.isArray(extraList) || !extraList.length) fail('extra-tools.json has no tools array');
// Summary only: envKey is a NAME, never a value.
const extraSummary = extraList.map((t) => ({
  id: t.id, name_ar: t.name_ar, name_en: t.name_en, category: t.category,
  status: t.status, envKey: t.envKey || null, signup: t.signup || null,
  free: t.free || null, description_ar: t.description_ar || null,
}));

const SPA_MARKER = '/*__SPA_HTML__*/ null';
const PROVIDERS_MARKER = '/*__PROVIDERS__*/ []';
const EXTRA_TOOLS_MARKER = '/*__EXTRA_TOOLS__*/ []';
if (!src.includes(SPA_MARKER)) fail(`SPA marker not found in ${workerSrc}`);
if (!src.includes(PROVIDERS_MARKER)) fail(`PROVIDERS marker not found in ${workerSrc}`);
if (!src.includes(EXTRA_TOOLS_MARKER)) fail(`EXTRA_TOOLS marker not found in ${workerSrc}`);

src = src.replace(SPA_MARKER, () => JSON.stringify(spa));
src = src.replace(PROVIDERS_MARKER, () => JSON.stringify(summary));
src = src.replace(EXTRA_TOOLS_MARKER, () => JSON.stringify(extraSummary));

mkdirSync(outDir, { recursive: true });
writeFileSync(outFile, src);
console.log(`✓ built ${outFile}`);
console.log(`  SPA: ${spaPath} (${Buffer.byteLength(spa)} bytes)`);
console.log(`  providers embedded: ${summary.length}`);
console.log(`  extra tools embedded: ${extraSummary.length}`);
console.log(`  bundle size: ${Buffer.byteLength(src)} bytes`);
