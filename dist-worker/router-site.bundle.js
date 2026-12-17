// وكيل TAKER — Phase 2 public site + API (single Cloudflare Worker).
//
// Serves: embedded SPA (injected at build time by scripts/build-worker.mjs),
// JSON API backed by D1 (binding DB), models via Workers AI (binding AI),
// and a cron scheduled() handler (every minute) for recurring tasks.
//
// Secrets (env): SESSION_SECRET, BYOK_ENCRYPTION_KEY (base64, 32 bytes;
// if missing, derived from SESSION_SECRET via SHA-256 — see byokKey()),
// ADMIN_TOKEN. Optional: CONNECT_SECRET (connect-link HMAC; falls back to
// SESSION_SECRET), provider/tool keys (OPENROUTER_API_KEY, GROQ_API_KEY,
// OCR_API_KEY, TELEGRAM_BOT_TOKEN, GITHUB_TOKEN, GMAIL_ACCESS_TOKEN, ...),
// GOOGLE/GITHUB_CLIENT_ID+SECRET (OAuth connect), SDG_PER_USD (default
// 12500, labeled manual rate), MYMEMORY_EMAIL, TELEGRAM_BOT_USERNAME.
//
// Extra agent tools (weather/prayer/currency/translate/news/places/memory/
// calendar/reminder/csv/document/image + key-gated ocr/stt/email/telegram/
// github) run via POST /api/tools, Arabic chat intents, and MCP tools/call.
// Connect-link system: signed expiring links + Arabic /connect/:code page,
// webhooks (HMAC), MCP endpoint (bearer token, hash stored), REST connectors
// (SSRF-guarded), Google/GitHub OAuth. Secrets AES-GCM, masked, audited
// without secret values. Public GET /status reports version/uptime/providers.
//
// Honest limits (by design, documented for users/admin):
// - "Cloud computer" for public users = per-user files in D1 only
//   (256KB/file, 100 files/user). NO shell/code execution for public users:
//   a shared Worker cannot safely sandbox arbitrary code. Owner-only Node
//   build (Phase 1) keeps the real terminal.
// - Agent tools in chat are explicit Arabic intents + augmentation, not a
//   full autonomous tool loop: web search, fetch+read a URL, image
//   generation, file/task commands, extra tools (طقس/صلاة/عملات/ترجمة/
//   ذاكرة/مواعيد/تذكير/أخبار/أماكن) and connect-link commands
//   (اصنع لي رابط ربط X). No browser clicking/login for public users.
// - Email verification is NOT implemented (no SMTP available): accounts are
//   usable immediately; abuse is limited by rate limits, honeypot,
//   disposable-email blocklist and admin suspension.
// - SSRF guard blocks private/localhost/metadata hostnames and re-validates
//   redirects, but cannot fully prevent DNS-rebinding to a public name that
//   resolves privately (Workers fetch resolves DNS itself).
// - Rate limits are D1 counters (best effort under concurrency).

const SPA_HTML = "<!DOCTYPE html>\n<html lang=\"ar\" dir=\"rtl\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\">\n<meta name=\"description\" content=\"وكيل TAKER — موقع ربط وكيل TAKER بأي خدمة: روابط ربط، مزودو نماذج، أدوات، قنوات، ويبهوك وMCP.\">\n<meta name=\"theme-color\" content=\"#071426\">\n<link rel=\"icon\" type=\"image/png\" href=\"data:image/png;base64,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\">\n<link rel=\"apple-touch-icon\" href=\"data:image/png;base64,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\">\n<title>وكيل TAKER</title>\n<style>\n:root{--bg:#071426;--bg2:#0a1d36;--card:#0d2442;--card2:#102c4f;--line:#1c3d63;--text:#eef6ff;--muted:#a9c0d8;--cyan:#22d3ee;--green:#34d399;--amber:#fbbf24;--red:#fb7185;--radius:16px}\n*{box-sizing:border-box}html{scroll-behavior:smooth}body{margin:0;background:radial-gradient(900px 500px at 85% -10%,#123a66 0,transparent 60%),radial-gradient(700px 420px at 0 10%,#063b3a 0,transparent 55%),var(--bg);color:var(--text);font-family:system-ui,-apple-system,\"Segoe UI\",Tahoma,Arial,sans-serif;line-height:1.65}\na{color:var(--cyan);text-decoration:none}a:hover{text-decoration:underline}\nbutton,input,textarea,select{font:inherit;color:inherit}\n.wrap{max-width:1120px;margin:0 auto;padding:0 16px}\nheader{position:sticky;top:0;z-index:50;background:rgba(7,20,38,.92);backdrop-filter:blur(10px);border-bottom:1px solid var(--line)}\n.nav{display:flex;align-items:center;gap:14px;min-height:62px}\n.brand{display:flex;align-items:center;gap:10px;font-weight:900;font-size:19px;color:var(--text);letter-spacing:.2px}\n.brand small{display:block;font-size:11px;color:var(--muted);font-weight:600;line-height:1.2}\n.brand:hover{text-decoration:none}\n.navlinks{display:flex;gap:16px;margin-inline-start:14px}\n.navlinks a{color:var(--muted);font-size:14px;font-weight:700}\n.spacer{flex:1}\n.btn{display:inline-flex;align-items:center;justify-content:center;gap:7px;border:1px solid var(--line);background:var(--card);color:var(--text);padding:8px 14px;border-radius:11px;font-size:14px;font-weight:800;cursor:pointer;min-height:38px}\n.btn:hover{border-color:var(--cyan);text-decoration:none}\n.btn.primary{background:linear-gradient(135deg,var(--cyan),var(--green));color:#04202b;border-color:transparent}\n.btn.ghost{background:transparent}\n.btn.danger{border-color:#5b2436;color:#fda4af}\n.btn.small{padding:5px 10px;min-height:32px;font-size:13px;border-radius:9px}\n.btn:disabled{opacity:.55;cursor:not-allowed}\n.btn svg,.ic{width:17px;height:17px;flex:none}\n.hero{padding:54px 0 34px;display:grid;grid-template-columns:1.15fr .85fr;gap:34px;align-items:center}\n.badge{display:inline-flex;gap:7px;align-items:center;border:1px solid var(--line);background:rgba(34,211,238,.08);color:#a5f3fc;padding:5px 11px;border-radius:999px;font-size:13px;font-weight:800}\nh1{font-size:clamp(32px,6vw,54px);line-height:1.18;margin:16px 0 12px}\nh1 .grad{background:linear-gradient(90deg,var(--cyan),var(--green));-webkit-background-clip:text;background-clip:text;color:transparent}\n.lead{color:var(--muted);font-size:17px;max-width:620px;margin:0 0 22px}\n.cta{display:flex;gap:10px;flex-wrap:wrap}\n.cta .btn{padding:12px 20px;font-size:15px}\n.note{color:var(--muted);font-size:13px;margin-top:12px}\n.hero-card{background:linear-gradient(160deg,var(--card2),var(--card));border:1px solid var(--line);border-radius:22px;padding:24px;box-shadow:0 24px 60px rgba(0,0,0,.35)}\n.hero-card .robot{display:flex;justify-content:center;padding:6px 0 14px}\n.mini{display:flex;gap:10px;align-items:flex-start;padding:11px 0;border-top:1px solid var(--line)}\n.mini b{display:block;font-size:14px}.mini span{color:var(--muted);font-size:13px}\n.mini .ic{color:var(--green);margin-top:3px}\nsection{padding:38px 0}\nh2{font-size:clamp(24px,4vw,34px);margin:0 0 8px;line-height:1.3}\n.sub{color:var(--muted);margin:0 0 22px;max-width:720px}\n.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:14px}\n.grid2{display:grid;grid-template-columns:repeat(2,1fr);gap:14px}\n.card{background:linear-gradient(165deg,var(--card2),var(--card));border:1px solid var(--line);border-radius:var(--radius);padding:20px}\n.card h3{margin:12px 0 6px;font-size:17px}\n.card p{color:var(--muted);font-size:14px;margin:0}\n.iconbox{width:44px;height:44px;border-radius:12px;display:grid;place-items:center;background:rgba(34,211,238,.12);color:var(--cyan)}\n.iconbox svg{width:23px;height:23px}\n.steps{display:grid;grid-template-columns:repeat(3,1fr);gap:14px;counter-reset:s}\n.step{background:var(--card);border:1px solid var(--line);border-radius:var(--radius);padding:20px}\n.step::before{counter-increment:s;content:counter(s);display:grid;place-items:center;width:34px;height:34px;border-radius:50%;background:linear-gradient(135deg,var(--cyan),var(--green));color:#04202b;font-weight:900;margin-bottom:12px}\n.step h3{margin:0 0 6px;font-size:16px}.step p{color:var(--muted);font-size:14px;margin:0}\n.plans{display:grid;grid-template-columns:repeat(4,1fr);gap:14px;align-items:stretch}\n.plan{background:linear-gradient(165deg,var(--card2),var(--card));border:1px solid var(--line);border-radius:18px;padding:22px;display:flex;flex-direction:column}\n.plan.pop{border-color:var(--cyan);box-shadow:0 0 0 1px var(--cyan),0 18px 44px rgba(34,211,238,.14)}\n.plan .tag{align-self:flex-start;background:rgba(52,211,153,.14);color:#6ee7b7;font-size:12px;font-weight:900;padding:3px 9px;border-radius:999px}\n.plan h3{margin:10px 0 2px;font-size:18px}\n.price{font-size:34px;font-weight:900;line-height:1.2}\n.price small{font-size:14px;color:var(--muted);font-weight:700}\n.sdg{color:var(--muted);font-size:14px;margin-bottom:14px}\n.plan ul{list-style:none;padding:0;margin:0 0 18px;display:grid;gap:8px;color:var(--muted);font-size:14px}\n.plan li{display:flex;gap:8px}.plan li .ic{color:var(--green);width:16px;height:16px;margin-top:4px}\n.plan .btn{margin-top:auto}\n.faq details{background:var(--card);border:1px solid var(--line);border-radius:13px;padding:15px 18px;margin-bottom:10px}\n.faq summary{cursor:pointer;font-weight:800}\n.faq p{color:var(--muted);font-size:14px;margin:8px 0 0}\nfooter{border-top:1px solid var(--line);padding:28px 0 40px;color:var(--muted);font-size:14px}\n.foot{display:flex;gap:18px;flex-wrap:wrap;align-items:center}\n.panel{max-width:460px;margin:44px auto;background:linear-gradient(165deg,var(--card2),var(--card));border:1px solid var(--line);border-radius:20px;padding:26px}\n.panel.wide{max-width:820px}\n.panel h2{font-size:26px}\n.field{margin-bottom:14px}\n.field label{display:block;font-size:14px;font-weight:800;margin-bottom:6px}\n.field input,.field textarea,.field select{width:100%;background:#081a30;border:1px solid var(--line);border-radius:11px;padding:11px 12px;outline:none}\n.field input:focus,.field textarea:focus,.field select:focus{border-color:var(--cyan)}\n.hint{color:var(--muted);font-size:13px}\n.err{background:rgba(251,113,133,.12);border:1px solid #5b2436;color:#fecdd3;border-radius:11px;padding:10px 13px;font-size:14px;margin-bottom:14px;display:none}\n.okbox{background:rgba(52,211,153,.12);border:1px solid #14532d;color:#bbf7d0;border-radius:11px;padding:10px 13px;font-size:14px;margin-bottom:14px;display:none}\n.check{display:flex;gap:9px;align-items:flex-start;font-size:14px;color:var(--muted);margin:12px 0}\n.check input{margin-top:5px;width:17px;height:17px;accent-color:var(--green)}\n.hp{position:absolute!important;left:-9999px!important;width:1px;height:1px;opacity:0}\n.legal h3{margin:22px 0 6px}.legal p,.legal li{color:var(--muted);font-size:15px}\n.dash{padding:26px 0 50px}\n.dash-head{display:flex;gap:14px;align-items:center;flex-wrap:wrap;margin-bottom:16px}\n.dash-head h2{margin:0;font-size:26px}\n.chip{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--line);background:var(--card);border-radius:999px;padding:4px 11px;font-size:13px;font-weight:800;color:var(--muted)}\n.chip.live{color:#6ee7b7;border-color:#14532d}.chip.key{color:#fcd34d;border-color:#713f12}.chip.tap{color:#a5f3fc;border-color:#164e63}.chip.ext{color:#c4b5fd;border-color:#4c1d95}\n.tabs{display:flex;gap:8px;overflow-x:auto;padding-bottom:8px;margin-bottom:16px;scrollbar-width:none}\n.tabs::-webkit-scrollbar{display:none}\n.tab{flex:none;display:inline-flex;gap:7px;align-items:center;border:1px solid var(--line);background:var(--card);color:var(--muted);padding:8px 14px;border-radius:11px;font-weight:800;font-size:14px;cursor:pointer}\n.tab.active{background:linear-gradient(135deg,var(--cyan),var(--green));color:#04202b;border-color:transparent}\n.tab svg{width:16px;height:16px}\n.chatbox{background:var(--card);border:1px solid var(--line);border-radius:18px;display:flex;flex-direction:column;min-height:520px;overflow:hidden}\n.msgs{flex:1;overflow-y:auto;padding:18px;display:flex;flex-direction:column;gap:12px;max-height:58vh}\n.msg{max-width:86%;padding:12px 15px;border-radius:16px;white-space:pre-wrap;word-break:break-word;font-size:15px}\n.msg.user{align-self:flex-end;background:linear-gradient(135deg,#0e7490,#047857);color:#fff;border-end-end-radius:5px}\n[dir=\"rtl\"] .msg.user{align-self:flex-start}\n.msg.assistant{align-self:flex-start;background:#081a30;border:1px solid var(--line);border-end-start-radius:5px}\n[dir=\"rtl\"] .msg.assistant{align-self:flex-end}\n.msg .meta{display:block;font-size:11px;opacity:.75;margin-top:7px}\n.empty{color:var(--muted);text-align:center;padding:36px 16px}\n.quick{display:flex;gap:8px;flex-wrap:wrap;padding:12px 14px 0}\n.qchip{border:1px solid var(--line);background:#081a30;color:#a5f3fc;border-radius:999px;padding:6px 12px;font-size:13px;font-weight:800;cursor:pointer;display:inline-flex;gap:6px;align-items:center}\n.qchip:hover{border-color:var(--cyan)}.qchip svg{width:14px;height:14px}\n.composer{display:flex;gap:9px;padding:14px;border-top:1px solid var(--line);align-items:flex-end}\n.composer textarea{flex:1;background:#081a30;border:1px solid var(--line);border-radius:12px;padding:11px 12px;resize:vertical;min-height:46px;max-height:140px;outline:none}\n.composer textarea:focus{border-color:var(--cyan)}\n.caps{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 14px}\n.spin{width:16px;height:16px;border:2px solid rgba(255,255,255,.35);border-top-color:#fff;border-radius:50%;animation:sp .7s linear infinite;display:inline-block}\n@keyframes sp{to{transform:rotate(360deg)}}\n.bar{height:12px;background:#081a30;border:1px solid var(--line);border-radius:999px;overflow:hidden}\n.bar i{display:block;height:100%;background:linear-gradient(90deg,var(--cyan),var(--green));border-radius:999px;transition:width .4s}\n.row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}\n.row.between{justify-content:space-between}\n.list{display:grid;gap:11px}\n.item{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:15px 16px}\n.item h4{margin:0 0 4px;font-size:15px;word-break:break-word}\n.item p{margin:0;color:var(--muted);font-size:13px;word-break:break-word}\n.actions{display:flex;gap:7px;flex-wrap:wrap}\n.iconbtn{display:inline-grid;place-items:center;width:34px;height:34px;border-radius:9px;border:1px solid var(--line);background:#081a30;color:var(--muted);cursor:pointer}\n.iconbtn:hover{color:var(--cyan);border-color:var(--cyan)}\n.iconbtn.danger:hover{color:#fda4af;border-color:#5b2436}\n.iconbtn svg{width:16px;height:16px}\n.iconbtn:disabled{opacity:.5;cursor:not-allowed}\ntable{width:100%;border-collapse:collapse;font-size:14px}\nth,td{padding:10px 9px;border-bottom:1px solid var(--line);text-align:start;vertical-align:middle;word-break:break-word}\nth{color:var(--muted);font-size:13px}\n.tablewrap{overflow-x:auto;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:6px 12px}\nselect.plan-sel{background:#081a30;border:1px solid var(--line);border-radius:9px;padding:6px 8px}\n.editor{width:100%;min-height:340px;background:#061527;border:1px solid var(--line);border-radius:13px;padding:14px;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:13px;direction:ltr;text-align:left;outline:none}\n.editor:focus{border-color:var(--cyan)}\n.pathbar{display:flex;gap:7px;align-items:center;flex-wrap:wrap;color:var(--muted);font-size:14px;margin-bottom:12px;direction:ltr}\n.pathbar button{background:none;border:0;color:var(--cyan);cursor:pointer;font-weight:800;padding:2px}\n.hubgrid{display:grid;grid-template-columns:repeat(4,1fr);gap:11px;margin-bottom:16px}.codebox{background:#061527;border:1px solid var(--line);border-radius:13px;padding:14px;overflow-x:auto;direction:ltr;text-align:left;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12.5px;white-space:pre;color:#a5f3fc}.qrbox{display:flex;justify-content:center;padding:12px}.qrbox img,.qrbox canvas,.qrbox table{background:#fff;padding:8px;border-radius:12px}.searchbar{display:flex;gap:9px;flex-wrap:wrap;margin-bottom:14px}.searchbar input,.searchbar select{flex:1;min-width:160px;background:#081a30;border:1px solid var(--line);border-radius:11px;padding:10px 12px}@media(max-width:700px){.hubgrid{grid-template-columns:1fr 1fr}}\n.toast{position:fixed;bottom:18px;inset-inline:16px;max-width:520px;margin:auto;background:#0d2b1f;border:1px solid #14532d;color:#bbf7d0;border-radius:13px;padding:12px 16px;font-weight:800;z-index:99;display:none;box-shadow:0 18px 44px rgba(0,0,0,.45)}\n.toast.bad{background:#2b0d16;border-color:#5b2436;color:#fecdd3}\n.counters{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-bottom:16px}\n.counter{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px;text-align:center}\n.counter b{font-size:28px;display:block;line-height:1.2}\n.counter span{color:var(--muted);font-size:13px;font-weight:800}\n.prov-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:11px}\n.prov{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:15px 16px}\n.prov h4{margin:0;font-size:15px}\n.prov p{margin:5px 0 0;color:var(--muted);font-size:13px;word-break:break-word}\n.kv{display:grid;grid-template-columns:170px 1fr;gap:9px 14px;font-size:14px}\n.kv dt{color:var(--muted);font-weight:800}.kv dd{margin:0;word-break:break-word}\n@media(max-width:900px){.hero{grid-template-columns:1fr;padding-top:36px}.grid,.steps{grid-template-columns:1fr 1fr}.plans{grid-template-columns:1fr 1fr}.navlinks{display:none}}\n@media(max-width:600px){.grid,.grid2,.steps,.plans,.prov-grid{grid-template-columns:1fr}.counters{grid-template-columns:1fr 1fr 1fr;gap:8px}.counter b{font-size:22px}.msg{max-width:94%}.panel{margin:24px 0;padding:20px}.kv{grid-template-columns:1fr}.kv dt{margin-top:6px}.brand small{display:none}.btn{padding:8px 11px}}\n\n/* Pally-style visual language, TAKER identity */\n:root{--bg:#faf6ec;--bg2:#f3ecdc;--card:#fffdf7;--card2:#ffffff;--line:#e7ddc8;--text:#1d1a14;--muted:#6f675a;--cyan:#0e7490;--green:#128c4b;--radius:18px}\nbody{background:var(--bg);color:var(--text)}\nheader{background:rgba(250,246,236,.94);border-bottom:1px solid var(--line)}\nh1,h2{font-family:Georgia,\"Times New Roman\",serif;font-weight:600;letter-spacing:-.01em}\n[dir=\"rtl\"] h1,[dir=\"rtl\"] h2{font-family:\"Segoe UI\",Tahoma,system-ui,sans-serif;font-weight:800}\n.btn{border-radius:999px;background:#fff;border-color:#d9cdb2;color:var(--text)}\n.btn.primary{background:#1d1a14;color:#faf6ec;border-color:#1d1a14}\n.btn.primary:hover{background:#128c4b;border-color:#128c4b}\n.badge{background:#fff;border-color:#d9cdb2;color:#6f675a}\n.card,.step,.plan,.item,.prov,.counter,.panel,.chatbox,.tablewrap{background:var(--card);border-color:var(--line);box-shadow:0 1px 0 rgba(29,26,20,.04)}\n.hero{grid-template-columns:1fr;text-align:center;padding:64px 0 20px;gap:18px}\n.hero .lead{margin-inline:auto}\n.hero .cta{justify-content:center}\n.hero h1{font-size:clamp(38px,7vw,68px);line-height:1.12}\nh1 .grad{background:none;-webkit-text-fill-color:currentColor;color:#128c4b}\nsection{padding:44px 0}\nsection>h2{text-align:center}\nsection>.sub{text-align:center;margin-inline:auto}\n.vignettes{display:grid;grid-template-columns:repeat(3,1fr);gap:14px;margin:26px 0 8px;text-align:start}\n.vig{background:#fff;border:1px solid var(--line);border-radius:22px;padding:18px}\n.vig .time{font-size:13px;font-weight:800;color:var(--muted);margin-bottom:12px}\n.bub{max-width:92%;padding:9px 13px;border-radius:17px;font-size:14.5px;margin:7px 0;line-height:1.55}\n.bub.me{background:#dcf5e3;margin-inline-start:auto;border-end-end-radius:5px}\n.bub.agent{background:#f1ead9;border-end-start-radius:5px}\n.bub b{color:#128c4b}\n.onenum{text-align:center}\n.onenum .num{font-size:clamp(26px,5vw,40px);font-weight:900;direction:ltr;unicode-bidi:embed}\n.receipt{max-width:520px;margin:0 auto;background:#fff;border:1px solid var(--line);border-radius:6px;padding:26px;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:14px;box-shadow:0 14px 34px rgba(29,26,20,.08)}\n.receipt .rrow{display:flex;justify-content:space-between;gap:14px;padding:6px 0;border-bottom:1px dashed #e7ddc8}\n.receipt .rtot{font-weight:900;font-size:17px;border-bottom:0;border-top:2px solid #1d1a14;margin-top:8px;padding-top:12px}\n.privgrid{display:grid;grid-template-columns:repeat(3,1fr);gap:14px}\n.finalcta{text-align:center;padding:64px 0}\n.finalcta h2{font-size:clamp(34px,6vw,56px)}\n.field input,.field textarea,.field select,.composer textarea,.searchbar input,.searchbar select,select.plan-sel{background:#fff;border-color:#d9cdb2;color:var(--text)}\n.msg.assistant{background:#f1ead9;border-color:var(--line)}\n.msg.user{background:#128c4b}\n.qchip{background:#fff;color:#0e7490}\n.codebox{background:#1d1a14;color:#a5f3fc}\n.iconbox{background:#eef7f0;color:#128c4b}\n.tab{background:#fff}.tab.active{background:#1d1a14;color:#faf6ec}\n.chip{background:#fff}\nfooter{border-top:1px solid var(--line)}\n@media(max-width:900px){.vignettes,.privgrid{grid-template-columns:1fr}}\n</style>\n</head>\n<body>\n<header><div class=\"wrap nav\" id=\"topnav\"></div></header>\n<main id=\"app\" class=\"wrap\"></main>\n<div class=\"toast\" id=\"toast\" role=\"status\"></div>\n<script>\n/* qrcode-generator (MIT) by Kazuhiko Arase - local QR, no third-party service */\n//---------------------------------------------------------------------\n//\n// QR Code Generator for JavaScript\n//\n// Copyright (c) 2009 Kazuhiko Arase\n//\n// URL: http://www.d-project.com/\n//\n// Licensed under the MIT license:\n//  http://www.opensource.org/licenses/mit-license.php\n//\n// The word 'QR Code' is registered trademark of\n// DENSO WAVE INCORPORATED\n//  http://www.denso-wave.com/qrcode/faqpatent-e.html\n//\n//---------------------------------------------------------------------\n\nvar qrcode = function() {\n\n  //---------------------------------------------------------------------\n  // qrcode\n  //---------------------------------------------------------------------\n\n  /**\n   * qrcode\n   * @param typeNumber 1 to 40\n   * @param errorCorrectionLevel 'L','M','Q','H'\n   */\n  var qrcode = function(typeNumber, errorCorrectionLevel) {\n\n    var PAD0 = 0xEC;\n    var PAD1 = 0x11;\n\n    var _typeNumber = typeNumber;\n    var _errorCorrectionLevel = QRErrorCorrectionLevel[errorCorrectionLevel];\n    var _modules = null;\n    var _moduleCount = 0;\n    var _dataCache = null;\n    var _dataList = [];\n\n    var _this = {};\n\n    var makeImpl = function(test, maskPattern) {\n\n      _moduleCount = _typeNumber * 4 + 17;\n      _modules = function(moduleCount) {\n        var modules = new Array(moduleCount);\n        for (var row = 0; row < moduleCount; row += 1) {\n          modules[row] = new Array(moduleCount);\n          for (var col = 0; col < moduleCount; col += 1) {\n            modules[row][col] = null;\n          }\n        }\n        return modules;\n      }(_moduleCount);\n\n      setupPositionProbePattern(0, 0);\n      setupPositionProbePattern(_moduleCount - 7, 0);\n      setupPositionProbePattern(0, _moduleCount - 7);\n      setupPositionAdjustPattern();\n      setupTimingPattern();\n      setupTypeInfo(test, maskPattern);\n\n      if (_typeNumber >= 7) {\n        setupTypeNumber(test);\n      }\n\n      if (_dataCache == null) {\n        _dataCache = createData(_typeNumber, _errorCorrectionLevel, _dataList);\n      }\n\n      mapData(_dataCache, maskPattern);\n    };\n\n    var setupPositionProbePattern = function(row, col) {\n\n      for (var r = -1; r <= 7; r += 1) {\n\n        if (row + r <= -1 || _moduleCount <= row + r) continue;\n\n        for (var c = -1; c <= 7; c += 1) {\n\n          if (col + c <= -1 || _moduleCount <= col + c) continue;\n\n          if ( (0 <= r && r <= 6 && (c == 0 || c == 6) )\n              || (0 <= c && c <= 6 && (r == 0 || r == 6) )\n              || (2 <= r && r <= 4 && 2 <= c && c <= 4) ) {\n            _modules[row + r][col + c] = true;\n          } else {\n            _modules[row + r][col + c] = false;\n          }\n        }\n      }\n    };\n\n    var getBestMaskPattern = function() {\n\n      var minLostPoint = 0;\n      var pattern = 0;\n\n      for (var i = 0; i < 8; i += 1) {\n\n        makeImpl(true, i);\n\n        var lostPoint = QRUtil.getLostPoint(_this);\n\n        if (i == 0 || minLostPoint > lostPoint) {\n          minLostPoint = lostPoint;\n          pattern = i;\n        }\n      }\n\n      return pattern;\n    };\n\n    var setupTimingPattern = function() {\n\n      for (var r = 8; r < _moduleCount - 8; r += 1) {\n        if (_modules[r][6] != null) {\n          continue;\n        }\n        _modules[r][6] = (r % 2 == 0);\n      }\n\n      for (var c = 8; c < _moduleCount - 8; c += 1) {\n        if (_modules[6][c] != null) {\n          continue;\n        }\n        _modules[6][c] = (c % 2 == 0);\n      }\n    };\n\n    var setupPositionAdjustPattern = function() {\n\n      var pos = QRUtil.getPatternPosition(_typeNumber);\n\n      for (var i = 0; i < pos.length; i += 1) {\n\n        for (var j = 0; j < pos.length; j += 1) {\n\n          var row = pos[i];\n          var col = pos[j];\n\n          if (_modules[row][col] != null) {\n            continue;\n          }\n\n          for (var r = -2; r <= 2; r += 1) {\n\n            for (var c = -2; c <= 2; c += 1) {\n\n              if (r == -2 || r == 2 || c == -2 || c == 2\n                  || (r == 0 && c == 0) ) {\n                _modules[row + r][col + c] = true;\n              } else {\n                _modules[row + r][col + c] = false;\n              }\n            }\n          }\n        }\n      }\n    };\n\n    var setupTypeNumber = function(test) {\n\n      var bits = QRUtil.getBCHTypeNumber(_typeNumber);\n\n      for (var i = 0; i < 18; i += 1) {\n        var mod = (!test && ( (bits >> i) & 1) == 1);\n        _modules[Math.floor(i / 3)][i % 3 + _moduleCount - 8 - 3] = mod;\n      }\n\n      for (var i = 0; i < 18; i += 1) {\n        var mod = (!test && ( (bits >> i) & 1) == 1);\n        _modules[i % 3 + _moduleCount - 8 - 3][Math.floor(i / 3)] = mod;\n      }\n    };\n\n    var setupTypeInfo = function(test, maskPattern) {\n\n      var data = (_errorCorrectionLevel << 3) | maskPattern;\n      var bits = QRUtil.getBCHTypeInfo(data);\n\n      // vertical\n      for (var i = 0; i < 15; i += 1) {\n\n        var mod = (!test && ( (bits >> i) & 1) == 1);\n\n        if (i < 6) {\n          _modules[i][8] = mod;\n        } else if (i < 8) {\n          _modules[i + 1][8] = mod;\n        } else {\n          _modules[_moduleCount - 15 + i][8] = mod;\n        }\n      }\n\n      // horizontal\n      for (var i = 0; i < 15; i += 1) {\n\n        var mod = (!test && ( (bits >> i) & 1) == 1);\n\n        if (i < 8) {\n          _modules[8][_moduleCount - i - 1] = mod;\n        } else if (i < 9) {\n          _modules[8][15 - i - 1 + 1] = mod;\n        } else {\n          _modules[8][15 - i - 1] = mod;\n        }\n      }\n\n      // fixed module\n      _modules[_moduleCount - 8][8] = (!test);\n    };\n\n    var mapData = function(data, maskPattern) {\n\n      var inc = -1;\n      var row = _moduleCount - 1;\n      var bitIndex = 7;\n      var byteIndex = 0;\n      var maskFunc = QRUtil.getMaskFunction(maskPattern);\n\n      for (var col = _moduleCount - 1; col > 0; col -= 2) {\n\n        if (col == 6) col -= 1;\n\n        while (true) {\n\n          for (var c = 0; c < 2; c += 1) {\n\n            if (_modules[row][col - c] == null) {\n\n              var dark = false;\n\n              if (byteIndex < data.length) {\n                dark = ( ( (data[byteIndex] >>> bitIndex) & 1) == 1);\n              }\n\n              var mask = maskFunc(row, col - c);\n\n              if (mask) {\n                dark = !dark;\n              }\n\n              _modules[row][col - c] = dark;\n              bitIndex -= 1;\n\n              if (bitIndex == -1) {\n                byteIndex += 1;\n                bitIndex = 7;\n              }\n            }\n          }\n\n          row += inc;\n\n          if (row < 0 || _moduleCount <= row) {\n            row -= inc;\n            inc = -inc;\n            break;\n          }\n        }\n      }\n    };\n\n    var createBytes = function(buffer, rsBlocks) {\n\n      var offset = 0;\n\n      var maxDcCount = 0;\n      var maxEcCount = 0;\n\n      var dcdata = new Array(rsBlocks.length);\n      var ecdata = new Array(rsBlocks.length);\n\n      for (var r = 0; r < rsBlocks.length; r += 1) {\n\n        var dcCount = rsBlocks[r].dataCount;\n        var ecCount = rsBlocks[r].totalCount - dcCount;\n\n        maxDcCount = Math.max(maxDcCount, dcCount);\n        maxEcCount = Math.max(maxEcCount, ecCount);\n\n        dcdata[r] = new Array(dcCount);\n\n        for (var i = 0; i < dcdata[r].length; i += 1) {\n          dcdata[r][i] = 0xff & buffer.getBuffer()[i + offset];\n        }\n        offset += dcCount;\n\n        var rsPoly = QRUtil.getErrorCorrectPolynomial(ecCount);\n        var rawPoly = qrPolynomial(dcdata[r], rsPoly.getLength() - 1);\n\n        var modPoly = rawPoly.mod(rsPoly);\n        ecdata[r] = new Array(rsPoly.getLength() - 1);\n        for (var i = 0; i < ecdata[r].length; i += 1) {\n          var modIndex = i + modPoly.getLength() - ecdata[r].length;\n          ecdata[r][i] = (modIndex >= 0)? modPoly.getAt(modIndex) : 0;\n        }\n      }\n\n      var totalCodeCount = 0;\n      for (var i = 0; i < rsBlocks.length; i += 1) {\n        totalCodeCount += rsBlocks[i].totalCount;\n      }\n\n      var data = new Array(totalCodeCount);\n      var index = 0;\n\n      for (var i = 0; i < maxDcCount; i += 1) {\n        for (var r = 0; r < rsBlocks.length; r += 1) {\n          if (i < dcdata[r].length) {\n            data[index] = dcdata[r][i];\n            index += 1;\n          }\n        }\n      }\n\n      for (var i = 0; i < maxEcCount; i += 1) {\n        for (var r = 0; r < rsBlocks.length; r += 1) {\n          if (i < ecdata[r].length) {\n            data[index] = ecdata[r][i];\n            index += 1;\n          }\n        }\n      }\n\n      return data;\n    };\n\n    var createData = function(typeNumber, errorCorrectionLevel, dataList) {\n\n      var rsBlocks = QRRSBlock.getRSBlocks(typeNumber, errorCorrectionLevel);\n\n      var buffer = qrBitBuffer();\n\n      for (var i = 0; i < dataList.length; i += 1) {\n        var data = dataList[i];\n        buffer.put(data.getMode(), 4);\n        buffer.put(data.getLength(), QRUtil.getLengthInBits(data.getMode(), typeNumber) );\n        data.write(buffer);\n      }\n\n      // calc num max data.\n      var totalDataCount = 0;\n      for (var i = 0; i < rsBlocks.length; i += 1) {\n        totalDataCount += rsBlocks[i].dataCount;\n      }\n\n      if (buffer.getLengthInBits() > totalDataCount * 8) {\n        throw 'code length overflow. ('\n          + buffer.getLengthInBits()\n          + '>'\n          + totalDataCount * 8\n          + ')';\n      }\n\n      // end code\n      if (buffer.getLengthInBits() + 4 <= totalDataCount * 8) {\n        buffer.put(0, 4);\n      }\n\n      // padding\n      while (buffer.getLengthInBits() % 8 != 0) {\n        buffer.putBit(false);\n      }\n\n      // padding\n      while (true) {\n\n        if (buffer.getLengthInBits() >= totalDataCount * 8) {\n          break;\n        }\n        buffer.put(PAD0, 8);\n\n        if (buffer.getLengthInBits() >= totalDataCount * 8) {\n          break;\n        }\n        buffer.put(PAD1, 8);\n      }\n\n      return createBytes(buffer, rsBlocks);\n    };\n\n    _this.addData = function(data, mode) {\n\n      mode = mode || 'Byte';\n\n      var newData = null;\n\n      switch(mode) {\n      case 'Numeric' :\n        newData = qrNumber(data);\n        break;\n      case 'Alphanumeric' :\n        newData = qrAlphaNum(data);\n        break;\n      case 'Byte' :\n        newData = qr8BitByte(data);\n        break;\n      case 'Kanji' :\n        newData = qrKanji(data);\n        break;\n      default :\n        throw 'mode:' + mode;\n      }\n\n      _dataList.push(newData);\n      _dataCache = null;\n    };\n\n    _this.isDark = function(row, col) {\n      if (row < 0 || _moduleCount <= row || col < 0 || _moduleCount <= col) {\n        throw row + ',' + col;\n      }\n      return _modules[row][col];\n    };\n\n    _this.getModuleCount = function() {\n      return _moduleCount;\n    };\n\n    _this.make = function() {\n      if (_typeNumber < 1) {\n        var typeNumber = 1;\n\n        for (; typeNumber < 40; typeNumber++) {\n          var rsBlocks = QRRSBlock.getRSBlocks(typeNumber, _errorCorrectionLevel);\n          var buffer = qrBitBuffer();\n\n          for (var i = 0; i < _dataList.length; i++) {\n            var data = _dataList[i];\n            buffer.put(data.getMode(), 4);\n            buffer.put(data.getLength(), QRUtil.getLengthInBits(data.getMode(), typeNumber) );\n            data.write(buffer);\n          }\n\n          var totalDataCount = 0;\n          for (var i = 0; i < rsBlocks.length; i++) {\n            totalDataCount += rsBlocks[i].dataCount;\n          }\n\n          if (buffer.getLengthInBits() <= totalDataCount * 8) {\n            break;\n          }\n        }\n\n        _typeNumber = typeNumber;\n      }\n\n      makeImpl(false, getBestMaskPattern() );\n    };\n\n    _this.createTableTag = function(cellSize, margin) {\n\n      cellSize = cellSize || 2;\n      margin = (typeof margin == 'undefined')? cellSize * 4 : margin;\n\n      var qrHtml = '';\n\n      qrHtml += '<table style=\"';\n      qrHtml += ' border-width: 0px; border-style: none;';\n      qrHtml += ' border-collapse: collapse;';\n      qrHtml += ' padding: 0px; margin: ' + margin + 'px;';\n      qrHtml += '\">';\n      qrHtml += '<tbody>';\n\n      for (var r = 0; r < _this.getModuleCount(); r += 1) {\n\n        qrHtml += '<tr>';\n\n        for (var c = 0; c < _this.getModuleCount(); c += 1) {\n          qrHtml += '<td style=\"';\n          qrHtml += ' border-width: 0px; border-style: none;';\n          qrHtml += ' border-collapse: collapse;';\n          qrHtml += ' padding: 0px; margin: 0px;';\n          qrHtml += ' width: ' + cellSize + 'px;';\n          qrHtml += ' height: ' + cellSize + 'px;';\n          qrHtml += ' background-color: ';\n          qrHtml += _this.isDark(r, c)? '#000000' : '#ffffff';\n          qrHtml += ';';\n          qrHtml += '\"/>';\n        }\n\n        qrHtml += '</tr>';\n      }\n\n      qrHtml += '</tbody>';\n      qrHtml += '</table>';\n\n      return qrHtml;\n    };\n\n    _this.createSvgTag = function(cellSize, margin, alt, title) {\n\n      var opts = {};\n      if (typeof arguments[0] == 'object') {\n        // Called by options.\n        opts = arguments[0];\n        // overwrite cellSize and margin.\n        cellSize = opts.cellSize;\n        margin = opts.margin;\n        alt = opts.alt;\n        title = opts.title;\n      }\n\n      cellSize = cellSize || 2;\n      margin = (typeof margin == 'undefined')? cellSize * 4 : margin;\n\n      // Compose alt property surrogate\n      alt = (typeof alt === 'string') ? {text: alt} : alt || {};\n      alt.text = alt.text || null;\n      alt.id = (alt.text) ? alt.id || 'qrcode-description' : null;\n\n      // Compose title property surrogate\n      title = (typeof title === 'string') ? {text: title} : title || {};\n      title.text = title.text || null;\n      title.id = (title.text) ? title.id || 'qrcode-title' : null;\n\n      var size = _this.getModuleCount() * cellSize + margin * 2;\n      var c, mc, r, mr, qrSvg='', rect;\n\n      rect = 'l' + cellSize + ',0 0,' + cellSize +\n        ' -' + cellSize + ',0 0,-' + cellSize + 'z ';\n\n      qrSvg += '<svg version=\"1.1\" xmlns=\"http://www.w3.org/2000/svg\"';\n      qrSvg += !opts.scalable ? ' width=\"' + size + 'px\" height=\"' + size + 'px\"' : '';\n      qrSvg += ' viewBox=\"0 0 ' + size + ' ' + size + '\" ';\n      qrSvg += ' preserveAspectRatio=\"xMinYMin meet\"';\n      qrSvg += (title.text || alt.text) ? ' role=\"img\" aria-labelledby=\"' +\n          escapeXml([title.id, alt.id].join(' ').trim() ) + '\"' : '';\n      qrSvg += '>';\n      qrSvg += (title.text) ? '<title id=\"' + escapeXml(title.id) + '\">' +\n          escapeXml(title.text) + '</title>' : '';\n      qrSvg += (alt.text) ? '<description id=\"' + escapeXml(alt.id) + '\">' +\n          escapeXml(alt.text) + '</description>' : '';\n      qrSvg += '<rect width=\"100%\" height=\"100%\" fill=\"white\" cx=\"0\" cy=\"0\"/>';\n      qrSvg += '<path d=\"';\n\n      for (r = 0; r < _this.getModuleCount(); r += 1) {\n        mr = r * cellSize + margin;\n        for (c = 0; c < _this.getModuleCount(); c += 1) {\n          if (_this.isDark(r, c) ) {\n            mc = c*cellSize+margin;\n            qrSvg += 'M' + mc + ',' + mr + rect;\n          }\n        }\n      }\n\n      qrSvg += '\" stroke=\"transparent\" fill=\"black\"/>';\n      qrSvg += '</svg>';\n\n      return qrSvg;\n    };\n\n    _this.createDataURL = function(cellSize, margin) {\n\n      cellSize = cellSize || 2;\n      margin = (typeof margin == 'undefined')? cellSize * 4 : margin;\n\n      var size = _this.getModuleCount() * cellSize + margin * 2;\n      var min = margin;\n      var max = size - margin;\n\n      return createDataURL(size, size, function(x, y) {\n        if (min <= x && x < max && min <= y && y < max) {\n          var c = Math.floor( (x - min) / cellSize);\n          var r = Math.floor( (y - min) / cellSize);\n          return _this.isDark(r, c)? 0 : 1;\n        } else {\n          return 1;\n        }\n      } );\n    };\n\n    _this.createImgTag = function(cellSize, margin, alt) {\n\n      cellSize = cellSize || 2;\n      margin = (typeof margin == 'undefined')? cellSize * 4 : margin;\n\n      var size = _this.getModuleCount() * cellSize + margin * 2;\n\n      var img = '';\n      img += '<img';\n      img += '\\u0020src=\"';\n      img += _this.createDataURL(cellSize, margin);\n      img += '\"';\n      img += '\\u0020width=\"';\n      img += size;\n      img += '\"';\n      img += '\\u0020height=\"';\n      img += size;\n      img += '\"';\n      if (alt) {\n        img += '\\u0020alt=\"';\n        img += escapeXml(alt);\n        img += '\"';\n      }\n      img += '/>';\n\n      return img;\n    };\n\n    var escapeXml = function(s) {\n      var escaped = '';\n      for (var i = 0; i < s.length; i += 1) {\n        var c = s.charAt(i);\n        switch(c) {\n        case '<': escaped += '&lt;'; break;\n        case '>': escaped += '&gt;'; break;\n        case '&': escaped += '&amp;'; break;\n        case '\"': escaped += '&quot;'; break;\n        default : escaped += c; break;\n        }\n      }\n      return escaped;\n    };\n\n    var _createHalfASCII = function(margin) {\n      var cellSize = 1;\n      margin = (typeof margin == 'undefined')? cellSize * 2 : margin;\n\n      var size = _this.getModuleCount() * cellSize + margin * 2;\n      var min = margin;\n      var max = size - margin;\n\n      var y, x, r1, r2, p;\n\n      var blocks = {\n        '██': '█',\n        '█ ': '▀',\n        ' █': '▄',\n        '  ': ' '\n      };\n\n      var blocksLastLineNoMargin = {\n        '██': '▀',\n        '█ ': '▀',\n        ' █': ' ',\n        '  ': ' '\n      };\n\n      var ascii = '';\n      for (y = 0; y < size; y += 2) {\n        r1 = Math.floor((y - min) / cellSize);\n        r2 = Math.floor((y + 1 - min) / cellSize);\n        for (x = 0; x < size; x += 1) {\n          p = '█';\n\n          if (min <= x && x < max && min <= y && y < max && _this.isDark(r1, Math.floor((x - min) / cellSize))) {\n            p = ' ';\n          }\n\n          if (min <= x && x < max && min <= y+1 && y+1 < max && _this.isDark(r2, Math.floor((x - min) / cellSize))) {\n            p += ' ';\n          }\n          else {\n            p += '█';\n          }\n\n          // Output 2 characters per pixel, to create full square. 1 character per pixels gives only half width of square.\n          ascii += (margin < 1 && y+1 >= max) ? blocksLastLineNoMargin[p] : blocks[p];\n        }\n\n        ascii += '\\n';\n      }\n\n      if (size % 2 && margin > 0) {\n        return ascii.substring(0, ascii.length - size - 1) + Array(size+1).join('▀');\n      }\n\n      return ascii.substring(0, ascii.length-1);\n    };\n\n    _this.createASCII = function(cellSize, margin) {\n      cellSize = cellSize || 1;\n\n      if (cellSize < 2) {\n        return _createHalfASCII(margin);\n      }\n\n      cellSize -= 1;\n      margin = (typeof margin == 'undefined')? cellSize * 2 : margin;\n\n      var size = _this.getModuleCount() * cellSize + margin * 2;\n      var min = margin;\n      var max = size - margin;\n\n      var y, x, r, p;\n\n      var white = Array(cellSize+1).join('██');\n      var black = Array(cellSize+1).join('  ');\n\n      var ascii = '';\n      var line = '';\n      for (y = 0; y < size; y += 1) {\n        r = Math.floor( (y - min) / cellSize);\n        line = '';\n        for (x = 0; x < size; x += 1) {\n          p = 1;\n\n          if (min <= x && x < max && min <= y && y < max && _this.isDark(r, Math.floor((x - min) / cellSize))) {\n            p = 0;\n          }\n\n          // Output 2 characters per pixel, to create full square. 1 character per pixels gives only half width of square.\n          line += p ? white : black;\n        }\n\n        for (r = 0; r < cellSize; r += 1) {\n          ascii += line + '\\n';\n        }\n      }\n\n      return ascii.substring(0, ascii.length-1);\n    };\n\n    _this.renderTo2dContext = function(context, cellSize) {\n      cellSize = cellSize || 2;\n      var length = _this.getModuleCount();\n      for (var row = 0; row < length; row++) {\n        for (var col = 0; col < length; col++) {\n          context.fillStyle = _this.isDark(row, col) ? 'black' : 'white';\n          context.fillRect(row * cellSize, col * cellSize, cellSize, cellSize);\n        }\n      }\n    }\n\n    return _this;\n  };\n\n  //---------------------------------------------------------------------\n  // qrcode.stringToBytes\n  //---------------------------------------------------------------------\n\n  qrcode.stringToBytesFuncs = {\n    'default' : function(s) {\n      var bytes = [];\n      for (var i = 0; i < s.length; i += 1) {\n        var c = s.charCodeAt(i);\n        bytes.push(c & 0xff);\n      }\n      return bytes;\n    }\n  };\n\n  qrcode.stringToBytes = qrcode.stringToBytesFuncs['default'];\n\n  //---------------------------------------------------------------------\n  // qrcode.createStringToBytes\n  //---------------------------------------------------------------------\n\n  /**\n   * @param unicodeData base64 string of byte array.\n   * [16bit Unicode],[16bit Bytes], ...\n   * @param numChars\n   */\n  qrcode.createStringToBytes = function(unicodeData, numChars) {\n\n    // create conversion map.\n\n    var unicodeMap = function() {\n\n      var bin = base64DecodeInputStream(unicodeData);\n      var read = function() {\n        var b = bin.read();\n        if (b == -1) throw 'eof';\n        return b;\n      };\n\n      var count = 0;\n      var unicodeMap = {};\n      while (true) {\n        var b0 = bin.read();\n        if (b0 == -1) break;\n        var b1 = read();\n        var b2 = read();\n        var b3 = read();\n        var k = String.fromCharCode( (b0 << 8) | b1);\n        var v = (b2 << 8) | b3;\n        unicodeMap[k] = v;\n        count += 1;\n      }\n      if (count != numChars) {\n        throw count + ' != ' + numChars;\n      }\n\n      return unicodeMap;\n    }();\n\n    var unknownChar = '?'.charCodeAt(0);\n\n    return function(s) {\n      var bytes = [];\n      for (var i = 0; i < s.length; i += 1) {\n        var c = s.charCodeAt(i);\n        if (c < 128) {\n          bytes.push(c);\n        } else {\n          var b = unicodeMap[s.charAt(i)];\n          if (typeof b == 'number') {\n            if ( (b & 0xff) == b) {\n              // 1byte\n              bytes.push(b);\n            } else {\n              // 2bytes\n              bytes.push(b >>> 8);\n              bytes.push(b & 0xff);\n            }\n          } else {\n            bytes.push(unknownChar);\n          }\n        }\n      }\n      return bytes;\n    };\n  };\n\n  //---------------------------------------------------------------------\n  // QRMode\n  //---------------------------------------------------------------------\n\n  var QRMode = {\n    MODE_NUMBER :    1 << 0,\n    MODE_ALPHA_NUM : 1 << 1,\n    MODE_8BIT_BYTE : 1 << 2,\n    MODE_KANJI :     1 << 3\n  };\n\n  //---------------------------------------------------------------------\n  // QRErrorCorrectionLevel\n  //---------------------------------------------------------------------\n\n  var QRErrorCorrectionLevel = {\n    L : 1,\n    M : 0,\n    Q : 3,\n    H : 2\n  };\n\n  //---------------------------------------------------------------------\n  // QRMaskPattern\n  //---------------------------------------------------------------------\n\n  var QRMaskPattern = {\n    PATTERN000 : 0,\n    PATTERN001 : 1,\n    PATTERN010 : 2,\n    PATTERN011 : 3,\n    PATTERN100 : 4,\n    PATTERN101 : 5,\n    PATTERN110 : 6,\n    PATTERN111 : 7\n  };\n\n  //---------------------------------------------------------------------\n  // QRUtil\n  //---------------------------------------------------------------------\n\n  var QRUtil = function() {\n\n    var PATTERN_POSITION_TABLE = [\n      [],\n      [6, 18],\n      [6, 22],\n      [6, 26],\n      [6, 30],\n      [6, 34],\n      [6, 22, 38],\n      [6, 24, 42],\n      [6, 26, 46],\n      [6, 28, 50],\n      [6, 30, 54],\n      [6, 32, 58],\n      [6, 34, 62],\n      [6, 26, 46, 66],\n      [6, 26, 48, 70],\n      [6, 26, 50, 74],\n      [6, 30, 54, 78],\n      [6, 30, 56, 82],\n      [6, 30, 58, 86],\n      [6, 34, 62, 90],\n      [6, 28, 50, 72, 94],\n      [6, 26, 50, 74, 98],\n      [6, 30, 54, 78, 102],\n      [6, 28, 54, 80, 106],\n      [6, 32, 58, 84, 110],\n      [6, 30, 58, 86, 114],\n      [6, 34, 62, 90, 118],\n      [6, 26, 50, 74, 98, 122],\n      [6, 30, 54, 78, 102, 126],\n      [6, 26, 52, 78, 104, 130],\n      [6, 30, 56, 82, 108, 134],\n      [6, 34, 60, 86, 112, 138],\n      [6, 30, 58, 86, 114, 142],\n      [6, 34, 62, 90, 118, 146],\n      [6, 30, 54, 78, 102, 126, 150],\n      [6, 24, 50, 76, 102, 128, 154],\n      [6, 28, 54, 80, 106, 132, 158],\n      [6, 32, 58, 84, 110, 136, 162],\n      [6, 26, 54, 82, 110, 138, 166],\n      [6, 30, 58, 86, 114, 142, 170]\n    ];\n    var G15 = (1 << 10) | (1 << 8) | (1 << 5) | (1 << 4) | (1 << 2) | (1 << 1) | (1 << 0);\n    var G18 = (1 << 12) | (1 << 11) | (1 << 10) | (1 << 9) | (1 << 8) | (1 << 5) | (1 << 2) | (1 << 0);\n    var G15_MASK = (1 << 14) | (1 << 12) | (1 << 10) | (1 << 4) | (1 << 1);\n\n    var _this = {};\n\n    var getBCHDigit = function(data) {\n      var digit = 0;\n      while (data != 0) {\n        digit += 1;\n        data >>>= 1;\n      }\n      return digit;\n    };\n\n    _this.getBCHTypeInfo = function(data) {\n      var d = data << 10;\n      while (getBCHDigit(d) - getBCHDigit(G15) >= 0) {\n        d ^= (G15 << (getBCHDigit(d) - getBCHDigit(G15) ) );\n      }\n      return ( (data << 10) | d) ^ G15_MASK;\n    };\n\n    _this.getBCHTypeNumber = function(data) {\n      var d = data << 12;\n      while (getBCHDigit(d) - getBCHDigit(G18) >= 0) {\n        d ^= (G18 << (getBCHDigit(d) - getBCHDigit(G18) ) );\n      }\n      return (data << 12) | d;\n    };\n\n    _this.getPatternPosition = function(typeNumber) {\n      return PATTERN_POSITION_TABLE[typeNumber - 1];\n    };\n\n    _this.getMaskFunction = function(maskPattern) {\n\n      switch (maskPattern) {\n\n      case QRMaskPattern.PATTERN000 :\n        return function(i, j) { return (i + j) % 2 == 0; };\n      case QRMaskPattern.PATTERN001 :\n        return function(i, j) { return i % 2 == 0; };\n      case QRMaskPattern.PATTERN010 :\n        return function(i, j) { return j % 3 == 0; };\n      case QRMaskPattern.PATTERN011 :\n        return function(i, j) { return (i + j) % 3 == 0; };\n      case QRMaskPattern.PATTERN100 :\n        return function(i, j) { return (Math.floor(i / 2) + Math.floor(j / 3) ) % 2 == 0; };\n      case QRMaskPattern.PATTERN101 :\n        return function(i, j) { return (i * j) % 2 + (i * j) % 3 == 0; };\n      case QRMaskPattern.PATTERN110 :\n        return function(i, j) { return ( (i * j) % 2 + (i * j) % 3) % 2 == 0; };\n      case QRMaskPattern.PATTERN111 :\n        return function(i, j) { return ( (i * j) % 3 + (i + j) % 2) % 2 == 0; };\n\n      default :\n        throw 'bad maskPattern:' + maskPattern;\n      }\n    };\n\n    _this.getErrorCorrectPolynomial = function(errorCorrectLength) {\n      var a = qrPolynomial([1], 0);\n      for (var i = 0; i < errorCorrectLength; i += 1) {\n        a = a.multiply(qrPolynomial([1, QRMath.gexp(i)], 0) );\n      }\n      return a;\n    };\n\n    _this.getLengthInBits = function(mode, type) {\n\n      if (1 <= type && type < 10) {\n\n        // 1 - 9\n\n        switch(mode) {\n        case QRMode.MODE_NUMBER    : return 10;\n        case QRMode.MODE_ALPHA_NUM : return 9;\n        case QRMode.MODE_8BIT_BYTE : return 8;\n        case QRMode.MODE_KANJI     : return 8;\n        default :\n          throw 'mode:' + mode;\n        }\n\n      } else if (type < 27) {\n\n        // 10 - 26\n\n        switch(mode) {\n        case QRMode.MODE_NUMBER    : return 12;\n        case QRMode.MODE_ALPHA_NUM : return 11;\n        case QRMode.MODE_8BIT_BYTE : return 16;\n        case QRMode.MODE_KANJI     : return 10;\n        default :\n          throw 'mode:' + mode;\n        }\n\n      } else if (type < 41) {\n\n        // 27 - 40\n\n        switch(mode) {\n        case QRMode.MODE_NUMBER    : return 14;\n        case QRMode.MODE_ALPHA_NUM : return 13;\n        case QRMode.MODE_8BIT_BYTE : return 16;\n        case QRMode.MODE_KANJI     : return 12;\n        default :\n          throw 'mode:' + mode;\n        }\n\n      } else {\n        throw 'type:' + type;\n      }\n    };\n\n    _this.getLostPoint = function(qrcode) {\n\n      var moduleCount = qrcode.getModuleCount();\n\n      var lostPoint = 0;\n\n      // LEVEL1\n\n      for (var row = 0; row < moduleCount; row += 1) {\n        for (var col = 0; col < moduleCount; col += 1) {\n\n          var sameCount = 0;\n          var dark = qrcode.isDark(row, col);\n\n          for (var r = -1; r <= 1; r += 1) {\n\n            if (row + r < 0 || moduleCount <= row + r) {\n              continue;\n            }\n\n            for (var c = -1; c <= 1; c += 1) {\n\n              if (col + c < 0 || moduleCount <= col + c) {\n                continue;\n              }\n\n              if (r == 0 && c == 0) {\n                continue;\n              }\n\n              if (dark == qrcode.isDark(row + r, col + c) ) {\n                sameCount += 1;\n              }\n            }\n          }\n\n          if (sameCount > 5) {\n            lostPoint += (3 + sameCount - 5);\n          }\n        }\n      };\n\n      // LEVEL2\n\n      for (var row = 0; row < moduleCount - 1; row += 1) {\n        for (var col = 0; col < moduleCount - 1; col += 1) {\n          var count = 0;\n          if (qrcode.isDark(row, col) ) count += 1;\n          if (qrcode.isDark(row + 1, col) ) count += 1;\n          if (qrcode.isDark(row, col + 1) ) count += 1;\n          if (qrcode.isDark(row + 1, col + 1) ) count += 1;\n          if (count == 0 || count == 4) {\n            lostPoint += 3;\n          }\n        }\n      }\n\n      // LEVEL3\n\n      for (var row = 0; row < moduleCount; row += 1) {\n        for (var col = 0; col < moduleCount - 6; col += 1) {\n          if (qrcode.isDark(row, col)\n              && !qrcode.isDark(row, col + 1)\n              &&  qrcode.isDark(row, col + 2)\n              &&  qrcode.isDark(row, col + 3)\n              &&  qrcode.isDark(row, col + 4)\n              && !qrcode.isDark(row, col + 5)\n              &&  qrcode.isDark(row, col + 6) ) {\n            lostPoint += 40;\n          }\n        }\n      }\n\n      for (var col = 0; col < moduleCount; col += 1) {\n        for (var row = 0; row < moduleCount - 6; row += 1) {\n          if (qrcode.isDark(row, col)\n              && !qrcode.isDark(row + 1, col)\n              &&  qrcode.isDark(row + 2, col)\n              &&  qrcode.isDark(row + 3, col)\n              &&  qrcode.isDark(row + 4, col)\n              && !qrcode.isDark(row + 5, col)\n              &&  qrcode.isDark(row + 6, col) ) {\n            lostPoint += 40;\n          }\n        }\n      }\n\n      // LEVEL4\n\n      var darkCount = 0;\n\n      for (var col = 0; col < moduleCount; col += 1) {\n        for (var row = 0; row < moduleCount; row += 1) {\n          if (qrcode.isDark(row, col) ) {\n            darkCount += 1;\n          }\n        }\n      }\n\n      var ratio = Math.abs(100 * darkCount / moduleCount / moduleCount - 50) / 5;\n      lostPoint += ratio * 10;\n\n      return lostPoint;\n    };\n\n    return _this;\n  }();\n\n  //---------------------------------------------------------------------\n  // QRMath\n  //---------------------------------------------------------------------\n\n  var QRMath = function() {\n\n    var EXP_TABLE = new Array(256);\n    var LOG_TABLE = new Array(256);\n\n    // initialize tables\n    for (var i = 0; i < 8; i += 1) {\n      EXP_TABLE[i] = 1 << i;\n    }\n    for (var i = 8; i < 256; i += 1) {\n      EXP_TABLE[i] = EXP_TABLE[i - 4]\n        ^ EXP_TABLE[i - 5]\n        ^ EXP_TABLE[i - 6]\n        ^ EXP_TABLE[i - 8];\n    }\n    for (var i = 0; i < 255; i += 1) {\n      LOG_TABLE[EXP_TABLE[i] ] = i;\n    }\n\n    var _this = {};\n\n    _this.glog = function(n) {\n\n      if (n < 1) {\n        throw 'glog(' + n + ')';\n      }\n\n      return LOG_TABLE[n];\n    };\n\n    _this.gexp = function(n) {\n\n      while (n < 0) {\n        n += 255;\n      }\n\n      while (n >= 256) {\n        n -= 255;\n      }\n\n      return EXP_TABLE[n];\n    };\n\n    return _this;\n  }();\n\n  //---------------------------------------------------------------------\n  // qrPolynomial\n  //---------------------------------------------------------------------\n\n  function qrPolynomial(num, shift) {\n\n    if (typeof num.length == 'undefined') {\n      throw num.length + '/' + shift;\n    }\n\n    var _num = function() {\n      var offset = 0;\n      while (offset < num.length && num[offset] == 0) {\n        offset += 1;\n      }\n      var _num = new Array(num.length - offset + shift);\n      for (var i = 0; i < num.length - offset; i += 1) {\n        _num[i] = num[i + offset];\n      }\n      return _num;\n    }();\n\n    var _this = {};\n\n    _this.getAt = function(index) {\n      return _num[index];\n    };\n\n    _this.getLength = function() {\n      return _num.length;\n    };\n\n    _this.multiply = function(e) {\n\n      var num = new Array(_this.getLength() + e.getLength() - 1);\n\n      for (var i = 0; i < _this.getLength(); i += 1) {\n        for (var j = 0; j < e.getLength(); j += 1) {\n          num[i + j] ^= QRMath.gexp(QRMath.glog(_this.getAt(i) ) + QRMath.glog(e.getAt(j) ) );\n        }\n      }\n\n      return qrPolynomial(num, 0);\n    };\n\n    _this.mod = function(e) {\n\n      if (_this.getLength() - e.getLength() < 0) {\n        return _this;\n      }\n\n      var ratio = QRMath.glog(_this.getAt(0) ) - QRMath.glog(e.getAt(0) );\n\n      var num = new Array(_this.getLength() );\n      for (var i = 0; i < _this.getLength(); i += 1) {\n        num[i] = _this.getAt(i);\n      }\n\n      for (var i = 0; i < e.getLength(); i += 1) {\n        num[i] ^= QRMath.gexp(QRMath.glog(e.getAt(i) ) + ratio);\n      }\n\n      // recursive call\n      return qrPolynomial(num, 0).mod(e);\n    };\n\n    return _this;\n  };\n\n  //---------------------------------------------------------------------\n  // QRRSBlock\n  //---------------------------------------------------------------------\n\n  var QRRSBlock = function() {\n\n    var RS_BLOCK_TABLE = [\n\n      // L\n      // M\n      // Q\n      // H\n\n      // 1\n      [1, 26, 19],\n      [1, 26, 16],\n      [1, 26, 13],\n      [1, 26, 9],\n\n      // 2\n      [1, 44, 34],\n      [1, 44, 28],\n      [1, 44, 22],\n      [1, 44, 16],\n\n      // 3\n      [1, 70, 55],\n      [1, 70, 44],\n      [2, 35, 17],\n      [2, 35, 13],\n\n      // 4\n      [1, 100, 80],\n      [2, 50, 32],\n      [2, 50, 24],\n      [4, 25, 9],\n\n      // 5\n      [1, 134, 108],\n      [2, 67, 43],\n      [2, 33, 15, 2, 34, 16],\n      [2, 33, 11, 2, 34, 12],\n\n      // 6\n      [2, 86, 68],\n      [4, 43, 27],\n      [4, 43, 19],\n      [4, 43, 15],\n\n      // 7\n      [2, 98, 78],\n      [4, 49, 31],\n      [2, 32, 14, 4, 33, 15],\n      [4, 39, 13, 1, 40, 14],\n\n      // 8\n      [2, 121, 97],\n      [2, 60, 38, 2, 61, 39],\n      [4, 40, 18, 2, 41, 19],\n      [4, 40, 14, 2, 41, 15],\n\n      // 9\n      [2, 146, 116],\n      [3, 58, 36, 2, 59, 37],\n      [4, 36, 16, 4, 37, 17],\n      [4, 36, 12, 4, 37, 13],\n\n      // 10\n      [2, 86, 68, 2, 87, 69],\n      [4, 69, 43, 1, 70, 44],\n      [6, 43, 19, 2, 44, 20],\n      [6, 43, 15, 2, 44, 16],\n\n      // 11\n      [4, 101, 81],\n      [1, 80, 50, 4, 81, 51],\n      [4, 50, 22, 4, 51, 23],\n      [3, 36, 12, 8, 37, 13],\n\n      // 12\n      [2, 116, 92, 2, 117, 93],\n      [6, 58, 36, 2, 59, 37],\n      [4, 46, 20, 6, 47, 21],\n      [7, 42, 14, 4, 43, 15],\n\n      // 13\n      [4, 133, 107],\n      [8, 59, 37, 1, 60, 38],\n      [8, 44, 20, 4, 45, 21],\n      [12, 33, 11, 4, 34, 12],\n\n      // 14\n      [3, 145, 115, 1, 146, 116],\n      [4, 64, 40, 5, 65, 41],\n      [11, 36, 16, 5, 37, 17],\n      [11, 36, 12, 5, 37, 13],\n\n      // 15\n      [5, 109, 87, 1, 110, 88],\n      [5, 65, 41, 5, 66, 42],\n      [5, 54, 24, 7, 55, 25],\n      [11, 36, 12, 7, 37, 13],\n\n      // 16\n      [5, 122, 98, 1, 123, 99],\n      [7, 73, 45, 3, 74, 46],\n      [15, 43, 19, 2, 44, 20],\n      [3, 45, 15, 13, 46, 16],\n\n      // 17\n      [1, 135, 107, 5, 136, 108],\n      [10, 74, 46, 1, 75, 47],\n      [1, 50, 22, 15, 51, 23],\n      [2, 42, 14, 17, 43, 15],\n\n      // 18\n      [5, 150, 120, 1, 151, 121],\n      [9, 69, 43, 4, 70, 44],\n      [17, 50, 22, 1, 51, 23],\n      [2, 42, 14, 19, 43, 15],\n\n      // 19\n      [3, 141, 113, 4, 142, 114],\n      [3, 70, 44, 11, 71, 45],\n      [17, 47, 21, 4, 48, 22],\n      [9, 39, 13, 16, 40, 14],\n\n      // 20\n      [3, 135, 107, 5, 136, 108],\n      [3, 67, 41, 13, 68, 42],\n      [15, 54, 24, 5, 55, 25],\n      [15, 43, 15, 10, 44, 16],\n\n      // 21\n      [4, 144, 116, 4, 145, 117],\n      [17, 68, 42],\n      [17, 50, 22, 6, 51, 23],\n      [19, 46, 16, 6, 47, 17],\n\n      // 22\n      [2, 139, 111, 7, 140, 112],\n      [17, 74, 46],\n      [7, 54, 24, 16, 55, 25],\n      [34, 37, 13],\n\n      // 23\n      [4, 151, 121, 5, 152, 122],\n      [4, 75, 47, 14, 76, 48],\n      [11, 54, 24, 14, 55, 25],\n      [16, 45, 15, 14, 46, 16],\n\n      // 24\n      [6, 147, 117, 4, 148, 118],\n      [6, 73, 45, 14, 74, 46],\n      [11, 54, 24, 16, 55, 25],\n      [30, 46, 16, 2, 47, 17],\n\n      // 25\n      [8, 132, 106, 4, 133, 107],\n      [8, 75, 47, 13, 76, 48],\n      [7, 54, 24, 22, 55, 25],\n      [22, 45, 15, 13, 46, 16],\n\n      // 26\n      [10, 142, 114, 2, 143, 115],\n      [19, 74, 46, 4, 75, 47],\n      [28, 50, 22, 6, 51, 23],\n      [33, 46, 16, 4, 47, 17],\n\n      // 27\n      [8, 152, 122, 4, 153, 123],\n      [22, 73, 45, 3, 74, 46],\n      [8, 53, 23, 26, 54, 24],\n      [12, 45, 15, 28, 46, 16],\n\n      // 28\n      [3, 147, 117, 10, 148, 118],\n      [3, 73, 45, 23, 74, 46],\n      [4, 54, 24, 31, 55, 25],\n      [11, 45, 15, 31, 46, 16],\n\n      // 29\n      [7, 146, 116, 7, 147, 117],\n      [21, 73, 45, 7, 74, 46],\n      [1, 53, 23, 37, 54, 24],\n      [19, 45, 15, 26, 46, 16],\n\n      // 30\n      [5, 145, 115, 10, 146, 116],\n      [19, 75, 47, 10, 76, 48],\n      [15, 54, 24, 25, 55, 25],\n      [23, 45, 15, 25, 46, 16],\n\n      // 31\n      [13, 145, 115, 3, 146, 116],\n      [2, 74, 46, 29, 75, 47],\n      [42, 54, 24, 1, 55, 25],\n      [23, 45, 15, 28, 46, 16],\n\n      // 32\n      [17, 145, 115],\n      [10, 74, 46, 23, 75, 47],\n      [10, 54, 24, 35, 55, 25],\n      [19, 45, 15, 35, 46, 16],\n\n      // 33\n      [17, 145, 115, 1, 146, 116],\n      [14, 74, 46, 21, 75, 47],\n      [29, 54, 24, 19, 55, 25],\n      [11, 45, 15, 46, 46, 16],\n\n      // 34\n      [13, 145, 115, 6, 146, 116],\n      [14, 74, 46, 23, 75, 47],\n      [44, 54, 24, 7, 55, 25],\n      [59, 46, 16, 1, 47, 17],\n\n      // 35\n      [12, 151, 121, 7, 152, 122],\n      [12, 75, 47, 26, 76, 48],\n      [39, 54, 24, 14, 55, 25],\n      [22, 45, 15, 41, 46, 16],\n\n      // 36\n      [6, 151, 121, 14, 152, 122],\n      [6, 75, 47, 34, 76, 48],\n      [46, 54, 24, 10, 55, 25],\n      [2, 45, 15, 64, 46, 16],\n\n      // 37\n      [17, 152, 122, 4, 153, 123],\n      [29, 74, 46, 14, 75, 47],\n      [49, 54, 24, 10, 55, 25],\n      [24, 45, 15, 46, 46, 16],\n\n      // 38\n      [4, 152, 122, 18, 153, 123],\n      [13, 74, 46, 32, 75, 47],\n      [48, 54, 24, 14, 55, 25],\n      [42, 45, 15, 32, 46, 16],\n\n      // 39\n      [20, 147, 117, 4, 148, 118],\n      [40, 75, 47, 7, 76, 48],\n      [43, 54, 24, 22, 55, 25],\n      [10, 45, 15, 67, 46, 16],\n\n      // 40\n      [19, 148, 118, 6, 149, 119],\n      [18, 75, 47, 31, 76, 48],\n      [34, 54, 24, 34, 55, 25],\n      [20, 45, 15, 61, 46, 16]\n    ];\n\n    var qrRSBlock = function(totalCount, dataCount) {\n      var _this = {};\n      _this.totalCount = totalCount;\n      _this.dataCount = dataCount;\n      return _this;\n    };\n\n    var _this = {};\n\n    var getRsBlockTable = function(typeNumber, errorCorrectionLevel) {\n\n      switch(errorCorrectionLevel) {\n      case QRErrorCorrectionLevel.L :\n        return RS_BLOCK_TABLE[(typeNumber - 1) * 4 + 0];\n      case QRErrorCorrectionLevel.M :\n        return RS_BLOCK_TABLE[(typeNumber - 1) * 4 + 1];\n      case QRErrorCorrectionLevel.Q :\n        return RS_BLOCK_TABLE[(typeNumber - 1) * 4 + 2];\n      case QRErrorCorrectionLevel.H :\n        return RS_BLOCK_TABLE[(typeNumber - 1) * 4 + 3];\n      default :\n        return undefined;\n      }\n    };\n\n    _this.getRSBlocks = function(typeNumber, errorCorrectionLevel) {\n\n      var rsBlock = getRsBlockTable(typeNumber, errorCorrectionLevel);\n\n      if (typeof rsBlock == 'undefined') {\n        throw 'bad rs block @ typeNumber:' + typeNumber +\n            '/errorCorrectionLevel:' + errorCorrectionLevel;\n      }\n\n      var length = rsBlock.length / 3;\n\n      var list = [];\n\n      for (var i = 0; i < length; i += 1) {\n\n        var count = rsBlock[i * 3 + 0];\n        var totalCount = rsBlock[i * 3 + 1];\n        var dataCount = rsBlock[i * 3 + 2];\n\n        for (var j = 0; j < count; j += 1) {\n          list.push(qrRSBlock(totalCount, dataCount) );\n        }\n      }\n\n      return list;\n    };\n\n    return _this;\n  }();\n\n  //---------------------------------------------------------------------\n  // qrBitBuffer\n  //---------------------------------------------------------------------\n\n  var qrBitBuffer = function() {\n\n    var _buffer = [];\n    var _length = 0;\n\n    var _this = {};\n\n    _this.getBuffer = function() {\n      return _buffer;\n    };\n\n    _this.getAt = function(index) {\n      var bufIndex = Math.floor(index / 8);\n      return ( (_buffer[bufIndex] >>> (7 - index % 8) ) & 1) == 1;\n    };\n\n    _this.put = function(num, length) {\n      for (var i = 0; i < length; i += 1) {\n        _this.putBit( ( (num >>> (length - i - 1) ) & 1) == 1);\n      }\n    };\n\n    _this.getLengthInBits = function() {\n      return _length;\n    };\n\n    _this.putBit = function(bit) {\n\n      var bufIndex = Math.floor(_length / 8);\n      if (_buffer.length <= bufIndex) {\n        _buffer.push(0);\n      }\n\n      if (bit) {\n        _buffer[bufIndex] |= (0x80 >>> (_length % 8) );\n      }\n\n      _length += 1;\n    };\n\n    return _this;\n  };\n\n  //---------------------------------------------------------------------\n  // qrNumber\n  //---------------------------------------------------------------------\n\n  var qrNumber = function(data) {\n\n    var _mode = QRMode.MODE_NUMBER;\n    var _data = data;\n\n    var _this = {};\n\n    _this.getMode = function() {\n      return _mode;\n    };\n\n    _this.getLength = function(buffer) {\n      return _data.length;\n    };\n\n    _this.write = function(buffer) {\n\n      var data = _data;\n\n      var i = 0;\n\n      while (i + 2 < data.length) {\n        buffer.put(strToNum(data.substring(i, i + 3) ), 10);\n        i += 3;\n      }\n\n      if (i < data.length) {\n        if (data.length - i == 1) {\n          buffer.put(strToNum(data.substring(i, i + 1) ), 4);\n        } else if (data.length - i == 2) {\n          buffer.put(strToNum(data.substring(i, i + 2) ), 7);\n        }\n      }\n    };\n\n    var strToNum = function(s) {\n      var num = 0;\n      for (var i = 0; i < s.length; i += 1) {\n        num = num * 10 + chatToNum(s.charAt(i) );\n      }\n      return num;\n    };\n\n    var chatToNum = function(c) {\n      if ('0' <= c && c <= '9') {\n        return c.charCodeAt(0) - '0'.charCodeAt(0);\n      }\n      throw 'illegal char :' + c;\n    };\n\n    return _this;\n  };\n\n  //---------------------------------------------------------------------\n  // qrAlphaNum\n  //---------------------------------------------------------------------\n\n  var qrAlphaNum = function(data) {\n\n    var _mode = QRMode.MODE_ALPHA_NUM;\n    var _data = data;\n\n    var _this = {};\n\n    _this.getMode = function() {\n      return _mode;\n    };\n\n    _this.getLength = function(buffer) {\n      return _data.length;\n    };\n\n    _this.write = function(buffer) {\n\n      var s = _data;\n\n      var i = 0;\n\n      while (i + 1 < s.length) {\n        buffer.put(\n          getCode(s.charAt(i) ) * 45 +\n          getCode(s.charAt(i + 1) ), 11);\n        i += 2;\n      }\n\n      if (i < s.length) {\n        buffer.put(getCode(s.charAt(i) ), 6);\n      }\n    };\n\n    var getCode = function(c) {\n\n      if ('0' <= c && c <= '9') {\n        return c.charCodeAt(0) - '0'.charCodeAt(0);\n      } else if ('A' <= c && c <= 'Z') {\n        return c.charCodeAt(0) - 'A'.charCodeAt(0) + 10;\n      } else {\n        switch (c) {\n        case ' ' : return 36;\n        case '$' : return 37;\n        case '%' : return 38;\n        case '*' : return 39;\n        case '+' : return 40;\n        case '-' : return 41;\n        case '.' : return 42;\n        case '/' : return 43;\n        case ':' : return 44;\n        default :\n          throw 'illegal char :' + c;\n        }\n      }\n    };\n\n    return _this;\n  };\n\n  //---------------------------------------------------------------------\n  // qr8BitByte\n  //---------------------------------------------------------------------\n\n  var qr8BitByte = function(data) {\n\n    var _mode = QRMode.MODE_8BIT_BYTE;\n    var _data = data;\n    var _bytes = qrcode.stringToBytes(data);\n\n    var _this = {};\n\n    _this.getMode = function() {\n      return _mode;\n    };\n\n    _this.getLength = function(buffer) {\n      return _bytes.length;\n    };\n\n    _this.write = function(buffer) {\n      for (var i = 0; i < _bytes.length; i += 1) {\n        buffer.put(_bytes[i], 8);\n      }\n    };\n\n    return _this;\n  };\n\n  //---------------------------------------------------------------------\n  // qrKanji\n  //---------------------------------------------------------------------\n\n  var qrKanji = function(data) {\n\n    var _mode = QRMode.MODE_KANJI;\n    var _data = data;\n\n    var stringToBytes = qrcode.stringToBytesFuncs['SJIS'];\n    if (!stringToBytes) {\n      throw 'sjis not supported.';\n    }\n    !function(c, code) {\n      // self test for sjis support.\n      var test = stringToBytes(c);\n      if (test.length != 2 || ( (test[0] << 8) | test[1]) != code) {\n        throw 'sjis not supported.';\n      }\n    }('\\u53cb', 0x9746);\n\n    var _bytes = stringToBytes(data);\n\n    var _this = {};\n\n    _this.getMode = function() {\n      return _mode;\n    };\n\n    _this.getLength = function(buffer) {\n      return ~~(_bytes.length / 2);\n    };\n\n    _this.write = function(buffer) {\n\n      var data = _bytes;\n\n      var i = 0;\n\n      while (i + 1 < data.length) {\n\n        var c = ( (0xff & data[i]) << 8) | (0xff & data[i + 1]);\n\n        if (0x8140 <= c && c <= 0x9FFC) {\n          c -= 0x8140;\n        } else if (0xE040 <= c && c <= 0xEBBF) {\n          c -= 0xC140;\n        } else {\n          throw 'illegal char at ' + (i + 1) + '/' + c;\n        }\n\n        c = ( (c >>> 8) & 0xff) * 0xC0 + (c & 0xff);\n\n        buffer.put(c, 13);\n\n        i += 2;\n      }\n\n      if (i < data.length) {\n        throw 'illegal char at ' + (i + 1);\n      }\n    };\n\n    return _this;\n  };\n\n  //=====================================================================\n  // GIF Support etc.\n  //\n\n  //---------------------------------------------------------------------\n  // byteArrayOutputStream\n  //---------------------------------------------------------------------\n\n  var byteArrayOutputStream = function() {\n\n    var _bytes = [];\n\n    var _this = {};\n\n    _this.writeByte = function(b) {\n      _bytes.push(b & 0xff);\n    };\n\n    _this.writeShort = function(i) {\n      _this.writeByte(i);\n      _this.writeByte(i >>> 8);\n    };\n\n    _this.writeBytes = function(b, off, len) {\n      off = off || 0;\n      len = len || b.length;\n      for (var i = 0; i < len; i += 1) {\n        _this.writeByte(b[i + off]);\n      }\n    };\n\n    _this.writeString = function(s) {\n      for (var i = 0; i < s.length; i += 1) {\n        _this.writeByte(s.charCodeAt(i) );\n      }\n    };\n\n    _this.toByteArray = function() {\n      return _bytes;\n    };\n\n    _this.toString = function() {\n      var s = '';\n      s += '[';\n      for (var i = 0; i < _bytes.length; i += 1) {\n        if (i > 0) {\n          s += ',';\n        }\n        s += _bytes[i];\n      }\n      s += ']';\n      return s;\n    };\n\n    return _this;\n  };\n\n  //---------------------------------------------------------------------\n  // base64EncodeOutputStream\n  //---------------------------------------------------------------------\n\n  var base64EncodeOutputStream = function() {\n\n    var _buffer = 0;\n    var _buflen = 0;\n    var _length = 0;\n    var _base64 = '';\n\n    var _this = {};\n\n    var writeEncoded = function(b) {\n      _base64 += String.fromCharCode(encode(b & 0x3f) );\n    };\n\n    var encode = function(n) {\n      if (n < 0) {\n        // error.\n      } else if (n < 26) {\n        return 0x41 + n;\n      } else if (n < 52) {\n        return 0x61 + (n - 26);\n      } else if (n < 62) {\n        return 0x30 + (n - 52);\n      } else if (n == 62) {\n        return 0x2b;\n      } else if (n == 63) {\n        return 0x2f;\n      }\n      throw 'n:' + n;\n    };\n\n    _this.writeByte = function(n) {\n\n      _buffer = (_buffer << 8) | (n & 0xff);\n      _buflen += 8;\n      _length += 1;\n\n      while (_buflen >= 6) {\n        writeEncoded(_buffer >>> (_buflen - 6) );\n        _buflen -= 6;\n      }\n    };\n\n    _this.flush = function() {\n\n      if (_buflen > 0) {\n        writeEncoded(_buffer << (6 - _buflen) );\n        _buffer = 0;\n        _buflen = 0;\n      }\n\n      if (_length % 3 != 0) {\n        // padding\n        var padlen = 3 - _length % 3;\n        for (var i = 0; i < padlen; i += 1) {\n          _base64 += '=';\n        }\n      }\n    };\n\n    _this.toString = function() {\n      return _base64;\n    };\n\n    return _this;\n  };\n\n  //---------------------------------------------------------------------\n  // base64DecodeInputStream\n  //---------------------------------------------------------------------\n\n  var base64DecodeInputStream = function(str) {\n\n    var _str = str;\n    var _pos = 0;\n    var _buffer = 0;\n    var _buflen = 0;\n\n    var _this = {};\n\n    _this.read = function() {\n\n      while (_buflen < 8) {\n\n        if (_pos >= _str.length) {\n          if (_buflen == 0) {\n            return -1;\n          }\n          throw 'unexpected end of file./' + _buflen;\n        }\n\n        var c = _str.charAt(_pos);\n        _pos += 1;\n\n        if (c == '=') {\n          _buflen = 0;\n          return -1;\n        } else if (c.match(/^\\s$/) ) {\n          // ignore if whitespace.\n          continue;\n        }\n\n        _buffer = (_buffer << 6) | decode(c.charCodeAt(0) );\n        _buflen += 6;\n      }\n\n      var n = (_buffer >>> (_buflen - 8) ) & 0xff;\n      _buflen -= 8;\n      return n;\n    };\n\n    var decode = function(c) {\n      if (0x41 <= c && c <= 0x5a) {\n        return c - 0x41;\n      } else if (0x61 <= c && c <= 0x7a) {\n        return c - 0x61 + 26;\n      } else if (0x30 <= c && c <= 0x39) {\n        return c - 0x30 + 52;\n      } else if (c == 0x2b) {\n        return 62;\n      } else if (c == 0x2f) {\n        return 63;\n      } else {\n        throw 'c:' + c;\n      }\n    };\n\n    return _this;\n  };\n\n  //---------------------------------------------------------------------\n  // gifImage (B/W)\n  //---------------------------------------------------------------------\n\n  var gifImage = function(width, height) {\n\n    var _width = width;\n    var _height = height;\n    var _data = new Array(width * height);\n\n    var _this = {};\n\n    _this.setPixel = function(x, y, pixel) {\n      _data[y * _width + x] = pixel;\n    };\n\n    _this.write = function(out) {\n\n      //---------------------------------\n      // GIF Signature\n\n      out.writeString('GIF87a');\n\n      //---------------------------------\n      // Screen Descriptor\n\n      out.writeShort(_width);\n      out.writeShort(_height);\n\n      out.writeByte(0x80); // 2bit\n      out.writeByte(0);\n      out.writeByte(0);\n\n      //---------------------------------\n      // Global Color Map\n\n      // black\n      out.writeByte(0x00);\n      out.writeByte(0x00);\n      out.writeByte(0x00);\n\n      // white\n      out.writeByte(0xff);\n      out.writeByte(0xff);\n      out.writeByte(0xff);\n\n      //---------------------------------\n      // Image Descriptor\n\n      out.writeString(',');\n      out.writeShort(0);\n      out.writeShort(0);\n      out.writeShort(_width);\n      out.writeShort(_height);\n      out.writeByte(0);\n\n      //---------------------------------\n      // Local Color Map\n\n      //---------------------------------\n      // Raster Data\n\n      var lzwMinCodeSize = 2;\n      var raster = getLZWRaster(lzwMinCodeSize);\n\n      out.writeByte(lzwMinCodeSize);\n\n      var offset = 0;\n\n      while (raster.length - offset > 255) {\n        out.writeByte(255);\n        out.writeBytes(raster, offset, 255);\n        offset += 255;\n      }\n\n      out.writeByte(raster.length - offset);\n      out.writeBytes(raster, offset, raster.length - offset);\n      out.writeByte(0x00);\n\n      //---------------------------------\n      // GIF Terminator\n      out.writeString(';');\n    };\n\n    var bitOutputStream = function(out) {\n\n      var _out = out;\n      var _bitLength = 0;\n      var _bitBuffer = 0;\n\n      var _this = {};\n\n      _this.write = function(data, length) {\n\n        if ( (data >>> length) != 0) {\n          throw 'length over';\n        }\n\n        while (_bitLength + length >= 8) {\n          _out.writeByte(0xff & ( (data << _bitLength) | _bitBuffer) );\n          length -= (8 - _bitLength);\n          data >>>= (8 - _bitLength);\n          _bitBuffer = 0;\n          _bitLength = 0;\n        }\n\n        _bitBuffer = (data << _bitLength) | _bitBuffer;\n        _bitLength = _bitLength + length;\n      };\n\n      _this.flush = function() {\n        if (_bitLength > 0) {\n          _out.writeByte(_bitBuffer);\n        }\n      };\n\n      return _this;\n    };\n\n    var getLZWRaster = function(lzwMinCodeSize) {\n\n      var clearCode = 1 << lzwMinCodeSize;\n      var endCode = (1 << lzwMinCodeSize) + 1;\n      var bitLength = lzwMinCodeSize + 1;\n\n      // Setup LZWTable\n      var table = lzwTable();\n\n      for (var i = 0; i < clearCode; i += 1) {\n        table.add(String.fromCharCode(i) );\n      }\n      table.add(String.fromCharCode(clearCode) );\n      table.add(String.fromCharCode(endCode) );\n\n      var byteOut = byteArrayOutputStream();\n      var bitOut = bitOutputStream(byteOut);\n\n      // clear code\n      bitOut.write(clearCode, bitLength);\n\n      var dataIndex = 0;\n\n      var s = String.fromCharCode(_data[dataIndex]);\n      dataIndex += 1;\n\n      while (dataIndex < _data.length) {\n\n        var c = String.fromCharCode(_data[dataIndex]);\n        dataIndex += 1;\n\n        if (table.contains(s + c) ) {\n\n          s = s + c;\n\n        } else {\n\n          bitOut.write(table.indexOf(s), bitLength);\n\n          if (table.size() < 0xfff) {\n\n            if (table.size() == (1 << bitLength) ) {\n              bitLength += 1;\n            }\n\n            table.add(s + c);\n          }\n\n          s = c;\n        }\n      }\n\n      bitOut.write(table.indexOf(s), bitLength);\n\n      // end code\n      bitOut.write(endCode, bitLength);\n\n      bitOut.flush();\n\n      return byteOut.toByteArray();\n    };\n\n    var lzwTable = function() {\n\n      var _map = {};\n      var _size = 0;\n\n      var _this = {};\n\n      _this.add = function(key) {\n        if (_this.contains(key) ) {\n          throw 'dup key:' + key;\n        }\n        _map[key] = _size;\n        _size += 1;\n      };\n\n      _this.size = function() {\n        return _size;\n      };\n\n      _this.indexOf = function(key) {\n        return _map[key];\n      };\n\n      _this.contains = function(key) {\n        return typeof _map[key] != 'undefined';\n      };\n\n      return _this;\n    };\n\n    return _this;\n  };\n\n  var createDataURL = function(width, height, getPixel) {\n    var gif = gifImage(width, height);\n    for (var y = 0; y < height; y += 1) {\n      for (var x = 0; x < width; x += 1) {\n        gif.setPixel(x, y, getPixel(x, y) );\n      }\n    }\n\n    var b = byteArrayOutputStream();\n    gif.write(b);\n\n    var base64 = base64EncodeOutputStream();\n    var bytes = b.toByteArray();\n    for (var i = 0; i < bytes.length; i += 1) {\n      base64.writeByte(bytes[i]);\n    }\n    base64.flush();\n\n    return 'data:image/gif;base64,' + base64;\n  };\n\n  //---------------------------------------------------------------------\n  // returns qrcode function.\n\n  return qrcode;\n}();\n\n// multibyte support\n!function() {\n\n  qrcode.stringToBytesFuncs['UTF-8'] = function(s) {\n    // http://stackoverflow.com/questions/18729405/how-to-convert-utf8-string-to-byte-array\n    function toUTF8Array(str) {\n      var utf8 = [];\n      for (var i=0; i < str.length; i++) {\n        var charcode = str.charCodeAt(i);\n        if (charcode < 0x80) utf8.push(charcode);\n        else if (charcode < 0x800) {\n          utf8.push(0xc0 | (charcode >> 6),\n              0x80 | (charcode & 0x3f));\n        }\n        else if (charcode < 0xd800 || charcode >= 0xe000) {\n          utf8.push(0xe0 | (charcode >> 12),\n              0x80 | ((charcode>>6) & 0x3f),\n              0x80 | (charcode & 0x3f));\n        }\n        // surrogate pair\n        else {\n          i++;\n          // UTF-16 encodes 0x10000-0x10FFFF by\n          // subtracting 0x10000 and splitting the\n          // 20 bits of 0x0-0xFFFFF into two halves\n          charcode = 0x10000 + (((charcode & 0x3ff)<<10)\n            | (str.charCodeAt(i) & 0x3ff));\n          utf8.push(0xf0 | (charcode >>18),\n              0x80 | ((charcode>>12) & 0x3f),\n              0x80 | ((charcode>>6) & 0x3f),\n              0x80 | (charcode & 0x3f));\n        }\n      }\n      return utf8;\n    }\n    return toUTF8Array(s);\n  };\n\n}();\n\n(function (factory) {\n  if (typeof define === 'function' && define.amd) {\n      define([], factory);\n  } else if (typeof exports === 'object') {\n      module.exports = factory();\n  }\n}(function () {\n    return qrcode;\n}));\n\n</script>\n<script>\n\"use strict\";\nvar lang=localStorage.getItem(\"taker-router-lang\")||\"ar\";\nif(lang!==\"ar\"&&lang!==\"en\")lang=\"ar\";\nvar user=null,authChecked=false,chatMsgs=[],chatUsage=null,currentTab=\"connections\",filePath=\"home\",openFile=null;\nvar $=function(s,r){return (r||document).querySelector(s)};\nvar esc=function(s){return String(s==null?\"\":s).replace(/[&<>\"']/g,function(c){return{\"&\":\"&amp;\",\"<\":\"&lt;\",\">\":\"&gt;\",'\"':\"&quot;\",\"'\":\"&#39;\"}[c]})};\nvar I={\nar:{tag:\"موقع ربط وكيلك بأي حاجة\",features:\"الربط\",catalog:\"كتالوج الخدمات\",developers:\"للمطورين\",plans:\"الخطط\",faq:\"الأسئلة\",login:\"تسجيل الدخول\",register:\"إنشاء حساب\",dashboard:\"لوحة التحكم\",logout:\"خروج\",heroBadge:\"موقع ربط — مجاني للبداية، بدون بطاقة\",hero1:\"اربط وكيلك\",hero2:\"بأي حاجة\",heroLead:\"وكيل TAKER موقع ربط: اصنع رابط ربط بضغطة، وصّل مزوّدي نماذج وأدوات وقنوات واتساب وتيليغرام وويبهوك وMCP وأي خدمة REST — ووكيلك يستخدمها عند طلبك فقط.\",startFree:\"سجل برقم تلفونك\",seePlans:\"شوف كتالوج الخدمات\",heroNote:\"التسجيل برقم التلفون مع رمز تحقق عبر تيليغرام. الخطة المجانية 10 طلبات يومياً وبدون بطاقة. حدود الخدمات المجانية قد تتغير.\",m1t:\"روابط ربط بضغطة\",m1s:\"رابط آمن + QR لأي خدمة، ينتهي ويُلغى وقت ما عايز\",m2t:\"80 خدمة وأداة\",m2s:\"نماذج وأدوات وقنوات بحالتها الحقيقية: شغالة أو تحتاج مفتاح\",m3t:\"ويبهوك وMCP وREST\",m3s:\"اربط أي تطبيق أو خدمة عندها API، حتى لو ما معروفة\",featT:\"طرق الربط\",featS:\"كل طرق توصيل وكيلك بالعالم في مكان واحد، مع حالة حقيقية لكل خدمة وبدون ادعاء اتصال وهمي.\",\nf1t:\"رابط ربط فوري\",f1s:\"اصنع رابطًا آمنًا بضغطة وشاركه أو امسح QR؛ الرابط ينتهي سريعًا ويعمل مرة واحدة لإدخال الأسرار.\",\nf2t:\"مزوّدو نماذج وأدوات\",f2s:\"كتالوج قابل للبحث فيه 41 خدمة أصلية وإضافات: نماذج، بحث، صور، ترجمة، طقس، صلاة، عملات وأكثر.\",\nf3t:\"قنوات واتساب وتيليغرام\",f3s:\"اربط قنواتك برمز اقتران آمن. حسابات واتساب العامة تحتاج رقمًا مخصصًا لحماية رقمك الأساسي.\",\nf4t:\"ويبهوك وارد\",f4s:\"أي تطبيق خارجي يرسل أحداثًا لوكيلك برابط موقّع، والأحداث تتسجل عندك بأمان.\",\nf5t:\"MCP لأدواتك الخارجية\",f5s:\"نقطة MCP بتوكن خاص تربط أدوات خارجية بوكيلك، وتقدر تقطعها في أي لحظة.\",\nf6t:\"أي خدمة REST + مفتاحك الخاص\",f6s:\"عرّف عنوان أي خدمة وطريقة دخولها فتصبح أداة عند الوكيل، أو وصّل مفتاح API خاص بدون احتساب من حدّك.\",\nhowT:\"كيف تربط؟\",howS:\"ثلاث خطوات وخدمتك موصلة.\",\ns1t:\"سجل برقم تلفونك\",s1s:\"رقم + اسم + كلمة مرور، ورمز تحقق عبر تيليغرام — بدون إيميل وبدون بطاقة.\",\ns2t:\"اصنع رابط الربط\",s2s:\"اختار الخدمة من الكتالوج أو اعمل رابطًا عامًا، وامسح QR أو انسخ الرابط.\",\ns3t:\"الوكيل يستخدمها عند طلبك\",s3s:\"الاتصال يظهر في مركز الاتصالات بحالته، وتقدر تختبره أو تقطعه أي وقت.\",\nplansT:\"خطط بسيطة وواضحة\",plansS:\"الأسعار بالدولار وما يعادلها بالجنيه السوداني بسعر 12,500 جنيه للدولار. إصلاح الكود يُحسب 3 رسائل. الحدود يومية وتتجدد كل يوم.\",\nperMonth:\"/ شهرياً\",free:\"مجاني\",starter:\"الأساسية\",starterPlus:\"الأساسية بلس\",pro:\"الاحترافية\",popular:\"الأكثر اختياراً\",msgsDay:\"رسالة يومياً\",choose:\"اختر الخطة\",startNow:\"ابدأ الآن\",\npFree1:\"وكيل كامل بالأدوات\",pFree2:\"حاسوب سحابي وملفات\",pFree3:\"مهام متكررة بالعربي\",pPaid1:\"كل مميزات المجاني\",pPaid2:\"أولوية أعلى في التوجيه\",pPaid3:\"دعم أسرع\",\nfaqT:\"أسئلة شائعة\",\nq1:\"هل فعلاً مجاني؟\",a1:\"نعم، الخطة المجانية 10 رسائل يومياً وبدون بطاقة. الخدمة تعتمد على حدود مجانية من مزوّدي النماذج، فالحدود قد تتغير ولا يوجد ضمان تشغيل 100%.\",\nq2:\"كيف تُحسب الرسائل؟\",a2:\"كل طلب رسالة واحدة، وطلبات إصلاح الكود تُحسب 3 رسائل لأنها أثقل. لو وصّلت مفتاحك الخاص (BYOK) ما بتتحسب من حدّك.\",\nq3:\"هل الوكيل بيشتغل لوحده؟\",a3:\"لا. ينفّذ فقط لما تطلب منه، والاستثناء الوحيد المهام المتكررة اللي أنشأتها بنفسك وتقدر توقفها في أي لحظة.\",\nq4:\"ملفاتي آمنة؟\",a4:\"كل مستخدم عنده مساحة معزولة خاصة بيه. ما بنبيع بياناتك، وتفاصيل أكتر في سياسة الخصوصية.\",\nq5:\"كيف أدفع للخطط المدفوعة؟\",a5:\"تواصل معانا من حسابك بعد التسجيل وسنرشدك لطريقة الدفع المتاحة. الخطة المجانية ما تحتاج أي دفع.\",\nrights:\"وكيل TAKER — صُنع في السودان، للمجتمع.\",terms:\"الشروط والأحكام\",privacy:\"سياسة الخصوصية\",\nregT:\"سجل برقم تلفونك\",regS:\"رقم تلفون + اسم + كلمة مرور بس. رمز التحقق بيتم عبر تيليغرام، بدون إيميل.\",username:\"اسم المستخدم\",email:\"البريد الإلكتروني\",password:\"كلمة المرور\",usernameHint:\"3–30 حرفاً: حروف إنجليزية وأرقام و _ فقط\",passHint:\"8 أحرف على الأقل\",agree:\"أوافق على\",and:\"و\",createAcc:\"إنشاء الحساب\",haveAcc:\"عندك حساب؟\",noAcc:\"ما عندك حساب؟\",\nloginT:\"تسجيل الدخول\",loginS:\"دخول برقم تلفونك وكلمة المرور.\",identifier:\"رقم التلفون\",loginBtn:\"دخول\",\nerrUser:\"اسم المستخدم لازم يكون 3–30 حرفاً (حروف إنجليزية وأرقام و _)\",errEmail:\"اكتب بريداً إلكترونياً صحيحاً\",errPass:\"كلمة المرور لازم تكون 8 أحرف على الأقل\",errTerms:\"لازم توافق على الشروط وسياسة الخصوصية\",errId:\"اكتب رقم تلفونك\",errFill:\"املأ كل الحقول المطلوبة\",errNet:\"تعذّر الاتصال بالخادم، حاول مرة أخرى\",loading:\"جارٍ التحميل…\",saving:\"جارٍ الحفظ…\",saved:\"تم الحفظ بنجاح\",deleted:\"تم الحذف\",done:\"تم بنجاح\",\nhello:\"أهلاً\",planLbl:\"الخطة\",today:\"اليوم\",remaining:\"المتبقي\",\ntabChat:\"تجربة الوكيل\",tabTasks:\"المهام\",tabFiles:\"الملفات\",tabUsage:\"الاستخدام\",tabByok:\"مفتاحي الخاص\",tabAccount:\"الحساب\",tabAdmin:\"الإدارة\",\nchatEmpty:\"اكتب طلبك بالعربي أو الإنجليزي — بحث، صورة، كود، ملف، أو مهمة متكررة.\",chatPh:\"اكتب طلبك هنا… (Enter للإرسال)\",send:\"إرسال\",thinking:\"الوكيل يشتغل على طلبك…\",model:\"النموذج\",\nqSearch:\"ابحث\",qImage:\"اعمل صورة\",qTask:\"جدول مهمة\",qSite:\"شيّك على موقعي\",\nqSearchP:\"ابحث في الويب عن: \",qImageP:\"اعمل لي صورة: \",qTaskP:\"جدول لي مهمة متكررة: كل يوم الساعة 8 صباحاً \",qSiteP:\"شيّك على موقعي وأخبرني هل يعمل وما حالته: \",\ncapsT:\"قدرات الوكيل:\",cap1:\"بحث ويب\",cap2:\"توليد صور\",cap3:\"كتابة وإصلاح كود\",cap4:\"ملفات وحاسوب سحابي\",cap5:\"مهام مجدولة\",cap6:\"فحص مواقع\",cap7:\"ترجمة وتلخيص\",\ncapsNote:\"القدرات تعتمد على الخدمات المتصلة وحدودها المجانية؛ لو خدمة متعثرة يبدّل الوكيل لبديل أو يخبرك بصراحة.\",\ntasksT:\"مهامك المتكررة\",tasksS:\"اكتب المهمة بالعربي وسيتم جدولتها تلقائياً.\",taskPhrase:\"مثال: كل يوم الساعة 8 صباحاً لخّص لي أخبار السودان\",addTask:\"إضافة مهمة\",advanced:\"إدخال متقدم (cron)\",cronLbl:\"تعبير cron\",taskName:\"اسم المهمة\",taskPrompt:\"نص المهمة\",noTasks:\"ما عندك مهام بعد. أنشئ أول مهمة فوق.\",nextRun:\"التشغيل القادم\",enabled:\"مفعّلة\",paused:\"موقوفة\",pause:\"إيقاف\",resume:\"تشغيل\",runNow:\"تشغيل الآن\",del:\"حذف\",runs:\"سجل التشغيل\",noRuns:\"لا توجد تشغيلات بعد\",confirmDel:\"متأكد من الحذف؟\",taskAdded:\"تمت إضافة المهمة\",taskRan:\"تم تشغيل المهمة\",\nfilesT:\"ملفاتك\",filesS:\"مساحة عملك الخاصة في الحاسوب السحابي.\",newFile:\"ملف جديد\",fileNamePh:\"اسم الملف (مثال: notes.txt)\",create:\"إنشاء\",open:\"فتح\",save:\"حفظ\",back:\"رجوع\",noFiles:\"المجلد فارغ\",size:\"الحجم\",editing:\"تحرير\",fileSaved:\"تم حفظ الملف\",\nusageT:\"استخدامك اليوم\",used:\"المستخدم\",limit:\"الحد اليومي\",usageNote:\"يتجدد الحد كل يوم. إصلاح الكود يُحسب 3 رسائل. رسائل مفتاحك الخاص لا تُحسب من حدّك.\",upgrade:\"للترقية تواصل معنا بعد تسجيل الدخول — أو وصّل مفتاحك الخاص لتجاوز الحد.\",\nbyokT:\"مفتاحك الخاص (BYOK)\",byokS:\"وصّل مفتاح API خاص بيك واستخدمه بدون احتساب من حدّك اليومي. المفتاح يُحفظ مشفّراً ولا يظهر كاملاً أبداً.\",baseUrl:\"رابط الخدمة (Base URL)\",apiKey:\"مفتاح API\",byokModel:\"اسم النموذج\",saveKey:\"حفظ المفتاح\",testKey:\"اختبار الاتصال\",removeKey:\"حذف المفتاح\",keyActive:\"مفتاح موصّل\",keyNone:\"لا يوجد مفتاح موصّل حالياً\",testOk:\"الاتصال ناجح\",errByok:\"املأ الرابط والمفتاح والنموذج\",\naccT:\"حسابك\",role:\"الدور\",created:\"تاريخ الإنشاء\",admin:\"مشرف\",member:\"مستخدم\",changePass:\"تغيير كلمة المرور\",curPass:\"كلمة المرور الحالية\",newPass:\"كلمة المرور الجديدة\",changeBtn:\"تغيير\",passChanged:\"تم تغيير كلمة المرور\",\nadminT:\"إدارة المستخدمين\",suspended:\"موقوف\",active:\"نشط\",suspend:\"إيقاف\",unsuspend:\"تفعيل\",usageToday:\"استخدام اليوم\",\nactT:\"تفعيل الخدمات\",actS:\"حالة كل الخدمات المتصلة بالوكيل. اختبر أي خدمة بضغطة واحدة، وفعّل اللي محتاجة مفتاح أو ضغطة منك.\",live:\"شغالة\",awaiting:\"بانتظار التفعيل\",external:\"أدوات خارجية\",\nstLive:\"شغال\",stKey:\"محتاج مفتاح\",stTap:\"محتاج ضغطة منك\",stExt:\"أداة خارجية\",signup:\"رابط التسجيل\",lastCheck:\"آخر فحص\",never:\"لم يُفحص بعد\",test:\"اختبار\",testing:\"جارٍ الاختبار…\",missing:\"الناقص\",freeLbl:\"المجاني\",category:\"الفئة\",healthOk:\"سليم\",healthBad:\"فيه مشكلة\",\ntabConn:\"الاتصالات\",connT:\"اتصالاتك وخدماتك المرتبطة\",connS:\"اربط خدمات خارجية برابط آمن: مفتاح API، OAuth (جوجل/جيت هب)، ويبهوك، MCP، أو خدمة REST مخصصة. الأسرار بتتحفظ مشفّرة وما بتظهر إلا مقنّعة، والسر/التوكن الجديد بيظهر مرة واحدة بس.\",\nconnLinkT:\"إنشاء رابط ربط\",connService:\"الخدمة\",connCreateLink:\"اعمل رابط الربط\",connLinkReady:\"رابط الربط جاهز (انسخو وافتحو أو ابعتو لنفسك):\",connCode:\"الكود\",copy:\"نسخ\",copied:\"اتنسخ\",\nconnWhT:\"ويبهوك وارد\",connWhName:\"اسم الويبهوك (اختياري)\",connWhBtn:\"إنشاء ويبهوك\",connMcpT:\"نقطة MCP خاصة بيك\",connMcpS:\"اربط أدوات خارجية (زي Claude Desktop) بأدوات الوكيل بتوكن خاص بيك.\",connMcpBtn:\"إنشاء نقطة MCP\",\nconnRestT:\"خدمة REST مخصصة\",connRestName:\"اسم الخدمة\",connRestBase:\"رابط الخدمة الأساسي\",connAuthType:\"نوع المصادقة\",connAuthVal:\"قيمة المصادقة (مفتاح/توكن)\",connEpName:\"اسم النقطة\",connEpMethod:\"الطريقة\",connEpPath:\"المسار\",connRestBtn:\"إضافة الخدمة\",\nconnListT:\"اتصالاتي\",connNone:\"ما عندك اتصالات بعد. اعمل رابط ربط فوق أو اختر خدمة من الكتالوج تحت.\",disconnect:\"قطع الاتصال\",connAuditT:\"آخر أحداث الاتصالات\",connAuditNone:\"لا توجد أحداث بعد\",\nsecretOnce:\"بيظهر مرة واحدة بس — احفظو هسي في مكان آمن:\",connTest:\"اختبار\",connCall:\"استدعاء أول نقطة\",\nsysT:\"حالة النظام\",sysProviders:\"مزودون جاهزون\",sysTools:\"أدوات إضافية جاهزة\",sysUptime:\"زمن التشغيل (ثانية)\",sysScheduler:\"المجدول\",sysWhatsapp:\"حلقة واتساب\",sysOn:\"شغال\",sysOff:\"واقف\",sysAlive:\"حية\",sysUnknown:\"غير معروفة\",\ntermsT:\"الشروط والأحكام\",privT:\"سياسة الخصوصية\",updated:\"آخر تحديث: ديسمبر 2026\"},\nen:{tag:\"Connect your agent to anything\",features:\"Connections\",catalog:\"Service catalog\",developers:\"Developers\",plans:\"Plans\",faq:\"FAQ\",login:\"Log in\",register:\"Create account\",dashboard:\"Dashboard\",logout:\"Log out\",heroBadge:\"Free to start — no card required\",hero1:\"Connect your agent\",hero2:\"to anything\",heroLead:\"TAKER Agent directs your request to the best available model automatically, runs real tasks with tools and your own cloud computer, and schedules recurring tasks you write in plain Arabic or English — on demand only, never in the background without your say.\",startFree:\"Start free\",seePlans:\"See plans\",heroNote:\"Free plan: 10 messages/day. No bank card. Free-tier limits may change and uptime is not guaranteed.\",m1t:\"Smart model selection\",m1s:\"Automatic choice with instant fallback\",m2t:\"Agent with real tools\",m2s:\"Search, images, files, code, site checks\",m3t:\"Your own cloud computer\",m3s:\"Isolated workspace, yours alone\",featT:\"What you get\",featS:\"An all-in-one personal agent: it understands your request, picks the right connected service, executes — and shows you the result.\",\nf1t:\"Model selection with fallback\",f1s:\"Your request goes to the best-fit model; if one fails it switches automatically without you re-typing.\",\nf2t:\"Agent with tools\",f2s:\"Web search, image generation, reading and writing files, running code, and checking websites — from one chat.\",\nf3t:\"Your own cloud computer\",f3s:\"An isolated workspace for your files and projects, reachable from any browser on any device.\",\nf4t:\"Recurring tasks in plain words\",f4s:\"Write “every day at 8am summarize the news” and it gets scheduled automatically, with instant pause/resume.\",\nf5t:\"On demand only\",f5s:\"The agent never acts on its own: it runs when you ask, and scheduled tasks are only the ones you created.\",\nf6t:\"Bring your own key (BYOK)\",f6s:\"Have your own API key? Connect it and use your models without counting against your daily limit.\",\nhowT:\"How it works\",howS:\"Three steps and you are in.\",\ns1t:\"Register with your phone\",s1s:\"Phone + name + password, verified via Telegram — no email, no card.\",\ns2t:\"Ask in Arabic or English\",s2s:\"A question, search, image, code, or recurring task — the agent picks the right tool.\",\ns3t:\"Get the result\",s3s:\"A direct reply in chat, with your files kept on your cloud computer.\",\nplansT:\"Simple, clear plans\",plansS:\"Prices in USD with the Sudanese pound equivalent at 12,500 SDG per dollar. Code fixes count as 3 messages. Limits are daily and renew every day.\",\nperMonth:\"/ month\",free:\"Free\",starter:\"Starter\",starterPlus:\"Starter Plus\",pro:\"Pro\",popular:\"Most popular\",msgsDay:\"messages/day\",choose:\"Choose plan\",startNow:\"Start now\",\npFree1:\"Full agent with tools\",pFree2:\"Cloud computer & files\",pFree3:\"Recurring tasks\",pPaid1:\"Everything in Free\",pPaid2:\"Higher routing priority\",pPaid3:\"Faster support\",\nfaqT:\"Frequently asked questions\",\nq1:\"Is it really free?\",a1:\"Yes — the free plan gives 10 messages/day with no card. The service relies on free tiers from model providers, so limits may change and 100% uptime is not guaranteed.\",\nq2:\"How are messages counted?\",a2:\"Each request is one message; code-fix requests count as 3 because they are heavier. With your own key (BYOK) nothing counts against your limit.\",\nq3:\"Does the agent act on its own?\",a3:\"No. It only runs when you ask; the sole exception is recurring tasks you created yourself, which you can pause anytime.\",\nq4:\"Are my files safe?\",a4:\"Every user has an isolated workspace. We do not sell your data — see the privacy policy for details.\",\nq5:\"How do I pay for a paid plan?\",a5:\"Contact us from your account after signing up and we will guide you to the available payment method. The free plan needs no payment.\",\nrights:\"TAKER Agent — made in Sudan, for the community.\",terms:\"Terms of Service\",privacy:\"Privacy Policy\",\nregT:\"Register with your phone\",regS:\"Phone + name + password. Verification via Telegram, no email.\",username:\"Username\",email:\"Email\",password:\"Password\",usernameHint:\"3–30 chars: English letters, numbers and _ only\",passHint:\"At least 8 characters\",agree:\"I agree to the\",and:\"and\",createAcc:\"Create account\",haveAcc:\"Already have an account?\",noAcc:\"No account yet?\",\nloginT:\"Log in\",loginS:\"Log in with your phone number and password.\",identifier:\"Phone number\",loginBtn:\"Log in\",\nerrUser:\"Username must be 3–30 chars (letters, numbers, _)\",errEmail:\"Enter a valid email\",errPass:\"Password must be at least 8 characters\",errTerms:\"You must agree to the terms and privacy policy\",errId:\"Enter your phone number\",errFill:\"Fill in all required fields\",errNet:\"Could not reach the server, try again\",loading:\"Loading…\",saving:\"Saving…\",saved:\"Saved successfully\",deleted:\"Deleted\",done:\"Done\",\nhello:\"Hello\",planLbl:\"Plan\",today:\"Today\",remaining:\"Remaining\",\ntabChat:\"Try the agent\",tabTasks:\"Tasks\",tabFiles:\"Files\",tabUsage:\"Usage\",tabByok:\"My key (BYOK)\",tabAccount:\"Account\",tabAdmin:\"Admin\",\nchatEmpty:\"Ask in Arabic or English — search, image, code, file, or a recurring task.\",chatPh:\"Type your request… (Enter to send)\",send:\"Send\",thinking:\"The agent is working on it…\",model:\"Model\",\nqSearch:\"Search\",qImage:\"Make an image\",qTask:\"Schedule a task\",qSite:\"Check my site\",\nqSearchP:\"Search the web for: \",qImageP:\"Make me an image of: \",qTaskP:\"Schedule a recurring task for me: every day at 8am \",qSiteP:\"Check my website and tell me if it works and its status: \",\ncapsT:\"Agent capabilities:\",cap1:\"Web search\",cap2:\"Image generation\",cap3:\"Code writing & fixes\",cap4:\"Files & cloud computer\",cap5:\"Scheduled tasks\",cap6:\"Website checks\",cap7:\"Translation & summaries\",\ncapsNote:\"Capabilities depend on connected services and their free limits; if a service is down the agent switches to an alternative or tells you honestly.\",\ntasksT:\"Your recurring tasks\",tasksS:\"Write the task in plain words and it will be scheduled automatically.\",taskPhrase:\"Example: every day at 8am summarize Sudan news for me\",addTask:\"Add task\",advanced:\"Advanced entry (cron)\",cronLbl:\"Cron expression\",taskName:\"Task name\",taskPrompt:\"Task prompt\",noTasks:\"No tasks yet. Create your first one above.\",nextRun:\"Next run\",enabled:\"Enabled\",paused:\"Paused\",pause:\"Pause\",resume:\"Resume\",runNow:\"Run now\",del:\"Delete\",runs:\"Run history\",noRuns:\"No runs yet\",confirmDel:\"Are you sure you want to delete?\",taskAdded:\"Task added\",taskRan:\"Task ran\",\nfilesT:\"Your files\",filesS:\"Your private workspace on the cloud computer.\",newFile:\"New file\",fileNamePh:\"File name (e.g. notes.txt)\",create:\"Create\",open:\"Open\",save:\"Save\",back:\"Back\",noFiles:\"This folder is empty\",size:\"Size\",editing:\"Editing\",fileSaved:\"File saved\",\nusageT:\"Your usage today\",used:\"Used\",limit:\"Daily limit\",usageNote:\"The limit renews daily. Code fixes count as 3 messages. BYOK messages do not count against your limit.\",upgrade:\"To upgrade, contact us after logging in — or connect your own key to bypass the limit.\",\nbyokT:\"Your own key (BYOK)\",byokS:\"Connect your own API key and use it without counting against your daily limit. The key is stored encrypted and never shown in full.\",baseUrl:\"Service URL (Base URL)\",apiKey:\"API key\",byokModel:\"Model name\",saveKey:\"Save key\",testKey:\"Test connection\",removeKey:\"Remove key\",keyActive:\"Key connected\",keyNone:\"No key connected yet\",testOk:\"Connection OK\",errByok:\"Fill in URL, key and model\",\naccT:\"Your account\",role:\"Role\",created:\"Created\",admin:\"Admin\",member:\"User\",changePass:\"Change password\",curPass:\"Current password\",newPass:\"New password\",changeBtn:\"Change\",passChanged:\"Password changed\",\nadminT:\"User management\",suspended:\"Suspended\",active:\"Active\",suspend:\"Suspend\",unsuspend:\"Activate\",usageToday:\"Usage today\",\nactT:\"Service activation\",actS:\"Status of every service connected to the agent. Test any service in one click, and activate the ones needing a key or a tap from you.\",live:\"Live\",awaiting:\"Awaiting activation\",external:\"External tools\",\nstLive:\"Live\",stKey:\"Needs a key\",stTap:\"Needs your tap\",stExt:\"External tool\",signup:\"Sign-up link\",lastCheck:\"Last check\",never:\"Not checked yet\",test:\"Test\",testing:\"Testing…\",missing:\"Missing\",freeLbl:\"Free tier\",category:\"Category\",healthOk:\"Healthy\",healthBad:\"Has a problem\",\ntabConn:\"Connections\",connT:\"Your connections\",connS:\"Connect external services with a secure link: API key, OAuth (Google/GitHub), webhook, MCP, or a custom REST service. Secrets are stored encrypted and only ever shown masked; a new secret/token is shown exactly once.\",\nconnLinkT:\"Create a connect link\",connService:\"Service\",connCreateLink:\"Create link\",connLinkReady:\"Your connect link is ready (copy and open it):\",connCode:\"Code\",copy:\"Copy\",copied:\"Copied\",\nconnWhT:\"Inbound webhook\",connWhName:\"Webhook name (optional)\",connWhBtn:\"Create webhook\",connMcpT:\"Your MCP endpoint\",connMcpS:\"Plug external tools (like Claude Desktop) into the agent tools with your own token.\",connMcpBtn:\"Create MCP endpoint\",\nconnRestT:\"Custom REST service\",connRestName:\"Service name\",connRestBase:\"Base URL\",connAuthType:\"Auth type\",connAuthVal:\"Auth value (key/token)\",connEpName:\"Endpoint name\",connEpMethod:\"Method\",connEpPath:\"Path\",connRestBtn:\"Add service\",\nconnListT:\"My connections\",connNone:\"No connections yet. Create a link above or say in chat: “create a GitHub connect link”.\",disconnect:\"Disconnect\",connAuditT:\"Recent connection events\",connAuditNone:\"No events yet\",\nsecretOnce:\"Shown exactly once — save it somewhere safe now:\",connTest:\"Test\",connCall:\"Call first endpoint\",\nsysT:\"System status\",sysProviders:\"Providers ready\",sysTools:\"Extra tools ready\",sysUptime:\"Uptime (seconds)\",sysScheduler:\"Scheduler\",sysWhatsapp:\"WhatsApp loop\",sysOn:\"Running\",sysOff:\"Stopped\",sysAlive:\"Alive\",sysUnknown:\"Unknown\",\ntermsT:\"Terms of Service\",privT:\"Privacy Policy\",updated:\"Last updated: December 2026\"}};\nfunction t(k){return (I[lang]&&I[lang][k])||I.ar[k]||k}\nfunction icon(n){var p={\nroute:'<circle cx=\"5\" cy=\"19\" r=\"2.5\"/><circle cx=\"19\" cy=\"5\" r=\"2.5\"/><circle cx=\"19\" cy=\"19\" r=\"2.5\"/><path d=\"M7 17.5 16.5 7M7.5 19H16\"/>',\ntool:'<path d=\"M14.7 6.3a4.5 4.5 0 0 0-6 6L3 18l3 3 5.7-5.7a4.5 4.5 0 0 0 6-6L14 13l-3-3 3.7-3.7z\"/>',\ncloud:'<path d=\"M7 18a4.5 4.5 0 1 1 .6-8.96A5.5 5.5 0 0 1 18.3 11 3.8 3.8 0 0 1 17.5 18H7z\"/>',\nclock:'<circle cx=\"12\" cy=\"12\" r=\"9\"/><path d=\"M12 7v5l3.5 2\"/>',\nhand:'<path d=\"M9 11.5V6a1.8 1.8 0 0 1 3.6 0v-1a1.8 1.8 0 0 1 3.6 0v1a1.8 1.8 0 0 1 3.6 0v6a7.5 7.5 0 0 1-7.5 7.5c-3 0-4.6-1.2-6.4-4L4 12.6c-.6-1 .8-2.1 1.8-1.4L9 13.5\"/>',\nkey:'<circle cx=\"8\" cy=\"15\" r=\"4.5\"/><path d=\"m11.2 11.8 8.3-8.3M16 7l3 3M13 10l2.5 2.5\"/>',\ncheck:'<path d=\"m4.5 12.5 5 5L19.5 7\"/>',\nchat:'<path d=\"M21 12a8 8 0 0 1-8 8H4l-1 1V12a8 8 0 0 1 8-8h2a8 8 0 0 1 8 8z\"/>',\nfolder:'<path d=\"M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z\"/>',\nfile:'<path d=\"M6 2h8l4 4v16H6z\"/><path d=\"M14 2v4h4\"/>',\nchart:'<path d=\"M4 20V10M10 20V4M16 20v-8M22 20H2\"/>',\nuser:'<circle cx=\"12\" cy=\"8\" r=\"4\"/><path d=\"M4 21c1.5-3.5 4.5-5 8-5s6.5 1.5 8 5\"/>',\nshield:'<path d=\"M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6l7-3z\"/>',\nsearch:'<circle cx=\"11\" cy=\"11\" r=\"7\"/><path d=\"m20 20-3.8-3.8\"/>',\nimage:'<rect x=\"3\" y=\"4\" width=\"18\" height=\"16\" rx=\"2\"/><circle cx=\"9\" cy=\"10\" r=\"2\"/><path d=\"m5 19 5-5 3 3 3-3 3 3\"/>',\nglobe:'<circle cx=\"12\" cy=\"12\" r=\"9\"/><path d=\"M3 12h18M12 3c2.5 2.6 3.8 5.7 3.8 9S14.5 18.4 12 21c-2.5-2.6-3.8-5.7-3.8-9S9.5 5.6 12 3z\"/>',\nsend:'<path d=\"M21 3 10 14M21 3l-7 18-4-7-7-4 18-7z\"/>',\npause:'<path d=\"M8 5v14M16 5v14\"/>',play:'<path d=\"M7 4.5v15l13-7.5-13-7.5z\"/>',\ntrash:'<path d=\"M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6\"/>',\nbolt:'<path d=\"M13 2 4 14h6l-1 8 9-12h-6l1-8z\"/>',\nlist:'<path d=\"M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01\"/>',\next:'<path d=\"M14 4h6v6M20 4 11 13M9 5H5a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1h13a1 1 0 0 0 1-1v-4\"/>',\nlink:'<path d=\"M10 14a5 5 0 0 0 7.1 0l2.4-2.4a5 5 0 0 0-7.1-7.1L11 5.9\"/><path d=\"M14 10a5 5 0 0 0-7.1 0L4.5 12.4a5 5 0 0 0 7.1 7.1L13 18.1\"/>'};\nreturn '<svg class=\"ic\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\">'+(p[n]||p.check)+'</svg>'}\nfunction robot(size){return '<img src=\"data:image/webp;base64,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\" width=\"'+size+'\" height=\"'+size+'\" alt=\"وكيل TAKER\" style=\"display:block;object-fit:contain;border-radius:22%\">'}\nfunction toast(msg,bad){var el=$(\"#toast\");el.textContent=msg;el.className=\"toast\"+(bad?\" bad\":\"\");el.style.display=\"block\";clearTimeout(el._h);el._h=setTimeout(function(){el.style.display=\"none\"},4200)}\nasync function api(path,opts){opts=opts||{};var init={method:opts.method||\"GET\",credentials:\"same-origin\",headers:{}};if(opts.body!==undefined){init.headers[\"Content-Type\"]=\"application/json\";init.body=JSON.stringify(opts.body)}\nvar res;try{res=await fetch(path,init)}catch(e){throw new Error(t(\"errNet\"))}\nvar data={};try{data=await res.json()}catch(e){}\nif(!res.ok)throw new Error(data.error||t(\"errNet\"));return data}\nfunction planName(p){return {free:t(\"free\"),starter:t(\"starter\"),\"starter-plus\":t(\"starterPlus\"),pro:t(\"pro\")}[p]||p||\"—\"}\nfunction fmtDate(s){if(!s)return\"—\";var d=new Date(s);return isNaN(d)?String(s):d.toLocaleString(lang===\"ar\"?\"ar-EG\":\"en-GB\",{dateStyle:\"medium\",timeStyle:\"short\"})}\nfunction fmtSize(n){if(n==null)return\"—\";n=Number(n);if(n<1024)return n+\" B\";if(n<1048576)return (n/1024).toFixed(1)+\" KB\";return (n/1048576).toFixed(1)+\" MB\"}\nfunction setLang(l){lang=l;localStorage.setItem(\"taker-router-lang\",l);applyDir();renderNav();route()}\nfunction applyDir(){document.documentElement.lang=lang;document.documentElement.dir=lang===\"ar\"?\"rtl\":\"ltr\";document.title=\"وكيل TAKER\"}\nfunction renderNav(){var h='<a class=\"brand\" href=\"#/\">'+robot(40)+'<span>وكيل TAKER<small>'+t(\"tag\")+'</small></span></a>'\n+'<nav class=\"navlinks\"><a href=\"#/#features\">'+t(\"features\")+'</a><a href=\"#/#catalog\">'+t(\"catalog\")+'</a><a href=\"#/#developers\">'+t(\"developers\")+'</a><a href=\"#/#plans\">'+t(\"plans\")+'</a></nav><div class=\"spacer\"></div>'\n+'<button class=\"btn small ghost\" id=\"langBtn\" aria-label=\"Language\">'+(lang===\"ar\"?\"EN\":\"عربي\")+'</button>';\nif(user)h+='<a class=\"btn small\" href=\"#/dashboard\">'+icon(\"chart\")+t(\"dashboard\")+'</a><button class=\"btn small ghost\" id=\"logoutBtn\">'+t(\"logout\")+'</button>';\nelse h+='<a class=\"btn small ghost\" href=\"#/login\">'+t(\"login\")+'</a><a class=\"btn small primary\" href=\"#/register\">'+t(\"register\")+'</a>';\n$(\"#topnav\").innerHTML=h;\n$(\"#langBtn\").onclick=function(){setLang(lang===\"ar\"?\"en\":\"ar\")};\nvar lo=$(\"#logoutBtn\");if(lo)lo.onclick=async function(){try{await api(\"/api/logout\",{method:\"POST\",body:{}})}catch(e){}user=null;chatMsgs=[];renderNav();location.hash=\"#/\";route()}}\nvar PLANS=[{id:\"free\",price:0,sdg:0,msgs:10,feats:[\"pFree1\",\"pFree2\",\"pFree3\"]},{id:\"starter\",price:3,sdg:37500,msgs:50,feats:[\"pPaid1\",\"pPaid2\",\"pPaid3\"]},{id:\"starter-plus\",price:6,sdg:75000,msgs:100,feats:[\"pPaid1\",\"pPaid2\",\"pPaid3\"],pop:true},{id:\"pro\",price:12,sdg:150000,msgs:200,feats:[\"pPaid1\",\"pPaid2\",\"pPaid3\"]}];\nvar CATALOG=[{\"n\": \"وكيل TAKER AI (Cloudflare Workers AI via own Worker)\", \"c\": \"model\", \"s\": \"key\"}, {\"n\": \"Google AI Studio\", \"c\": \"model\", \"s\": \"key\"}, {\"n\": \"OpenRouter\", \"c\": \"gateway\", \"s\": \"key\"}, {\"n\": \"Gonka Broker\", \"c\": \"model\", \"s\": \"key\"}, {\"n\": \"onomeo\", \"c\": \"gateway\", \"s\": \"key\"}, {\"n\": \"Mediaworkbench.ai\", \"c\": \"model\", \"s\": \"key\"}, {\"n\": \"Lumenfall.ai\", \"c\": \"agent-tool\", \"s\": \"key\"}, {\"n\": \"Pollinations.AI\", \"c\": \"agent-tool\", \"s\": \"live\"}, {\"n\": \"Hugging Face\", \"c\": \"model\", \"s\": \"key\"}, {\"n\": \"Azure Cognitive Services\", \"c\": \"agent-tool\", \"s\": \"key\"}, {\"n\": \"Portkey\", \"c\": \"gateway\", \"s\": \"key\"}, {\"n\": \"Respan\", \"c\": \"gateway\", \"s\": \"key\"}, {\"n\": \"Future AGI\", \"c\": \"gateway\", \"s\": \"key\"}, {\"n\": \"Weflayr\", \"c\": \"gateway\", \"s\": \"key\"}, {\"n\": \"App AI Gateway\", \"c\": \"gateway\", \"s\": \"ext\"}, {\"n\": \"Cohesivity\", \"c\": \"gateway\", \"s\": \"key\"}, {\"n\": \"Arize AX\", \"c\": \"observability\", \"s\": \"key\"}, {\"n\": \"Braintrust\", \"c\": \"observability\", \"s\": \"key\"}, {\"n\": \"Clair\", \"c\": \"agent-tool\", \"s\": \"ext\"}, {\"n\": \"Claix\", \"c\": \"agent-tool\", \"s\": \"key\"}, {\"n\": \"Comet Opik\", \"c\": \"observability\", \"s\": \"key\"}, {\"n\": \"evalship\", \"c\": \"observability\", \"s\": \"key\"}, {\"n\": \"Langfuse\", \"c\": \"observability\", \"s\": \"key\"}, {\"n\": \"LangWatch\", \"c\": \"observability\", \"s\": \"key\"}, {\"n\": \"Latitude\", \"c\": \"observability\", \"s\": \"key\"}, {\"n\": \"Maxim\", \"c\": \"observability\", \"s\": \"key\"}, {\"n\": \"ReportGPT\", \"c\": \"observability\", \"s\": \"ext\"}, {\"n\": \"telemetry.dev\", \"c\": \"observability\", \"s\": \"key\"}, {\"n\": \"Transcript LOL\", \"c\": \"agent-tool\", \"s\": \"key\"}, {\"n\": \"Zenable\", \"c\": \"observability\", \"s\": \"ext\"}, {\"n\": \"CometML\", \"c\": \"compute\", \"s\": \"ext\"}, {\"n\": \"Maxim AI\", \"c\": \"observability\", \"s\": \"key\"}, {\"n\": \"Composio\", \"c\": \"agent-tool\", \"s\": \"key\"}, {\"n\": \"AssetFeed\", \"c\": \"agent-tool\", \"s\": \"key\"}, {\"n\": \"Brave Search API\", \"c\": \"agent-tool\", \"s\": \"key\"}, {\"n\": \"Tavily AI\", \"c\": \"agent-tool\", \"s\": \"key\"}, {\"n\": \"Firecrawl\", \"c\": \"agent-tool\", \"s\": \"key\"}, {\"n\": \"Google Colab\", \"c\": \"compute\", \"s\": \"ext\"}, {\"n\": \"Kaggle\", \"c\": \"compute\", \"s\": \"ext\"}, {\"n\": \"Paperspace\", \"c\": \"compute\", \"s\": \"ext\"}, {\"n\": \"Deepnote\", \"c\": \"compute\", \"s\": \"ext\"}, {\"n\": \"Datalore\", \"c\": \"compute\", \"s\": \"ext\"}, {\"n\": \"Cloudflare Workers AI (TAKER existing)\", \"c\": \"model\", \"s\": \"key\"}, {\"n\": \"Groq\", \"c\": \"model\", \"s\": \"key\"}, {\"n\": \"DeepSeek\", \"c\": \"model\", \"s\": \"key\"}, {\"n\": \"وكيل TAKER (Uppcoder, his existing bot)\", \"c\": \"gateway\", \"s\": \"key\"}, {\"n\": \"الطقس\", \"c\": \"weather\", \"s\": \"live\"}, {\"n\": \"مواقيت الصلاة\", \"c\": \"prayer\", \"s\": \"live\"}, {\"n\": \"تحويل العملات\", \"c\": \"currency\", \"s\": \"live\"}, {\"n\": \"بحث الأخبار\", \"c\": \"news\", \"s\": \"live\"}, {\"n\": \"الترجمة\", \"c\": \"translation\", \"s\": \"live\"}, {\"n\": \"تحليل CSV\", \"c\": \"documents\", \"s\": \"live\"}, {\"n\": \"قراءة المستندات\", \"c\": \"documents\", \"s\": \"live\"}, {\"n\": \"حفظ في الذاكرة\", \"c\": \"memory\", \"s\": \"live\"}, {\"n\": \"استرجاع الذاكرة\", \"c\": \"memory\", \"s\": \"live\"}, {\"n\": \"قائمة الذاكرة\", \"c\": \"memory\", \"s\": \"live\"}, {\"n\": \"حذف من الذاكرة\", \"c\": \"memory\", \"s\": \"live\"}, {\"n\": \"إضافة حدث\", \"c\": \"calendar\", \"s\": \"live\"}, {\"n\": \"عرض المواعيد\", \"c\": \"calendar\", \"s\": \"live\"}, {\"n\": \"حذف حدث\", \"c\": \"calendar\", \"s\": \"live\"}, {\"n\": \"إنشاء تذكير\", \"c\": \"calendar\", \"s\": \"live\"}, {\"n\": \"بحث الأماكن والخرائط\", \"c\": \"maps\", \"s\": \"live\"}, {\"n\": \"توليد/تعديل صورة بالوصف\", \"c\": \"image-edit\", \"s\": \"live\"}, {\"n\": \"قراءة نص من صورة OCR\", \"c\": \"ocr\", \"s\": \"key\"}, {\"n\": \"تحويل النص لصوت\", \"c\": \"voice-tts\", \"s\": \"live\"}, {\"n\": \"تحويل الصوت لنص\", \"c\": \"voice-stt\", \"s\": \"key\"}, {\"n\": \"تفريغ فيديو\", \"c\": \"video-transcription\", \"s\": \"key\"}, {\"n\": \"بحث البريد\", \"c\": \"email\", \"s\": \"key\"}, {\"n\": \"مسودة بريد\", \"c\": \"email\", \"s\": \"key\"}, {\"n\": \"إرسال بريد\", \"c\": \"email\", \"s\": \"key\"}, {\"n\": \"تنبيه تيليغرام\", \"c\": \"telegram\", \"s\": \"key\"}, {\"n\": \"مستودعات GitHub\", \"c\": \"github\", \"s\": \"key\"}, {\"n\": \"قراءة ملف GitHub\", \"c\": \"github\", \"s\": \"key\"}, {\"n\": \"قضايا GitHub\", \"c\": \"github\", \"s\": \"key\"}, {\"n\": \"فتح قضية GitHub\", \"c\": \"github\", \"s\": \"key\"}, {\"n\": \"إرسال Webhook\", \"c\": \"webhooks\", \"s\": \"live\"}, {\"n\": \"أدوات خادم MCP\", \"c\": \"mcp\", \"s\": \"ext\"}, {\"n\": \"استدعاء أداة MCP\", \"c\": \"mcp\", \"s\": \"ext\"}];\nfunction statusChip(s){return '<span class=\"chip '+(s===\"live\"?\"live\":s===\"key\"?\"key\":\"ext\")+'\">'+(s===\"live\"?(lang===\"ar\"?\"شغالة\":\"Live\"):s===\"key\"?(lang===\"ar\"?\"تحتاج مفتاح\":\"Needs key\"):(lang===\"ar\"?\"خارجية\":\"External\"))+'</span>'}\nfunction catalogHtml(compact){var cats=[];CATALOG.forEach(function(x){if(cats.indexOf(x.c)<0)cats.push(x.c)});\nreturn '<div class=\"searchbar\"><input id=\"catSearch\" placeholder=\"'+(lang===\"ar\"?\"ابحث عن خدمة…\":\"Search services…\")+'\"><select id=\"catFilter\"><option value=\"\">'+(lang===\"ar\"?\"كل الفئات\":\"All categories\")+'</option>'+cats.map(function(c){return '<option value=\"'+esc(c)+'\">'+esc(c)+'</option>'}).join(\"\")+'</select></div><div class=\"prov-grid\" id=\"catGrid\"></div>'}\nfunction bindCatalog(){var q=$(\"#catSearch\"),f=$(\"#catFilter\"),g=$(\"#catGrid\");if(!q||!g)return;\nfunction draw(){var v=q.value.trim().toLowerCase(),c=f.value;var items=CATALOG.filter(function(x){return(!c||x.c===c)&&(!v||x.n.toLowerCase().indexOf(v)>=0||x.c.toLowerCase().indexOf(v)>=0)});\ng.innerHTML=items.length?items.map(function(x){return '<div class=\"prov\"><div class=\"row between\"><h4>'+esc(x.n)+'</h4>'+statusChip(x.s)+'</div><p>'+esc(x.c)+'</p>'+(user?'<div style=\"margin-top:10px\"><button class=\"btn small\" data-connect=\"'+esc(x.n)+'\">'+icon(\"link\")+(lang===\"ar\"?\"اربط\":\"Connect\")+'</button></div>':\"\")+'</div>'}).join(\"\"):'<p class=\"empty\">—</p>';\ng.querySelectorAll(\"[data-connect]\").forEach(function(b){b.onclick=function(){currentTab=\"connections\";location.hash=\"#/dashboard\";route();setTimeout(function(){var sel=document.querySelector(\"#linkForm select\");if(sel)sel.focus();window.scrollTo(0,0)},350)}})}\nq.oninput=draw;f.onchange=draw;draw()}\nfunction whatsappCard(){var num=\"+249101301695\",disp=\"+249 10 130 1695\";\nvar greet=lang===\"ar\"?\"سلام وكيل TAKER، عايز أجربك\":\"Hi TAKER Agent, I want to try you\";\nvar link=\"https://wa.me/249101301695?text=\"+encodeURIComponent(greet);\nreturn '<div class=\"card\" style=\"margin-bottom:14px;border-color:rgba(37,211,102,.45)\"><div class=\"row between\" style=\"flex-wrap:wrap;gap:10px\"><div style=\"display:flex;gap:12px;align-items:center\"><div class=\"iconbox\" style=\"color:#25d366\">'+icon(\"send\")+'</div><div><h3 style=\"margin:0\">'+(lang===\"ar\"?\"وكيل TAKER على واتساب\":\"TAKER Agent on WhatsApp\")+'</h3><p class=\"hint\" style=\"margin:2px 0 0\">'+(lang===\"ar\"?\"راسل الوكيل مباشرة من واتساب — الزائر 5 رسائل تجريبية في اليوم، والمسجل برقمو حدود خطتو ومهامو.\":\"Message the agent directly on WhatsApp — guests get 5 trial messages/day, registered numbers get plan limits and tasks.\")+'</p><p dir=\"ltr\" style=\"margin:4px 0 0;font-weight:700;text-align:start\">'+disp+'</p></div></div><div class=\"row\" style=\"gap:8px\"><a class=\"btn primary\" href=\"'+link+'\" target=\"_blank\" rel=\"noopener\">'+icon(\"send\")+(lang===\"ar\"?\"راسل في واتساب\":\"Chat on WhatsApp\")+'</a><button class=\"btn\" type=\"button\" data-copy=\"'+num+'\">'+t(\"copy\")+'</button></div></div></div>'}\nfunction landing(){var ar=lang===\"ar\";\nfunction bub(who,txt){return '<div class=\"bub '+who+'\">'+txt+'</div>'}\nfunction vig(time,title,rows){return '<div class=\"vig\"><div class=\"time\">'+time+' · '+title+'</div>'+rows.join(\"\")+'</div>'}\nvar h='<div class=\"hero\"><div><span class=\"badge\">'+icon(\"bolt\")+(ar?\"وكيلك الشخصي — مجاني للبداية، بدون بطاقة\":\"Your personal agent — free to start, no card\")+'</span>'\n+'<h1>'+(ar?'وكيلك الخاص.<br><span class=\"grad\">راسلو بس.</span>':'Your own agent.<br><span class=\"grad\">Just text it.</span>')+'</h1>'\n+'<p class=\"lead\">'+(ar?\"يتذكر، يربط، ينفذ ويرجع ليك بالنتيجة. إنت تاخد الفضل. موقع ربط يوصّل وكيلك بخدماتك وأدواتك وقنواتك، ويشتغل عند طلبك فقط.\":\"It remembers, connects and gets things done — only when you ask. A connection site for your services, tools and channels.\")+'</p>'\n+'<div class=\"cta\"><a class=\"btn primary\" href=\"#/register\">'+icon(\"link\")+(ar?\"سجل برقم تلفونك\":\"Register with your number\")+'</a><a class=\"btn\" href=\"https://wa.me/249101301695?text='+encodeURIComponent(ar?\"سلام وكيل TAKER، عايز أجربك\":\"Hi TAKER Agent\")+'\" target=\"_blank\" rel=\"noopener\">'+icon(\"send\")+(ar?\"راسل الوكيل واتساب\":\"Text the agent\")+'</a></div>'\n+'<p class=\"note\">'+(ar?\"التسجيل برقم التلفون مع رمز تحقق عبر تيليغرام. الخطة المجانية 10 طلبات يومياً وبدون بطاقة.\":\"Phone registration, verified via Telegram. Free plan: 10 requests/day, no card.\")+'</p></div></div>'\n+'<div class=\"vignettes\">'\n+vig(\"08:14\",ar?\"شنو ناسي؟\":\"What am I forgetting?\",[bub(\"me\",ar?\"يا وكيل، شنو ناسي اليوم؟\":\"hey, what am I forgetting today?\"),bub(\"agent\",ar?\"حاجتين من مهامك: تقرير الجمعة، ومتابعة موقعك كل ساعة.\":\"Two things from your tasks.\"),bub(\"me\",ar?\"اعملهم الاتنين\":\"do both\"),bub(\"agent\",ar?\"<b>تم.</b> التقرير اتجدول، والمتابعة شغالة — النتيجة بتوصلك هنا.\":\"<b>Done.</b> Scheduled and running.\")])\n+vig(\"13:02\",ar?\"اربط خدمتي\":\"Connect my service\",[bub(\"me\",ar?\"اربط لي GitHub\":\"connect my GitHub\"),bub(\"agent\",ar?\"عملت ليك رابط ربط آمن. افتحو ووافق، وأنا أكمل الباقي.\":\"Secure connect link created — open and approve.\"),bub(\"me\",ar?\"وافقت\":\"approved\"),bub(\"agent\",ar?\"<b>اتربط.</b> هسي بقدر أقرأ مستودعاتك عند طلبك.\":\"<b>Connected.</b>\")])\n+vig(\"19:40\",ar?\"سعر الدولار والطقس\":\"Rates and weather\",[bub(\"me\",ar?\"الدولار بكم؟ والطقس في الخرطوم؟\":\"dollar rate? Khartoum weather?\"),bub(\"agent\",ar?\"بجيبهم ليك حيًا من أدواتي الشغالة، ما من ذاكرتي.\":\"Fetching live from my working tools.\"),bub(\"agent\",ar?\"<b>تم.</b> ولو عايزهم كل صباح، قول: كل يوم 8 صباحًا ابعتهم لي.\":\"<b>Done.</b> Ask for it daily at 8am.\")])\n+'</div>'\n+'<section class=\"onenum\"><h2>'+(ar?\"رقم واحد. كل حاجة كنت ناوي تعملها.\":\"One number. Everything you meant to do.\")+'</h2><p class=\"sub\">'+(ar?\"وكيل TAKER عندو رقم واتساب عام — أي زول يقدر يراسلو. والمسجل برقمو في الموقع يلقى خطتو ومهامو واتصالاتو.\":\"The agent has a public WhatsApp number anyone can text.\")+'</p><div class=\"num\">+249 10 130 1695</div><div style=\"height:14px\"></div>'+whatsappCard()+'</section>'\n+'<section id=\"features\"><h2>'+(ar?\"شنو يقدر يعمل ليك؟\":\"What can it do for you?\")+'</h2><p class=\"sub\">'+(ar?\"أمثلة حقيقية من أدوات شغالة فعليًا — والتحتاج مفتاح مكتوب عليها تحتاج مفتاح، بدون ادعاء.\":\"Real examples from working tools; key-gated ones are labeled.\")+'</p><div class=\"grid\">'\n+[[\"clock\",ar?\"مهام متكررة بلغتك\":\"Recurring tasks\",ar?\"«كل يوم 8 صباحًا لخص لي الأخبار» — تتجدول بتوقيت الخرطوم، وتقدر توقفها أو تحذفها أي وقت.\":\"Schedule in plain language, Khartoum time.\"],[\"link\",ar?\"روابط ربط لأي حاجة\":\"Connect links\",ar?\"رابط آمن + QR لأي خدمة: مفتاح API، ويبهوك، MCP، أو أي خدمة REST. ينتهي ويُلغى وقت ما عايز.\":\"Secure link + QR for any service.\"],[\"tool\",ar?\"أدوات يومية شغالة\":\"Daily tools\",ar?\"طقس، مواقيت صلاة، سعر الدولار، ترجمة، أخبار، أماكن، صور وبحث ويب — 24 أداة حية متحققة.\":\"Weather, prayer, rates, translation, news — 24 live tools.\"],[\"cloud\",ar?\"كمبيوتر سحابي وملفات\":\"Cloud computer\",ar?\"مساحة ملفات معزولة ليك براك: احفظ، اقرأ، وحلّل ملفاتك وCSV ومستنداتك.\":\"Your isolated file workspace.\"],[\"key\",ar?\"مفتاحك الخاص BYOK\":\"Bring your own key\",ar?\"وصّل مفتاح نموذجك الخاص مشفرًا ومقنّعًا، ورسائلو ما بتتحسب من حدّ خطتك.\":\"Encrypted, masked, off your quota.\"],[\"route\",ar?\"للمطورين: API وMCP\":\"For developers\",ar?\"نقطة API واحدة متوافقة ومفاتيح خاصة بيك، ونقطة MCP تربط أدواتك الخارجية.\":\"One API endpoint plus MCP.\"]]\n.map(function(f){return '<div class=\"card\"><div class=\"iconbox\">'+icon(f[0])+'</div><h3>'+f[1]+'</h3><p>'+f[2]+'</p></div>'}).join(\"\")+'</div></section>'\n+'<section><h2>'+(ar?\"مهام متكررة بلا حدود. اكتبها زي رسالة.\":\"Automations, written like a text.\")+'</h2><p class=\"sub\">'+(ar?\"قولها بالعربي وخلاص. الوكيل يأكد ليك الموعد الجاي بتوقيت الخرطوم، وكل تنفيذ بيتسجل.\":\"Say it in Arabic; every run is logged.\")+'</p><div class=\"steps\">'\n+[[ar?\"سجل برقم تلفونك\":\"Register by phone\",ar?\"رقم + اسم + كلمة مرور، ورمز تحقق عبر تيليغرام — بدون إيميل وبدون بطاقة.\":\"Number + name + password, Telegram verification.\"],[ar?\"اربط خدماتك\":\"Connect services\",ar?\"اختار من الكتالوج أو اصنع رابط ربط لأي حاجة عندها API.\":\"Pick from the catalog or make a connect link.\"],[ar?\"اطلب، وهو ينفذ\":\"Ask, it does\",ar?\"من الموقع أو واتساب. عند طلبك فقط — ما في شغل من وراك.\":\"From the site or WhatsApp, only when asked.\"]]\n.map(function(x){return '<div class=\"step\"><h3>'+x[0]+'</h3><p>'+x[1]+'</p></div>'}).join(\"\")+'</div></section>'\n+'<section id=\"catalog\"><h2>'+t(\"catalog\")+'</h2><p class=\"sub\">'+(ar?\"كل الخدمات والأدوات بحالتها الحقيقية: شغالة، تحتاج مفتاح، أو خارجية روابط فقط.\":\"Every service with its real status.\")+'</p><div id=\"landingCatalog\">'+catalogHtml(false)+'</div></section>'\n+'<section><h2>'+(ar?\"خصوصيتك خط أحمر\":\"Private by design\")+'</h2><p class=\"sub\">'+(ar?\"إنت البتقرر الوكيل يعرف شنو ويشارك شنو.\":\"You decide what it knows and shares.\")+'</p><div class=\"privgrid\">'\n+[[ar?\"مشفر\":\"Encrypted\",ar?\"مفاتيحك مشفرة ومقنّعة، وما بتظهر تاني بعد حفظها.\":\"Keys encrypted and masked.\"],[ar?\"بيسأل أول\":\"Checks first\",ar?\"قبل أي تعديل أو إرسال ما طلبتو، بياخد موافقتك.\":\"Asks before anything unrequested.\"],[ar?\"ما في شغل من وراك\":\"Nothing behind your back\",ar?\"بيشتغل عند طلبك أو في مهامك المجدولة بس.\":\"Only on request or your schedule.\"],[ar?\"معزول ليك براك\":\"Isolated\",ar?\"ملفاتك ومهامك واتصالاتك منفصلة عن أي مستخدم تاني.\":\"Your data is isolated.\"],[ar?\"حالة حقيقية\":\"Honest status\",ar?\"الشغالة شغالة، والتحتاج مفتاح مكتوب عليها — ما في ادعاء اتصال وهمي.\":\"No fake connected claims.\"],[ar?\"اقطع أي ربط\":\"Disconnect anytime\",ar?\"أي اتصال أو رابط تقدر تلغيه بضغطة.\":\"Revoke any connection in one tap.\"]]\n.map(function(x){return '<div class=\"card\"><h3 style=\"margin-top:0\">'+x[0]+'</h3><p>'+x[1]+'</p></div>'}).join(\"\")+'</div></section>'\n+'<section id=\"plans\"><h2>'+(ar?\"ابدأ مجانًا.\":\"Start free.\")+'</h2><p class=\"sub\">'+(ar?\"بدون بطاقة وبدون انتظار. الخطة المجانية 10 طلبات يومياً، والمدفوعة ترفع حدّك.\":\"No card, no waitlist.\")+'</p>'\n+'<div class=\"receipt\"><div class=\"rrow\"><b>وكيل TAKER</b><span>'+(ar?\"وكيلك الشخصي\":\"Your agent\")+'</span></div>'\n+PLANS.map(function(p){return '<div class=\"rrow\"><span>'+planName(p.id)+' · '+p.msgs+' '+(ar?\"طلب/يوم\":\"req/day\")+'</span><span>'+(p.price?\"$\"+p.price+\" / \"+(p.sdg?p.sdg.toLocaleString(\"en-US\")+\" SDG\":\"\"):(ar?\"مجانًا\":\"Free\"))+'</span></div>'}).join(\"\")\n+'<div class=\"rrow\"><span>'+(ar?\"روابط ربط + كتالوج خدمات\":\"Connect links + catalog\")+'</span><span>'+(ar?\"مشمول\":\"incl.\")+'</span></div>'\n+'<div class=\"rrow\"><span>'+(ar?\"واتساب + مهام متكررة\":\"WhatsApp + recurring\")+'</span><span>'+(ar?\"مشمول\":\"incl.\")+'</span></div>'\n+'<div class=\"rrow rtot\"><span>'+(ar?\"البداية\":\"To start\")+'</span><span>$0.00</span></div>'\n+'<p style=\"text-align:center;margin:16px 0 4px\"><b>'+(ar?\"شكرًا إنك ما عملتها بنفسك.\":\"Thanks for not doing it yourself.\")+'</b></p></div>'\n+'<div class=\"plans\" style=\"margin-top:22px\">'+PLANS.map(function(p){return '<div class=\"plan'+(p.pop?\" pop\":\"\")+'\">'+(p.pop?'<span class=\"tag\">'+t(\"popular\")+'</span>':\"\")+'<h3>'+planName(p.id)+'</h3><div class=\"price\">$'+p.price+' <small>'+t(\"perMonth\")+'</small></div><div class=\"sdg\">'+(p.sdg?p.sdg.toLocaleString(\"en-US\")+\" SDG\":\"0 SDG\")+' · '+p.msgs+\" \"+t(\"msgsDay\")+'</div><ul>'+p.feats.map(function(f){return '<li>'+icon(\"check\")+'<span>'+t(f)+'</span></li>'}).join(\"\")+'</ul><a class=\"btn '+(p.pop?\"primary\":\"\")+'\" href=\"#/register\">'+(p.price?t(\"choose\"):t(\"startNow\"))+'</a></div>'}).join(\"\")+'</div></section>'\n+'<section id=\"faq\" class=\"faq\"><h2>'+t(\"faqT\")+'</h2><div style=\"height:14px\"></div>'\n+[[\"q1\",\"a1\"],[\"q2\",\"a2\"],[\"q3\",\"a3\"],[\"q4\",\"a4\"],[\"q5\",\"a5\"]].map(function(q){return '<details><summary>'+t(q[0])+'</summary><p>'+t(q[1])+'</p></details>'}).join(\"\")+'</section>'\n+'<section class=\"finalcta\"><h2>'+(ar?\"دورك هسي.\":\"Your move.\")+'</h2><p class=\"sub\">'+(ar?\"كل حاجة في الصفحة دي بدت برسالة واحدة. رسالتك جاهزة.\":\"Everything here started with one text.\")+'</p><div class=\"cta\" style=\"justify-content:center\"><a class=\"btn primary\" href=\"https://wa.me/249101301695?text='+encodeURIComponent(ar?\"سلام وكيل TAKER\":\"Hi TAKER Agent\")+'\" target=\"_blank\" rel=\"noopener\">'+icon(\"send\")+(ar?\"راسل وكيل TAKER\":\"Text TAKER Agent\")+'</a><a class=\"btn\" href=\"#/register\">'+(ar?\"سجل برقم تلفونك\":\"Register by phone\")+'</a></div><p class=\"note\">'+(ar?\"مجانًا للبداية. بدون بطاقة. التسجيل برقم التلفون بس.\":\"Free to start. No card. Phone only.\")+'</p></section>'\n+footer();return h}\n\nfunction footer(){return '<footer><div class=\"foot\"><span>'+robot(30)+'</span><span>'+t(\"rights\")+'</span><div class=\"spacer\"></div><a href=\"#/terms\">'+t(\"terms\")+'</a><a href=\"#/privacy\">'+t(\"privacy\")+'</a></div></footer>'}\nfunction authForm(mode){var reg=mode===\"register\";\nreturn '<div class=\"panel\"><div style=\"text-align:center\">'+robot(84)+'</div><h2>'+t(reg?\"regT\":\"loginT\")+'</h2><p class=\"sub\">'+t(reg?\"regS\":\"loginS\")+'</p><div class=\"err\" id=\"formErr\"></div>'\n+'<form id=\"authForm\" novalidate>'\n+(reg?'<div class=\"field\"><label>'+(lang===\"ar\"?\"رقم التلفون\":\"Phone number\")+'</label><input name=\"phone\" type=\"tel\" dir=\"ltr\" autocomplete=\"tel\" placeholder=\"+2499xxxxxxxx\"><div class=\"hint\">'+(lang===\"ar\"?\"سوداني يبدأ 09 أو +249 — رمز التحقق عبر تيليغرام\":\"Sudanese 09 or +249 — verification via Telegram\")+'</div></div>'\n+'<div class=\"field\"><label>'+(lang===\"ar\"?\"الاسم\":\"Name\")+'</label><input name=\"name\" autocomplete=\"name\"></div>'\n+'<input class=\"hp\" name=\"website\" tabindex=\"-1\" autocomplete=\"off\" aria-hidden=\"true\">'\n:'<div class=\"field\"><label>'+t(\"identifier\")+'</label><input name=\"identifier\" type=\"tel\" dir=\"ltr\" autocomplete=\"tel\" placeholder=\"+2499xxxxxxxx\"></div>')\n+'<div class=\"field\"><label>'+t(\"password\")+'</label><input name=\"password\" type=\"password\" autocomplete=\"'+(reg?\"new-password\":\"current-password\")+'\">'+(reg?'<div class=\"hint\">'+t(\"passHint\")+'</div>':\"\")+'</div>'\n+(reg?'<label class=\"check\"><input type=\"checkbox\" name=\"terms\"><span>'+t(\"agree\")+' <a href=\"#/terms\" target=\"_blank\">'+t(\"terms\")+'</a> '+t(\"and\")+' <a href=\"#/privacy\" target=\"_blank\">'+t(\"privacy\")+'</a></span></label>':\"\")\n+'<button class=\"btn primary\" style=\"width:100%;padding:12px\" id=\"authBtn\" type=\"submit\">'+t(reg?\"createAcc\":\"loginBtn\")+'</button>'\n+'<div id=\"verifyBox\" style=\"margin-top:16px\"></div>'\n+'<p class=\"hint\" style=\"text-align:center;margin-top:16px\">'+t(reg?\"haveAcc\":\"noAcc\")+' <a href=\"#/'+(reg?\"login\":\"register\")+'\">'+t(reg?\"login\":\"register\")+'</a></p></form></div>'+footer()}\nfunction bindAuth(mode){$(\"#authForm\").onsubmit=async function(e){e.preventDefault();var f=e.target,err=$(\"#formErr\"),btn=$(\"#authBtn\");\nfunction fail(m){err.textContent=m;err.style.display=\"block\"}\nerr.style.display=\"none\";\nif(mode===\"register\"){\nvar phone=f.phone.value.trim(),name=f.name.value.trim(),pw=f.password.value;\nif(phone.replace(/\\D/g,\"\").length<9)return fail(lang===\"ar\"?\"اكتب رقم تلفون صحيح\":\"Enter a valid phone number\");\nif(!name)return fail(lang===\"ar\"?\"اكتب اسمك\":\"Enter your name\");\nif(pw.length<8)return fail(t(\"errPass\"));\nif(!f.terms.checked)return fail(t(\"errTerms\"));\nbtn.disabled=true;btn.innerHTML='<span class=\"spin\"></span> '+t(\"loading\");\ntry{var d=await api(\"/api/register/phone\",{method:\"POST\",body:{phone:phone,name:name,password:pw,terms:true,website:f.website.value||\"\"}});\nbtn.disabled=false;btn.textContent=t(\"createAcc\");\nvar box=$(\"#verifyBox\");\nbox.innerHTML='<div class=\"card\"><h4 style=\"margin:0 0 8px\">'+(lang===\"ar\"?\"رمز التحقق\":\"Verification code\")+': <span dir=\"ltr\" style=\"font-size:22px;letter-spacing:3px\">'+esc(d.code)+'</span></h4>'\n+'<p class=\"hint\">'+esc(d.instructions_ar||\"\")+'</p><p class=\"hint\">'+(lang===\"ar\"?\"الرمز صالح 10 دقائق. بعد مشاركة رقمك في تيليغرام حندخلك تلقائيًا.\":\"Code valid 10 minutes.\")+'</p>'\n+'<a class=\"btn primary\" style=\"width:100%;padding:12px\" target=\"_blank\" rel=\"noopener\" href=\"'+esc(d.telegram_url)+'\">'+icon(\"send\")+(lang===\"ar\"?\"افتح تيليغرام للتحقق\":\"Open Telegram to verify\")+'</a>'\n+'<p class=\"hint\" id=\"pollState\" style=\"text-align:center;margin-top:10px\">'+(lang===\"ar\"?\"بانتظار التحقق…\":\"Waiting for verification…\")+'</p></div>';\nvar tries=0;var iv=setInterval(async function(){tries++;\ntry{var st=await api(\"/api/register/phone/status\",{method:\"POST\",body:{poll_token:d.poll_token}});\nif(st.status===\"verified\"){clearInterval(iv);user=st.user;await refreshMe();renderNav();toast(lang===\"ar\"?\"تم التحقق، أهلاً بيك\":\"Verified\");location.hash=\"#/dashboard\";route()}\nelse if(st.status===\"expired\"){clearInterval(iv);var ps=$(\"#pollState\");if(ps)ps.textContent=lang===\"ar\"?\"انتهى الرمز، اطلب رمز جديد\":\"Code expired\"}}\ncatch(ex){}\nif(tries>120)clearInterval(iv)},5000)}\ncatch(ex){fail(ex.message);btn.disabled=false;btn.textContent=t(\"createAcc\")}\nreturn}\nvar id=f.identifier.value.trim(),pw2=f.password.value;if(!id)return fail(t(\"errId\"));if(!pw2)return fail(t(\"errFill\"));\nbtn.disabled=true;btn.innerHTML='<span class=\"spin\"></span> '+t(\"loading\");\ntry{var d2=await api(\"/api/login\",{method:\"POST\",body:{identifier:id,password:pw2}});user=d2.user;await refreshMe();renderNav();location.hash=\"#/dashboard\";route()}\ncatch(ex){fail(ex.message);btn.disabled=false;btn.textContent=t(\"loginBtn\")}}}\nfunction legal(kind){var ar=lang===\"ar\";var body=\"\";\nif(kind===\"terms\"){body=ar?\n'<h3>الخدمة</h3><p>وكيل TAKER خدمة وكيل ذكاء اصطناعي بأدوات وحاسوب سحابي ومهام متكررة. باستخدامك الخدمة أنت توافق على هذه الشروط.</p><h3>الحساب</h3><p>أنت مسؤول عن سرية كلمة مرورك وعن كل نشاط يتم من حسابك. قد نوقف حسابات تسيء الاستخدام.</p><h3>الحدود والتوفر</h3><p>لكل خطة حد رسائل يومي (المجانية 10، وإصلاح الكود يُحسب 3). الخدمة تعتمد على حدود مجانية لدى مزوّدي النماذج؛ الحدود قد تتغير ولا نقدّم ضمان تشغيل دائم أو خلوّ من الأخطاء. ردود الذكاء الاصطناعي قد تكون غير دقيقة — تحقق قبل الاعتماد عليها في قرارات مهمة.</p><h3>الاستخدام المقبول</h3><ul><li>ممنوع استخدام الخدمة في أنشطة غير قانونية أو مؤذية أو لانتهاك حقوق الآخرين.</li><li>ممنوع محاولة اختراق الخدمة أو حسابات المستخدمين أو تجاوز الحدود بوسائل آلية.</li><li>ممنوع إرسال بريد مزعج أو محتوى ضار عبر المهام المجدولة.</li></ul><h3>ملفاتك ومحتواك</h3><p>ملفاتك ومحتواك ملكك. أنت مسؤول عن نسخك الاحتياطية؛ قد نفقد بيانات عند أعطال خارجة عن إرادتنا.</p><h3>الخطط المدفوعة</h3><p>الأسعار معلنة في صفحة الخطط بالدولار وما يعادلها بالجنيه السوداني بسعر 12,500. التفعيل يتم بعد تأكيد الدفع.</p><h3>التعديلات</h3><p>قد نحدّث هذه الشروط، واستمرارك في الاستخدام يعني قبول التحديث.</p>'\n:'<h3>The service</h3><p>TAKER Agent is an AI agent with tools, a cloud computer and recurring tasks. By using it you agree to these terms.</p><h3>Your account</h3><p>You are responsible for your password and all activity on your account. Abusive accounts may be suspended.</p><h3>Limits and availability</h3><p>Each plan has a daily message limit (Free: 10; code fixes count as 3). The service relies on free tiers from model providers; limits may change and we do not guarantee constant uptime or error-free operation. AI replies can be inaccurate — verify before relying on them for important decisions.</p><h3>Acceptable use</h3><ul><li>No illegal or harmful activity, and no infringing others’ rights.</li><li>No attempting to breach the service or other accounts, or to bypass limits automatically.</li><li>No spam or harmful content via scheduled tasks.</li></ul><h3>Your files and content</h3><p>Your files and content are yours. Keep your own backups; data may be lost in failures beyond our control.</p><h3>Paid plans</h3><p>Prices are listed on the plans page in USD with the SDG equivalent at 12,500 SDG per dollar. Activation follows payment confirmation.</p><h3>Changes</h3><p>We may update these terms; continued use means acceptance.</p>'}\nelse{body=ar?\n'<h3>شنو بنجمع؟</h3><p>بيانات حسابك (اسم المستخدم والبريد وكلمة مرور مشفّرة)، رسائلك ومهامك وملفاتك داخل مساحتك، وعدادات الاستخدام اليومية. لو وصّلت مفتاحك الخاص يُحفظ مشفّراً ولا يظهر كاملاً.</p><h3>كيف نستخدمها؟</h3><p>لتشغيل الخدمة فقط: توجيه طلباتك للنماذج، تنفيذ مهامك، وحفظ ملفاتك. طلباتك تمر لمزوّدي النماذج لمعالجتها حسب سياساتهم.</p><h3>ما لا نفعله</h3><p>ما بنبيع بياناتك ولا نستخدمها للإعلانات. الوكيل ما بيشتغل في الخلفية بدون طلبك، عدا المهام المجدولة اللي أنشأتها.</p><h3>الأمان والعزل</h3><p>كل مستخدم عنده مساحة معزولة. الجلسات عبر كوكيز آمنة. مع ذلك لا توجد حماية مطلقة على الإنترنت.</p><h3>حقوقك</h3><p>تقدر تحذف ملفاتك ومفتاحك في أي وقت من لوحة التحكم، وتطلب حذف حسابك بالتواصل معنا.</p>'\n:'<h3>What we collect</h3><p>Your account data (username, email, hashed password), your messages, tasks and files in your workspace, and daily usage counters. If you connect your own key it is stored encrypted and never shown in full.</p><h3>How we use it</h3><p>Only to run the service: routing your requests to models, executing your tasks, and storing your files. Requests pass to model providers for processing under their policies.</p><h3>What we do not do</h3><p>We do not sell your data or use it for advertising. The agent does not run in the background without your request, except scheduled tasks you created.</p><h3>Security and isolation</h3><p>Each user has an isolated workspace and sessions use secure cookies. Still, no internet service is absolutely secure.</p><h3>Your rights</h3><p>You can delete your files and key anytime from the dashboard, and request account deletion by contacting us.</p>'}\nreturn '<div class=\"panel wide legal\"><h2>'+t(kind===\"terms\"?\"termsT\":\"privT\")+'</h2><p class=\"hint\">'+t(\"updated\")+'</p>'+body+'</div>'+footer()}\nasync function refreshMe(){try{var d=await api(\"/api/me\");user=d.user;var u=d.usage||{};user.usage_today=(u.today!=null?u.today:(u.usage_today!=null?u.usage_today:d.usage_today));user.limit=(u.limit!=null?u.limit:d.limit);user.remaining=(u.remaining!=null?u.remaining:d.remaining);if(d.byok)user.byok=d.byok}catch(e){user=null}authChecked=true}\nfunction dashboard(){var tabs=[[\"connections\",\"link\",\"tabConn\"],[\"catalog\",\"search\",\"catalog\"],[\"dev\",\"route\",\"developers\"],[\"tasks\",\"clock\",\"tabTasks\"],[\"files\",\"folder\",\"tabFiles\"],[\"usage\",\"chart\",\"tabUsage\"],[\"byok\",\"key\",\"tabByok\"],[\"chat\",\"chat\",\"tabChat\"],[\"account\",\"user\",\"tabAccount\"]];\nif(user&&user.role===\"admin\")tabs.push([\"admin\",\"shield\",\"tabAdmin\"]);\nreturn '<div class=\"dash\"><div class=\"dash-head\"><h2>'+t(\"hello\")+'، '+esc(user.username)+'</h2><span class=\"chip\">'+t(\"planLbl\")+': '+esc(planName(user.plan))+'</span>'\n+'<span class=\"chip\" id=\"usageChip\">'+t(\"today\")+': '+esc(user.usage_today!=null?user.usage_today:\"—\")+' / '+esc(user.limit!=null?user.limit:\"—\")+' · '+t(\"remaining\")+': '+esc(user.remaining!=null?user.remaining:\"—\")+'</span></div>'\n+'<div class=\"tabs\" role=\"tablist\">'+tabs.map(function(x){return '<button class=\"tab'+(currentTab===x[0]?\" active\":\"\")+'\" data-tab=\"'+x[0]+'\">'+icon(x[1])+t(x[2])+'</button>'}).join(\"\")+'</div>'\n+'<div id=\"tabBody\"><p class=\"empty\">'+t(\"loading\")+'</p></div></div>'+footer()}\nfunction bindDash(){document.querySelectorAll(\"[data-tab]\").forEach(function(b){b.onclick=function(){currentTab=b.dataset.tab;openFile=null;$(\"#app\").innerHTML=dashboard();bindDash();loadTab()}});loadTab()}\nfunction loadTab(){({chat:tabChat,tasks:tabTasks,files:tabFiles,usage:tabUsage,byok:tabByok,connections:tabConnections,catalog:tabCatalog,dev:tabDev,account:tabAccount,admin:tabAdmin}[currentTab]||tabConnections)()}\nfunction updateUsageChip(u){if(!u)return;user.usage_today=(u.used!=null?u.used:u.today);user.limit=u.limit;user.remaining=u.remaining;var c=$(\"#usageChip\");if(c)c.textContent=t(\"today\")+\": \"+user.usage_today+\" / \"+u.limit+\" · \"+t(\"remaining\")+\": \"+u.remaining}\nasync function tabChat(){var b=$(\"#tabBody\");var caps=[\"cap1\",\"cap2\",\"cap3\",\"cap4\",\"cap5\",\"cap6\",\"cap7\"];\nvar quick=[[\"search\",\"qSearch\",\"qSearchP\"],[\"image\",\"qImage\",\"qImageP\"],[\"clock\",\"qTask\",\"qTaskP\"],[\"globe\",\"qSite\",\"qSiteP\"]];\nb.innerHTML='<div class=\"caps\"><b style=\"font-size:14px\">'+t(\"capsT\")+'</b>'+caps.map(function(c){return '<span class=\"chip\">'+t(c)+'</span>'}).join(\"\")+'</div><p class=\"hint\" style=\"margin:-6px 0 14px\">'+t(\"capsNote\")+'</p>'\n+'<div class=\"chatbox\"><div class=\"msgs\" id=\"msgs\"><p class=\"empty\">'+t(\"loading\")+'</p></div>'\n+'<div class=\"quick\">'+quick.map(function(q,i){return '<button class=\"qchip\" data-q=\"'+i+'\">'+icon(q[0])+t(q[1])+'</button>'}).join(\"\")+'</div>'\n+'<form class=\"composer\" id=\"chatForm\"><textarea id=\"chatInput\" rows=\"2\" placeholder=\"'+esc(t(\"chatPh\"))+'\"></textarea><button class=\"btn primary\" id=\"sendBtn\" type=\"submit\">'+icon(\"send\")+t(\"send\")+'</button></form></div>';\nfunction draw(){var m=$(\"#msgs\");if(!m)return;\nif(!chatMsgs.length){m.innerHTML='<div class=\"empty\">'+robot(90)+'<p>'+t(\"chatEmpty\")+'</p></div>';return}\nm.innerHTML=chatMsgs.map(function(x){return '<div class=\"msg '+(x.role===\"user\"?\"user\":\"assistant\")+'\">'+esc(x.content)+(x.model?'<span class=\"meta\">'+t(\"model\")+': '+esc(x.model)+'</span>':\"\")+'</div>'}).join(\"\");\nm.scrollTop=m.scrollHeight}\nif(!chatMsgs.length){try{var d=await api(\"/api/chat/history\");chatMsgs=(d.messages||[]).map(function(x){return{role:x.role,content:x.content}})}catch(e){}}\ndraw();\ndocument.querySelectorAll(\"[data-q]\").forEach(function(btn){btn.onclick=function(){var inp=$(\"#chatInput\");inp.value=t(quick[Number(btn.dataset.q)][2]);inp.focus()}});\nvar inp=$(\"#chatInput\");\ninp.addEventListener(\"keydown\",function(e){if(e.key===\"Enter\"&&!e.shiftKey){e.preventDefault();$(\"#chatForm\").requestSubmit()}});\n$(\"#chatForm\").onsubmit=async function(e){e.preventDefault();var prompt=inp.value.trim();if(!prompt)return;\nvar btn=$(\"#sendBtn\");chatMsgs.push({role:\"user\",content:prompt});inp.value=\"\";draw();\nchatMsgs.push({role:\"assistant\",content:t(\"thinking\")});draw();\nbtn.disabled=true;btn.innerHTML='<span class=\"spin\"></span>';\ntry{var d=await api(\"/api/chat\",{method:\"POST\",body:{prompt:prompt}});\nchatMsgs[chatMsgs.length-1]={role:\"assistant\",content:d.reply||\"\",model:d.model||\"\"};\nif(d.usage)updateUsageChip(d.usage)}\ncatch(ex){chatMsgs[chatMsgs.length-1]={role:\"assistant\",content:ex.message};toast(ex.message,true)}\nbtn.disabled=false;btn.innerHTML=icon(\"send\")+t(\"send\");draw();inp.focus()}}\nasync function tabTasks(){var b=$(\"#tabBody\");\nb.innerHTML='<h3 style=\"margin:0 0 4px\">'+t(\"tasksT\")+'</h3><p class=\"sub\">'+t(\"tasksS\")+'</p><div class=\"err\" id=\"tErr\"></div>'\n+'<form id=\"taskForm\" class=\"card\" style=\"margin-bottom:16px\"><div class=\"field\"><label>'+t(\"addTask\")+'</label><input name=\"phrase\" placeholder=\"'+esc(t(\"taskPhrase\"))+'\"></div>'\n+'<details><summary style=\"cursor:pointer;font-weight:800;color:var(--muted)\">'+t(\"advanced\")+'</summary><div style=\"height:10px\"></div>'\n+'<div class=\"field\"><label>'+t(\"taskName\")+'</label><input name=\"name\"></div><div class=\"field\"><label>'+t(\"cronLbl\")+'</label><input name=\"cron\" dir=\"ltr\" placeholder=\"0 8 * * *\"></div>'\n+'<div class=\"field\"><label>'+t(\"taskPrompt\")+'</label><textarea name=\"prompt\" rows=\"2\"></textarea></div></details>'\n+'<button class=\"btn primary\" id=\"taskBtn\" type=\"submit\">'+icon(\"clock\")+t(\"addTask\")+'</button></form><div class=\"list\" id=\"taskList\"><p class=\"empty\">'+t(\"loading\")+'</p></div>';\nasync function load(){var list=$(\"#taskList\");try{var d=await api(\"/api/tasks\");var tasks=d.tasks||[];\nif(!tasks.length){list.innerHTML='<p class=\"empty\">'+t(\"noTasks\")+'</p>';return}\nlist.innerHTML=tasks.map(function(x){return '<div class=\"item\"><div class=\"row between\"><div><h4>'+esc(x.name||x.prompt||\"—\")+'</h4><p>'+esc(x.prompt||\"\")+'</p><p dir=\"ltr\" style=\"text-align:start\">'+esc(x.cron||\"\")+'</p>'\n+'<p>'+t(\"nextRun\")+': '+esc(x.next_run_ar||\"—\")+'</p></div><span class=\"chip '+(x.enabled?\"live\":\"key\")+'\">'+t(x.enabled?\"enabled\":\"paused\")+'</span></div>'\n+'<div class=\"row between\" style=\"margin-top:11px\"><div class=\"actions\">'\n+'<button class=\"iconbtn\" data-act=\"'+(x.enabled?\"pause\":\"resume\")+'\" data-id=\"'+esc(x.id)+'\" title=\"'+t(x.enabled?\"pause\":\"resume\")+'\" aria-label=\"'+t(x.enabled?\"pause\":\"resume\")+'\">'+icon(x.enabled?\"pause\":\"play\")+'</button>'\n+'<button class=\"iconbtn\" data-act=\"run\" data-id=\"'+esc(x.id)+'\" title=\"'+t(\"runNow\")+'\" aria-label=\"'+t(\"runNow\")+'\">'+icon(\"bolt\")+'</button>'\n+'<button class=\"iconbtn\" data-act=\"runs\" data-id=\"'+esc(x.id)+'\" title=\"'+t(\"runs\")+'\" aria-label=\"'+t(\"runs\")+'\">'+icon(\"list\")+'</button>'\n+'<button class=\"iconbtn danger\" data-act=\"del\" data-id=\"'+esc(x.id)+'\" title=\"'+t(\"del\")+'\" aria-label=\"'+t(\"del\")+'\">'+icon(\"trash\")+'</button></div></div>'\n+'<div id=\"runs-'+esc(x.id)+'\"></div></div>'}).join(\"\");\nlist.querySelectorAll(\"[data-act]\").forEach(function(btn){btn.onclick=async function(){var id=btn.dataset.id,act=btn.dataset.act;\nif(act===\"del\"&&!confirm(t(\"confirmDel\")))return;\nbtn.disabled=true;\ntry{\nif(act===\"runs\"){var d2=await api(\"/api/tasks/\"+encodeURIComponent(id)+\"/runs\");var runs=d2.runs||[];\n$(\"#runs-\"+CSS.escape(id)).innerHTML='<div style=\"margin-top:12px;border-top:1px solid var(--line);padding-top:10px\"><b style=\"font-size:14px\">'+t(\"runs\")+'</b>'\n+(runs.length?runs.map(function(r){return '<p class=\"hint\" style=\"margin:8px 0\"><b>'+esc(fmtDate(r.started_at))+'</b> · '+esc(r.status||\"\")+'<br>'+esc(r.result||\"\")+'</p>'}).join(\"\"):'<p class=\"hint\">'+t(\"noRuns\")+'</p>')+'</div>';\nbtn.disabled=false;return}\nif(act===\"del\")await api(\"/api/tasks/\"+encodeURIComponent(id),{method:\"DELETE\"});\nelse await api(\"/api/tasks/\"+encodeURIComponent(id)+\"/\"+act,{method:\"POST\",body:{}});\ntoast(act===\"run\"?t(\"taskRan\"):act===\"del\"?t(\"deleted\"):t(\"done\"));await load()}\ncatch(ex){toast(ex.message,true);btn.disabled=false}}})}\ncatch(ex){list.innerHTML='<p class=\"empty\">'+esc(ex.message)+'</p>'}}\n$(\"#taskForm\").onsubmit=async function(e){e.preventDefault();var f=e.target,err=$(\"#tErr\"),btn=$(\"#taskBtn\");\nvar phrase=f.phrase.value.trim(),cron=f.cron.value.trim(),prompt=f.prompt.value.trim(),name=f.name.value.trim();\nvar body=cron||prompt?{cron:cron,prompt:prompt,name:name}:{phrase:phrase};\nif(cron||prompt){if(!cron||!prompt){err.textContent=t(\"errFill\");err.style.display=\"block\";return}}\nelse if(!phrase){err.textContent=t(\"errFill\");err.style.display=\"block\";return}\nerr.style.display=\"none\";btn.disabled=true;btn.innerHTML='<span class=\"spin\"></span> '+t(\"saving\");\ntry{await api(\"/api/tasks\",{method:\"POST\",body:body});f.reset();toast(t(\"taskAdded\"));await load()}\ncatch(ex){err.textContent=ex.message;err.style.display=\"block\"}\nbtn.disabled=false;btn.innerHTML=icon(\"clock\")+t(\"addTask\")};\nload()}\nasync function tabFiles(){var b=$(\"#tabBody\");\nif(openFile){b.innerHTML='<div class=\"row between\"><h3 style=\"margin:0\">'+t(\"editing\")+': <span dir=\"ltr\">'+esc(openFile)+'</span></h3><button class=\"btn small ghost\" id=\"backBtn\">'+t(\"back\")+'</button></div>'\n+'<div style=\"height:12px\"></div><div class=\"err\" id=\"fErr\"></div><textarea class=\"editor\" id=\"editor\" spellcheck=\"false\">'+t(\"loading\")+'</textarea>'\n+'<div class=\"row\" style=\"margin-top:12px\"><button class=\"btn primary\" id=\"saveBtn\">'+icon(\"check\")+t(\"save\")+'</button><button class=\"btn danger\" id=\"delBtn\">'+icon(\"trash\")+t(\"del\")+'</button></div>';\n$(\"#backBtn\").onclick=function(){openFile=null;tabFiles()};\ntry{var d=await api(\"/api/files/content?path=\"+encodeURIComponent(openFile));$(\"#editor\").value=d.content||\"\"}\ncatch(ex){var er=$(\"#fErr\");er.textContent=ex.message;er.style.display=\"block\";$(\"#editor\").value=\"\"}\n$(\"#saveBtn\").onclick=async function(){var btn=this;btn.disabled=true;btn.innerHTML='<span class=\"spin\"></span> '+t(\"saving\");\ntry{await api(\"/api/files/content\",{method:\"PUT\",body:{path:openFile,content:$(\"#editor\").value}});toast(t(\"fileSaved\"))}\ncatch(ex){toast(ex.message,true)}btn.disabled=false;btn.innerHTML=icon(\"check\")+t(\"save\")};\n$(\"#delBtn\").onclick=async function(){if(!confirm(t(\"confirmDel\")))return;\ntry{await api(\"/api/files/content?path=\"+encodeURIComponent(openFile),{method:\"DELETE\"});openFile=null;toast(t(\"deleted\"));tabFiles()}catch(ex){toast(ex.message,true)}};\nreturn}\nvar parts=filePath.split(\"/\").filter(Boolean);\nvar crumbs=parts.map(function(p,i){return '<button data-crumb=\"'+esc(parts.slice(0,i+1).join(\"/\"))+'\">'+esc(p)+'</button>'}).join(\"<span>/</span>\");\nb.innerHTML='<h3 style=\"margin:0 0 4px\">'+t(\"filesT\")+'</h3><p class=\"sub\">'+t(\"filesS\")+'</p>'\n+'<div class=\"pathbar\">'+icon(\"folder\")+crumbs+'</div>'\n+'<form id=\"newForm\" class=\"row\" style=\"margin-bottom:14px\"><input name=\"fname\" placeholder=\"'+esc(t(\"fileNamePh\"))+'\" style=\"flex:1;min-width:180px;background:#081a30;border:1px solid var(--line);border-radius:11px;padding:10px 12px\">'\n+'<button class=\"btn primary\" type=\"submit\">'+icon(\"file\")+t(\"newFile\")+'</button></form>'\n+'<div class=\"list\" id=\"fileList\"><p class=\"empty\">'+t(\"loading\")+'</p></div>';\nb.querySelectorAll(\"[data-crumb]\").forEach(function(x){x.onclick=function(){filePath=x.dataset.crumb;tabFiles()}});\n$(\"#newForm\").onsubmit=async function(e){e.preventDefault();var name=e.target.fname.value.trim();if(!name||name.indexOf(\"/\")>=0){toast(t(\"errFill\"),true);return}\nvar path=filePath+\"/\"+name;try{await api(\"/api/files/content\",{method:\"PUT\",body:{path:path,content:\"\"}});openFile=path;toast(t(\"done\"));tabFiles()}catch(ex){toast(ex.message,true)}};\ntry{var d=await api(\"/api/files?path=\"+encodeURIComponent(filePath));var files=d.files||[];var list=$(\"#fileList\");\nif(!files.length){list.innerHTML='<p class=\"empty\">'+t(\"noFiles\")+'</p>';return}\nlist.innerHTML=files.map(function(f){var isDir=f.type===\"dir\"||f.type===\"directory\"||f.type===\"folder\";\nreturn '<div class=\"item\"><div class=\"row between\"><div class=\"row\">'+icon(isDir?\"folder\":\"file\")+'<div><h4 dir=\"ltr\" style=\"text-align:start\">'+esc(f.name)+'</h4><p>'+(isDir?\"\":t(\"size\")+\": \"+fmtSize(f.size))+'</p></div></div>'\n+'<div class=\"actions\"><button class=\"btn small\" data-open=\"'+esc(f.path||(filePath+\"/\"+f.name))+'\" data-dir=\"'+(isDir?1:0)+'\">'+t(\"open\")+'</button>'\n+(isDir?\"\":'<button class=\"iconbtn danger\" data-del=\"'+esc(f.path||(filePath+\"/\"+f.name))+'\" title=\"'+t(\"del\")+'\" aria-label=\"'+t(\"del\")+'\">'+icon(\"trash\")+'</button>')+'</div></div></div>'}).join(\"\");\nlist.querySelectorAll(\"[data-open]\").forEach(function(btn){btn.onclick=function(){if(btn.dataset.dir===\"1\"){filePath=btn.dataset.open;tabFiles()}else{openFile=btn.dataset.open;tabFiles()}}});\nlist.querySelectorAll(\"[data-del]\").forEach(function(btn){btn.onclick=async function(){if(!confirm(t(\"confirmDel\")))return;\ntry{await api(\"/api/files/content?path=\"+encodeURIComponent(btn.dataset.del),{method:\"DELETE\"});toast(t(\"deleted\"));tabFiles()}catch(ex){toast(ex.message,true)}}})}\ncatch(ex){$(\"#fileList\").innerHTML='<p class=\"empty\">'+esc(ex.message)+'</p>'}}\nfunction tabUsage(){var used=Number(user.usage_today||0),limit=Number(user.limit||0),rem=user.remaining!=null?user.remaining:Math.max(0,limit-used);\nvar pct=limit>0?Math.min(100,Math.round(used/limit*100)):0;\n$(\"#tabBody\").innerHTML='<h3 style=\"margin:0 0 16px\">'+t(\"usageT\")+'</h3><div class=\"card\">'\n+'<div class=\"row between\"><span class=\"chip\">'+t(\"planLbl\")+': '+esc(planName(user.plan))+'</span><b>'+used+\" / \"+limit+'</b></div><div style=\"height:14px\"></div>'\n+'<div class=\"bar\"><i style=\"width:'+pct+'%\"></i></div><div style=\"height:14px\"></div>'\n+'<dl class=\"kv\"><dt>'+t(\"used\")+'</dt><dd>'+used+'</dd><dt>'+t(\"limit\")+'</dt><dd>'+limit+'</dd><dt>'+t(\"remaining\")+'</dt><dd>'+esc(rem)+'</dd></dl>'\n+'<p class=\"hint\">'+t(\"usageNote\")+'</p><p class=\"hint\">'+t(\"upgrade\")+'</p></div>'\n+'<div class=\"card\" style=\"margin-top:14px\"><h4 style=\"margin:0 0 12px\">'+t(\"sysT\")+'</h4><div id=\"sysStatus\"><p class=\"hint\">'+t(\"loading\")+'</p></div></div>';\napi(\"/status\").then(function(st){var el=$(\"#sysStatus\");if(!el)return;\nel.innerHTML='<dl class=\"kv\"><dt>'+t(\"sysProviders\")+'</dt><dd>'+esc(st.providers.ready)+\" / \"+esc(st.providers.total)+'</dd>'\n+'<dt>'+t(\"sysTools\")+'</dt><dd>'+esc(st.extra_tools.ready)+\" / \"+esc(st.extra_tools.total)+'</dd>'\n+'<dt>'+t(\"sysUptime\")+'</dt><dd>'+esc(st.uptime_seconds)+'</dd>'\n+'<dt>'+t(\"sysScheduler\")+'</dt><dd>'+(st.scheduler.running?t(\"sysOn\"):t(\"sysOff\"))+'</dd>'\n+'<dt>'+t(\"sysWhatsapp\")+'</dt><dd>'+(st.whatsapp.alive?t(\"sysAlive\"):t(\"sysUnknown\"))+(st.whatsapp.heartbeat_age_seconds!=null?\" (\"+esc(st.whatsapp.heartbeat_age_seconds)+\"s)\":\"\")+'</dd></dl>'})\n.catch(function(){var el=$(\"#sysStatus\");if(el)el.innerHTML='<p class=\"hint\">'+t(\"sysUnknown\")+'</p>'})}\nfunction tabByok(){var b=$(\"#tabBody\");\nb.innerHTML='<h3 style=\"margin:0 0 4px\">'+t(\"byokT\")+'</h3><p class=\"sub\">'+t(\"byokS\")+'</p><div class=\"err\" id=\"bErr\"></div><div class=\"okbox\" id=\"bOk\"></div>'\n+'<div class=\"card\" style=\"margin-bottom:14px\"><div class=\"row between\"><span class=\"chip '+(user.has_byok?\"live\":\"key\")+'\">'+icon(\"key\")+(user.has_byok?t(\"keyActive\"):t(\"keyNone\"))+'</span>'\n+(user.has_byok?'<span dir=\"ltr\" class=\"hint\">'+esc(user.byok_masked||\"\")+(user.byok_model?\" · \"+esc(user.byok_model):\"\")+'</span>':\"\")+'</div></div>'\n+'<form id=\"byokForm\" class=\"card\"><div class=\"field\"><label>'+t(\"baseUrl\")+'</label><input name=\"base_url\" dir=\"ltr\" placeholder=\"https://…/v1\"></div>'\n+'<div class=\"field\"><label>'+t(\"apiKey\")+'</label><input name=\"api_key\" type=\"password\" dir=\"ltr\" autocomplete=\"off\"></div>'\n+'<div class=\"field\"><label>'+t(\"byokModel\")+'</label><input name=\"model\" dir=\"ltr\"></div>'\n+'<div class=\"row\"><button class=\"btn primary\" id=\"byokSave\" type=\"submit\">'+icon(\"check\")+t(\"saveKey\")+'</button>'\n+'<button class=\"btn\" id=\"byokTest\" type=\"button\">'+icon(\"bolt\")+t(\"testKey\")+'</button>'\n+(user.has_byok?'<button class=\"btn danger\" id=\"byokDel\" type=\"button\">'+icon(\"trash\")+t(\"removeKey\")+'</button>':\"\")+'</div></form>';\nfunction showErr(m){var e=$(\"#bErr\");e.textContent=m;e.style.display=\"block\";$(\"#bOk\").style.display=\"none\"}\nfunction showOk(m){var e=$(\"#bOk\");e.textContent=m;e.style.display=\"block\";$(\"#bErr\").style.display=\"none\"}\n$(\"#byokForm\").onsubmit=async function(e){e.preventDefault();var f=e.target;\nvar body={base_url:f.base_url.value.trim(),api_key:f.api_key.value.trim(),model:f.model.value.trim()};\nif(!body.base_url||!body.api_key||!body.model)return showErr(t(\"errByok\"));\nvar btn=$(\"#byokSave\");btn.disabled=true;btn.innerHTML='<span class=\"spin\"></span> '+t(\"saving\");\ntry{await api(\"/api/byok\",{method:\"PUT\",body:body});await refreshMe();toast(t(\"saved\"));tabByok()}\ncatch(ex){showErr(ex.message);btn.disabled=false;btn.innerHTML=icon(\"check\")+t(\"saveKey\")}};\n$(\"#byokTest\").onclick=async function(){var btn=this;btn.disabled=true;btn.innerHTML='<span class=\"spin\"></span> '+t(\"testing\");\ntry{var d=await api(\"/api/byok/test\",{method:\"POST\",body:{}});if(d.ok)showOk(t(\"testOk\"));else showErr(d.error||t(\"errNet\"))}\ncatch(ex){showErr(ex.message)}btn.disabled=false;btn.innerHTML=icon(\"bolt\")+t(\"testKey\")};\nvar del=$(\"#byokDel\");if(del)del.onclick=async function(){if(!confirm(t(\"confirmDel\")))return;\ntry{await api(\"/api/byok\",{method:\"DELETE\"});await refreshMe();toast(t(\"deleted\"));tabByok()}catch(ex){showErr(ex.message)}}}\nvar CONN_SERVICES=[[\"github\",\"GitHub (OAuth)\",\"oauth\"],[\"google\",\"Google (OAuth)\",\"oauth\"],[\"openrouter\",\"OpenRouter\",\"api_key\"],[\"groq\",\"Groq\",\"api_key\"],[\"tavily\",\"Tavily\",\"api_key\"],[\"firecrawl\",\"Firecrawl\",\"api_key\"],[\"telegram\",\"Telegram\",\"channel\"],[\"whatsapp\",\"WhatsApp\",\"channel\"],[\"webhook\",\"Webhook\",\"webhook\"],[\"mcp\",\"MCP\",\"mcp\"],[\"custom-rest\",\"Custom REST\",\"rest\"]];\nfunction secretBox(title,lines){return '<div class=\"okbox\" style=\"display:block\"><b>'+esc(title)+'</b><br><span class=\"hint\" style=\"color:#bbf7d0\">'+t(\"secretOnce\")+'</span>'\n+lines.filter(function(l){return /^https?:/.test(l)}).map(function(l){return '<div class=\"qrbox\" data-qr=\"'+esc(l)+'\"></div>'}).join(\"\")\n+lines.map(function(l){return '<div class=\"row\" style=\"margin-top:8px\"><input readonly dir=\"ltr\" value=\"'+esc(l)+'\" style=\"flex:1;min-width:180px;background:#081a30;border:1px solid var(--line);border-radius:9px;padding:8px 10px;color:var(--text)\"><button class=\"btn small\" data-copy=\"'+esc(l)+'\">'+t(\"copy\")+'</button></div>'}).join(\"\")+'</div>'}\nfunction drawQrs(root){(root||document).querySelectorAll(\"[data-qr]\").forEach(function(el){try{var q=qrcode(0,\"M\");q.addData(el.dataset.qr);q.make();el.innerHTML=q.createSvgTag({cellSize:4,margin:8,scalable:true});var svg=el.querySelector(\"svg\");if(svg){svg.style.width=\"180px\";svg.style.height=\"180px\";svg.style.background=\"#fff\";svg.style.borderRadius=\"12px\"}}catch(e){el.innerHTML=\"\"}})}\nfunction bindCopy(root){drawQrs(root);(root||document).querySelectorAll(\"[data-copy]\").forEach(function(b){b.onclick=function(){var v=b.dataset.copy;\nif(navigator.clipboard&&navigator.clipboard.writeText)navigator.clipboard.writeText(v).then(function(){toast(t(\"copied\"))},function(){toast(v)});\nelse toast(v)}})}\nasync function tabConnections(){var b=$(\"#tabBody\");\nb.innerHTML='<h3 style=\"margin:0 0 4px\">'+(lang===\"ar\"?\"مركز الاتصالات\":\"Connections hub\")+'</h3><p class=\"sub\">'+t(\"connS\")+'</p><div class=\"hubgrid\" id=\"hubCounters\"></div>'+whatsappCard()+'<div class=\"err\" id=\"cErr\"></div><div id=\"cSecret\"></div>'\n+'<div class=\"grid2\" style=\"margin-bottom:14px\">'\n+'<form id=\"linkForm\" class=\"card\"><h4 style=\"margin:0 0 12px\">'+icon(\"link\")+\" \"+t(\"connLinkT\")+'</h4>'\n+'<div class=\"field\"><label>'+t(\"connService\")+'</label><select name=\"service\">'\n+CONN_SERVICES.map(function(sv){return '<option value=\"'+sv[0]+'\">'+esc(sv[1])+'</option>'}).join(\"\")+'</select></div>'\n+'<button class=\"btn primary\" type=\"submit\">'+icon(\"link\")+t(\"connCreateLink\")+'</button><div id=\"linkOut\" style=\"margin-top:12px\"></div></form>'\n+'<div class=\"card\"><h4 style=\"margin:0 0 12px\">'+icon(\"bolt\")+\" \"+t(\"connWhT\")+'</h4>'\n+'<form id=\"whForm\"><div class=\"field\"><label>'+t(\"connWhName\")+'</label><input name=\"name\"></div>'\n+'<button class=\"btn\" type=\"submit\">'+t(\"connWhBtn\")+'</button></form>'\n+'<h4 style=\"margin:20px 0 6px\">'+icon(\"route\")+\" \"+t(\"connMcpT\")+'</h4><p class=\"hint\">'+t(\"connMcpS\")+'</p>'\n+'<button class=\"btn\" id=\"mcpBtn\" type=\"button\">'+t(\"connMcpBtn\")+'</button></div></div>'\n+'<form id=\"restForm\" class=\"card\" style=\"margin-bottom:16px\"><h4 style=\"margin:0 0 12px\">'+icon(\"globe\")+\" \"+t(\"connRestT\")+'</h4>'\n+'<div class=\"grid2\"><div class=\"field\"><label>'+t(\"connRestName\")+'</label><input name=\"name\" required></div>'\n+'<div class=\"field\"><label>'+t(\"connRestBase\")+'</label><input name=\"base_url\" dir=\"ltr\" placeholder=\"https://api.example.com\" required></div>'\n+'<div class=\"field\"><label>'+t(\"connAuthType\")+'</label><select name=\"auth_type\"><option value=\"none\">none</option><option value=\"api_key\">api_key</option><option value=\"bearer\">bearer</option><option value=\"basic\">basic</option></select></div>'\n+'<div class=\"field\"><label>'+t(\"connAuthVal\")+'</label><input name=\"auth_value\" type=\"password\" dir=\"ltr\" autocomplete=\"off\"></div>'\n+'<div class=\"field\"><label>'+t(\"connEpName\")+'</label><input name=\"ep_name\" dir=\"ltr\" placeholder=\"list_items\" required></div>'\n+'<div class=\"field\"><label>'+t(\"connEpMethod\")+\" / \"+t(\"connEpPath\")+'</label><div class=\"row\"><select name=\"ep_method\" style=\"background:#081a30;border:1px solid var(--line);border-radius:9px;padding:10px\"><option>GET</option><option>POST</option><option>PUT</option><option>DELETE</option></select>'\n+'<input name=\"ep_path\" dir=\"ltr\" placeholder=\"/items\" required style=\"flex:1;background:#081a30;border:1px solid var(--line);border-radius:11px;padding:11px 12px\"></div></div></div>'\n+'<button class=\"btn primary\" type=\"submit\">'+icon(\"check\")+t(\"connRestBtn\")+'</button></form>'\n+'<h3 style=\"margin:0 0 12px\">'+t(\"connListT\")+'</h3><div class=\"list\" id=\"connList\"><p class=\"empty\">'+t(\"loading\")+'</p></div>'\n+'<h3 style=\"margin:24px 0 12px\">'+t(\"catalog\")+'</h3>'+catalogHtml(true)\n+'<h3 style=\"margin:24px 0 12px\">'+t(\"connAuditT\")+'</h3><div id=\"connAudit\"><p class=\"empty\">'+t(\"loading\")+'</p></div>';\nbindCatalog();bindCopy(b);\nfunction showErr(m){var e=$(\"#cErr\");e.textContent=m;e.style.display=\"block\";window.scrollTo(0,0)}\nasync function load(){try{var d=await api(\"/api/connections\");var conns=d.connections||[];var list=$(\"#connList\");\nvar hc=$(\"#hubCounters\");if(hc)hc.innerHTML='<div class=\"counter\"><b>'+conns.length+'</b><span>'+(lang===\"ar\"?\"اتصال نشط\":\"Active connections\")+'</span></div><div class=\"counter\"><b>'+(d.pending_links||[]).length+'</b><span>'+(lang===\"ar\"?\"رابط ربط معلّق\":\"Pending links\")+'</span></div><div class=\"counter\"><b>'+CATALOG.filter(function(x){return x.s===\"live\"}).length+'</b><span>'+(lang===\"ar\"?\"خدمة شغالة\":\"Live services\")+'</span></div><div class=\"counter\"><b>'+esc(user.remaining!=null?user.remaining:\"—\")+'</b><span>'+t(\"remaining\")+\" \"+t(\"today\")+'</span></div>';\nlist.innerHTML=conns.length?conns.map(function(c){return '<div class=\"item\"><div class=\"row between\"><div><h4>'+esc(c.name||c.service||c.type)+' <span class=\"chip\">'+esc(c.type)+'</span> <span class=\"chip live\">'+esc(c.status||\"\")+'</span></h4>'\n+'<p>'+esc(c.service||\"\")+(c.masked_key?\" · \"+esc(c.masked_key):\"\")+(c.base_url?\" · \"+esc(c.base_url):\"\")+'</p>'\n+(c.url?'<p dir=\"ltr\" style=\"text-align:start\">'+esc(c.url)+'</p>':\"\")\n+(c.endpoints&&c.endpoints.length?'<p dir=\"ltr\" style=\"text-align:start\">'+c.endpoints.map(function(e){return esc(e.method+\" \"+e.path+\" (\"+e.name+\")\")}).join(\"<br>\")+'</p>':\"\")\n+'<p>'+fmtDate(c.created_at)+'</p></div><div class=\"actions\">'\n+(c.type===\"rest\"?'<button class=\"btn small\" data-ctest=\"'+esc(c.id)+'\">'+t(\"connTest\")+'</button><button class=\"btn small\" data-ccall=\"'+esc(c.id)+'\" data-ep=\"'+esc((c.endpoints&&c.endpoints[0]&&c.endpoints[0].name)||\"\")+'\">'+t(\"connCall\")+'</button>':\"\")\n+'<button class=\"btn small danger\" data-cdel=\"'+esc(c.id)+'\">'+icon(\"trash\")+t(\"disconnect\")+'</button></div></div></div>'}).join(\"\")\n:'<p class=\"empty\">'+t(\"connNone\")+'</p>';\nlist.querySelectorAll(\"[data-cdel]\").forEach(function(btn){btn.onclick=async function(){if(!confirm(t(\"confirmDel\")))return;btn.disabled=true;\ntry{await api(\"/api/connections/\"+encodeURIComponent(btn.dataset.cdel),{method:\"DELETE\"});toast(t(\"deleted\"));await load()}catch(ex){showErr(ex.message);btn.disabled=false}}});\nlist.querySelectorAll(\"[data-ctest]\").forEach(function(btn){btn.onclick=async function(){btn.disabled=true;\ntry{var r=await api(\"/api/connections/rest/\"+encodeURIComponent(btn.dataset.ctest)+\"/test\",{method:\"POST\",body:{}});\ntoast(r.ok?t(\"testOk\"):(r.error||r.detail||t(\"healthBad\")),!r.ok)}catch(ex){showErr(ex.message)}btn.disabled=false}});\nlist.querySelectorAll(\"[data-ccall]\").forEach(function(btn){btn.onclick=async function(){btn.disabled=true;\ntry{var r=await api(\"/api/connections/rest/\"+encodeURIComponent(btn.dataset.ccall)+\"/call\",{method:\"POST\",body:{endpoint:btn.dataset.ep,params:{}}});\ntoast(\"HTTP \"+r.status+\" \"+JSON.stringify(r.data).slice(0,180),!r.ok)}catch(ex){showErr(ex.message)}btn.disabled=false}})}\ncatch(ex){$(\"#connList\").innerHTML='<p class=\"empty\">'+esc(ex.message)+'</p>'}\ntry{var a=await api(\"/api/connections/audit\");var ev=a.audit||[];\n$(\"#connAudit\").innerHTML=ev.length?'<div class=\"card\">'+ev.slice(0,15).map(function(e){return '<p class=\"hint\" style=\"margin:6px 0\"><b>'+esc(fmtDate(e.ts))+'</b> · '+esc(e.event||\"\")+(e.service?\" · \"+esc(e.service):\"\")+(e.type?\" · \"+esc(e.type):\"\")+'</p>'}).join(\"\")+'</div>'\n:'<p class=\"empty\">'+t(\"connAuditNone\")+'</p>'}\ncatch(ex){$(\"#connAudit\").innerHTML='<p class=\"empty\">'+esc(ex.message)+'</p>'}}\n$(\"#linkForm\").onsubmit=async function(e){e.preventDefault();var svc=e.target.service.value;\nvar meta=CONN_SERVICES.filter(function(x){return x[0]===svc})[0];\ntry{var d=await api(\"/api/connections/link\",{method:\"POST\",body:{service:svc,type:meta?meta[2]:undefined,ttlMinutes:15}});\n$(\"#linkOut\").innerHTML='<p class=\"hint\">'+t(\"connLinkReady\")+'</p>'+secretBox(t(\"connCode\")+\": \"+d.code,[d.url]);bindCopy($(\"#linkOut\"));await load()}\ncatch(ex){showErr(ex.message)}};\n$(\"#whForm\").onsubmit=async function(e){e.preventDefault();\ntry{var d=await api(\"/api/connections/webhook\",{method:\"POST\",body:{name:e.target.name.value.trim()}});\n$(\"#cSecret\").innerHTML=secretBox(t(\"connWhT\"),[d.url,d.secret]);bindCopy($(\"#cSecret\"));e.target.reset();await load()}\ncatch(ex){showErr(ex.message)}};\n$(\"#mcpBtn\").onclick=async function(){var btn=this;btn.disabled=true;\ntry{var d=await api(\"/api/connections/mcp\",{method:\"POST\",body:{}});\n$(\"#cSecret\").innerHTML=secretBox(t(\"connMcpT\"),[d.url,d.token]);bindCopy($(\"#cSecret\"));await load()}\ncatch(ex){showErr(ex.message)}btn.disabled=false};\n$(\"#restForm\").onsubmit=async function(e){e.preventDefault();var f=e.target;\ntry{await api(\"/api/connections/rest\",{method:\"POST\",body:{name:f.name.value.trim(),base_url:f.base_url.value.trim(),\nauth_type:f.auth_type.value,auth_value:f.auth_value.value||undefined,\nendpoints:[{name:f.ep_name.value.trim(),method:f.ep_method.value,path:f.ep_path.value.trim()}]}});\nf.reset();toast(t(\"saved\"));await load()}\ncatch(ex){showErr(ex.message)}};\nload()}\nfunction tabCatalog(){$(\"#tabBody\").innerHTML='<h3 style=\"margin:0 0 4px\">'+t(\"catalog\")+'</h3><p class=\"sub\">'+(lang===\"ar\"?\"ابحث واربط أي خدمة. الحالة حقيقية: شغالة، تحتاج مفتاح، أو خارجية.\":\"Search and connect any service.\")+'</p>'+catalogHtml(true);bindCatalog()}\nfunction tabDev(){$(\"#tabBody\").innerHTML='<h3 style=\"margin:0 0 4px\">'+t(\"developers\")+'</h3><p class=\"sub\">'+(lang===\"ar\"?\"اربط تطبيقك بوكيل TAKER عبر API أو MCP. أنشئ مفتاحك من مركز الاتصالات.\":\"Connect your app via API or MCP.\")+'</p>'\n+'<div class=\"grid2\"><div class=\"card\"><h4 style=\"margin:0 0 10px\">API</h4><div class=\"codebox\">POST https://agent.takerhost.eu.cc/v1/chat/completions\\nAuthorization: Bearer YOUR_API_KEY\\nContent-Type: application/json\\n\\n{\"model\":\"taker-agent\",\\n \"messages\":[{\"role\":\"user\",\\n \"content\":\"نفذ مهمتي\"}]}</div></div>'\n+'<div class=\"card\" style=\"margin-top:14px\"><h4 style=\"margin:0 0 10px\">'+(lang===\"ar\"?\"مفاتيح API بتاعتي\":\"My API keys\")+'</h4><div id=\"keyOut\"></div><div class=\"row\"><input id=\"keyName\" placeholder=\"'+(lang===\"ar\"?\"اسم المفتاح\":\"Key name\")+'\" style=\"flex:1;min-width:160px;background:#081a30;border:1px solid var(--line);border-radius:11px;padding:10px 12px\"><button class=\"btn primary\" id=\"keyCreate\">'+icon(\"key\")+(lang===\"ar\"?\"اعمل مفتاح\":\"Create key\")+'</button></div><div class=\"list\" id=\"keyList\" style=\"margin-top:12px\"><p class=\"empty\">'+t(\"loading\")+'</p></div></div>'\n+'<div class=\"card\"><h4 style=\"margin:0 0 10px\">MCP</h4><div class=\"codebox\">POST https://agent.takerhost.eu.cc/mcp\\nAuthorization: Bearer YOUR_MCP_TOKEN\\n\\n{\"jsonrpc\":\"2.0\",\"id\":1,\\n \"method\":\"tools/list\"}</div><p class=\"hint\">'+(lang===\"ar\"?\"المفاتيح تظهر مرة واحدة عند إنشائها وتحفظ مشفرة.\":\"Keys are shown once and stored encrypted.\")+'</p></div></div>';bindDevKeys()}\nfunction bindDevKeys(){var list=$(\"#keyList\");if(!list)return;\nasync function load(){try{var d=await api(\"/api/api-keys\");list.innerHTML=d.keys.length?d.keys.map(function(k){return '<div class=\"item\"><div class=\"row between\"><div><h4>'+esc(k.name||\"API key\")+'</h4><p dir=\"ltr\" style=\"text-align:start\">'+esc(k.masked||\"\")+'</p><p>'+fmtDate(k.created_at)+'</p></div><button class=\"btn small danger\" data-kdel=\"'+esc(k.id)+'\">'+t(\"del\")+'</button></div></div>'}).join(\"\"):'<p class=\"empty\">—</p>';\nlist.querySelectorAll(\"[data-kdel]\").forEach(function(b){b.onclick=async function(){if(!confirm(t(\"confirmDel\")))return;await api(\"/api/api-keys/\"+encodeURIComponent(b.dataset.kdel),{method:\"DELETE\"});load()}})}\ncatch(ex){list.innerHTML='<p class=\"empty\">'+esc(ex.message)+'</p>'}}\nvar btn=$(\"#keyCreate\");if(btn)btn.onclick=async function(){btn.disabled=true;\ntry{var d=await api(\"/api/api-keys\",{method:\"POST\",body:{name:$(\"#keyName\").value.trim()}});\n$(\"#keyOut\").innerHTML=secretBox(\"API key\",[d.api_key]);bindCopy($(\"#keyOut\"));load()}\ncatch(ex){toast(ex.message,true)}btn.disabled=false};\nload()}\nfunction tabAccount(){var b=$(\"#tabBody\");\nb.innerHTML='<h3 style=\"margin:0 0 16px\">'+t(\"accT\")+'</h3><div class=\"card\" style=\"margin-bottom:14px\"><dl class=\"kv\">'\n+'<dt>'+t(\"username\")+'</dt><dd>'+esc(user.username)+'</dd><dt>'+t(\"email\")+'</dt><dd dir=\"ltr\" style=\"text-align:start\">'+esc(user.email||\"—\")+'</dd>'\n+'<dt>'+t(\"role\")+'</dt><dd>'+t(user.role===\"admin\"?\"admin\":\"member\")+'</dd><dt>'+t(\"planLbl\")+'</dt><dd>'+esc(planName(user.plan))+'</dd>'\n+'<dt>'+t(\"created\")+'</dt><dd>'+esc(fmtDate(user.created_at))+'</dd></dl></div>'\n+'<form id=\"passForm\" class=\"card\"><h4 style=\"margin:0 0 14px\">'+t(\"changePass\")+'</h4><div class=\"err\" id=\"pErr\"></div>'\n+'<div class=\"field\"><label>'+t(\"curPass\")+'</label><input name=\"current_password\" type=\"password\" autocomplete=\"current-password\"></div>'\n+'<div class=\"field\"><label>'+t(\"newPass\")+'</label><input name=\"new_password\" type=\"password\" autocomplete=\"new-password\"><div class=\"hint\">'+t(\"passHint\")+'</div></div>'\n+'<button class=\"btn primary\" id=\"passBtn\" type=\"submit\">'+icon(\"key\")+t(\"changeBtn\")+'</button></form>';\n$(\"#passForm\").onsubmit=async function(e){e.preventDefault();var f=e.target,err=$(\"#pErr\"),btn=$(\"#passBtn\");\nif(!f.current_password.value||f.new_password.value.length<8){err.textContent=t(\"errPass\");err.style.display=\"block\";return}\nerr.style.display=\"none\";btn.disabled=true;btn.innerHTML='<span class=\"spin\"></span> '+t(\"saving\");\ntry{await api(\"/api/account/password\",{method:\"POST\",body:{current_password:f.current_password.value,new_password:f.new_password.value}});f.reset();toast(t(\"passChanged\"))}\ncatch(ex){err.textContent=ex.message;err.style.display=\"block\"}\nbtn.disabled=false;btn.innerHTML=icon(\"key\")+t(\"changeBtn\")}}\nfunction actChip(a){var m={live:[\"live\",\"stLive\"],needs_key:[\"key\",\"stKey\"],needs_tap:[\"tap\",\"stTap\"],external:[\"ext\",\"stExt\"]}[a]||[\"\",\"stKey\"];\nreturn '<span class=\"chip '+m[0]+'\">'+t(m[1])+'</span>'}\nasync function tabAdmin(){var b=$(\"#tabBody\");\nb.innerHTML='<h3 style=\"margin:0 0 4px\">'+t(\"actT\")+'</h3><p class=\"sub\">'+t(\"actS\")+'</p><div id=\"provWrap\"><p class=\"empty\">'+t(\"loading\")+'</p></div>'\n+'<h3 style=\"margin:26px 0 14px\">'+t(\"adminT\")+'</h3><div id=\"usersWrap\"><p class=\"empty\">'+t(\"loading\")+'</p></div>';\ntry{var d=await api(\"/api/admin/providers\");var provs=d.providers||[];\nvar live=provs.filter(function(p){return p.activation===\"live\"}).length;\nvar ext=provs.filter(function(p){return p.activation===\"external\"}).length;\nvar awaiting=provs.length-live-ext;\n$(\"#provWrap\").innerHTML='<div class=\"counters\">'\n+'<div class=\"counter\"><b style=\"color:var(--green)\">'+live+'</b><span>'+t(\"live\")+'</span></div>'\n+'<div class=\"counter\"><b style=\"color:var(--amber)\">'+awaiting+'</b><span>'+t(\"awaiting\")+'</span></div>'\n+'<div class=\"counter\"><b style=\"color:#c4b5fd\">'+ext+'</b><span>'+t(\"external\")+'</span></div></div>'\n+(provs.length?'<div class=\"prov-grid\">'+provs.map(function(p){var health=p.health?((p.health.ok?t(\"healthOk\"):t(\"healthBad\"))+(p.health.error?\" — \"+p.health.error:\"\")):t(\"never\");\nreturn '<div class=\"prov\" id=\"prov-'+esc(p.id)+'\"><div class=\"row between\"><h4>'+esc(p.name||p.id)+'</h4>'+actChip(p.activation)+'</div>'\n+(p.category?'<p>'+t(\"category\")+': '+esc(p.category)+'</p>':\"\")\n+(p.free?'<p>'+t(\"freeLbl\")+': '+esc(p.free)+'</p>':\"\")\n+(p.missing?'<p>'+t(\"missing\")+': '+esc(Array.isArray(p.missing)?p.missing.join(\", \"):p.missing)+'</p>':\"\")\n+'<p class=\"health-line\">'+t(\"lastCheck\")+': '+esc(p.health&&p.health.at?fmtDate(p.health.at):t(\"never\"))+' · '+esc(health)+'</p>'\n+'<div class=\"row\" style=\"margin-top:11px\"><button class=\"btn small\" data-test=\"'+esc(p.id)+'\">'+icon(\"bolt\")+t(\"test\")+'</button>'\n+(p.signup?'<a class=\"btn small ghost\" href=\"'+esc(p.signup)+'\" target=\"_blank\" rel=\"noopener noreferrer\">'+icon(\"ext\")+t(\"signup\")+'</a>':\"\")+'</div></div>'}).join(\"\")+'</div>'\n:'<p class=\"empty\">—</p>');\n$(\"#provWrap\").querySelectorAll(\"[data-test]\").forEach(function(btn){btn.onclick=async function(){var id=btn.dataset.test;\nbtn.disabled=true;btn.innerHTML='<span class=\"spin\"></span> '+t(\"testing\");\ntry{var r=await api(\"/api/admin/providers/\"+encodeURIComponent(id)+\"/test\",{method:\"POST\",body:{}});\nvar card=document.getElementById(\"prov-\"+id);\nif(card){var line=card.querySelector(\".health-line\");if(line)line.textContent=t(\"lastCheck\")+\": \"+fmtDate(r.at||new Date().toISOString())+\" · \"+(r.ok?t(\"healthOk\"):(t(\"healthBad\")+(r.error?\" — \"+r.error:\"\")))}\ntoast(r.ok?t(\"testOk\"):(r.error||t(\"healthBad\")),!r.ok)}\ncatch(ex){toast(ex.message,true)}\nbtn.disabled=false;btn.innerHTML=icon(\"bolt\")+t(\"test\")}}) }\ncatch(ex){$(\"#provWrap\").innerHTML='<p class=\"empty\">'+esc(ex.message)+'</p>'}\ntry{var d2=await api(\"/api/admin/users\");var users=d2.users||[];\n$(\"#usersWrap\").innerHTML=users.length?'<div class=\"tablewrap\"><table><thead><tr><th>'+t(\"username\")+'</th><th>'+t(\"email\")+'</th><th>'+t(\"role\")+'</th><th>'+t(\"planLbl\")+'</th><th>'+t(\"usageToday\")+'</th><th>'+t(\"created\")+'</th><th></th></tr></thead><tbody>'\n+users.map(function(u){return '<tr><td><b>'+esc(u.username)+'</b>'+(u.suspended?' <span class=\"chip key\">'+t(\"suspended\")+'</span>':\"\")+'</td><td dir=\"ltr\" style=\"text-align:start\">'+esc(u.email||\"\")+'</td><td>'+t(u.role===\"admin\"?\"admin\":\"member\")+'</td>'\n+'<td><select class=\"plan-sel\" data-plan=\"'+esc(u.id)+'\">'+PLANS.map(function(p){return '<option value=\"'+p.id+'\"'+(u.plan===p.id?\" selected\":\"\")+'>'+planName(p.id)+'</option>'}).join(\"\")+'</select></td>'\n+'<td>'+esc(u.usage_today!=null?u.usage_today:\"—\")+'</td><td>'+esc(fmtDate(u.created_at))+'</td>'\n+'<td><button class=\"btn small '+(u.suspended?\"\":\"danger\")+'\" data-susp=\"'+esc(u.id)+'\" data-val=\"'+(u.suspended?\"0\":\"1\")+'\">'+t(u.suspended?\"unsuspend\":\"suspend\")+'</button></td></tr>'}).join(\"\")\n+'</tbody></table></div>':'<p class=\"empty\">—</p>';\n$(\"#usersWrap\").querySelectorAll(\"[data-susp]\").forEach(function(btn){btn.onclick=async function(){btn.disabled=true;\ntry{await api(\"/api/admin/users/\"+encodeURIComponent(btn.dataset.susp)+\"/suspend\",{method:\"POST\",body:{suspended:btn.dataset.val===\"1\"}});toast(t(\"done\"));tabAdmin()}\ncatch(ex){toast(ex.message,true);btn.disabled=false}}});\n$(\"#usersWrap\").querySelectorAll(\"[data-plan]\").forEach(function(sel){sel.onchange=async function(){sel.disabled=true;\ntry{await api(\"/api/admin/users/\"+encodeURIComponent(sel.dataset.plan)+\"/plan\",{method:\"POST\",body:{plan:sel.value}});toast(t(\"saved\"))}\ncatch(ex){toast(ex.message,true)}sel.disabled=false}})}\ncatch(ex){$(\"#usersWrap\").innerHTML='<p class=\"empty\">'+esc(ex.message)+'</p>'}}\nasync function route(){var hash=location.hash||\"#/\";\nvar anchor=\"\";var m=hash.match(/^#\\/#(.+)$/);if(m){anchor=m[1];hash=\"#/\"}\nvar app=$(\"#app\");\nif(hash===\"#/\"||hash===\"#\"){app.innerHTML=landing();bindCatalog();bindCopy(app);\nif(anchor){var el=document.getElementById(anchor);if(el)setTimeout(function(){el.scrollIntoView({behavior:\"smooth\"})},30)}else window.scrollTo(0,0);return}\nif(hash===\"#/register\"){if(user){location.hash=\"#/dashboard\";return}app.innerHTML=authForm(\"register\");bindAuth(\"register\");window.scrollTo(0,0);return}\nif(hash===\"#/login\"){if(user){location.hash=\"#/dashboard\";return}app.innerHTML=authForm(\"login\");bindAuth(\"login\");window.scrollTo(0,0);return}\nif(hash===\"#/terms\"){app.innerHTML=legal(\"terms\");window.scrollTo(0,0);return}\nif(hash===\"#/privacy\"){app.innerHTML=legal(\"privacy\");window.scrollTo(0,0);return}\nif(hash===\"#/dashboard\"){if(!authChecked)await refreshMe();\nif(!user){location.hash=\"#/login\";return}\napp.innerHTML=dashboard();bindDash();window.scrollTo(0,0);return}\napp.innerHTML=landing();bindCatalog();bindCopy(app)}\nwindow.addEventListener(\"hashchange\",route);\napplyDir();renderNav();\nrefreshMe().then(function(){renderNav();route()});\n</script>\n</body>\n</html>\n";
// Providers registry summary (41 free-for.dev + TAKER extras), injected by
// scripts/build-worker.mjs from providers.json: id,name,category,status,
// signup,free,envKey (name only, never a value),baseUrl,models.
const PROVIDERS = [{"id":"taker-router-ai","name":"وكيل TAKER AI (Cloudflare Workers AI via own Worker)","category":"model","status":"key-gated","signup":"https://dash.cloudflare.com/","free":"10,000 neurons/day Workers AI free tier, via own Worker AI binding (no API token needed)","envKey":"TAKER_ROUTER_AI_KEY","baseUrl":"https://taker-router-ai.takersms1.workers.dev/v1","models":[{"id":"@cf/qwen/qwen2.5-coder-32b-instruct","kind":"code"},{"id":"@cf/openai/gpt-oss-120b","kind":"general"},{"id":"@cf/meta/llama-3.2-11b-vision-instruct","kind":"vision"}]},{"id":"google-ai-studio","name":"Google AI Studio","category":"model","status":"key-gated","signup":"https://aistudio.google.com/","free":"Gemini Flash 5 req/min, 20/day; Gemma 30/min, 14.4k/day (per source)","envKey":"GOOGLE_AI_API_KEY","baseUrl":"https://generativelanguage.googleapis.com/v1beta/openai","models":[{"id":"gemini-2.5-flash","kind":"general"},{"id":"gemma-3-27b-it","kind":"general"}]},{"id":"openrouter","name":"OpenRouter","category":"gateway","status":"key-gated","signup":"https://openrouter.ai/models?q=free","free":"Free models (DeepSeek R1/V3, Llama, Moonshot) with rate limits","envKey":"OPENROUTER_API_KEY","baseUrl":"https://openrouter.ai/api/v1","models":[{"id":"deepseek/deepseek-r1:free","kind":"general"},{"id":"deepseek/deepseek-chat-v3-0324:free","kind":"code"},{"id":"meta-llama/llama-3.3-70b-instruct:free","kind":"general"}]},{"id":"gonka-broker","name":"Gonka Broker","category":"model","status":"key-gated","signup":"https://gonkabroker.com/","free":"1M+ free tokens/month, OpenAI-compatible","envKey":"GONKA_API_KEY","baseUrl":null,"models":[{"id":"default","kind":"general"}]},{"id":"onomeo","name":"onomeo","category":"gateway","status":"key-gated","signup":"https://onomeo.com/","free":"35 free models, 60 req/5h; Claude/GPT via daily credits; open beta","envKey":"ONOMEO_API_KEY","baseUrl":null,"models":[{"id":"default","kind":"general"}]},{"id":"mediaworkbench","name":"Mediaworkbench.ai","category":"model","status":"key-gated","signup":"https://mediaworkbench.ai","free":"100,000 free words (Azure OpenAI, DeepSeek, Gemini)","envKey":"MEDIAWORKBENCH_API_KEY","baseUrl":null,"models":[{"id":"deepseek","kind":"code"},{"id":"gemini","kind":"general"}]},{"id":"lumenfall","name":"Lumenfall.ai","category":"agent-tool","status":"key-gated","signup":"https://lumenfall.ai/","free":"FLUX.1 schnell free forever, unlimited for registered users","envKey":"LUMENFALL_API_KEY","baseUrl":null,"models":[{"id":"black-forest-labs/flux-schnell","kind":"image"}]},{"id":"pollinations","name":"Pollinations.AI","category":"agent-tool","status":"live-no-key","signup":"https://pollinations.ai/","free":"Free image API, no signup/API key","envKey":null,"baseUrl":"https://image.pollinations.ai","models":[{"id":"flux","kind":"image"}]},{"id":"huggingface","name":"Hugging Face","category":"model","status":"key-gated","signup":"https://huggingface.co","free":"Free up to 30k input chars/mo per source (inference credits vary)","envKey":"HUGGINGFACE_API_KEY","baseUrl":"https://router.huggingface.co/v1","models":[{"id":"meta-llama/Llama-3.3-70B-Instruct","kind":"general"},{"id":"Qwen/Qwen2.5-Coder-32B-Instruct","kind":"code"}]},{"id":"azure-cognitive","name":"Azure Cognitive Services","category":"agent-tool","status":"key-gated","signup":"https://azure.microsoft.com/services/cognitive-services/","free":"Free tier, limited transactions (vision/translator/face/bots)","envKey":"AZURE_COGNITIVE_KEY","baseUrl":null,"models":[]},{"id":"portkey","name":"Portkey","category":"gateway","status":"key-gated","signup":"https://portkey.ai/","free":"10,000 requests/month gateway + observability","envKey":"PORTKEY_API_KEY","baseUrl":"https://api.portkey.ai/v1","models":[{"id":"default","kind":"general"}]},{"id":"respan","name":"Respan","category":"gateway","status":"key-gated","signup":"https://www.respan.ai/","free":"Gateway one format for 200+ models; 100k logs/month","envKey":"RESPAN_API_KEY","baseUrl":null,"models":[{"id":"default","kind":"general"}]},{"id":"future-agi","name":"Future AGI","category":"gateway","status":"key-gated","signup":"https://futureagi.com","free":"100K AI-gateway requests/month + eval/observability","envKey":"FUTURE_AGI_API_KEY","baseUrl":null,"models":[{"id":"default","kind":"general"}]},{"id":"weflayr","name":"Weflayr","category":"gateway","status":"key-gated","signup":"https://weflayr.com/","free":"OpenAI-compatible gateway free with own provider keys (BYOK)","envKey":"WEFLAYR_API_KEY","baseUrl":null,"models":[{"id":"default","kind":"general"}]},{"id":"app-ai-gateway","name":"App AI Gateway","category":"gateway","status":"documented-only","signup":"https://appaigateway.com/","free":"1,000 requests/month, iOS apps only (App Attest)","envKey":"APP_AI_GATEWAY_KEY","baseUrl":null,"models":[]},{"id":"cohesivity","name":"Cohesivity","category":"gateway","status":"key-gated","signup":"https://cohesivity.ai","free":"$5/month AI+search credits, agent backend (hosting/db/storage/LLMs)","envKey":"COHESIVITY_API_KEY","baseUrl":null,"models":[{"id":"default","kind":"general"}]},{"id":"arize-ax","name":"Arize AX","category":"observability","status":"hook","signup":"https://arize.com/","free":"25k spans + 1GB/month","envKey":"ARIZE_API_KEY","baseUrl":null,"models":[]},{"id":"braintrust","name":"Braintrust","category":"observability","status":"hook","signup":"https://www.braintrustdata.com/","free":"1,000 private eval rows/week","envKey":"BRAINTRUST_API_KEY","baseUrl":null,"models":[]},{"id":"clair","name":"Clair","category":"agent-tool","status":"documented-only","signup":"https://askclair.ai/","free":"Free for students","envKey":null,"baseUrl":null,"models":[]},{"id":"claix","name":"Claix","category":"agent-tool","status":"key-gated","signup":"https://www.claix.dev/","free":"50 retrieve calls + 1,000 guard checks/month","envKey":"CLAIX_API_KEY","baseUrl":null,"models":[]},{"id":"comet-opik","name":"Comet Opik","category":"observability","status":"hook","signup":"https://www.comet.com/site/products/opik/","free":"Open-source LLM evaluation","envKey":"OPIK_API_KEY","baseUrl":null,"models":[]},{"id":"evalship","name":"evalship","category":"observability","status":"hook","signup":"https://evalship.com","free":"250,000 events/month (1 private repo)","envKey":"EVALSHIP_API_KEY","baseUrl":null,"models":[]},{"id":"langfuse","name":"Langfuse","category":"observability","status":"hook","signup":"https://langfuse.com/","free":"50k observations/month, all features","envKey":"LANGFUSE_SECRET_KEY","baseUrl":null,"models":[]},{"id":"langwatch","name":"LangWatch","category":"observability","status":"hook","signup":"https://langwatch.ai","free":"1k traces/month","envKey":"LANGWATCH_API_KEY","baseUrl":null,"models":[]},{"id":"latitude","name":"Latitude","category":"observability","status":"hook","signup":"https://latitude.so","free":"20K credits/month","envKey":"LATITUDE_API_KEY","baseUrl":null,"models":[]},{"id":"maxim","name":"Maxim","category":"observability","status":"hook","signup":"https://www.getmaxim.ai","free":"10k monthly logs, BYOK evals","envKey":"MAXIM_API_KEY","baseUrl":null,"models":[]},{"id":"reportgpt","name":"ReportGPT","category":"observability","status":"documented-only","signup":"https://ReportGPT.app","free":"Free with own API key (writing assistant)","envKey":null,"baseUrl":null,"models":[]},{"id":"telemetry-dev","name":"telemetry.dev","category":"observability","status":"hook","signup":"https://telemetry.dev","free":"10,000 spans/month","envKey":"TELEMETRY_DEV_API_KEY","baseUrl":null,"models":[]},{"id":"transcript-lol","name":"Transcript LOL","category":"agent-tool","status":"key-gated","signup":"https://transcript.lol/","free":"2 transcriptions/day, WhatsApp/Telegram import","envKey":"TRANSCRIPT_LOL_API_KEY","baseUrl":null,"models":[]},{"id":"zenable","name":"Zenable","category":"observability","status":"documented-only","signup":"https://zenable.io","free":"100 MCP tool calls/day, 25 PR reviews/day","envKey":null,"baseUrl":null,"models":[]},{"id":"cometml","name":"CometML","category":"compute","status":"documented-only","signup":"https://www.comet.com/site/","free":"Free for individuals/academics (MLOps tracking)","envKey":null,"baseUrl":null,"models":[]},{"id":"maxim-ai","name":"Maxim AI","category":"observability","status":"hook","signup":"https://getmaxim.ai/","free":"Free forever indie/small teams","envKey":"MAXIM_AI_API_KEY","baseUrl":null,"models":[]},{"id":"composio","name":"Composio","category":"agent-tool","status":"key-gated","signup":"https://composio.dev/","free":"200+ tool integrations for agents","envKey":"COMPOSIO_API_KEY","baseUrl":"https://backend.composio.dev/api/v3","models":[]},{"id":"assetfeed","name":"AssetFeed","category":"agent-tool","status":"key-gated","signup":"https://assetfeed.com/models","free":"100 credits; some browser models free","envKey":"ASSETFEED_API_KEY","baseUrl":null,"models":[]},{"id":"brave-search","name":"Brave Search API","category":"agent-tool","status":"key-gated","signup":"https://brave.com/search/api/","free":"$5 monthly credits (card required for verification)","envKey":"BRAVE_SEARCH_API_KEY","baseUrl":"https://api.search.brave.com/res/v1","models":[]},{"id":"tavily","name":"Tavily AI","category":"agent-tool","status":"key-gated","signup":"https://tavily.com/","free":"1,000 requests/month, no card","envKey":"TAVILY_API_KEY","baseUrl":"https://api.tavily.com","models":[]},{"id":"firecrawl","name":"Firecrawl","category":"agent-tool","status":"key-gated","signup":"https://www.firecrawl.dev/","free":"1,000 credits/month, no card","envKey":"FIRECRAWL_API_KEY","baseUrl":"https://api.firecrawl.dev/v1","models":[]},{"id":"google-colab","name":"Google Colab","category":"compute","status":"documented-only","signup":"https://colab.research.google.com/","free":"Free Jupyter notebooks","envKey":null,"baseUrl":null,"models":[]},{"id":"kaggle","name":"Kaggle","category":"compute","status":"documented-only","signup":"https://www.kaggle.com/","free":"30 GPU hours/week with phone verification","envKey":null,"baseUrl":null,"models":[]},{"id":"paperspace","name":"Paperspace","category":"compute","status":"documented-only","signup":"https://www.paperspace.com/","free":"Free plan: public projects, 5GB storage","envKey":null,"baseUrl":null,"models":[]},{"id":"deepnote","name":"Deepnote","category":"compute","status":"documented-only","signup":"https://deepnote.com","free":"Unlimited personal projects, 5GB RAM machines","envKey":null,"baseUrl":null,"models":[]},{"id":"datalore","name":"Datalore","category":"compute","status":"documented-only","signup":"https://datalore.jetbrains.com","free":"10GB storage, 120 runtime hours/month","envKey":null,"baseUrl":null,"models":[]},{"id":"cloudflare-workers-ai","name":"Cloudflare Workers AI (TAKER existing)","category":"model","status":"key-gated","signup":"https://dash.cloudflare.com/","free":"10,000 neurons/day (his existing TAKER AI models)","envKey":"CLOUDFLARE_API_TOKEN","baseUrl":null,"models":[{"id":"@cf/qwen/qwen2.5-coder-32b-instruct","kind":"code"},{"id":"@cf/openai/gpt-oss-120b","kind":"general"},{"id":"@cf/meta/llama-3.2-11b-vision-instruct","kind":"vision"}]},{"id":"groq","name":"Groq","category":"model","status":"key-gated","signup":"https://console.groq.com/","free":"Free tier with rate limits (account exists)","envKey":"GROQ_API_KEY","baseUrl":"https://api.groq.com/openai/v1","models":[{"id":"openai/gpt-oss-120b","kind":"general"},{"id":"qwen/qwen3-32b","kind":"code"}]},{"id":"deepseek","name":"DeepSeek","category":"model","status":"key-gated","signup":"https://platform.deepseek.com/","free":"Low-cost API; free balance varies — verify before relying","envKey":"DEEPSEEK_API_KEY","baseUrl":"https://api.deepseek.com/v1","models":[{"id":"deepseek-chat","kind":"code"},{"id":"deepseek-reasoner","kind":"general"}]},{"id":"taker-uppcoder-router","name":"وكيل TAKER (Uppcoder, his existing bot)","category":"gateway","status":"key-gated","signup":"https://portal.uppcoder.com","free":"His existing configured router: Gemini, Groq, OpenRouter, Pollinations, Cerebras, Mistral, NVIDIA, GitHub Models, HuggingFace, Cloudflare, AI21, SambaNova, ZAI (keys already configured there; migration needs his approval, values never extracted)","envKey":"UPPCODER_ROUTER_KEY","baseUrl":null,"models":[{"id":"auto","kind":"general"},{"id":"auto-code","kind":"code"}]}];
// Extra-tools registry summary, injected by scripts/build-worker.mjs from
// extra-tools.json: id,name_ar,name_en,category,status,envKey (name only),
// signup,free,description_ar. Empty in unbuilt source (tools still run).
export const EXTRA_TOOLS = [{"id":"weather","name_ar":"الطقس","name_en":"Weather","category":"weather","status":"live-no-key","envKey":null,"signup":"https://open-meteo.com","free":"مجاني بدون مفتاح","description_ar":"طقس أي مدينة (عربي/إنجليزي) من Open-Meteo، الافتراضي الخرطوم"},{"id":"prayer_times","name_ar":"مواقيت الصلاة","name_en":"Prayer Times","category":"prayer","status":"live-no-key","envKey":null,"signup":"https://aladhan.com/prayer-times-api","free":"مجاني بدون مفتاح","description_ar":"مواقيت الصلاة بالمدينة والدولة أو الإحداثيات من Aladhan"},{"id":"currency","name_ar":"تحويل العملات","name_en":"Currency Converter","category":"currency","status":"live-no-key","envKey":null,"signup":"https://www.frankfurter.app","free":"مجاني بدون مفتاح","description_ar":"أسعار Frankfurter + تحويل الجنيه السوداني بسعر الإعدادات SDG_PER_USD (افتراضي 12500) لأن الجنيه غير مدعوم في المصدر"},{"id":"news_search","name_ar":"بحث الأخبار","name_en":"News Search","category":"news","status":"live-no-key","envKey":null,"signup":"https://duckduckgo.com","free":"مجاني بدون مفتاح","description_ar":"بحث أخبار عبر DuckDuckGo Lite أو قراءة خلاصة RSS من رابط تعطيه"},{"id":"translate","name_ar":"الترجمة","name_en":"Translation","category":"translation","status":"live-no-key","envKey":null,"signup":"https://mymemory.translated.net","free":"مجاني بدون مفتاح (حد يومي؛ بريد اختياري MYMEMORY_EMAIL يرفع الحد)","description_ar":"ترجمة نص بين اللغات عبر MyMemory"},{"id":"csv_analyze","name_ar":"تحليل CSV","name_en":"CSV Analyzer","category":"documents","status":"live-no-key","envKey":null,"signup":null,"free":"محلي، بدون مفتاح","description_ar":"تحليل جدول CSV: صفوف/أعمدة/مجاميع/متوسطات/أعلى وأدنى قيم"},{"id":"document_read","name_ar":"قراءة المستندات","name_en":"Document Reader","category":"documents","status":"live-no-key","envKey":null,"signup":null,"free":"محلي، بدون مفتاح","description_ar":"استخراج نص من txt/md/csv/json/html وPDF (فك ضغط التيارات محلياً؛ إن تعذّر يرجع خطأ صريح)"},{"id":"memory_save","name_ar":"حفظ في الذاكرة","name_en":"Memory Save","category":"memory","status":"live-no-key","envKey":null,"signup":null,"free":"محلي، بدون مفتاح","description_ar":"حفظ ملاحظة طويلة الأمد لكل مستخدم على حدة"},{"id":"memory_recall","name_ar":"استرجاع الذاكرة","name_en":"Memory Recall","category":"memory","status":"live-no-key","envKey":null,"signup":null,"free":"محلي، بدون مفتاح","description_ar":"بحث في ذاكرة المستخدم المحفوظة"},{"id":"memory_list","name_ar":"قائمة الذاكرة","name_en":"Memory List","category":"memory","status":"live-no-key","envKey":null,"signup":null,"free":"محلي، بدون مفتاح","description_ar":"عرض كل ملاحظات ذاكرة المستخدم"},{"id":"memory_delete","name_ar":"حذف من الذاكرة","name_en":"Memory Delete","category":"memory","status":"live-no-key","envKey":null,"signup":null,"free":"محلي، بدون مفتاح","description_ar":"حذف ملاحظة من ذاكرة المستخدم"},{"id":"calendar_add","name_ar":"إضافة حدث","name_en":"Calendar Add","category":"calendar","status":"live-no-key","envKey":null,"signup":null,"free":"محلي، بدون مفتاح","description_ar":"إضافة حدث/موعد داخل النظام لكل مستخدم"},{"id":"calendar_list","name_ar":"عرض المواعيد","name_en":"Calendar List","category":"calendar","status":"live-no-key","envKey":null,"signup":null,"free":"محلي، بدون مفتاح","description_ar":"عرض أحداث ومواعيد المستخدم"},{"id":"calendar_delete","name_ar":"حذف حدث","name_en":"Calendar Delete","category":"calendar","status":"live-no-key","envKey":null,"signup":null,"free":"محلي، بدون مفتاح","description_ar":"حذف حدث من تقويم المستخدم"},{"id":"reminder_create","name_ar":"إنشاء تذكير","name_en":"Reminder Create","category":"calendar","status":"live-no-key","envKey":null,"signup":null,"free":"محلي، بدون مفتاح","description_ar":"تذكير مرة واحدة أو يومي/أسبوعي، يرجع مواصفة مهمة متكررة {cron,prompt}"},{"id":"places_search","name_ar":"بحث الأماكن والخرائط","name_en":"Places / Maps Search","category":"maps","status":"live-no-key","envKey":null,"signup":"https://nominatim.org","free":"مجاني بدون مفتاح (سياسة Nominatim: طلب/ثانية كحد أقصى)","description_ar":"بحث أماكن وعناوين عبر OpenStreetMap Nominatim"},{"id":"image_edit_hook","name_ar":"توليد/تعديل صورة بالوصف","name_en":"Image Generate/Edit by Prompt","category":"image-edit","status":"live-no-key","envKey":null,"signup":"https://pollinations.ai","free":"مجاني بدون مفتاح؛ التكبير Upscale خارجي بمفتاح","description_ar":"رابط صورة Pollinations من وصف + بذرة؛ التعديل بالوصف فقط والتكبير يحتاج خدمة خارجية"},{"id":"ocr_image","name_ar":"قراءة نص من صورة OCR","name_en":"OCR","category":"ocr","status":"key-gated","envKey":"OCR_API_KEY","signup":"https://ocr.space/ocrapi/freekey","free":"مفتاح مجاني من ocr.space","description_ar":"استخراج النص من صورة عبر ocr.space؛ بدون مفتاح يرجع خطأ صريح (أو استخدم نموذج الرؤية في الوكيل)"},{"id":"text_to_speech","name_ar":"تحويل النص لصوت","name_en":"Text to Speech","category":"voice-tts","status":"live-no-key","envKey":null,"signup":"https://pollinations.ai","free":"تجريبي مجاني بدون مفتاح؛ بديل بمفتاح: ElevenLabs","description_ar":"نطق النص عبر Pollinations audio مع التحقق من نوع المحتوى؛ إن فشل يرجع خطأ صريح لا صوت وهمي"},{"id":"speech_to_text","name_ar":"تحويل الصوت لنص","name_en":"Speech to Text","category":"voice-stt","status":"key-gated","envKey":"GROQ_API_KEY","signup":"https://console.groq.com/keys","free":"مفتاح Groq المجاني (Whisper)","description_ar":"تفريغ صوت base64 عبر Groq Whisper المتوافق مع OpenAI"},{"id":"video_transcription","name_ar":"تفريغ فيديو","name_en":"Video Transcription","category":"video-transcription","status":"key-gated","envKey":"GROQ_API_KEY","signup":"https://console.groq.com/keys","free":"مفتاح Groq المجاني (Whisper)","description_ar":"تفريغ صوت/فيديو مرسل base64 عبر Groq Whisper؛ الفيديو الطويل يحتاج استخراج صوته أولاً في الكمبيوتر السحابي"},{"id":"email_search","name_ar":"بحث البريد","name_en":"Email Search (Gmail)","category":"email","status":"key-gated","envKey":"GMAIL_ACCESS_TOKEN","signup":"https://console.cloud.google.com/apis/credentials","free":"توكن OAuth من حساب المستخدم","description_ar":"بحث في Gmail عبر Gmail API بتوكن OAuth من الإعدادات"},{"id":"email_draft","name_ar":"مسودة بريد","name_en":"Email Draft (Gmail)","category":"email","status":"key-gated","envKey":"GMAIL_ACCESS_TOKEN","signup":"https://console.cloud.google.com/apis/credentials","free":"توكن OAuth من حساب المستخدم","description_ar":"إنشاء مسودة في Gmail بدون إرسال"},{"id":"email_send","name_ar":"إرسال بريد","name_en":"Email Send (Gmail)","category":"email","status":"key-gated","envKey":"GMAIL_ACCESS_TOKEN","signup":"https://console.cloud.google.com/apis/credentials","free":"توكن OAuth من حساب المستخدم","description_ar":"إرسال بريد عبر Gmail — لا يُرسل إلا بتأكيد صريح confirmed=true وإلا يرجع معاينة فقط"},{"id":"telegram_notify","name_ar":"تنبيه تيليغرام","name_en":"Telegram Notify","category":"telegram","status":"key-gated","envKey":"TELEGRAM_BOT_TOKEN","signup":"https://t.me/BotFather","free":"بوت مجاني من BotFather","description_ar":"إرسال رسالة تيليغرام عبر Bot API لمعرّف محادثة تعطيه (توكن البوت من الإعدادات فقط)"},{"id":"github_repos","name_ar":"مستودعات GitHub","name_en":"GitHub Repos","category":"github","status":"key-gated","envKey":"GITHUB_TOKEN","signup":"https://github.com/settings/tokens","free":"توكن مجاني؛ أو توكن المستخدم لكل طلب BYOK","description_ar":"قائمة مستودعات GitHub"},{"id":"github_file","name_ar":"قراءة ملف GitHub","name_en":"GitHub File","category":"github","status":"key-gated","envKey":"GITHUB_TOKEN","signup":"https://github.com/settings/tokens","free":"توكن مجاني؛ أو BYOK","description_ar":"قراءة ملف من مستودع GitHub وفك ترميزه"},{"id":"github_issues","name_ar":"قضايا GitHub","name_en":"GitHub Issues","category":"github","status":"key-gated","envKey":"GITHUB_TOKEN","signup":"https://github.com/settings/tokens","free":"توكن مجاني؛ أو BYOK","description_ar":"قائمة قضايا مستودع GitHub"},{"id":"github_create_issue","name_ar":"فتح قضية GitHub","name_en":"GitHub Create Issue","category":"github","status":"key-gated","envKey":"GITHUB_TOKEN","signup":"https://github.com/settings/tokens","free":"توكن مجاني؛ أو BYOK","description_ar":"فتح قضية جديدة — كتابة، تحتاج تأكيد confirmed=true وإلا معاينة فقط"},{"id":"webhook_send","name_ar":"إرسال Webhook","name_en":"Webhook Send","category":"webhooks","status":"live-no-key","envKey":null,"signup":null,"free":"بدون مفتاح؛ حماية SSRF مدمجة","description_ar":"POST JSON لرابط المستخدم مع حظر العناوين الخاصة/المحلية/الميتاداتا"},{"id":"mcp_tools_list","name_ar":"أدوات خادم MCP","name_en":"MCP Tools List","category":"mcp","status":"external","envKey":null,"signup":"https://modelcontextprotocol.io","free":"خادم MCP يوفّره المستخدم","description_ar":"جلب قائمة أدوات خادم MCP خارجي (JSON-RPC tools/list) مع حماية SSRF"},{"id":"mcp_call","name_ar":"استدعاء أداة MCP","name_en":"MCP Tool Call","category":"mcp","status":"external","envKey":null,"signup":"https://modelcontextprotocol.io","free":"خادم MCP يوفّره المستخدم","description_ar":"استدعاء أداة في خادم MCP خارجي (JSON-RPC tools/call) مع حماية SSRF"}];
export const VERSION = '2.1.0';
let FIRST_SEEN_MS = 0; // Workers freeze global Date.now(); set lazily on first request

const MODELS = {
  general: '@cf/openai/gpt-oss-120b',
  code: '@cf/qwen/qwen2.5-coder-32b-instruct',
  vision: '@cf/meta/llama-3.2-11b-vision-instruct',
};
const PLAN_LIMITS = { free: 10, starter: 50, 'starter-plus': 100, pro: 200 };
const CODE_COST = 3;
const MAX_BODY_BYTES = 512 * 1024;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_FILES_PER_USER = 100;
const MAX_TASKS_PER_USER = 20;
const SESSION_DAYS = 30;
const KHARTOUM_OFFSET_MS = 2 * 60 * 60 * 1000; // Africa/Khartoum = UTC+2, no DST

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  plan TEXT NOT NULL DEFAULT 'free',
  suspended INTEGER NOT NULL DEFAULT 0,
  byok_enc TEXT,
  byok_masked TEXT,
  byok_model TEXT,
  byok_base_url TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS usage (
  user_id INTEGER NOT NULL,
  day TEXT NOT NULL,
  cost INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);
CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  model TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  title TEXT,
  prompt TEXT NOT NULL,
  cron TEXT NOT NULL,
  phrase TEXT,
  description TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  running INTEGER NOT NULL DEFAULT 0,
  last_run_at TEXT,
  next_run_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  status TEXT NOT NULL,
  result TEXT,
  error TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE TABLE IF NOT EXISTS files (
  user_id INTEGER NOT NULL,
  path TEXT NOT NULL,
  content TEXT NOT NULL,
  size INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, path)
);
CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS provider_health (
  provider_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  detail TEXT,
  latency_ms INTEGER,
  checked_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_notes (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  text TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS calendar_events (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  time TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS connect_links (
  id TEXT PRIMARY KEY,
  code TEXT UNIQUE NOT NULL,
  token_hash TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  type TEXT NOT NULL,
  service TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT '[]',
  single_use INTEGER NOT NULL DEFAULT 1,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS connections (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  type TEXT NOT NULL,
  service TEXT NOT NULL,
  name TEXT,
  status TEXT NOT NULL DEFAULT 'connected',
  scopes TEXT NOT NULL DEFAULT '[]',
  masked_key TEXT,
  base_url TEXT,
  model TEXT,
  encrypted TEXT,
  token_hash TEXT,
  auth_type TEXT,
  endpoints TEXT,
  external_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_event_at TEXT
);
CREATE TABLE IF NOT EXISTS webhooks (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  name TEXT,
  secret_enc TEXT NOT NULL,
  masked_key TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS webhook_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hook_id TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  payload TEXT,
  signature_ok INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER,
  event TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS phone_verifications (
  id TEXT PRIMARY KEY, phone TEXT NOT NULL, display_name TEXT, password_hash TEXT NOT NULL,
  code_hash TEXT NOT NULL, token_hash TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL, consumed_at TEXT, user_id INTEGER, telegram_id TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, name TEXT, key_hash TEXT UNIQUE NOT NULL,
  masked TEXT, created_at TEXT NOT NULL, last_used_at TEXT
);
CREATE TABLE IF NOT EXISTS internal_config (
  key TEXT PRIMARY KEY, value_enc TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_memory_user ON memory_notes(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_calendar_user ON calendar_events(user_id, time);
CREATE INDEX IF NOT EXISTS idx_links_user ON connect_links(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_connections_user ON connections(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_hook_events ON webhook_events(hook_id, id);
CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_log(user_id, id);
CREATE INDEX IF NOT EXISTS idx_conv_user ON conversations(user_id, id);
CREATE INDEX IF NOT EXISTS idx_tasks_user ON tasks(user_id);
CREATE INDEX IF NOT EXISTS idx_runs_task ON task_runs(task_id, id);
`;

let schemaReady = null;
function ensureSchema(env) {
  if (!schemaReady) {
    const stmts = SCHEMA_SQL.split(';').map((s) => s.trim()).filter(Boolean)
      .map((s) => env.DB.prepare(s));
    schemaReady = (async () => {
      await env.DB.batch(stmts);
      for (const col of ['phone TEXT', 'phone_verified INTEGER NOT NULL DEFAULT 0', 'display_name TEXT']) {
        try { await env.DB.prepare(`ALTER TABLE users ADD COLUMN ${col}`).run(); } catch {}
      }
      try { await env.DB.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone ON users(phone) WHERE phone IS NOT NULL').run(); } catch {}
    })().catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

// ---------- small helpers ----------
const enc = new TextEncoder();
const dec = new TextDecoder();
const nowIso = () => new Date().toISOString();
function b64(bytes) { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); }
function unb64(str) { const s = atob(str); const out = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i); return out; }
function b64url(bytes) { return b64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function randBytes(n) { const a = new Uint8Array(n); crypto.getRandomValues(a); return a; }
async function sha256Hex(text) {
  const h = await crypto.subtle.digest('SHA-256', enc.encode(text));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function timingSafeEqual(a, b) {
  const x = enc.encode(String(a)); const y = enc.encode(String(b));
  if (x.length !== y.length) return false;
  let diff = 0; for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
};
function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...SECURITY_HEADERS, ...extra },
  });
}
const err = (msg, status = 400) => json({ error: msg }, status);

async function readBody(request) {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > MAX_BODY_BYTES) return { error: err('حجم الطلب كبير جدًا', 413) };
  const text = await request.text();
  if (enc.encode(text).length > MAX_BODY_BYTES) return { error: err('حجم الطلب كبير جدًا', 413) };
  if (!text) return { body: {} };
  try { return { body: JSON.parse(text) }; } catch { return { error: err('بيانات غير صالحة') }; }
}

// Khartoum day/parts via fixed UTC+2 (no DST in Sudan).
function khartoumParts(date = new Date()) {
  const d = new Date(date.getTime() + KHARTOUM_OFFSET_MS);
  return {
    minute: d.getUTCMinutes(), hour: d.getUTCHours(), dom: d.getUTCDate(),
    month: d.getUTCMonth() + 1, dow: d.getUTCDay(),
    day: d.toISOString().slice(0, 10),
  };
}
const khartoumDay = () => khartoumParts().day;

// ---------- passwords (PBKDF2 via WebCrypto; scrypt unavailable in Workers) ----------
async function hashPassword(password) {
  const salt = randBytes(16); const iterations = 100000;
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
  return `pbkdf2$${iterations}$${b64(salt)}$${b64(new Uint8Array(bits))}`;
}
async function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = Number(parts[1]); const salt = unb64(parts[2]);
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
  return timingSafeEqual(b64(new Uint8Array(bits)), parts[3]);
}

// ---------- sessions ----------
async function createSession(env, userId) {
  const token = b64url(randBytes(32));
  const expires = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
  await env.DB.prepare('INSERT INTO sessions (token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)')
    .bind(await sha256Hex(token), userId, expires, nowIso()).run();
  return `session=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}`;
}
function cookieToken(request) {
  const m = (request.headers.get('cookie') || '').match(/(?:^|;\s*)session=([^;]+)/);
  return m ? m[1] : null;
}
async function getUser(env, request) {
  const token = cookieToken(request);
  if (!token) return null;
  const row = await env.DB.prepare(
    `SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id
     WHERE s.token_hash=? AND s.expires_at>?`).bind(await sha256Hex(token), nowIso()).first();
  return row || null;
}
const isAdminRole = (u) => u && (u.role === 'admin' || u.role === 'owner');
function publicUser(u) {
  return {
    id: u.id, username: u.username, email: u.email, phone: u.phone || null, phone_verified: !!u.phone_verified, display_name: u.display_name || null, role: u.role, plan: u.plan,
    suspended: !!u.suspended, created_at: u.created_at,
    byok: { configured: !!u.byok_enc, masked: u.byok_masked || null, model: u.byok_model || null, base_url: u.byok_base_url || null },
  };
}

// ---------- rate limits (D1 counters, best effort) ----------
async function rateLimit(env, key, max, windowSec) {
  try {
    const now = Math.floor(Date.now() / 1000);
    const row = await env.DB.prepare('SELECT window_start,count FROM rate_limits WHERE key=?').bind(key).first();
    if (!row || now - row.window_start >= windowSec) {
      await env.DB.prepare('INSERT OR REPLACE INTO rate_limits (key,window_start,count) VALUES (?,?,1)').bind(key, now).run();
      return true;
    }
    if (row.count >= max) return false;
    await env.DB.prepare('UPDATE rate_limits SET count=count+1 WHERE key=?').bind(key).run();
    return true;
  } catch { return true; }
}
const clientIp = (request) => request.headers.get('cf-connecting-ip') || 'unknown';

// ---------- usage / plan limits ----------
async function usageToday(env, userId) {
  const row = await env.DB.prepare('SELECT cost FROM usage WHERE user_id=? AND day=?')
    .bind(userId, khartoumDay()).first();
  return row ? row.cost : 0;
}
function usageView(user, used, cost = 0) {
  const unlimited = isAdminRole(user);
  const limit = unlimited ? null : (PLAN_LIMITS[user.plan] ?? PLAN_LIMITS.free);
  return {
    day: khartoumDay(), today: used, limit,
    remaining: unlimited ? null : Math.max(0, limit - used), cost, unlimited,
  };
}
async function chargeUsage(env, user, cost) {
  if (cost <= 0 || isAdminRole(user)) return { ok: true, used: await usageToday(env, user.id) };
  const used = await usageToday(env, user.id);
  const limit = PLAN_LIMITS[user.plan] ?? PLAN_LIMITS.free;
  if (used + cost > limit) return { ok: false, used, limit };
  await env.DB.prepare(
    `INSERT INTO usage (user_id,day,cost) VALUES (?,?,?)
     ON CONFLICT(user_id,day) DO UPDATE SET cost=cost+excluded.cost`)
    .bind(user.id, khartoumDay(), cost).run();
  return { ok: true, used: used + cost };
}

// ---------- BYOK encryption (AES-GCM) ----------
// Key: BYOK_ENCRYPTION_KEY as base64 32 bytes. If missing, derive from
// SESSION_SECRET via SHA-256 (documented fallback; rotating SESSION_SECRET
// then makes stored BYOK keys undecryptable — set a dedicated key in prod).
async function byokKey(env) {
  let raw;
  if (env.BYOK_ENCRYPTION_KEY) {
    try { raw = unb64(env.BYOK_ENCRYPTION_KEY); } catch { raw = null; }
    if (!raw || raw.length !== 32) throw new Error('byok key misconfigured');
  } else if (env.SESSION_SECRET) {
    raw = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(env.SESSION_SECRET)));
  } else {
    throw new Error('byok key missing');
  }
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
async function byokEncrypt(env, obj) {
  const iv = randBytes(12);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await byokKey(env), enc.encode(JSON.stringify(obj)));
  const out = new Uint8Array(iv.length + ct.byteLength);
  out.set(iv); out.set(new Uint8Array(ct), iv.length);
  return b64(out);
}
async function byokDecrypt(env, stored) {
  const bytes = unb64(stored);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, await byokKey(env), bytes.slice(12));
  return JSON.parse(dec.decode(pt));
}

// ---------- SSRF guard ----------
function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') ||
      h.endsWith('.internal') || h === 'metadata.google.internal' || h === 'metadata') return true;
  if (h.includes(':')) { // IPv6 literal
    if (h === '::1' || h === '::') return true;
    if (/^fe[89ab]/.test(h)) return true;              // fe80::/10 link-local
    if (/^f[cd]/.test(h)) return true;                 // fc00::/7 unique-local
    if (h.startsWith('2001:db8')) return true;         // documentation
    const mapped = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateHost(mapped[1]);
    return false;
  }
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 0 || a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) || (a === 169 && b === 254) ||
        (a === 100 && b >= 64 && b <= 127) ||          // CGNAT
        (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19 || b === 51)) ||
        (a === 203 && b === 0) || a >= 240) return true;
  }
  return false;
}
function validatePublicUrl(raw, { httpsOnly = false } = {}) {
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (httpsOnly ? u.protocol !== 'https:' : !['https:', 'http:'].includes(u.protocol)) return null;
  if (u.username || u.password) return null;
  if (isPrivateHost(u.hostname)) return null;
  return u;
}
async function safeFetch(rawUrl, opts = {}, { httpsOnly = false, maxBytes = 512 * 1024 } = {}) {
  let url = validatePublicUrl(rawUrl, { httpsOnly });
  if (!url) throw new Error('blocked url');
  for (let hop = 0; hop <= 3; hop++) {
    const res = await fetch(url.toString(), { ...opts, redirect: 'manual' });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get('location');
      if (!loc || hop === 3) throw new Error('redirect blocked');
      url = validatePublicUrl(new URL(loc, url).toString(), { httpsOnly });
      if (!url) throw new Error('blocked redirect');
      continue;
    }
    const buf = await res.arrayBuffer();
    return { status: res.status, headers: res.headers, text: dec.decode(buf.slice(0, maxBytes)) };
  }
  throw new Error('too many redirects');
}

// ---------- classification (Arabic + English keywords, like Node core) ----------
function classify(prompt, hasImage) {
  if (hasImage) return 'vision';
  if (/(كود|برمج|خطأ|دالة|سكريبت|error|bug|function|python|javascript|typescript|node\.?js|sql|api|script|debug|compile|class\s|def\s|html|css|json|خوارزمية|قاعدة بيانات)/i.test(prompt)) return 'code';
  return 'general';
}

const SYSTEM_PROMPT = 'أنت وكيل TAKER، وكيل ذكاء اصطناعي متكامل من TAKER. أجب بلغة المستخدم (العربية غالبًا)، بوضوح واختصار مفيد. لا تخترع معلومات؛ إن لم تعرف قل ذلك. عندك أدوات حقيقية بيطلبها المستخدم صراحة: طقس، مواقيت صلاة، تحويل عملات، ترجمة، أخبار، أماكن، ذاكرة (تذكر أن...)، مواعيد وتذكير، بحث ويب، قراءة رابط، توليد صورة، ملفات ومهام متكررة، وروابط ربط خدمات (اصنع لي رابط ربط GitHub). لو سألك عن قدرة من دي، قل ليه يقولها بصيغة مباشرة وحتتنفذ فورًا.';

// ---------- model calls ----------
async function callWorkersAI(env, kind, messages, imageBase64) {
  const model = MODELS[kind] || MODELS.general;
  let input;
  if (kind === 'vision' && imageBase64) {
    const bytes = [...unb64(imageBase64.replace(/^data:[^,]+,/, ''))];
    input = { prompt: messages[messages.length - 1].content, image: bytes, max_tokens: 1024 };
  } else {
    input = { messages, max_tokens: 2048 };
  }
  const out = await env.AI.run(model, input);
  const content = (out && Array.isArray(out.choices) && out.choices[0]?.message?.content) ||
    (out && (out.response ?? out.result)) || '';
  if (!content) throw new Error('empty model reply');
  return { reply: String(content), model };
}
async function callByok(env, user, messages) {
  const secret = await byokDecrypt(env, user.byok_enc);
  const base = String(secret.base_url || user.byok_base_url || '').replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  if (!validatePublicUrl(base, { httpsOnly: true })) throw new Error('byok base blocked');
  const model = user.byok_model || 'gpt-4o-mini';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000);
  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST', signal: ctrl.signal, redirect: 'manual',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${secret.key}` },
      body: JSON.stringify({ model, messages, max_tokens: 2048 }),
    });
    if (!res.ok) throw new Error(`byok status ${res.status}`);
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (!content) throw new Error('byok empty reply');
    return { reply: String(content), model };
  } finally { clearTimeout(timer); }
}

// ---------- chat augmentation tools (simple + honest) ----------
function stripHtml(html) {
  return html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ').trim();
}
async function webSearchDDG(query) {
  const { text } = await safeFetch(`https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`,
    { headers: { 'user-agent': 'Mozilla/5.0 (compatible; TAKER-Agent/2.0)' } }, { httpsOnly: true });
  const results = [];
  const re = /<a[^>]+href="([^"]+)"[^>]*class='result-link'[^>]*>([\s\S]*?)<\/a>[\s\S]*?<td class='result-snippet'>([\s\S]*?)<\/td>/g;
  let m;
  while ((m = re.exec(text)) && results.length < 5) {
    let href = m[1].replace(/&amp;/g, '&');
    const uddg = href.match(/[?&]uddg=([^&]+)/);
    if (uddg) href = decodeURIComponent(uddg[1]);
    results.push({ title: stripHtml(m[2]), url: href, snippet: stripHtml(m[3]) });
  }
  if (!results.length) { // fallback: any result links
    const re2 = /<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
    while ((m = re2.exec(text)) && results.length < 5) {
      const t = stripHtml(m[2]);
      if (t && !/duckduckgo/i.test(m[1])) results.push({ title: t, url: m[1], snippet: '' });
    }
  }
  return results;
}

// Search chain: Tavily (key) -> Brave (key) -> DuckDuckGo Lite (no key).
async function webSearch(env, query) {
  if (env.TAVILY_API_KEY) {
    try {
      const res = await fetch('https://api.tavily.com/search', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ api_key: env.TAVILY_API_KEY, query, max_results: 5 }),
      });
      if (res.ok) {
        const data = await res.json();
        const results = (data.results || []).map((r) => ({ title: r.title || '', url: r.url || '', snippet: r.content || '' }));
        if (results.length) return results;
      }
    } catch { /* fall through */ }
  }
  if (env.BRAVE_SEARCH_API_KEY) {
    try {
      const res = await fetch(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=5`,
        { headers: { 'x-subscription-token': env.BRAVE_SEARCH_API_KEY, accept: 'application/json' } });
      if (res.ok) {
        const data = await res.json();
        const results = (data.web?.results || []).map((r) => ({ title: r.title || '', url: r.url || '', snippet: stripHtml(r.description || '') }));
        if (results.length) return results;
      }
    } catch { /* fall through */ }
  }
  return webSearchDDG(query);
}
// Fetch chain: Firecrawl (key) -> direct fetch with SSRF guard.
async function fetchPageText(env, rawUrl) {
  if (!validatePublicUrl(rawUrl)) throw new Error('blocked url');
  if (env.FIRECRAWL_API_KEY) {
    try {
      const res = await fetch('https://api.firecrawl.dev/v1/scrape', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${env.FIRECRAWL_API_KEY}` },
        body: JSON.stringify({ url: rawUrl, formats: ['markdown'] }),
      });
      if (res.ok) {
        const data = await res.json();
        const md = data.data?.markdown || data.markdown;
        if (md) return String(md).slice(0, 6000);
      }
    } catch { /* fall through */ }
  }
  const page = await safeFetch(rawUrl, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; TAKER-Agent/2.0)' } });
  return stripHtml(page.text).slice(0, 6000);
}

// ---------- provider routing (optional env keys, honest fallback) ----------
// Chat tries configured key providers (OpenAI-compatible; Google via its
// OpenAI-compatible endpoint) then falls back to the Workers AI binding,
// which is always available. A provider that just failed is skipped for
// 10 minutes (provider_health) so a bad key does not tax every message.
function providerBaseUrl(env, p) {
  const envName = `${p.id.replace(/-/g, '_').toUpperCase()}_BASE_URL`;
  return (env[envName] || p.baseUrl || '').replace(/\/+$/, '');
}
function chatProviders(env) {
  return PROVIDERS.filter((p) =>
    ['model', 'gateway'].includes(p.category) && p.status === 'key-gated' &&
    p.envKey && env[p.envKey] && providerBaseUrl(env, p) &&
    (p.models || []).some((m) => m.kind !== 'image') &&
    !['cloudflare-workers-ai', 'taker-router-ai'].includes(p.id));
}
async function recordHealth(env, id, status, detail, latencyMs) {
  try {
    await env.DB.prepare(
      `INSERT INTO provider_health (provider_id,status,detail,latency_ms,checked_at) VALUES (?,?,?,?,?)
       ON CONFLICT(provider_id) DO UPDATE SET status=excluded.status,detail=excluded.detail,
       latency_ms=excluded.latency_ms,checked_at=excluded.checked_at`)
      .bind(id, status, String(detail || '').slice(0, 300), latencyMs ?? null, nowIso()).run();
  } catch { /* health is best effort */ }
}
async function callOpenAICompat(env, p, kind, messages, maxTokens = 2048) {
  const base = providerBaseUrl(env, p);
  if (!validatePublicUrl(base, { httpsOnly: true })) throw new Error('provider base blocked');
  const models = (p.models || []).filter((m) => m.kind !== 'image');
  const envModel = env[`${p.id.replace(/-/g, '_').toUpperCase()}_MODEL`];
  const model = envModel || (models.find((m) => m.kind === kind) || models[0])?.id;
  if (!model || model === 'default') throw new Error('provider model unknown');
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${env[p.envKey]}` };
  if (p.id === 'portkey') headers['x-portkey-api-key'] = env[p.envKey];
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30000);
  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST', signal: ctrl.signal, redirect: 'manual', headers,
      body: JSON.stringify({ model, messages, max_tokens: maxTokens }),
    });
    if (!res.ok) throw new Error(`provider status ${res.status}`);
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (!content) throw new Error('provider empty reply');
    return { reply: String(content), model: `${p.id}/${model}` };
  } finally { clearTimeout(timer); }
}
async function callModelRouted(env, kind, messages, imageBase64) {
  if (!imageBase64) {
    const candidates = chatProviders(env).slice(0, 3);
    for (const p of candidates) {
      const health = await env.DB.prepare('SELECT status,checked_at FROM provider_health WHERE provider_id=?')
        .bind(p.id).first().catch(() => null);
      if (health && health.status === 'error' && Date.now() - Date.parse(health.checked_at) < 10 * 60000) continue;
      const t0 = Date.now();
      try {
        const out = await callOpenAICompat(env, p, kind, messages);
        await recordHealth(env, p.id, 'ok', 'chat ok', Date.now() - t0);
        return out;
      } catch (e) {
        await recordHealth(env, p.id, 'error', String(e.message || e), Date.now() - t0);
      }
    }
  }
  return callWorkersAI(env, kind, messages, imageBase64);
}

// Returns {reply, model, cost} or throws. One integrated agent: image /
// search / fetch augmentation + Arabic task commands + D1 file commands;
// otherwise model chat. BYOK users skip plan charging.
async function runAgent(env, user, prompt, { imageBase64 = null, history = [], fromTask = false, origin = '' } = {}) {
  const kind = classify(prompt, !!imageBase64);
  const cost = user.byok_enc ? 0 : (kind === 'code' ? CODE_COST : 1);

  // Explicit file commands (no model call, no cost).
  let fm;
  if (/^(وريني ملفاتي|ملفاتي|قائمة ملفاتي|list files)\s*$/.test(prompt.trim())) {
    const rows = await env.DB.prepare('SELECT path,size FROM files WHERE user_id=? ORDER BY path').bind(user.id).all();
    const list = rows.results.map((r) => `- ${r.path} (${r.size} بايت)`).join('\n');
    return { reply: list ? `ملفاتك:\n${list}` : 'ما عندك ملفات محفوظة لسه.', model: 'files', cost: 0 };
  }
  if ((fm = prompt.match(/^(?:اقرأ|افتح) ملف\s+(\S+)\s*$/))) {
    const row = await env.DB.prepare('SELECT content FROM files WHERE user_id=? AND path=?').bind(user.id, fm[1]).first();
    return { reply: row ? row.content : 'الملف ده ما موجود.', model: 'files', cost: 0 };
  }
  if ((fm = prompt.match(/^(?:احفظ|اكتب) ملف\s+(\S+)\s*:\s*([\s\S]+)$/))) {
    const saved = await saveFile(env, user, fm[1], fm[2]);
    return { reply: saved.error || `اتحفظ الملف ${fm[1]} بنجاح.`, model: 'files', cost: 0 };
  }
  if ((fm = prompt.match(/^احذف ملف\s+(\S+)\s*$/))) {
    const del = await env.DB.prepare('DELETE FROM files WHERE user_id=? AND path=?').bind(user.id, fm[1]).run();
    return { reply: del.meta?.changes ? `اتحذف الملف ${fm[1]}.` : 'الملف ده ما موجود.', model: 'files', cost: 0 };
  }

  // Arabic task commands (skipped when running inside a scheduled task, so a
  // task prompt can never create/run other tasks recursively).
  if (!fromTask) {
    const taskReply = await handleTaskCommand(env, user, prompt.trim());
    if (taskReply) return { reply: taskReply, model: 'tasks', cost: 0 };
  }

  // Connect-link command: «اصنع لي رابط ربط GitHub» -> signed link + URL.
  if (!fromTask && /(اصنع|اعمل|أنشئ|انشئ|اديني|عايز|رابط\s*ربط|اربطني|وصلني|connect)/i.test(prompt)) {
    const cmd = parseConnectCommand(prompt);
    if (cmd) {
      try {
        const link = await createConnectLink(env, user, { ...cmd, origin });
        const nameAr = SERVICE_CATALOG[cmd.service]?.name_ar || cmd.service;
        return {
          reply: `تمام، عملت ليك رابط ربط ${nameAr} (صالح حتى ${fmtKhartoum(link.expires_at)}${cmd.type === 'api_key' || cmd.type === 'oauth' ? ' ولمرة واحدة' : ''}):\n${link.url}\nافتحه وكمّل الربط من الصفحة. الرمز: ${link.code}`,
          model: 'connect', cost: 0,
        };
      } catch (e) {
        return { reply: /[\u0600-\u06FF]/.test(String(e.message)) ? e.message : 'تعذر إنشاء رابط الربط', model: 'connect', cost: 0 };
      }
    }
  }

  // Extra-tool Arabic intents (weather/prayer/currency/translate/memory/
  // calendar/reminder/news/places) — direct tool reply, no model call.
  if (!imageBase64) {
    const toolReply = await handleToolIntent(env, user, prompt);
    if (toolReply) return toolReply;
  }

  // Image generation: return image URL markdown (no model call).
  const imgMatch = prompt.match(/(?:ارسم|رسم|ولّد صورة|ولد صورة|أنشئ صورة|انشئ صورة|اصنع صورة|generate (?:an )?image(?: of)?|draw)\s*:?\s*([\s\S]*)/i);
  if (imgMatch && !imageBase64) {
    const desc = (imgMatch[1] || prompt).trim() || prompt;
    const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(desc)}?width=1024&height=1024&nologo=true`;
    return { reply: `![${desc.slice(0, 80)}](${url})\n\nدي صورتك: «${desc}»`, model: 'image', cost: user.byok_enc ? 0 : 1 };
  }

  // Augment prompt with search results / fetched page text when asked.
  let augmented = prompt;
  const urlMatch = prompt.match(/https?:\/\/[^\s)]+/);
  const wantsRead = /(اقرأ|افتح|لخص|لخّص|read|open|summarize|fetch)/i.test(prompt);
  const wantsSearch = /(ابحث|بحث عن|search)/i.test(prompt);
  if (urlMatch && wantsRead) {
    try {
      augmented = `${prompt}\n\n--- نص الصفحة (${urlMatch[0]}) ---\n${await fetchPageText(env, urlMatch[0])}`;
    } catch { augmented = `${prompt}\n\n(ملحوظة: تعذر جلب الرابط، أجب بما تعرفه واذكر ذلك)`; }
  } else if (wantsSearch) {
    const q = prompt.replace(/(ابحث عن|ابحث|بحث عن|search for|search)/gi, '').trim() || prompt;
    try {
      const results = await webSearch(env, q);
      if (results.length) {
        augmented = `${prompt}\n\n--- نتائج بحث ويب ---\n` +
          results.map((r, i) => `${i + 1}. ${r.title}\n${r.snippet}\n${r.url}`).join('\n\n') +
          '\n\nلخص النتائج وأجب، واذكر المصادر بروابطها.';
      }
    } catch { /* fall through to plain chat */ }
  }

  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    ...history.slice(-10).map((h) => ({ role: h.role, content: h.content })),
    { role: 'user', content: augmented },
  ];
  const out = user.byok_enc && !imageBase64
    ? await callByok(env, user, messages)
    : await callModelRouted(env, kind, messages, imageBase64);
  return { ...out, cost };
}

// ---------- cron (5 fields, Africa/Khartoum) ----------
function parseCronField(field, min, max) {
  const values = new Set();
  for (const part of field.split(',')) {
    const [range, stepRaw] = part.split('/');
    const step = stepRaw ? Number(stepRaw) : 1;
    if (!Number.isInteger(step) || step < 1) return null;
    let lo = min; let hi = max;
    if (range !== '*') {
      const rm = range.match(/^(\d+)(?:-(\d+))?$/);
      if (!rm) return null;
      lo = Number(rm[1]); hi = rm[2] ? Number(rm[2]) : lo;
    }
    if (lo < min || hi > max || lo > hi) return null;
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  return values;
}
function parseCron(expr) {
  const f = String(expr || '').trim().split(/\s+/);
  if (f.length !== 5) return null;
  const minute = parseCronField(f[0], 0, 59);
  const hour = parseCronField(f[1], 0, 23);
  const dom = parseCronField(f[2], 1, 31);
  const month = parseCronField(f[3], 1, 12);
  const dowRaw = parseCronField(f[4], 0, 7);
  if (!minute || !hour || !dom || !month || !dowRaw) return null;
  const dow = new Set([...dowRaw].map((d) => d % 7));
  return { minute, hour, dom, month, dow, domRestricted: f[2] !== '*', dowRestricted: f[4] !== '*' };
}
function cronDue(parsed, date = new Date()) {
  const p = khartoumParts(date);
  if (!parsed.minute.has(p.minute) || !parsed.hour.has(p.hour) || !parsed.month.has(p.month)) return false;
  const domOk = parsed.dom.has(p.dom); const dowOk = parsed.dow.has(p.dow);
  if (parsed.domRestricted && parsed.dowRestricted) return domOk || dowOk;
  return domOk && dowOk;
}
function nextRunIso(expr, from = new Date()) {
  const parsed = parseCron(expr);
  if (!parsed) return null;
  const start = Math.floor(from.getTime() / 60000) * 60000 + 60000;
  for (let i = 0; i < 60 * 24 * 40; i++) {
    const cand = new Date(start + i * 60000);
    if (cronDue(parsed, cand)) return cand.toISOString();
  }
  return null;
}

// ---------- Arabic recurring-task phrases (minimal port of Node core) ----------
const WEEKDAYS = {
  'الأحد': 0, 'الاحد': 0, 'الاثنين': 1, 'الإثنين': 1, 'الثلاثاء': 2, 'الأربعاء': 3, 'الاربعاء': 3,
  'الخميس': 4, 'الجمعة': 5, 'السبت': 6, 'أحد': 0, 'احد': 0, 'اثنين': 1, 'ثلاثاء': 2,
  'أربعاء': 3, 'اربعاء': 3, 'خميس': 4, 'جمعة': 5, 'سبت': 6,
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
};
const WEEKDAY_AR = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
function parseTimeAr(text) {
  const m = text.match(/(\d{1,2})(?::(\d{2}))?\s*(صباحًا|صباحا|صباح|مساءً|مساء|ظهرًا|ظهرا|am|pm)?/i);
  if (!m) return null;
  let hour = Number(m[1]); const minute = Number(m[2] || 0);
  const suffix = (m[3] || '').toLowerCase();
  if (/مساء|pm/.test(suffix) && hour < 12) hour += 12;
  if (/صباح|am/.test(suffix) && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return null;
  return { hour, minute, raw: m[0] };
}
const hhmm = (t) => `${String(t.hour).padStart(2, '0')}:${String(t.minute).padStart(2, '0')}`;
// Returns {cron, prompt, description} or null.
function parsePhrase(text) {
  const t = String(text || '').trim();
  let cron = null; let description = ''; let rest = t;
  const strip = (re) => { rest = rest.replace(re, ' ').replace(/\s+/g, ' ').trim(); };
  const stripTime = (time) => { if (time && time.raw) strip(new RegExp(time.raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))); };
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
    const time = parseTimeAr(rest) || { hour: 8, minute: 0 }; stripTime(time);
    cron = `${time.minute} ${time.hour} * * ${dow}`;
    description = `كل ${WEEKDAY_AR[dow]} الساعة ${hhmm(time)}`;
  } else if (/كل\s+يوم|يومياً|يوميًا|يوميا|every\s+day|daily/i.test(t)) {
    strip(/كل\s+يوم|يومياً|يوميًا|يوميا|every\s+day|daily/i);
    const time = parseTimeAr(rest) || { hour: 8, minute: 0 }; stripTime(time);
    cron = `${time.minute} ${time.hour} * * *`;
    description = `كل يوم الساعة ${hhmm(time)}`;
  } else if (/كل\s+شهر|شهرياً|شهريًا|شهريا|monthly/i.test(t)) {
    strip(/كل\s+شهر|شهرياً|شهريًا|شهريا|monthly/i);
    const time = parseTimeAr(rest) || { hour: 8, minute: 0 }; stripTime(time);
    cron = `${time.minute} ${time.hour} 1 * *`;
    description = `أول كل شهر الساعة ${hhmm(time)}`;
  } else if (/كل\s+أسبوع|كل\s+اسبوع|أسبوعياً|اسبوعيا|weekly/i.test(t)) {
    strip(/كل\s+أسبوع|كل\s+اسبوع|أسبوعياً|اسبوعيا|weekly/i);
    const time = parseTimeAr(rest) || { hour: 8, minute: 0 }; stripTime(time);
    cron = `${time.minute} ${time.hour} * * 1`;
    description = `كل اثنين الساعة ${hhmm(time)}`;
  } else {
    return null;
  }
  const prompt = rest.trim();
  if (!prompt || !parseCron(cron)) return null;
  return { cron, prompt, description };
}

// ---------- files (cloud computer = D1 files, no shell for public users) ----------
function validPath(path) {
  const p = String(path || '').trim();
  if (!p || p.length > 200 || p.startsWith('/') || p.includes('..') || p.includes('\\') || /[\0-\x1f]/.test(p)) return null;
  return p;
}
async function saveFile(env, user, path, content) {
  const p = validPath(path);
  if (!p) return { error: 'مسار الملف غير صالح' };
  const size = enc.encode(String(content)).length;
  if (size > MAX_FILE_BYTES) return { error: 'الملف أكبر من الحد الأقصى (256KB)' };
  const existing = await env.DB.prepare('SELECT path FROM files WHERE user_id=? AND path=?').bind(user.id, p).first();
  if (!existing) {
    const cnt = await env.DB.prepare('SELECT COUNT(*) AS c FROM files WHERE user_id=?').bind(user.id).first();
    if (cnt.c >= MAX_FILES_PER_USER) return { error: `وصلت حد الملفات (${MAX_FILES_PER_USER} ملف)` };
  }
  await env.DB.prepare(
    `INSERT INTO files (user_id,path,content,size,updated_at) VALUES (?,?,?,?,?)
     ON CONFLICT(user_id,path) DO UPDATE SET content=excluded.content,size=excluded.size,updated_at=excluded.updated_at`)
    .bind(user.id, p, String(content), size, nowIso()).run();
  return { ok: true, path: p, size };
}

// ---------- task execution (shared by cron + run-now) ----------
async function executeTask(env, task) {
  const claim = await env.DB.prepare('UPDATE tasks SET running=1 WHERE id=? AND running=0').bind(task.id).run();
  if (!claim.meta || claim.meta.changes === 0) return { skipped: true };
  const started = nowIso();
  const runRow = await env.DB.prepare(
    'INSERT INTO task_runs (task_id,user_id,status,started_at) VALUES (?,?,?,?)')
    .bind(task.id, task.user_id, 'running', started).run();
  const runId = runRow.meta.last_row_id;
  try {
    const user = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(task.user_id).first();
    if (!user || user.suspended) throw new Error('الحساب موقوف');
    const kind = classify(task.prompt, false);
    const estimate = user.byok_enc ? 0 : (kind === 'code' ? CODE_COST : 1);
    const used = await usageToday(env, user.id);
    if (!isAdminRole(user) && estimate > 0 && used + estimate > (PLAN_LIMITS[user.plan] ?? PLAN_LIMITS.free)) {
      throw new Error('خلص حد خطتك اليومي، المهمة ما اشتغلت');
    }
    const out = await runAgent(env, user, task.prompt, { fromTask: true });
    if (out.cost > 0) await chargeUsage(env, user, out.cost);
    await env.DB.prepare('UPDATE task_runs SET status=?,result=?,finished_at=? WHERE id=?')
      .bind('ok', out.reply.slice(0, 20000), nowIso(), runId).run();
    return { ok: true, result: out.reply };
  } catch (e) {
    const msg = /[\u0600-\u06FF]/.test(String(e.message)) ? e.message : 'فشل تنفيذ المهمة، حاول لاحقًا';
    await env.DB.prepare('UPDATE task_runs SET status=?,error=?,finished_at=? WHERE id=?')
      .bind('error', msg, nowIso(), runId).run();
    return { ok: false, error: msg };
  } finally {
    // Once-reminders (reminder_create) disable themselves after firing so
    // their yearly cron date never refires next year.
    const once = String(task.description || '').startsWith('تذكير لمرة واحدة');
    await env.DB.prepare('UPDATE tasks SET running=0,last_run_at=?,next_run_at=?,enabled=? WHERE id=?')
      .bind(started, nextRunIso(task.cron), once ? 0 : task.enabled, task.id).run();
  }
}

// ---------- auth endpoints ----------
const DISPOSABLE_DOMAINS = new Set([
  'mailinator.com', 'tempmail.com', 'temp-mail.org', 'guerrillamail.com', '10minutemail.com',
  'yopmail.com', 'throwaway.email', 'sharklasers.com', 'getnada.com', 'dispostable.com',
  'fakeinbox.com', 'trashmail.com', 'maildrop.cc', 'mintemail.com', 'tempinbox.com',
]);

export function normalizePhone(raw) {
  let d = String(raw || '').replace(/[^\d+]/g, '');
  if (d.startsWith('00')) d = '+' + d.slice(2);
  if (!d.startsWith('+')) {
    if (d.startsWith('0')) d = '+249' + d.slice(1);
    else if (d.startsWith('249')) d = '+' + d;
    else if (d.length === 9) d = '+249' + d;
    else d = '+' + d;
  }
  return /^\+[1-9]\d{7,14}$/.test(d) ? d : null;
}
const TELEGRAM_BOT = 'TAKERHOSTSupportbot';
async function handlePhoneRegister(env, request) {
  if (!(await rateLimit(env, `phonereg:${clientIp(request)}`, 5, 3600))) return err('محاولات كتيرة، حاول بعد ساعة', 429);
  const { body, error } = await readBody(request);
  if (error) return error;
  if (body.website || body.company || body.nickname) return err('تعذر إنشاء الحساب');
  const phone = normalizePhone(body.phone);
  const name = String(body.name || '').trim().slice(0, 60);
  const password = String(body.password || '');
  if (!body.terms) return err('لازم توافق على شروط الاستخدام');
  if (!phone) return err('اكتب رقم تلفون صحيح بصيغة دولية، مثال +2499xxxxxxxx');
  if (!name) return err('اكتب اسمك');
  if (password.length < 8) return err('كلمة المرور لازم 8 حروف على الأقل');
  if (!(await rateLimit(env, `phonereg-num:${phone}`, 3, 3600))) return err('طلبات تحقق كتيرة لهذا الرقم، حاول بعد ساعة', 429);
  const exists = await env.DB.prepare('SELECT id FROM users WHERE phone=?').bind(phone).first();
  if (exists) return err('الرقم ده مسجل قبل كده، سجل دخول برقمك', 409);
  const code = String(Math.floor(100000 + crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
  const token = b64url(randBytes(24));
  const id = b64url(randBytes(12));
  const expires = new Date(Date.now() + 10 * 60000).toISOString();
  await env.DB.prepare('DELETE FROM phone_verifications WHERE phone=? AND consumed_at IS NULL').bind(phone).run();
  await env.DB.prepare(`INSERT INTO phone_verifications
    (id,phone,display_name,password_hash,code_hash,token_hash,attempts,expires_at,created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`)
    .bind(id, phone, name, await hashPassword(password), await sha256Hex(code), await sha256Hex(token), 0, expires, nowIso()).run();
  return json({ ok: true, pending: true, phone, code, expires_at: expires,
    telegram_url: `https://t.me/${TELEGRAM_BOT}?start=verify_${code}`,
    poll_token: token,
    instructions_ar: 'افتح رابط تيليغرام، اضغط Start، وبعدها شارك رقمك بزر مشاركة الرقم. لازم رقم تيليغرام يكون نفس رقم التسجيل.' }, 201);
}
async function handlePhoneStatus(env, request) {
  const { body, error } = await readBody(request);
  if (error) return error;
  const token = String(body.poll_token || '');
  if (!token) return err('رمز المتابعة ناقص');
  const row = await env.DB.prepare('SELECT * FROM phone_verifications WHERE token_hash=?')
    .bind(await sha256Hex(token)).first();
  if (!row) return err('طلب التحقق غير موجود', 404);
  if (!row.consumed_at) {
    if (row.expires_at <= nowIso()) return json({ ok: true, status: 'expired' });
    return json({ ok: true, status: 'pending' });
  }
  if (!row.user_id) return json({ ok: true, status: 'pending' });
  const user = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(row.user_id).first();
  if (!user) return err('الحساب غير موجود', 404);
  if (user.suspended) return err('الحساب موقوف، تواصل مع الدعم', 403);
  const cookie = await createSession(env, user.id);
  return json({ ok: true, status: 'verified', user: publicUser(user), usage: usageView(user, await usageToday(env, user.id)) }, 200, { 'set-cookie': cookie });
}
async function handleTelegramConfirm(env, request) {
  if (!(await rateLimit(env, `tgconfirm:${clientIp(request)}`, 30, 3600))) return err('محاولات كتيرة', 429);
  const { body, error } = await readBody(request);
  if (error) return error;
  const code = String(body.code || '').trim();
  const phone = normalizePhone(body.phone);
  if (!/^\d{6}$/.test(code) || !phone) return err('بيانات التحقق غير صحيحة');
  const row = await env.DB.prepare(
    'SELECT * FROM phone_verifications WHERE phone=? AND consumed_at IS NULL ORDER BY created_at DESC')
    .bind(phone).first();
  if (!row) return err('ما في طلب تحقق لهذا الرقم، سجل من الموقع أول', 404);
  if (row.expires_at <= nowIso()) return err('انتهت صلاحية الرمز، اطلب رمز جديد من الموقع', 410);
  if (row.attempts >= 5) return err('محاولات كتيرة، اطلب رمز جديد من الموقع', 429);
  if (!timingSafeEqual(await sha256Hex(code), row.code_hash)) {
    await env.DB.prepare('UPDATE phone_verifications SET attempts=attempts+1 WHERE id=?').bind(row.id).run();
    return err('الرمز غير صحيح', 401);
  }
  const exists = await env.DB.prepare('SELECT id FROM users WHERE phone=?').bind(phone).first();
  if (exists) return err('الرقم مسجل قبل كده', 409);
  let username = 'u' + phone.replace(/\D/g, '');
  const clash = await env.DB.prepare('SELECT id FROM users WHERE username=?').bind(username).first();
  if (clash) username += b64url(randBytes(3)).replace(/[^A-Za-z0-9]/g, '').slice(0, 4);
  const email = `phone${phone.replace(/\D/g, '')}@phone.taker-agent.local`;
  const ins = await env.DB.prepare(
    `INSERT INTO users (username,email,password_hash,role,plan,created_at,phone,phone_verified,display_name)
     VALUES (?,?,?,?,?,?,?,?,?)`)
    .bind(username, email, row.password_hash, 'user', 'free', nowIso(), phone, 1, row.display_name).run();
  await env.DB.prepare('UPDATE phone_verifications SET consumed_at=?,user_id=?,telegram_id=? WHERE id=?')
    .bind(nowIso(), ins.meta.last_row_id, String(body.telegram_id || ''), row.id).run();
  return json({ ok: true, verified: true });
}

// WhatsApp public-agent account lookup: the local bridge asks whether a
// sender number is registered by phone. Authenticated by a shared secret
// whose SHA-256 hash lives in internal_config (value never stored plain).
async function handleWaLookup(env, request) {
  if (!(await rateLimit(env, `walookup:${clientIp(request)}`, 600, 3600))) return err('محاولات كتيرة', 429);
  const provided = request.headers.get('x-agent-internal') || '';
  const row = await env.DB.prepare("SELECT value_enc FROM internal_config WHERE key='wa_lookup_secret_hash'").first();
  if (!row || !provided || !timingSafeEqual(await sha256Hex(provided), row.value_enc)) return err('غير مصرح', 401);
  const { body, error } = await readBody(request);
  if (error) return error;
  const phone = normalizePhone(body.phone);
  if (!phone) return json({ registered: false });
  const user = await env.DB.prepare(
    'SELECT id,username,plan,suspended FROM users WHERE phone=? AND phone_verified=1').bind(phone).first();
  if (!user || user.suspended) return json({ registered: false });
  return json({ registered: true, plan: user.plan || 'free', userId: user.username });
}

async function handleApiKeys(env, request, user, rest) {
  if (rest.length === 0 && request.method === 'GET') {
    const rows = await env.DB.prepare('SELECT id,name,masked,created_at,last_used_at FROM api_keys WHERE user_id=? ORDER BY created_at DESC').bind(user.id).all();
    return json({ keys: rows.results });
  }
  if (rest.length === 0 && request.method === 'POST') {
    const { body } = await readBody(request);
    const key = 'tak_' + b64url(randBytes(32));
    const id = randId();
    await env.DB.prepare('INSERT INTO api_keys (id,user_id,name,key_hash,masked,created_at) VALUES (?,?,?,?,?,?)')
      .bind(id, user.id, String(body.name || 'API key').slice(0, 60), await sha256Hex(key), maskKey(key), nowIso()).run();
    return json({ ok: true, id, api_key: key, masked: maskKey(key) }, 201);
  }
  if (rest.length === 1 && request.method === 'DELETE') {
    await env.DB.prepare('DELETE FROM api_keys WHERE id=? AND user_id=?').bind(rest[0], user.id).run();
    return json({ ok: true });
  }
  return err('غير موجود', 404);
}
async function handleV1Chat(env, request) {
  const auth = request.headers.get('authorization') || '';
  const key = auth.replace(/^Bearer\s+/i, '');
  if (!key) return err('مفتاح API مطلوب', 401);
  const row = await env.DB.prepare(
    'SELECT u.* FROM api_keys k JOIN users u ON u.id=k.user_id WHERE k.key_hash=?').bind(await sha256Hex(key)).first();
  if (!row || row.suspended) return err('مفتاح API غير صالح', 401);
  const { body, error } = await readBody(request);
  if (error) return error;
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  const prompt = msgs.filter((m) => m && m.role === 'user').map((m) => String(m.content || '')).join('\n').trim();
  if (!prompt) return err('messages مطلوبة');
  const out = await runAgent(env, row, prompt, { origin: new URL(request.url).origin });
  if (out.cost > 0 && !isAdminRole(row)) {
    const used = await usageToday(env, row.id);
    if (used + out.cost > (PLAN_LIMITS[row.plan] ?? PLAN_LIMITS.free)) return err('خلص حد خطتك اليومي', 429);
    await env.DB.prepare(`INSERT INTO usage (user_id,day,cost) VALUES (?,?,?)
      ON CONFLICT(user_id,day) DO UPDATE SET cost=cost+excluded.cost`).bind(row.id, khartoumDay(), out.cost).run();
  }
  await env.DB.prepare('UPDATE api_keys SET last_used_at=? WHERE key_hash=?').bind(nowIso(), await sha256Hex(key)).run();
  return json({ id: 'chatcmpl-' + randId(), object: 'chat.completion', model: out.model,
    choices: [{ index: 0, message: { role: 'assistant', content: out.reply }, finish_reason: 'stop' }] });
}
async function handleRegister(env, request) {
  if (!(await rateLimit(env, `reg:${clientIp(request)}`, 5, 3600))) return err('محاولات كثيرة، حاول بعد ساعة', 429);
  const { body, error } = await readBody(request);
  if (error) return error;
  // Honeypot: hidden field humans never fill.
  if (body.website || body.company || body.nickname) return err('تعذر إنشاء الحساب');
  const username = String(body.username || '').trim();
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (!body.terms) return err('لازم توافق على شروط الاستخدام');
  if (!/^[A-Za-z0-9_.-]{3,32}$/.test(username)) return err('اسم المستخدم: 3-32 حرف إنجليزي أو رقم أو _ . -');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return err('الإيميل غير صالح');
  if (DISPOSABLE_DOMAINS.has(email.split('@')[1])) return err('الإيميلات المؤقتة غير مسموحة');
  if (password.length < 8) return err('كلمة المرور لازم 8 حروف على الأقل');
  const exists = await env.DB.prepare('SELECT id FROM users WHERE username=? OR email=?').bind(username, email).first();
  if (exists) return err('اسم المستخدم أو الإيميل مستخدم قبل كده', 409);
  const ins = await env.DB.prepare(
    'INSERT INTO users (username,email,password_hash,role,plan,created_at) VALUES (?,?,?,?,?,?)')
    .bind(username, email, await hashPassword(password), 'user', 'free', nowIso()).run();
  const user = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(ins.meta.last_row_id).first();
  const cookie = await createSession(env, user.id);
  return json({ user: publicUser(user), usage: usageView(user, 0) }, 201, { 'set-cookie': cookie });
}
async function handleLogin(env, request) {
  const { body, error } = await readBody(request);
  if (error) return error;
  const idf = String(body.username || body.email || body.identifier || '').trim();
  if (!(await rateLimit(env, `login:${clientIp(request)}:${idf.toLowerCase()}`, 10, 900))) {
    return err('محاولات دخول كثيرة، حاول بعد 15 دقيقة', 429);
  }
  const phoneId = normalizePhone(idf);
  const user = await env.DB.prepare('SELECT * FROM users WHERE username=? OR email=? OR phone=?')
    .bind(idf, idf.toLowerCase(), phoneId || idf).first();
  if (!user || !(await verifyPassword(String(body.password || ''), user.password_hash))) {
    return err('بيانات الدخول غير صحيحة', 401);
  }
  if (user.suspended) return err('الحساب موقوف، تواصل مع الدعم', 403);
  const cookie = await createSession(env, user.id);
  return json({ user: publicUser(user), usage: usageView(user, await usageToday(env, user.id)) }, 200, { 'set-cookie': cookie });
}
async function handleLogout(env, request) {
  const token = cookieToken(request);
  if (token) await env.DB.prepare('DELETE FROM sessions WHERE token_hash=?').bind(await sha256Hex(token)).run();
  return json({ ok: true }, 200, { 'set-cookie': 'session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0' });
}
async function requireUser(env, request) {
  const user = await getUser(env, request);
  if (!user) return { error: err('لازم تسجل دخول أول', 401) };
  if (user.suspended) return { error: err('الحساب موقوف، تواصل مع الدعم', 403) };
  return { user };
}

// ---------- chat ----------
async function handleChat(env, request, user) {
  if (!(await rateLimit(env, `chat:${user.id}`, 30, 60))) return err('رسائل كتيرة بسرعة، استنى دقيقة', 429);
  const { body, error } = await readBody(request);
  if (error) return error;
  const prompt = String(body.prompt || body.message || '').trim();
  if (!prompt) return err('اكتب رسالتك أول');
  if (prompt.length > 8000) return err('الرسالة طويلة جدًا');
  const imageBase64 = typeof body.image_base64 === 'string' ? body.image_base64 : null;
  if (imageBase64 && imageBase64.length > 400000) return err('الصورة كبيرة جدًا', 413);

  // Pre-check estimated cost; charge actual cost after success.
  const kind = classify(prompt, !!imageBase64);
  const estimate = user.byok_enc ? 0 : (kind === 'code' ? CODE_COST : 1);
  const usedBefore = await usageToday(env, user.id);
  if (!isAdminRole(user) && estimate > 0 && usedBefore + estimate > (PLAN_LIMITS[user.plan] ?? PLAN_LIMITS.free)) {
    return json({ error: 'خلص حد خطتك اليومي، جدد بكرة أو رقّي خطتك أو استخدم مفتاحك الخاص', usage: usageView(user, usedBefore) }, 429);
  }
  const hist = await env.DB.prepare(
    'SELECT role,content FROM conversations WHERE user_id=? ORDER BY id DESC LIMIT 10').bind(user.id).all();
  let out;
  try {
    out = await runAgent(env, user, prompt, { imageBase64, history: hist.results.reverse(), origin: new URL(request.url).origin });
  } catch {
    return err(user.byok_enc ? 'تعذر الاتصال بمفتاحك الخاص، شيك على المفتاح والرابط' : 'تعذر توليد الرد الآن، حاول مرة أخرى', 502);
  }
  let used = usedBefore;
  if (out.cost > 0 && !isAdminRole(user)) {
    await env.DB.prepare(
      `INSERT INTO usage (user_id,day,cost) VALUES (?,?,?)
       ON CONFLICT(user_id,day) DO UPDATE SET cost=cost+excluded.cost`)
      .bind(user.id, khartoumDay(), out.cost).run();
    used += out.cost;
  }
  await env.DB.batch([
    env.DB.prepare('INSERT INTO conversations (user_id,role,content,model,created_at) VALUES (?,?,?,?,?)')
      .bind(user.id, 'user', prompt, null, nowIso()),
    env.DB.prepare('INSERT INTO conversations (user_id,role,content,model,created_at) VALUES (?,?,?,?,?)')
      .bind(user.id, 'assistant', out.reply.slice(0, 20000), out.model, nowIso()),
  ]);
  return json({ reply: out.reply, model: out.model, usage: { ...usageView(user, used, out.cost), byok: !!user.byok_enc } });
}

// ---------- tasks ----------
const taskView = (t) => ({
  id: t.id, title: t.title, prompt: t.prompt, cron: t.cron, phrase: t.phrase,
  description: t.description, enabled: !!t.enabled, running: !!t.running,
  last_run_at: t.last_run_at, next_run_at: t.next_run_at, created_at: t.created_at,
});
async function ownTask(env, user, id) {
  return env.DB.prepare('SELECT * FROM tasks WHERE id=? AND user_id=?').bind(id, user.id).first();
}
async function handleTasks(env, request, user, url, parts) {
  const method = request.method;
  if (parts.length === 0) {
    if (method === 'GET') {
      const rows = await env.DB.prepare('SELECT * FROM tasks WHERE user_id=? ORDER BY id DESC').bind(user.id).all();
      return json({ tasks: rows.results.map(taskView) });
    }
    if (method === 'POST') {
      const { body, error } = await readBody(request);
      if (error) return error;
      let cron; let prompt = String(body.prompt || '').trim();
      let description = String(body.description || '');
      const phrase = String(body.phrase || '').trim();
      if (body.cron) {
        cron = String(body.cron).trim();
        if (!parseCron(cron)) return err('صيغة الجدولة (cron) غير صالحة');
      } else {
        const parsed = parsePhrase(phrase || prompt);
        if (!parsed) return err('ما فهمت التوقيت. مثال: كل يوم 8 صباحًا لخص أخبار التقنية');
        cron = parsed.cron; description = description || parsed.description;
        if (!prompt || prompt === phrase) prompt = parsed.prompt;
      }
      if (!prompt) return err('اكتب نص المهمة');
      const cnt = await env.DB.prepare('SELECT COUNT(*) AS c FROM tasks WHERE user_id=?').bind(user.id).first();
      if (cnt.c >= MAX_TASKS_PER_USER) return err(`وصلت حد المهام (${MAX_TASKS_PER_USER})`);
      const ins = await env.DB.prepare(
        `INSERT INTO tasks (user_id,title,prompt,cron,phrase,description,enabled,next_run_at,created_at)
         VALUES (?,?,?,?,?,?,1,?,?)`)
        .bind(user.id, String(body.title || description || prompt).slice(0, 120), prompt, cron,
          phrase || null, description || null, nextRunIso(cron), nowIso()).run();
      const task = await ownTask(env, user, ins.meta.last_row_id);
      return json({ task: taskView(task) }, 201);
    }
  }
  const id = Number(parts[0]);
  if (!Number.isInteger(id)) return err('المهمة غير موجودة', 404);
  const task = await ownTask(env, user, id);
  if (!task) return err('المهمة غير موجودة', 404);
  const action = parts[1];
  if (!action && method === 'DELETE') {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM task_runs WHERE task_id=?').bind(id),
      env.DB.prepare('DELETE FROM tasks WHERE id=?').bind(id),
    ]);
    return json({ ok: true });
  }
  if (action === 'pause' && method === 'POST') {
    await env.DB.prepare('UPDATE tasks SET enabled=0 WHERE id=?').bind(id).run();
    return json({ task: taskView(await ownTask(env, user, id)) });
  }
  if (action === 'resume' && method === 'POST') {
    await env.DB.prepare('UPDATE tasks SET enabled=1,next_run_at=? WHERE id=?').bind(nextRunIso(task.cron), id).run();
    return json({ task: taskView(await ownTask(env, user, id)) });
  }
  if (action === 'run' && method === 'POST') {
    if (task.running) return err('المهمة شغالة الآن', 409);
    const result = await executeTask(env, task);
    if (result.skipped) return err('المهمة شغالة الآن', 409);
    return json({ ok: result.ok, result: result.result || null, error: result.error || null, task: taskView(await ownTask(env, user, id)) });
  }
  if (action === 'runs' && method === 'GET') {
    const rows = await env.DB.prepare('SELECT * FROM task_runs WHERE task_id=? ORDER BY id DESC LIMIT 50').bind(id).all();
    return json({ runs: rows.results });
  }
  return err('غير موجود', 404);
}

// ---------- Arabic task commands inside chat ----------
function fmtKhartoum(iso) {
  if (!iso) return 'غير محدد';
  const d = new Date(Date.parse(iso) + KHARTOUM_OFFSET_MS);
  return `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)} بتوقيت الخرطوم`;
}
async function findTaskByRef(env, user, ref) {
  const rows = await env.DB.prepare('SELECT * FROM tasks WHERE user_id=? ORDER BY id').bind(user.id).all();
  const n = Number(ref);
  if (Number.isInteger(n)) return rows.results.find((t) => t.id === n) || null;
  return rows.results.find((t) => (t.title || '').includes(ref) || t.prompt.includes(ref)) || null;
}
// Returns Arabic reply string, or null if the prompt is not a task command.
async function handleTaskCommand(env, user, prompt) {
  if (/^(وريني مهامي|مهامي|قائمة مهامي|my tasks)\s*$/.test(prompt)) {
    const rows = await env.DB.prepare('SELECT * FROM tasks WHERE user_id=? ORDER BY id').bind(user.id).all();
    if (!rows.results.length) return 'ما عندك مهام متكررة لسه. مثال: «كل يوم 8 صباحًا لخص لي أخبار التقنية»';
    return 'مهامك:\n' + rows.results.map((t) =>
      `${t.id}. ${t.description || t.cron} — ${t.prompt} (${t.enabled ? 'شغالة' : 'موقوفة'}، الجاي: ${fmtKhartoum(t.next_run_at)})`).join('\n');
  }
  let m;
  if ((m = prompt.match(/^(?:أوقف|اوقف|وقف) مهمة\s+(.+)$/))) {
    const t = await findTaskByRef(env, user, m[1].trim());
    if (!t) return 'ما لقيت المهمة دي.';
    await env.DB.prepare('UPDATE tasks SET enabled=0 WHERE id=?').bind(t.id).run();
    return `اتوقفت المهمة ${t.id}: ${t.prompt}`;
  }
  if ((m = prompt.match(/^(?:شغّل|شغل|فعّل|فعل) مهمة\s+(.+)$/))) {
    const t = await findTaskByRef(env, user, m[1].trim());
    if (!t) return 'ما لقيت المهمة دي.';
    await env.DB.prepare('UPDATE tasks SET enabled=1,next_run_at=? WHERE id=?').bind(nextRunIso(t.cron), t.id).run();
    return `اتفعّلت المهمة ${t.id}، التشغيل الجاي: ${fmtKhartoum(nextRunIso(t.cron))}`;
  }
  if ((m = prompt.match(/^احذف مهمة\s+(.+)$/))) {
    const t = await findTaskByRef(env, user, m[1].trim());
    if (!t) return 'ما لقيت المهمة دي.';
    await env.DB.batch([
      env.DB.prepare('DELETE FROM task_runs WHERE task_id=?').bind(t.id),
      env.DB.prepare('DELETE FROM tasks WHERE id=?').bind(t.id),
    ]);
    return `اتحذفت المهمة ${t.id}: ${t.prompt}`;
  }
  if ((m = prompt.match(/^(?:نفذ|نفّذ|شغل الآن|شغّل الآن) مهمة\s+(.+)$/))) {
    const t = await findTaskByRef(env, user, m[1].trim());
    if (!t) return 'ما لقيت المهمة دي.';
    if (t.running) return 'المهمة شغالة الآن.';
    const r = await executeTask(env, t);
    return r.ok ? `نتيجة المهمة ${t.id}:\n${r.result}` : `المهمة فشلت: ${r.error || 'خطأ غير معروف'}`;
  }
  // New recurring task phrase, e.g. «كل يوم 8 صباحًا لخص لي أخبار التقنية».
  if (/^(كل\s|يومياً|يوميًا|يوميا|شهرياً|شهريًا|أسبوعياً|اسبوعيا|every\s|daily|weekly|monthly)/i.test(prompt)) {
    const parsed = parsePhrase(prompt);
    if (parsed) {
      const cnt = await env.DB.prepare('SELECT COUNT(*) AS c FROM tasks WHERE user_id=?').bind(user.id).first();
      if (cnt.c >= MAX_TASKS_PER_USER) return `وصلت حد المهام (${MAX_TASKS_PER_USER}).`;
      const ins = await env.DB.prepare(
        `INSERT INTO tasks (user_id,title,prompt,cron,phrase,description,enabled,next_run_at,created_at)
         VALUES (?,?,?,?,?,?,1,?,?)`)
        .bind(user.id, parsed.description, parsed.prompt, parsed.cron, prompt,
          parsed.description, nextRunIso(parsed.cron), nowIso()).run();
      return `تمام، عملت ليك مهمة متكررة رقم ${ins.meta.last_row_id}: ${parsed.description} — «${parsed.prompt}».\nالتشغيل الجاي: ${fmtKhartoum(nextRunIso(parsed.cron))}. تقدر تقول «وريني مهامي» أو «أوقف مهمة ${ins.meta.last_row_id}» في أي وقت.`;
    }
  }
  return null;
}

// ---------- files endpoints ----------
async function handleFiles(env, request, user, url, sub) {
  const method = request.method;
  if (!sub && method === 'GET') {
    const prefix = url.searchParams.get('path') || '';
    const rows = prefix
      ? await env.DB.prepare('SELECT path,size,updated_at FROM files WHERE user_id=? AND path LIKE ? ORDER BY path')
          .bind(user.id, `${prefix.replace(/[%_]/g, '')}%`).all()
      : await env.DB.prepare('SELECT path,size,updated_at FROM files WHERE user_id=? ORDER BY path').bind(user.id).all();
    return json({ files: rows.results });
  }
  if (sub === 'content') {
    if (method === 'GET') {
      const path = validPath(url.searchParams.get('path'));
      if (!path) return err('مسار الملف غير صالح');
      const row = await env.DB.prepare('SELECT path,content,size,updated_at FROM files WHERE user_id=? AND path=?')
        .bind(user.id, path).first();
      if (!row) return err('الملف غير موجود', 404);
      return json(row);
    }
    if (method === 'PUT') {
      const { body, error } = await readBody(request);
      if (error) return error;
      const saved = await saveFile(env, user, body.path, body.content ?? '');
      if (saved.error) return err(saved.error);
      return json({ ok: true, path: saved.path, size: saved.size });
    }
    if (method === 'DELETE') {
      let path = url.searchParams.get('path');
      if (!path) { const { body } = await readBody(request); path = body?.path; }
      path = validPath(path);
      if (!path) return err('مسار الملف غير صالح');
      const del = await env.DB.prepare('DELETE FROM files WHERE user_id=? AND path=?').bind(user.id, path).run();
      if (!del.meta?.changes) return err('الملف غير موجود', 404);
      return json({ ok: true });
    }
  }
  return err('غير موجود', 404);
}

// ---------- BYOK endpoints ----------
async function handleByok(env, request, user, sub) {
  const method = request.method;
  if (!sub && method === 'PUT') {
    const { body, error } = await readBody(request);
    if (error) return error;
    const key = String(body.api_key || body.apiKey || body.key || '').trim();
    const baseUrl = String(body.base_url || body.baseUrl || '').trim().replace(/\/+$/, '');
    const model = String(body.model || '').trim();
    if (!key) return err('اكتب مفتاحك الخاص');
    if (!validatePublicUrl(baseUrl, { httpsOnly: true })) return err('رابط الخدمة لازم يكون https عام وصحيح');
    if (!model) return err('اكتب اسم النموذج');
    let encBlob;
    try { encBlob = await byokEncrypt(env, { key, base_url: baseUrl }); }
    catch { return err('إعدادات التشفير غير مكتملة عند الإدارة', 500); }
    const masked = key.length > 7 ? `${key.slice(0, 3)}…${key.slice(-4)}` : '•••';
    await env.DB.prepare('UPDATE users SET byok_enc=?,byok_masked=?,byok_model=?,byok_base_url=? WHERE id=?')
      .bind(encBlob, masked, model, baseUrl, user.id).run();
    return json({ ok: true, byok: { configured: true, masked, model, base_url: baseUrl } });
  }
  if (!sub && method === 'DELETE') {
    await env.DB.prepare('UPDATE users SET byok_enc=NULL,byok_masked=NULL,byok_model=NULL,byok_base_url=NULL WHERE id=?')
      .bind(user.id).run();
    return json({ ok: true, byok: { configured: false } });
  }
  if (sub === 'test' && method === 'POST') {
    if (!user.byok_enc) return err('ما عندك مفتاح خاص محفوظ');
    let secret;
    try { secret = await byokDecrypt(env, user.byok_enc); }
    catch { return err('تعذر فك تشفير المفتاح المحفوظ', 500); }
    const base = String(secret.base_url || user.byok_base_url || '').replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
    if (!validatePublicUrl(base, { httpsOnly: true })) return err('رابط الخدمة غير صالح');
    try {
      const res = await fetch(`${base}/models`, {
        headers: { authorization: `Bearer ${secret.key}` }, redirect: 'manual',
      });
      if (res.ok) return json({ ok: true, message: 'المفتاح شغال' });
      if (res.status === 401 || res.status === 403) return err('المفتاح مرفوض من الخدمة', 400);
      return err(`الخدمة ردت بحالة ${res.status}، شيك على الرابط`, 400);
    } catch { return err('تعذر الاتصال بالخدمة، شيك على الرابط', 502); }
  }
  return err('غير موجود', 404);
}

// ---------- account ----------
async function handlePassword(env, request, user) {
  const { body, error } = await readBody(request);
  if (error) return error;
  const current = String(body.current_password || body.currentPassword || '');
  const next = String(body.new_password || body.newPassword || '');
  if (!(await verifyPassword(current, user.password_hash))) return err('كلمة المرور الحالية غير صحيحة', 401);
  if (next.length < 8) return err('كلمة المرور الجديدة لازم 8 حروف على الأقل');
  await env.DB.prepare('UPDATE users SET password_hash=? WHERE id=?').bind(await hashPassword(next), user.id).run();
  const token = cookieToken(request);
  if (token) {
    await env.DB.prepare('DELETE FROM sessions WHERE user_id=? AND token_hash<>?')
      .bind(user.id, await sha256Hex(token)).run();
  }
  return json({ ok: true });
}

// ---------- providers registry / activation (admin) ----------
// Built-in tools that are live in this Worker without any key, alongside the
// registry entries. Labels are honest: "configured" = key present but not
// yet probe-verified; never claim a documented-only service is connected.
const BUILTIN_PROVIDERS = [
  { id: 'duckduckgo-search', name: 'DuckDuckGo Lite Search (built-in)', category: 'agent-tool', status: 'live-no-key', signup: 'https://duckduckgo.com/', free: 'Free, no key (fallback when Tavily/Brave keys absent)', envKey: null, baseUrl: 'https://lite.duckduckgo.com', models: [] },
  { id: 'direct-fetch', name: 'Direct URL Fetch (built-in)', category: 'agent-tool', status: 'live-no-key', signup: '', free: 'Free, no key (Firecrawl used instead when its key is set)', envKey: null, baseUrl: '', models: [] },
];
const allProviders = () => [...PROVIDERS, ...BUILTIN_PROVIDERS,
  ...EXTRA_TOOLS.map((t) => ({
    id: t.id, name: `${t.name_en} (${t.name_ar})`, category: t.category,
    status: t.status, signup: t.signup, free: t.free, envKey: t.envKey,
    baseUrl: null, models: [], kind: 'extra-tool', name_ar: t.name_ar,
    description_ar: t.description_ar,
  }))];
function activationOf(env, p, health) {
  if (p.status === 'documented-only' || p.status === 'external') return 'external';
  if (p.status === 'live-no-key') return 'live';
  if (['cloudflare-workers-ai', 'taker-router-ai', 'pollinations', 'duckduckgo-search', 'direct-fetch'].includes(p.id)) return 'live';
  if (p.envKey && env[p.envKey]) return health?.status === 'ok' ? 'live' : 'configured';
  return 'needs_key';
}
const ACTIVATION_AR = {
  live: 'شغال فعليًا',
  configured: 'المفتاح موجود، لسه ما اتحقق بالفحص',
  needs_key: 'محتاج مفتاح',
  external: 'خارجي/موثّق فقط، غير موصول',
};
function providerView(env, p, health) {
  const activation = activationOf(env, p, health);
  return {
    id: p.id, name: p.name, category: p.category, status: p.status,
    signup: p.signup || null, free: p.free || null, env_key: p.envKey || null,
    key_present: !!(p.envKey && env[p.envKey]),
    base_url: providerBaseUrl(env, p) || null,
    models: p.models || [],
    activation, activation_ar: ACTIVATION_AR[activation],
    kind: p.kind || 'provider', name_ar: p.name_ar || null,
    description_ar: p.description_ar || null,
    health: health ? { status: health.status, detail: health.detail, latency_ms: health.latency_ms, checked_at: health.checked_at } : null,
  };
}
async function handleAdminProviders(env) {
  const rows = await env.DB.prepare('SELECT * FROM provider_health').all();
  const health = Object.fromEntries(rows.results.map((r) => [r.provider_id, r]));
  const providers = allProviders().map((p) => providerView(env, p, health[p.id]));
  const summary = { total: providers.length, live: 0, configured: 0, needs_key: 0, external: 0 };
  for (const p of providers) summary[p.activation]++;
  const extra = providers.filter((p) => p.kind === 'extra-tool');
  const extraSummary = { total: extra.length, live: 0, configured: 0, needs_key: 0, external: 0 };
  for (const p of extra) extraSummary[p.activation]++;
  return json({ providers, summary, extra_tools: extra, extra_tools_summary: extraSummary });
}
// Real minimal probe per provider; result stored in provider_health.
async function probeProvider(env, p) {
  const t0 = Date.now();
  const done = async (status, detail) => {
    await recordHealth(env, p.id, status, detail, Date.now() - t0);
    const health = await env.DB.prepare('SELECT * FROM provider_health WHERE provider_id=?').bind(p.id).first();
    return json({ ok: status === 'ok', provider: providerView(env, p, health) });
  };
  if (p.status === 'documented-only' || p.status === 'external') return done('external', 'documented-only/external, no runtime integration');
  if (p.kind === 'extra-tool') {
    if (p.status === 'live-no-key') return done('ok', 'extra tool live without key (POST /api/tools)');
    if (!p.envKey || !env[p.envKey]) return done('needs_key', `env ${p.envKey || '?'} absent`);
    return done('configured_unprobed', 'key present; tool runs via POST /api/tools, no probe call made');
  }
  try {
    if (p.id === 'pollinations') {
      const res = await fetch('https://image.pollinations.ai/prompt/test?width=64&height=64&nologo=true');
      const type = res.headers.get('content-type') || '';
      return done(res.ok && type.startsWith('image/') ? 'ok' : 'error', `HTTP ${res.status} ${type}`);
    }
    if (p.id === 'duckduckgo-search') {
      const r = await webSearchDDG('TAKER');
      return done(r.length ? 'ok' : 'error', `${r.length} results`);
    }
    if (p.id === 'direct-fetch') {
      const page = await safeFetch('https://example.com/');
      return done(page.status === 200 ? 'ok' : 'error', `HTTP ${page.status}`);
    }
    if (['cloudflare-workers-ai', 'taker-router-ai'].includes(p.id)) {
      const out = await env.AI.run(MODELS.general, { messages: [{ role: 'user', content: 'ping' }], max_tokens: 16 });
      const content = out?.choices?.[0]?.message?.content || out?.response || '';
      return done(content ? 'ok' : 'error', 'AI binding reply received');
    }
    if (!p.envKey || !env[p.envKey]) return done('needs_key', `env ${p.envKey || '?'} absent`);
    const base = providerBaseUrl(env, p);
    if (p.id === 'tavily') {
      const res = await fetch('https://api.tavily.com/search', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ api_key: env.TAVILY_API_KEY, query: 'test', max_results: 1 }),
      });
      return done(res.ok ? 'ok' : 'error', `HTTP ${res.status}`);
    }
    if (p.id === 'brave-search') {
      const res = await fetch('https://api.search.brave.com/res/v1/web/search?q=test&count=1',
        { headers: { 'x-subscription-token': env.BRAVE_SEARCH_API_KEY, accept: 'application/json' } });
      return done(res.ok ? 'ok' : 'error', `HTTP ${res.status}`);
    }
    if (p.id === 'firecrawl') {
      const res = await fetch('https://api.firecrawl.dev/v1/scrape', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${env.FIRECRAWL_API_KEY}` },
        body: JSON.stringify({ url: 'https://example.com/', formats: ['markdown'] }),
      });
      return done(res.ok ? 'ok' : 'error', `HTTP ${res.status}`);
    }
    if (p.id === 'composio') {
      const res = await fetch('https://backend.composio.dev/api/v3/toolkits?limit=1',
        { headers: { 'x-api-key': env.COMPOSIO_API_KEY } });
      return done(res.ok ? 'ok' : 'error', `HTTP ${res.status}`);
    }
    if (['model', 'gateway'].includes(p.category)) {
      if (!base) return done('needs_base_url', `set ${p.id.replace(/-/g, '_').toUpperCase()}_BASE_URL`);
      const out = await callOpenAICompat(env, p, 'general', [{ role: 'user', content: 'ping' }], 1);
      return done('ok', `chat ok via ${out.model}`);
    }
    // Agent-tool / observability with a key but no known probe endpoint:
    // honest reachability check only if a base URL is configured.
    if (base && validatePublicUrl(base, { httpsOnly: true })) {
      const res = await fetch(base, { headers: { authorization: `Bearer ${env[p.envKey]}` }, redirect: 'manual' });
      return done(res.status < 500 ? 'ok' : 'error', `reachability HTTP ${res.status} (no functional probe wired)`);
    }
    return done('configured_unprobed', 'key present; no probe endpoint wired in web build');
  } catch (e) {
    return done('error', String(e.message || e).slice(0, 200));
  }
}

// ---------- admin ----------
async function isAdminRequest(env, request) {
  const token = request.headers.get('x-admin-token');
  if (token && env.ADMIN_TOKEN && timingSafeEqual(token, env.ADMIN_TOKEN)) return true;
  const user = await getUser(env, request);
  return isAdminRole(user);
}
async function handleAdmin(env, request, parts) {
  if (!(await isAdminRequest(env, request))) return err('غير مصرح', 403);
  const method = request.method;
  if (parts[0] === 'providers' && parts.length === 1 && method === 'GET') return handleAdminProviders(env);
  if (parts[0] === 'providers' && parts[2] === 'test' && method === 'POST') {
    const p = allProviders().find((x) => x.id === parts[1]);
    if (!p) return err('المزود غير موجود', 404);
    return probeProvider(env, p);
  }
  if (parts[0] === 'users' && parts.length === 1 && method === 'GET') {
    const rows = await env.DB.prepare(
      `SELECT u.id,u.username,u.email,u.role,u.plan,u.suspended,u.byok_masked,u.created_at,
              COALESCE(us.cost,0) AS usage_today
       FROM users u LEFT JOIN usage us ON us.user_id=u.id AND us.day=?
       ORDER BY u.id DESC LIMIT 200`).bind(khartoumDay()).all();
    return json({ users: rows.results.map((u) => ({ ...u, suspended: !!u.suspended, byok_configured: !!u.byok_masked })) });
  }
  if (parts[0] === 'users' && parts[2] === 'suspend' && method === 'POST') {
    const { body } = await readBody(request);
    const target = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(Number(parts[1])).first();
    if (!target) return err('المستخدم غير موجود', 404);
    const suspended = typeof body?.suspended === 'boolean' ? body.suspended : !target.suspended;
    await env.DB.prepare('UPDATE users SET suspended=? WHERE id=?').bind(suspended ? 1 : 0, target.id).run();
    if (suspended) await env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(target.id).run();
    return json({ ok: true, user: { id: target.id, suspended } });
  }
  if (parts[0] === 'users' && parts[2] === 'plan' && method === 'POST') {
    const { body, error } = await readBody(request);
    if (error) return error;
    const target = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(Number(parts[1])).first();
    if (!target) return err('المستخدم غير موجود', 404);
    if (body.plan !== undefined) {
      if (!PLAN_LIMITS[body.plan]) return err('الخطة غير صالحة');
      await env.DB.prepare('UPDATE users SET plan=? WHERE id=?').bind(body.plan, target.id).run();
    }
    if (body.role !== undefined) { // extra: promote admin/owner without raw SQL
      if (!['user', 'admin', 'owner'].includes(body.role)) return err('الدور غير صالح');
      await env.DB.prepare('UPDATE users SET role=? WHERE id=?').bind(body.role, target.id).run();
    }
    const fresh = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(target.id).first();
    return json({ ok: true, user: publicUser(fresh) });
  }
  return err('غير موجود', 404);
}

// ---------- extra agent tools (port of src/extra-tools.js for Workers) ----------
// No-key tools call free public APIs (Open-Meteo, Aladhan, Frankfurter,
// MyMemory, DuckDuckGo Lite, Nominatim, Pollinations) or D1 (memory/calendar).
// Key-gated tools read keys from env ONLY and fail with an honest Arabic
// KEY_GATED error naming the missing env var — never a fake result.
const TOOL_UA = 'TAKER-Agent/2.0 (+https://takerhost.eu.cc)';
const KEY_GATED = { // fallback if registry not embedded (unbuilt source)
  ocr_image: ['OCR_API_KEY', 'https://ocr.space/ocrapi/freekey', 'قراءة نص من صورة OCR'],
  speech_to_text: ['GROQ_API_KEY', 'https://console.groq.com/keys', 'تحويل الصوت لنص'],
  video_transcription: ['GROQ_API_KEY', 'https://console.groq.com/keys', 'تفريغ فيديو'],
  email_search: ['GMAIL_ACCESS_TOKEN', 'https://console.cloud.google.com/apis/credentials', 'بحث البريد'],
  email_draft: ['GMAIL_ACCESS_TOKEN', 'https://console.cloud.google.com/apis/credentials', 'مسودة بريد'],
  email_send: ['GMAIL_ACCESS_TOKEN', 'https://console.cloud.google.com/apis/credentials', 'إرسال بريد'],
  telegram_notify: ['TELEGRAM_BOT_TOKEN', 'https://t.me/BotFather', 'تنبيه تيليغرام'],
  github_repos: ['GITHUB_TOKEN', 'https://github.com/settings/tokens', 'مستودعات GitHub'],
  github_file: ['GITHUB_TOKEN', 'https://github.com/settings/tokens', 'قراءة ملف GitHub'],
  github_issues: ['GITHUB_TOKEN', 'https://github.com/settings/tokens', 'قضايا GitHub'],
  github_create_issue: ['GITHUB_TOKEN', 'https://github.com/settings/tokens', 'فتح قضية GitHub'],
};
const TOOL_ALIASES = { image_generate: 'image_edit_hook', image: 'image_edit_hook', ocr: 'ocr_image', stt: 'speech_to_text' };
const WEATHER_AR = {
  0: 'صافي', 1: 'صافي غالباً', 2: 'غائم جزئياً', 3: 'غائم', 45: 'ضباب', 48: 'ضباب متجمد',
  51: 'رذاذ خفيف', 53: 'رذاذ', 55: 'رذاذ كثيف', 61: 'مطر خفيف', 63: 'مطر', 65: 'مطر غزير',
  71: 'ثلج خفيف', 73: 'ثلج', 75: 'ثلج كثيف', 80: 'زخات خفيفة', 81: 'زخات', 82: 'زخات عنيفة',
  95: 'عاصفة رعدية', 96: 'عاصفة مع برد', 99: 'عاصفة مع برد كثيف',
};
function toolRegistryEntry(id) { return EXTRA_TOOLS.find((t) => t.id === id) || null; }
function keyGatedError(tool) {
  const reg = toolRegistryEntry(tool);
  const [envKey, signup, nameAr] = KEY_GATED[tool] ||
    [reg?.envKey, reg?.signup, reg?.name_ar || tool];
  const e = new Error(`${nameAr} محتاج مفتاح ${envKey} في إعدادات البيئة (env) عشان يشتغل. التسجيل المجاني: ${signup || '—'}`);
  e.code = 'KEY_GATED'; e.envKey = envKey; e.signup = signup || null; e.status = 400;
  return e;
}
function requireEnvKey(env, tool) {
  const reg = toolRegistryEntry(tool);
  const envKey = (KEY_GATED[tool] || [])[0] || reg?.envKey;
  if (!envKey || !env[envKey]) throw keyGatedError(tool);
  return env[envKey];
}
async function toolFetchJson(url, opts = {}, what = 'الطلب') {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || 20000);
  try {
    const res = await fetch(url, {
      ...opts, signal: ctrl.signal, redirect: opts.redirect || 'follow',
      headers: { 'user-agent': TOOL_UA, accept: 'application/json', ...(opts.headers || {}) },
    });
    if (!res.ok) throw new Error(`${what} فشل: HTTP ${res.status}`);
    return await res.json();
  } catch (e) {
    if (/[\u0600-\u06FF]/.test(String(e.message))) throw e;
    throw new Error(`${what} فشل: ${e.name === 'AbortError' ? 'انتهت المهلة' : 'تعذر الاتصال بالخدمة'}`);
  } finally { clearTimeout(timer); }
}
const randId = () => [...randBytes(8)].map((b) => b.toString(16).padStart(2, '0')).join('');

const SD_CITIES={'الخرطوم':'Khartoum','أم درمان':'Omdurman','ام درمان':'Omdurman','بحري':'Khartoum Bahri','بورتسودان':'Port Sudan','مدني':'Wad Madani','ود مدني':'Wad Madani','الأبيض':'El Obeid','كسلا':'Kassala','عطبرة':'Atbara','نيالا':'Nyala','الفاشر':'El Fasher','القضارف':'Gedaref','كوستي':'Kosti','دنقلا':'Dongola','شندي':'Shendi','حلفا':'Wadi Halfa','الدمازين':'Ed Damazin','سنار':'Sennar','الجنينة':'Geneina','زالنجي':'Zalingei'};
async function toolWeather(args) {
  let { latitude, longitude } = args; const city = args.city || 'Khartoum';
  let place = args.city || 'الخرطوم';
  if (latitude == null || longitude == null) {
    const geo = await toolFetchJson(
      `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(SD_CITIES[city] || city)}&count=10&language=ar&format=json`,
      {}, 'بحث المدينة');
    const hit = (geo.results || []).find((r) => r.country_code === 'SD') || (geo.results || []).sort((a,b)=>(b.population||0)-(a.population||0))[0];
    if (!hit) throw new Error(`ما لقينا مدينة باسم: ${city}`);
    latitude = hit.latitude; longitude = hit.longitude;
    place = [hit.name, hit.country].filter(Boolean).join('، ');
  }
  const d = await toolFetchJson(
    `https://api.open-meteo.com/v1/forecast?latitude=${latitude}&longitude=${longitude}` +
    '&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m' +
    '&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=3',
    {}, 'جلب الطقس');
  const c = d.current || {};
  return {
    source: 'Open-Meteo (مجاني بدون مفتاح)', place, latitude, longitude,
    now: {
      temperature_c: c.temperature_2m, feels_like_c: c.apparent_temperature,
      humidity_pct: c.relative_humidity_2m, wind_kmh: c.wind_speed_10m,
      condition_ar: WEATHER_AR[c.weather_code] || `رمز ${c.weather_code}`, time: c.time,
    },
    daily: (d.daily?.time || []).map((date, i) => ({
      date, max_c: d.daily.temperature_2m_max?.[i], min_c: d.daily.temperature_2m_min?.[i],
      rain_probability_pct: d.daily.precipitation_probability_max?.[i] ?? null,
    })),
  };
}
async function toolPrayerTimes(args) {
  const method = args.method ?? 3;
  const p = khartoumParts();
  const dd = `${String(p.dom).padStart(2, '0')}-${String(p.month).padStart(2, '0')}-${khartoumDay().slice(0, 4)}`;
  const url = (args.latitude != null && args.longitude != null)
    ? `https://api.aladhan.com/v1/timings/${dd}?latitude=${args.latitude}&longitude=${args.longitude}&method=${method}`
    : `https://api.aladhan.com/v1/timingsByCity?city=${encodeURIComponent(args.city || 'Khartoum')}&country=${encodeURIComponent(args.country || 'Sudan')}&method=${method}`;
  const d = await toolFetchJson(url, {}, 'جلب مواقيت الصلاة');
  const t = d.data?.timings || {}; const pick = {};
  for (const k of ['Fajr', 'Sunrise', 'Dhuhr', 'Asr', 'Maghrib', 'Isha']) pick[k] = t[k];
  return {
    source: 'Aladhan (مجاني بدون مفتاح)', method,
    place: args.city || (args.latitude != null ? `${args.latitude},${args.longitude}` : 'الخرطوم'),
    date: d.data?.date?.readable, hijri: d.data?.date?.hijri?.date,
    timezone: d.data?.meta?.timezone, timings: pick,
  };
}
async function toolCurrency(env, args) {
  const amount = Number(args.amount ?? 1);
  const from = String(args.from || 'USD').toUpperCase();
  const to = String(args.to || 'SDG').toUpperCase();
  if (!Number.isFinite(amount)) throw new Error('المبلغ غير صالح');
  if (from === to) return { amount, from, to, result: amount, rate: 1, source: 'نفس العملة' };
  const sdgPerUsd = Number(env.SDG_PER_USD) || 12500;
  const frank = async (f, t) => {
    const d = await toolFetchJson(`https://api.frankfurter.app/latest?from=${f}&to=${t}`, {}, 'جلب سعر العملة');
    const rate = d.rates?.[t];
    if (!rate) throw new Error(`Frankfurter ما بيدعم ${f}->${t}`);
    return { rate, date: d.date };
  };
  let rate; let source; let date = null;
  if (from === 'SDG' || to === 'SDG') {
    const other = from === 'SDG' ? to : from;
    const usdToOther = other === 'USD' ? { rate: 1 } : await frank('USD', other);
    date = usdToOther.date || null;
    rate = to === 'SDG' ? sdgPerUsd / usdToOther.rate : usdToOther.rate / sdgPerUsd;
    source = `الجنيه السوداني غير مدعوم في Frankfurter: سعر يدوي من الإعدادات SDG_PER_USD=${sdgPerUsd} (افتراضي 12500، ما سعر سوق لحظي)` +
      (other !== 'USD' ? ` + سعر USD/${other} من Frankfurter` : '');
  } else {
    const r = await frank(from, to); rate = r.rate; date = r.date;
    source = 'Frankfurter (أسعار البنك المركزي الأوروبي)';
  }
  return { amount, from, to, rate, result: Math.round(amount * rate * 100) / 100, date, source };
}
async function toolTranslate(env, args) {
  if (!args.text || !args.to) throw new Error('محتاج text و to (لغة الهدف مثل en أو ar)');
  const from = args.from || 'autodetect';
  let url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(String(args.text).slice(0, 500))}` +
    `&langpair=${encodeURIComponent(from)}|${encodeURIComponent(args.to)}`;
  if (env.MYMEMORY_EMAIL) url += `&de=${encodeURIComponent(env.MYMEMORY_EMAIL)}`;
  const d = await toolFetchJson(url, {}, 'الترجمة');
  const text = d.responseData?.translatedText;
  if (!text || Number(d.responseStatus) >= 400) {
    throw new Error(`MyMemory رفض الترجمة: ${d.responseDetails || d.responseStatus || 'بدون تفاصيل'} (قد يكون الحد اليومي المجاني خلص)`);
  }
  return { source: 'MyMemory (مجاني بدون مفتاح)', from, to: args.to, original: args.text, translated: text, match: d.responseData.match ?? null };
}
async function toolNewsSearch(args) {
  const max = Math.min(Number(args.max) || 8, 20);
  if (args.feedUrl) {
    const page = await safeFetch(args.feedUrl, { headers: { 'user-agent': TOOL_UA } });
    if (page.status >= 400) throw new Error(`جلب خلاصة RSS فشل: HTTP ${page.status}`);
    const items = [...page.text.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, max).map(([, it]) => {
      const grab = (tag) => {
        const mm = it.match(new RegExp(`<${tag}[^>]*>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</${tag}>`));
        return mm ? stripHtml(mm[1]) : '';
      };
      return { title: grab('title'), url: grab('link'), published: grab('pubDate'), snippet: grab('description').slice(0, 300) };
    });
    return { source: 'RSS', feedUrl: args.feedUrl, results: items };
  }
  if (!args.query) throw new Error('اديني query أو feedUrl');
  const results = await webSearchDDG(String(args.query));
  return { source: 'DuckDuckGo Lite (مجاني بدون مفتاح)', query: args.query, results: results.slice(0, max) };
}
async function toolPlacesSearch(args) {
  if (!args.query) throw new Error('محتاج query');
  const limit = Math.min(Number(args.limit) || 5, 10);
  const d = await toolFetchJson(
    `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(args.query)}&format=jsonv2&limit=${limit}&addressdetails=1`,
    { headers: { 'accept-language': 'ar,en' } }, 'بحث الأماكن');
  return {
    source: 'OpenStreetMap Nominatim (مجاني؛ حد السياسة طلب واحد/ثانية)',
    results: (Array.isArray(d) ? d : []).map((p) => ({
      name: p.display_name, type: p.type, latitude: Number(p.lat), longitude: Number(p.lon),
      address: p.address || null,
      map_url: `https://www.openstreetmap.org/?mlat=${p.lat}&mlon=${p.lon}#map=15/${p.lat}/${p.lon}`,
    })),
  };
}
function parseCsv(text) {
  const firstLine = String(text).split(/\r?\n/, 1)[0] || '';
  const delim = ['\t', ';', ','].sort((a, b) => firstLine.split(b).length - firstLine.split(a).length)[0];
  const rows = []; let row = []; let cur = ''; let inQ = false;
  const s = String(text).replace(/\r\n/g, '\n');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQ) {
      if (c === '"') { if (s[i + 1] === '"') { cur += '"'; i++; } else inQ = false; } else cur += c;
    } else if (c === '"') inQ = true;
    else if (c === delim) { row.push(cur); cur = ''; }
    else if (c === '\n') { row.push(cur); cur = ''; rows.push(row); row = []; }
    else cur += c;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
}
const csvNum = (v) => {
  const n = Number(String(v).replace(/[, ]/g, ''));
  return String(v).trim() !== '' && Number.isFinite(n) ? n : null;
};
function toolCsvAnalyze(args) {
  if (!args.content) throw new Error('محتاج content فيه نص CSV');
  const rows = parseCsv(String(args.content).slice(0, 400000));
  if (!rows.length) throw new Error('CSV فاضي');
  const headerIsText = rows[0].some((c) => csvNum(c) === null && String(c).trim() !== '');
  const headers = headerIsText ? rows[0].map((h, i) => String(h).trim() || `col_${i + 1}`)
    : rows[0].map((_, i) => `col_${i + 1}`);
  const data = headerIsText ? rows.slice(1) : rows;
  const columns = headers.map((name, i) => {
    const cells = data.map((r) => (r[i] ?? '').trim());
    const nums = cells.map(csvNum).filter((v) => v !== null);
    const col = { name, filled: cells.filter(Boolean).length, empty: cells.filter((c) => !c).length };
    if (nums.length && nums.length >= cells.filter(Boolean).length / 2) {
      const sum = nums.reduce((a, b) => a + b, 0);
      Object.assign(col, {
        type: 'number', count: nums.length, sum,
        average: Math.round((sum / nums.length) * 1000) / 1000,
        min: Math.min(...nums), max: Math.max(...nums),
      });
    } else {
      const freq = {};
      for (const c of cells) if (c) freq[c] = (freq[c] || 0) + 1;
      col.type = 'text';
      col.top_values = Object.entries(freq).sort((a, b) => b[1] - a[1]).slice(0, 5)
        .map(([value, count]) => ({ value, count }));
    }
    return col;
  });
  return { rows: data.length, columns_count: headers.length, headers, columns, preview: data.slice(0, 5) };
}
function toolDocumentRead(args) {
  const fmt = String(args.format || (args.filename || '').split('.').pop() || 'txt').toLowerCase();
  let content = '';
  if (args.contentBase64) {
    try { content = dec.decode(unb64(String(args.contentBase64).replace(/^data:[^,]+,/, ''))); }
    catch { throw new Error('contentBase64 غير صالح'); }
  } else content = String(args.content || '');
  if (fmt === 'pdf') {
    // Minimal honest extraction: literal strings in Tj/TJ operators only.
    // Compressed streams / scanned PDFs return extracted:false, no invention.
    const raw = args.contentBase64
      ? [...unb64(String(args.contentBase64).replace(/^data:[^,]+,/, ''))].map((b) => String.fromCharCode(b)).join('')
      : content;
    if (!raw) throw new Error('PDF محتاج contentBase64 أو content');
    const parts = [];
    for (const m of raw.matchAll(/\((?:\\.|[^()\\]){2,}\)\s*(?:Tj|TJ|'|")/g)) {
      parts.push(m[0].slice(1, m[0].lastIndexOf(')'))
        .replace(/\\([()\\])/g, '$1').replace(/\\n/g, '\n'));
    }
    const text = parts.join(' ').replace(/\s+/g, ' ').trim();
    if (!text) {
      return {
        format: 'pdf', extracted: false,
        error_ar: 'ما قدرنا نستخرج نص من الـPDF ده في الـWorker (تيارات مضغوطة أو صور ممسوحة) — جرّب OCR بمفتاح OCR_API_KEY أو نموذج رؤية، ما حنخترع نص',
      };
    }
    return { format: 'pdf', extracted: true, chars: text.length, text: text.slice(0, 20000) };
  }
  if (!content) throw new Error('محتاج content (نص المستند) أو contentBase64');
  if (fmt === 'html' || fmt === 'htm') {
    const text = stripHtml(content);
    return { format: fmt, extracted: true, chars: text.length, text: text.slice(0, 20000) };
  }
  if (fmt === 'json') {
    try {
      const text = JSON.stringify(JSON.parse(content), null, 1);
      return { format: fmt, extracted: true, chars: text.length, text: text.slice(0, 20000) };
    } catch { throw new Error('JSON غير صالح'); }
  }
  if (fmt === 'csv') {
    return { format: fmt, extracted: true, chars: content.length, text: content.slice(0, 20000), analysis: toolCsvAnalyze({ content }) };
  }
  return { format: fmt, extracted: true, chars: content.length, text: content.slice(0, 20000) };
}
function toolImageGenerate(args) {
  const prompt = String(args.prompt || args.description || '').trim();
  if (!prompt) throw new Error('محتاج prompt وصف الصورة');
  const seed = args.seed ?? Math.floor(Math.random() * 1e9);
  const w = Math.min(Number(args.width) || 1024, 2048);
  const h = Math.min(Number(args.height) || 1024, 2048);
  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=${w}&height=${h}&seed=${seed}&model=flux&nologo=true`;
  return {
    source: 'Pollinations (مجاني بدون مفتاح)', url, seed, width: w, height: h,
    note_ar: args.imageUrl
      ? 'التعديل هنا بالوصف فقط (توليد صورة جديدة من الوصف)؛ تعديل صورة موجودة بكسل-ببكسل والتكبير Upscale خدمات خارجية بمفتاح'
      : 'صورة مولّدة من الوصف؛ التكبير Upscale خدمة خارجية بمفتاح',
  };
}

// ---- memory + calendar + reminder (D1, per user) ----
async function toolMemory(env, user, tool, args) {
  if (tool === 'memory_save') {
    const text = String(args.text || '').trim();
    if (!text) throw new Error('محتاج text');
    const cnt = await env.DB.prepare('SELECT COUNT(*) AS c FROM memory_notes WHERE user_id=?').bind(user.id).first();
    if (cnt.c >= 500) throw new Error('ذاكرة المستخدم وصلت الحد (500 ملاحظة) — احذف قديم أول');
    const entry = {
      id: randId(), text: text.slice(0, 4000),
      tags: Array.isArray(args.tags) ? args.tags.slice(0, 10).map(String) : [], at: nowIso(),
    };
    await env.DB.prepare('INSERT INTO memory_notes (id,user_id,text,tags,created_at) VALUES (?,?,?,?,?)')
      .bind(entry.id, user.id, entry.text, JSON.stringify(entry.tags), entry.at).run();
    return { saved: true, entry, total: cnt.c + 1 };
  }
  if (tool === 'memory_list' || tool === 'memory_recall') {
    const q = String(args.query || '').trim();
    if (tool === 'memory_recall' && !q) throw new Error('محتاج query للبحث في الذاكرة');
    const rows = q
      ? await env.DB.prepare('SELECT * FROM memory_notes WHERE user_id=? AND (text LIKE ? OR tags LIKE ?) ORDER BY created_at DESC LIMIT 20')
          .bind(user.id, `%${q.replace(/[%_]/g, '')}%`, `%${q.replace(/[%_]/g, '')}%`).all()
      : await env.DB.prepare('SELECT * FROM memory_notes WHERE user_id=? ORDER BY created_at DESC LIMIT 50')
          .bind(user.id).all();
    const results = rows.results.map((r) => ({ id: r.id, text: r.text, tags: safeJson(r.tags, []), at: r.created_at }));
    return { ...(q ? { query: q } : {}), count: results.length, results };
  }
  if (tool === 'memory_delete') {
    if (!args.id) throw new Error('محتاج id الملاحظة');
    const del = await env.DB.prepare('DELETE FROM memory_notes WHERE id=? AND user_id=?')
      .bind(String(args.id), user.id).run();
    if (!del.meta?.changes) throw new Error(`ما في ملاحظة بالمعرّف ${args.id}`);
    const cnt = await env.DB.prepare('SELECT COUNT(*) AS c FROM memory_notes WHERE user_id=?').bind(user.id).first();
    return { deleted: true, id: String(args.id), total: cnt.c };
  }
  throw new Error(`أداة غير معروفة: ${tool}`);
}
function safeJson(s, fallback) { try { return JSON.parse(s); } catch { return fallback; } }
async function toolCalendar(env, user, tool, args) {
  if (tool === 'calendar_add') {
    if (!args.title || !args.time) throw new Error('محتاج title و time (ISO)');
    const when = new Date(args.time);
    if (Number.isNaN(when.getTime())) throw new Error('الوقت غير صالح — استخدم ISO مثل 2026-12-20T09:00:00+02:00');
    const cnt = await env.DB.prepare('SELECT COUNT(*) AS c FROM calendar_events WHERE user_id=?').bind(user.id).first();
    if (cnt.c >= 1000) throw new Error('تقويم المستخدم وصل الحد (1000 حدث)');
    const event = {
      id: randId(), title: String(args.title).slice(0, 300),
      time: when.toISOString(), note: String(args.note || '').slice(0, 1000), at: nowIso(),
    };
    await env.DB.prepare('INSERT INTO calendar_events (id,user_id,title,time,note,created_at) VALUES (?,?,?,?,?,?)')
      .bind(event.id, user.id, event.title, event.time, event.note, event.at).run();
    return { added: true, event, total: cnt.c + 1 };
  }
  if (tool === 'calendar_list') {
    const from = args.from && !Number.isNaN(Date.parse(args.from)) ? new Date(args.from).toISOString() : null;
    const rows = from
      ? await env.DB.prepare('SELECT * FROM calendar_events WHERE user_id=? AND time>=? ORDER BY time LIMIT 100').bind(user.id, from).all()
      : await env.DB.prepare('SELECT * FROM calendar_events WHERE user_id=? ORDER BY time LIMIT 100').bind(user.id).all();
    const events = rows.results.map((r) => ({ id: r.id, title: r.title, time: r.time, note: r.note, at: r.created_at }));
    return { count: events.length, events };
  }
  if (tool === 'calendar_delete') {
    if (!args.id) throw new Error('محتاج id الحدث');
    const del = await env.DB.prepare('DELETE FROM calendar_events WHERE id=? AND user_id=?')
      .bind(String(args.id), user.id).run();
    if (!del.meta?.changes) throw new Error(`ما في حدث بالمعرّف ${args.id}`);
    return { deleted: true, id: String(args.id) };
  }
  throw new Error(`أداة غير معروفة: ${tool}`);
}
async function toolReminderCreate(env, user, args) {
  const text = String(args.text || args.title || '').trim();
  if (!text || !args.time) throw new Error('محتاج text و time (ISO)');
  const when = new Date(args.time);
  if (Number.isNaN(when.getTime())) throw new Error('الوقت غير صالح — استخدم ISO');
  const repeat = ['once', 'daily', 'weekly'].includes(args.repeat) ? args.repeat : 'once';
  const local = new Date(when.getTime() + KHARTOUM_OFFSET_MS);
  const cron = repeat === 'daily'
    ? `${local.getUTCMinutes()} ${local.getUTCHours()} * * *`
    : repeat === 'weekly'
      ? `${local.getUTCMinutes()} ${local.getUTCHours()} * * ${local.getUTCDay()}`
      : `${local.getUTCMinutes()} ${local.getUTCHours()} ${local.getUTCDate()} ${local.getUTCMonth() + 1} *`;
  const prompt = `ذكّر المستخدم: ${text}`;
  const added = await toolCalendar(env, user, 'calendar_add',
    { title: `تذكير: ${text}`, time: when.toISOString(), note: `repeat=${repeat}` });
  // Create a real recurring-task row so the minute cron actually fires it.
  // Once-reminders carry the description prefix below; executeTask disables
  // them after their first run so the yearly cron date never refires.
  let taskId = null; let taskError = null;
  const cnt = await env.DB.prepare('SELECT COUNT(*) AS c FROM tasks WHERE user_id=?').bind(user.id).first();
  if (cnt.c >= MAX_TASKS_PER_USER) taskError = `وصلت حد المهام (${MAX_TASKS_PER_USER}) — اتحفظ في التقويم بس`;
  else {
    const desc = repeat === 'once' ? `تذكير لمرة واحدة — ${fmtKhartoum(when.toISOString())}`
      : `تذكير ${repeat === 'daily' ? 'يومي' : 'أسبوعي'} — ${text}`;
    const ins = await env.DB.prepare(
      `INSERT INTO tasks (user_id,title,prompt,cron,phrase,description,enabled,next_run_at,created_at)
       VALUES (?,?,?,?,?,?,1,?,?)`)
      .bind(user.id, `تذكير: ${text}`.slice(0, 120), prompt, cron, null, desc,
        nextRunIso(cron), nowIso()).run();
    taskId = ins.meta.last_row_id;
  }
  return {
    created: true, event: added.event, repeat, task_id: taskId,
    ...(taskError ? { task_error_ar: taskError } : {}),
    task_spec: { cron, prompt, once: repeat === 'once', run_at: when.toISOString(), timezone: 'Africa/Khartoum' },
    note_ar: taskId
      ? 'اتعملت مهمة مجدولة حقيقية وحتتنفذ بالكرون في وقتها (توقيت الخرطوم)'
      : 'اتحفظ في التقويم فقط (شوف task_error_ar)',
  };
}

// ---- key-gated implementations (run only when the env key exists) ----
async function toolOcr(env, args) {
  const key = requireEnvKey(env, 'ocr_image');
  if (!args.imageUrl && !args.imageBase64) throw new Error('محتاج imageUrl أو imageBase64');
  if (args.imageUrl && !validatePublicUrl(args.imageUrl)) throw new Error('رابط الصورة غير صالح/محظور');
  const body = new URLSearchParams({
    apikey: key, language: args.language || 'ara',
    ...(args.imageUrl ? { url: args.imageUrl }
      : { base64Image: `data:image/png;base64,${String(args.imageBase64).replace(/^data:[^,]+,/, '')}` }),
  });
  const d = await toolFetchJson('https://api.ocr.space/parse/image', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(), timeoutMs: 60000,
  }, 'OCR');
  const parsed = d.ParsedResults?.[0];
  if (!parsed || d.IsErroredOnProcessing) {
    throw new Error(`OCR فشل: ${[].concat(d.ErrorMessage || 'بدون تفاصيل').join('; ')}`);
  }
  return { source: 'ocr.space', text: (parsed.ParsedText || '').trim() };
}
async function toolTelegramNotify(env, args) {
  const token = requireEnvKey(env, 'telegram_notify');
  if (!args.chat_id || !args.text) throw new Error('محتاج chat_id و text');
  const d = await toolFetchJson(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: args.chat_id, text: String(args.text).slice(0, 4096) }),
  }, 'إرسال تيليغرام');
  if (!d.ok) throw new Error(`تيليغرام رفض: ${d.description || 'بدون تفاصيل'}`);
  return { sent: true, message_id: d.result?.message_id, chat_id: String(args.chat_id) };
}
function githubHeaders(env, tool, args) {
  const token = args.token || env.GITHUB_TOKEN;
  if (!token) throw keyGatedError(tool);
  return {
    authorization: `Bearer ${token}`, accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
  };
}
async function toolGithub(env, tool, args) {
  const headers = githubHeaders(env, tool, args);
  if (tool === 'github_repos') {
    const url = args.owner
      ? `https://api.github.com/users/${encodeURIComponent(args.owner)}/repos?per_page=30&sort=updated`
      : 'https://api.github.com/user/repos?per_page=30&sort=updated';
    const d = await toolFetchJson(url, { headers }, 'جلب مستودعات GitHub');
    return {
      count: d.length,
      repos: d.map((r) => ({
        name: r.full_name, private: r.private, description: r.description,
        url: r.html_url, updated_at: r.updated_at,
      })),
    };
  }
  if (!args.owner || !args.repo) throw new Error('محتاج owner و repo');
  const base = `https://api.github.com/repos/${encodeURIComponent(args.owner)}/${encodeURIComponent(args.repo)}`;
  if (tool === 'github_file') {
    if (!args.path) throw new Error('محتاج path');
    const d = await toolFetchJson(`${base}/contents/${String(args.path).split('/').map(encodeURIComponent).join('/')}`,
      { headers }, 'قراءة ملف GitHub');
    if (Array.isArray(d)) return { type: 'dir', entries: d.map((e) => ({ name: e.name, type: e.type, path: e.path })) };
    let text = '';
    if (d.encoding === 'base64') {
      try { text = dec.decode(unb64(String(d.content || '').replace(/\n/g, ''))); } catch { text = ''; }
    }
    return { type: 'file', path: d.path, size: d.size, sha: d.sha, text: text.slice(0, 20000) };
  }
  if (tool === 'github_issues') {
    const d = await toolFetchJson(`${base}/issues?state=open&per_page=30`, { headers }, 'جلب قضايا GitHub');
    return {
      count: d.length,
      issues: d.filter((i) => !i.pull_request).map((i) => ({
        number: i.number, title: i.title, state: i.state, url: i.html_url, created_at: i.created_at,
      })),
    };
  }
  if (tool === 'github_create_issue') {
    if (!args.title) throw new Error('محتاج title');
    if (args.confirmed !== true) {
      return {
        created: false, needs_confirmation: true,
        preview: { repo: `${args.owner}/${args.repo}`, title: args.title, body: args.body || '' },
        note_ar: 'ما اتفتحت قضية — معاينة فقط. للتأكيد confirmed=true',
      };
    }
    const d = await toolFetchJson(`${base}/issues`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ title: args.title, body: args.body || '' }),
    }, 'فتح قضية GitHub');
    return { created: true, number: d.number, url: d.html_url };
  }
  throw new Error(`أداة غير معروفة: ${tool}`);
}
async function toolTranscribe(env, tool, args) {
  const key = requireEnvKey(env, tool);
  if (!args.audioBase64) throw new Error('محتاج audioBase64');
  const bytes = unb64(String(args.audioBase64).replace(/^data:[^,]+,/, ''));
  if (!bytes.length) throw new Error('الملف الصوتي فاضي');
  if (bytes.length > 25 * 1024 * 1024) throw new Error('الملف أكبر من حد Groq المجاني (25MB)');
  const form = new FormData();
  form.append('file', new Blob([bytes]), args.filename || 'audio.ogg');
  form.append('model', args.model || 'whisper-large-v3-turbo');
  if (args.language) form.append('language', args.language);
  form.append('response_format', 'json');
  const d = await toolFetchJson('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST', headers: { authorization: `Bearer ${key}` }, body: form, timeoutMs: 120000,
  }, 'التفريغ الصوتي');
  return { source: 'Groq Whisper', text: d.text || '', language: d.language || args.language || null };
}
function gmailRaw({ to, subject, body }) {
  const msg = [`To: ${to}`, `Subject: =?UTF-8?B?${b64(enc.encode(subject))}?=`,
    'Content-Type: text/plain; charset="UTF-8"', '', body].join('\r\n');
  return b64url(enc.encode(msg));
}
async function toolEmail(env, tool, args) {
  if (tool === 'email_send') {
    if (!args.to || !args.subject || !args.body) throw new Error('محتاج to و subject و body');
    if (args.confirmed !== true) {
      return {
        sent: false, needs_confirmation: true,
        preview: { to: args.to, subject: args.subject, body: args.body },
        note_ar: 'ما اتبعت شيء — دي معاينة فقط. للإرسال الفعلي أكّد confirmed=true',
      };
    }
  }
  const token = requireEnvKey(env, tool);
  const base = 'https://gmail.googleapis.com/gmail/v1/users/me';
  const headers = { authorization: `Bearer ${token}` };
  if (tool === 'email_search') {
    if (!args.query) throw new Error('محتاج query بحث');
    const max = Math.min(Number(args.max) || 5, 10);
    const list = await toolFetchJson(
      `${base}/messages?q=${encodeURIComponent(args.query)}&maxResults=${max}`, { headers }, 'بحث Gmail');
    const results = [];
    for (const m of list.messages || []) {
      const d = await toolFetchJson(
        `${base}/messages/${m.id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`,
        { headers }, 'قراءة رسالة Gmail');
      const h = {};
      for (const x of d.payload?.headers || []) h[x.name.toLowerCase()] = x.value;
      results.push({ id: m.id, subject: h.subject || '', from: h.from || '', date: h.date || '', snippet: d.snippet || '' });
    }
    return { source: 'Gmail API', query: args.query, count: results.length, results };
  }
  if (!args.to || !args.subject || !args.body) throw new Error('محتاج to و subject و body');
  const raw = gmailRaw(args);
  if (tool === 'email_draft') {
    const d = await toolFetchJson(`${base}/drafts`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ message: { raw } }),
    }, 'إنشاء مسودة Gmail');
    return { drafted: true, draft_id: d.id, to: args.to, subject: args.subject };
  }
  const d = await toolFetchJson(`${base}/messages/send`, {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ raw }),
  }, 'إرسال Gmail');
  return { sent: true, message_id: d.id, to: args.to, subject: args.subject };
}
async function toolTts(args) {
  if (!args.text) throw new Error('محتاج text');
  const voice = args.voice || 'alloy';
  const url = `https://text.pollinations.ai/${encodeURIComponent(String(args.text).slice(0, 500))}` +
    `?model=openai-audio&voice=${encodeURIComponent(voice)}`;
  let res;
  try { res = await fetch(url, { headers: { 'user-agent': TOOL_UA } }); }
  catch { throw new Error('تحويل النص لصوت فشل (Pollinations تجريبي). بديل بمفتاح مجاني: ElevenLabs https://elevenlabs.io'); }
  const type = (res.headers.get('content-type') || '').toLowerCase();
  if (!res.ok || !type.startsWith('audio')) {
    throw new Error(`تحويل النص لصوت ما رجّع صوت حقيقي (HTTP ${res.status}, ${type || 'بدون نوع'}) — ما حنرجع رابط وهمي. بديل بمفتاح مجاني: ElevenLabs https://elevenlabs.io`);
  }
  return { source: 'Pollinations audio (تجريبي مجاني بدون مفتاح)', audio_url: url, content_type: type, voice, verified: true };
}
async function toolWebhookSend(args) {
  if (!args.url) throw new Error('محتاج url');
  const u = validatePublicUrl(args.url);
  if (!u) throw new Error('ممنوع (SSRF): الرابط لازم يكون http/https عام، ما محلي/خاص/ميتاداتا');
  const headers = { 'content-type': 'application/json' };
  for (const [k, v] of Object.entries(args.headers || {})) {
    if (!/^(host|content-length|connection|authorization)$/i.test(k)) headers[k.toLowerCase()] = String(v);
  }
  const page = await safeFetch(u.toString(), {
    method: 'POST', headers, body: JSON.stringify(args.payload ?? {}),
  }, { maxBytes: 1000 });
  return {
    sent: true, url: u.toString(), status: page.status, ok: page.status < 400,
    response_snippet: page.text.slice(0, 1000),
    ...(u.protocol === 'http:' ? { warning_ar: 'الرابط http غير مشفّر — الأفضل https' } : {}),
  };
}
async function toolExternalMcp(tool, args) {
  if (!args.url) throw new Error('محتاج url خادم MCP');
  if (tool === 'mcp_call' && !args.tool) throw new Error('محتاج url و tool');
  const u = validatePublicUrl(args.url);
  if (!u) throw new Error('ممنوع (SSRF): الرابط لازم يكون http/https عام، ما محلي/خاص/ميتاداتا');
  const method = tool === 'mcp_tools_list' ? 'tools/list' : 'tools/call';
  const params = tool === 'mcp_tools_list' ? {} : { name: args.tool, arguments: args.arguments || {} };
  const page = await safeFetch(u.toString(), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }, { maxBytes: 512 * 1024 });
  if (page.status >= 400) throw new Error(`خادم MCP رد HTTP ${page.status}`);
  let payload;
  try { payload = JSON.parse(page.text); }
  catch {
    const line = page.text.split(/\r?\n/).find((l) => l.startsWith('data:'));
    if (!line) throw new Error('رد MCP غير مفهوم (لا JSON ولا SSE)');
    payload = JSON.parse(line.slice(5).trim());
  }
  if (payload.error) throw new Error(`MCP خطأ: ${payload.error.message || JSON.stringify(payload.error)}`);
  if (tool === 'mcp_tools_list') {
    const tools = (payload.result?.tools || []).map((t) => ({
      name: t.name, description: t.description || '', inputSchema: t.inputSchema || null,
    }));
    return { server: args.url, count: tools.length, tools };
  }
  return { server: args.url, tool: args.tool, result: payload.result };
}

// Single entry: POST /api/tools, chat intents and MCP tools/call all use this.
// Scope is always the given user row (session user or MCP token owner).
async function executeExtraTool(env, user, rawTool, args = {}) {
  const tool = TOOL_ALIASES[rawTool] || String(rawTool || '');
  args = (args && typeof args === 'object') ? args : {};
  switch (tool) {
    case 'weather': return toolWeather(args);
    case 'prayer_times': return toolPrayerTimes(args);
    case 'currency': return toolCurrency(env, args);
    case 'translate': return toolTranslate(env, args);
    case 'news_search': return toolNewsSearch(args);
    case 'places_search': return toolPlacesSearch(args);
    case 'csv_analyze': return toolCsvAnalyze(args);
    case 'document_read': return toolDocumentRead(args);
    case 'image_edit_hook': return toolImageGenerate(args);
    case 'text_to_speech': return toolTts(args);
    case 'memory_save': case 'memory_recall': case 'memory_list': case 'memory_delete':
      return toolMemory(env, user, tool, args);
    case 'calendar_add': case 'calendar_list': case 'calendar_delete':
      return toolCalendar(env, user, tool, args);
    case 'reminder_create': return toolReminderCreate(env, user, args);
    case 'ocr_image': return toolOcr(env, args);
    case 'telegram_notify': return toolTelegramNotify(env, args);
    case 'github_repos': case 'github_file': case 'github_issues': case 'github_create_issue':
      return toolGithub(env, tool, args);
    case 'speech_to_text': case 'video_transcription': return toolTranscribe(env, tool, args);
    case 'email_search': case 'email_draft': case 'email_send': return toolEmail(env, tool, args);
    case 'webhook_send': return toolWebhookSend(args);
    case 'mcp_tools_list': case 'mcp_call': return toolExternalMcp(tool, args);
    default: {
      const e = new Error(`أداة غير معروفة: ${rawTool}. الأدوات المتاحة في GET /api/tools`);
      e.status = 404; throw e;
    }
  }
}
function extraToolViews(env) {
  return EXTRA_TOOLS.map((t) => {
    const activation = t.status === 'live-no-key' ? 'live'
      : t.status === 'external' ? 'external'
        : (t.envKey && env[t.envKey]) ? 'configured' : 'needs_key';
    return {
      id: t.id, kind: 'extra-tool', name: t.name_en, name_ar: t.name_ar,
      category: t.category, status: t.status, signup: t.signup || null,
      free: t.free || null, description_ar: t.description_ar || null,
      env_key: t.envKey || null, key_present: !!(t.envKey && env[t.envKey]),
      activation, activation_ar: ACTIVATION_AR[activation],
      ready: activation === 'live' || activation === 'configured',
    };
  });
}
async function handleTools(env, request, user) {
  if (request.method === 'GET') {
    const tools = extraToolViews(env);
    return json({ tools, count: tools.length });
  }
  if (request.method !== 'POST') return err('غير موجود', 404);
  if (!(await rateLimit(env, `tools:${user.id}`, 60, 60))) return err('طلبات أدوات كتيرة بسرعة، استنى دقيقة', 429);
  const { body, error } = await readBody(request);
  if (error) return error;
  const tool = String(body.tool || body.name || '');
  if (!tool) return err('اكتب اسم الأداة في tool');
  try {
    const result = await executeExtraTool(env, user, tool, body.args || body.arguments || {});
    return json({ ok: true, tool: TOOL_ALIASES[tool] || tool, result });
  } catch (e) {
    if (e.code === 'KEY_GATED') {
      return json({ ok: false, error: e.message, code: e.code, env_key: e.envKey, signup: e.signup }, 400);
    }
    return err(/[\u0600-\u06FF]/.test(String(e.message)) ? e.message : 'فشل تنفيذ الأداة', e.status || 400);
  }
}


// ---------- Arabic chat intents for extra tools (integrated agent feel) ----------
const CURRENCY_AR = [
  [/جنيه\s*سوداني|سوداني|sdg/i, 'SDG'], [/دولار|usd|\$/i, 'USD'],
  [/ريال\s*سعودي|سعودي|sar/i, 'SAR'], [/درهم|إماراتي|اماراتي|aed/i, 'AED'],
  [/يورو|eur/i, 'EUR'], [/جنيه\s*مصري|مصري|egp/i, 'EGP'],
  [/ريال\s*قطري|قطري|qar/i, 'QAR'], [/دينار\s*كويتي|كويتي|kwd/i, 'KWD'],
  [/جنيه\s*إسترليني|استرليني|gbp/i, 'GBP'], [/فرنك|chf/i, 'CHF'],
];
const LANG_AR = [
  [/إنجليزي|انجليزي|english|\ben\b/i, 'en'], [/عربي|arabic|\bar\b/i, 'ar'],
  [/فرنسي|french|\bfr\b/i, 'fr'], [/ألماني|الماني|german|\bde\b/i, 'de'],
  [/إسباني|اسباني|spanish|\bes\b/i, 'es'], [/تركي|turkish|\btr\b/i, 'tr'],
  [/صيني|chinese|\bzh\b/i, 'zh-CN'], [/روسي|russian|\bru\b/i, 'ru'],
];
function cityFromPrompt(prompt, fallback = null) {
  const m = prompt.match(/(?:في|بـ|ب|لـ|ل)\s+([\u0600-\u06FFa-zA-Z][\u0600-\u06FFa-zA-Z\s-]{1,30}?)(?:\s+(?:اليوم|بكرة|غدًا|غدا|الآن|الان|هسه)|[؟?!.،,]|$)/);
  if (m) {
    const city = m[1].trim().replace(/^(ال)?(طقس|جو|صلاة|أذان|اذان)\s+/, '');
    if (city && !/^(ال)?(يوم|سودان|خرطوم)$/.test(city) || /خرطوم/.test(city)) return city;
    if (city) return city;
  }
  if (/خرطوم/.test(prompt)) return 'الخرطوم';
  if (/أم درمان|ام درمان/.test(prompt)) return 'أم درمان';
  if (/بورتسودان/.test(prompt)) return 'بورتسودان';
  if (/القاهرة/.test(prompt)) return 'القاهرة';
  if (/الرياض/.test(prompt)) return 'الرياض';
  if (/جدة/.test(prompt)) return 'جدة';
  if (/دبي/.test(prompt)) return 'دبي';
  return fallback;
}
function formatToolReply(tool, r) {
  switch (tool) {
    case 'weather': return `طقس ${r.place} الآن: ${r.now.temperature_c}°م (المحسوسة ${r.now.feels_like_c}°م)، ${r.now.condition_ar}، رطوبة ${r.now.humidity_pct}%، رياح ${r.now.wind_kmh} كم/س.\n` +
      r.daily.map((d) => `- ${d.date}: من ${d.min_c}° إلى ${d.max_c}°${d.rain_probability_pct != null ? `، احتمال مطر ${d.rain_probability_pct}%` : ''}`).join('\n') +
      `\nالمصدر: ${r.source}`;
    case 'prayer_times': {
      const names = { Fajr: 'الفجر', Sunrise: 'الشروق', Dhuhr: 'الظهر', Asr: 'العصر', Maghrib: 'المغرب', Isha: 'العشاء' };
      return `مواقيت الصلاة في ${r.place}${r.date ? ` (${r.date})` : ''}:\n` +
        Object.entries(r.timings).map(([k, v]) => `- ${names[k] || k}: ${v}`).join('\n') +
        `\nالمصدر: ${r.source}`;
    }
    case 'currency': return `${r.amount} ${r.from} = ${r.result.toLocaleString('en-US')} ${r.to} (السعر: ${r.rate})\nالمصدر: ${r.source}${r.date ? ` — بتاريخ ${r.date}` : ''}`;
    case 'translate': return `الترجمة (${r.from} ← ${r.to}):\n${r.translated}\nالمصدر: ${r.source}`;
    case 'news_search': return r.results.length
      ? 'آخر النتائج:\n' + r.results.map((x, i) => `${i + 1}. ${x.title}\n${x.snippet ? `${x.snippet}\n` : ''}${x.url}`).join('\n\n')
      : 'ما لقينا نتائج للأخبار دي.';
    case 'places_search': return r.results.length
      ? 'الأماكن:\n' + r.results.map((x, i) => `${i + 1}. ${x.name}\n${x.map_url}`).join('\n\n')
      : 'ما لقينا مكان بالاسم ده.';
    case 'memory_save': return `اتحفظ في ذاكرتك: «${r.entry.text}» (رقمها ${r.entry.id}، عندك ${r.total} ملاحظة)`;
    case 'memory_list': case 'memory_recall': return r.results.length
      ? 'ذاكرتك:\n' + r.results.map((x) => `- [${x.id}] ${x.text}`).join('\n')
      : 'ذاكرتك فاضية لسه. قول «تذكر أن ...» عشان أحفظ ليك.';
    case 'memory_delete': return `اتحذفت الملاحظة ${r.id}. باقي عندك ${r.total}.`;
    case 'calendar_list': return r.events.length
      ? 'مواعيدك:\n' + r.events.map((x) => `- [${x.id}] ${x.title} — ${fmtKhartoum(x.time)}`).join('\n')
      : 'ما عندك مواعيد محفوظة لسه.';
    case 'calendar_add': return `اتضاف الموعد: «${r.event.title}» — ${fmtKhartoum(r.event.time)} (رقمه ${r.event.id})`;
    case 'calendar_delete': return `اتحذف الموعد ${r.id}.`;
    case 'reminder_create': return `تمام، عملت ليك تذكير: «${r.event.title.replace(/^تذكير: /, '')}» — ${fmtKhartoum(r.event.time)}${r.repeat !== 'once' ? ` (${r.repeat === 'daily' ? 'يومي' : 'أسبوعي'})` : ''}.${r.task_id ? ` رقم المهمة ${r.task_id}.` : ''}${r.task_error_ar ? `\n${r.task_error_ar}` : ''}`;
    case 'image_edit_hook': return `![صورة](${r.url})\n\nدي صورتك. ${r.note_ar}`;
    default: return JSON.stringify(r, null, 1).slice(0, 4000);
  }
}
// Returns {reply, model, cost:0} or null when no explicit tool intent.
// Direct tool replies cost 0 plan units (no model call) — like file commands.
async function handleToolIntent(env, user, prompt) {
  const p = prompt.trim();
  const run = async (tool, args) => {
    try {
      const result = await executeExtraTool(env, user, tool, args);
      return { reply: formatToolReply(tool, result), model: `tool:${tool}`, cost: 0 };
    } catch (e) {
      return { reply: /[\u0600-\u06FF]/.test(String(e.message)) ? e.message : 'فشل تنفيذ الأداة، حاول مرة أخرى', model: `tool:${tool}`, cost: 0 };
    }
  };
  let m;
  // memory
  if (/^(وريني ذاكرتك|وريني ذاكرتي|ذاكرتي|شنو بتتذكر عني|ماذا تتذكر عني)\s*[؟?]?\s*$/.test(p)) return run('memory_list', {});
  if ((m = p.match(/^(?:ابحث|فتش|دور) في ذاكرتك عن\s+(.+)$/))) return run('memory_recall', { query: m[1].trim() });
  if ((m = p.match(/^(?:احذف|امسح) من ذاكرتك\s+(\S+)\s*$/))) return run('memory_delete', { id: m[1] });
  if ((m = p.match(/^(?:احفظ في ذاكرتك|خزن في ذاكرتك|تذكر أن|تذكر ان|اذكر أن|اذكر ان|remember that)\s*:?\s*([\s\S]+)$/i))) {
    return run('memory_save', { text: m[1].trim() });
  }
  // calendar / reminder
  if (/^(وريني مواعيدي|مواعيدي|تقويمي|وريني تقويمي|my calendar)\s*[؟?]?\s*$/.test(p)) return run('calendar_list', {});
  if ((m = p.match(/^(?:احذف|امسح) موعد\s+(\S+)\s*$/))) return run('calendar_delete', { id: m[1] });
  if (/^(ذكّرني|ذكرني|remind me)(?=\s|$)/i.test(p)) { // \b is ASCII-only, never matches after Arabic
    const rest = p.replace(/^(ذكّرني|ذكرني|remind me)\s*/i, '');
    const parsed = parsePhrase(rest) || parsePhrase(`كل يوم ${rest}`);
    if (parsed && /كل\s|يومي|أسبوعي|اسبوعي|شهري/.test(rest)) {
      // recurring reminder -> real task via reminder_create semantics
      const next = nextRunIso(parsed.cron);
      const repeat = /أسبوع|اسبوع/.test(rest) ? 'weekly' : 'daily';
      return run('reminder_create', { text: parsed.prompt, time: next, repeat });
    }
    const time = parseTimeAr(rest) || { hour: 9, minute: 0 };
    const dayOffset = /بكرة|باكر|غدًا|غدا|tomorrow/i.test(rest) ? 1 : 0;
    const kp = khartoumParts(new Date(Date.now() + dayOffset * 86400000));
    const iso = new Date(Date.UTC(
      Number(kp.day.slice(0, 4)), kp.month - 1, kp.dom, time.hour, time.minute) - KHARTOUM_OFFSET_MS).toISOString();
    const text = rest
      .replace(/بكرة|باكر|غدًا|غدا|اليوم|tomorrow|today/gi, ' ')
      .replace(time.raw || '', ' ')
      .replace(/^(?:الساعة|ساعة)\s*/, ' ')
      .replace(/\s+/g, ' ').trim() || rest;
    return run('reminder_create', { text, time: iso, repeat: 'once' });
  }
  if ((m = p.match(/^(?:أضف|اضف|ضيف|سجل) (?:موعد|حدث)\s*:?\s*([\s\S]+)$/))) {
    const time = parseTimeAr(m[1]) || { hour: 9, minute: 0 };
    const dayOffset = /بكرة|باكر|غدًا|غدا/.test(m[1]) ? 1 : 0;
    const base = new Date(Date.now() + dayOffset * 86400000);
    const kp = khartoumParts(base);
    const iso = new Date(Date.UTC(Number(kp.day.slice(0, 4)), kp.month - 1, kp.dom, time.hour, time.minute) - KHARTOUM_OFFSET_MS).toISOString();
    const title = m[1].replace(/بكرة|باكر|غدًا|غدا|اليوم/g, ' ').replace(time.raw || '', ' ')
      .replace(/^(?:الساعة|ساعة)\s*/, ' ').replace(/\s+/g, ' ').trim() || m[1];
    return run('calendar_add', { title, time: iso });
  }
  // weather / prayer
  if (/(الطقس|طقس|الجو|درجة الحرارة|weather)/i.test(p) && p.length < 120) {
    return run('weather', { city: cityFromPrompt(p, 'الخرطوم') });
  }
  if (/(مواقيت الصلاة|وقت الصلاة|موعد الصلاة|الأذان|الاذان|prayer times)/i.test(p) && p.length < 120) {
    const city = cityFromPrompt(p, 'الخرطوم');
    return run('prayer_times', { city, country: /خرطوم|أم درمان|ام درمان|بورتسودان|سودان/.test(city) ? 'Sudan' : undefined });
  }
  // currency
  if (/(سعر الدولار|سعر الصرف|حوّل|حول لي|تحويل عملة|كم يساوي|exchange rate|currency)/i.test(p) && p.length < 160) {
    const amount = Number((p.match(/(\d+(?:\.\d+)?)/) || [])[1] || 1);
    const found = [];
    for (const [re, code] of CURRENCY_AR) if (re.test(p) && !found.includes(code)) found.push(code);
    let from = found[0] || 'USD'; let to = found[1] || (from === 'USD' ? 'SDG' : 'USD');
    if (/سعر الدولار/.test(p) && found.length < 2) { from = 'USD'; to = 'SDG'; }
    return run('currency', { amount, from, to });
  }
  // translate: «ترجم X إلى الإنجليزية»
  if ((m = p.match(/^ترجم\s+([\s\S]+?)(?:\s+(?:إلى|الى|لـ|ل)\s+(\S+))?\s*$/))) {
    let to = 'en'; let text = m[1].trim();
    const tail = `${m[2] || ''} ${text.split(/\s+/).slice(-2).join(' ')}`;
    for (const [re, code] of LANG_AR) if (re.test(m[2] || '')) { to = code; break; }
    if (!m[2]) { // «ترجم للإنجليزية: نص» handled below; default en, ar if text is English
      to = /[\u0600-\u06FF]/.test(text) ? 'en' : 'ar';
    }
    void tail;
    if (text) return run('translate', { text, to });
  }
  if ((m = p.match(/^ترجم\s+(?:إلى|الى|لـ|ل)\s*(\S+)\s*:\s*([\s\S]+)$/))) {
    let to = 'en';
    for (const [re, code] of LANG_AR) if (re.test(m[1])) { to = code; break; }
    return run('translate', { text: m[2].trim(), to });
  }
  // news
  if ((m = p.match(/^(?:آخر |اخر )?(?:أخبار|اخبار|news)\s*(?:عن\s+)?([\s\S]*)$/i)) && p.length < 160) {
    const topic = (m[1] || '').trim() || 'السودان';
    return run('news_search', { query: topic });
  }
  // places
  if (/(أين يقع|اين يقع|ابحث عن مكان|دور على مكان|عنوان|خريطة)/i.test(p) && p.length < 160) {
    const q = p.replace(/أين يقع|اين يقع|ابحث عن مكان|دور على مكان|عنوان|خريطة|شنو|وين/g, ' ')
      .replace(/\s+/g, ' ').trim();
    if (q) return run('places_search', { query: q });
  }
  return null;
}


// ---------- connect-link system (port of src/connect.js to D1/WebCrypto) ----------
// Signed expiring links (HMAC, CONNECT_SECRET or SESSION_SECRET) + 8-char
// codes. Secrets AES-GCM encrypted at rest (byokEncrypt), masked in every
// response, never written to audit_log. Webhook secret / MCP token shown
// exactly once at creation; MCP token stored as SHA-256 hash only.
const LINK_TYPES = ['oauth', 'api_key', 'webhook', 'mcp', 'channel', 'rest'];
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O/1/I/L
const SERVICE_CATALOG = {
  github: { name_ar: 'جيت هب', type: 'oauth', aliases: ['github', 'جيت هب', 'قيت هب', 'جيتهب'], note: 'تسجيل دخول OAuth بحساب GitHub — لا يحتاج مفتاحاً.' },
  google: { name_ar: 'جوجل', type: 'oauth', aliases: ['google', 'جوجل', 'قوقل', 'جيميل', 'gmail'], note: 'تسجيل دخول OAuth بحساب Google — لا يحتاج مفتاحاً.' },
  openrouter: { name_ar: 'OpenRouter', type: 'api_key', aliases: ['openrouter', 'اوبن راوتر', 'أوبن راوتر'], note: 'أنشئ مفتاحاً مجانياً من openrouter.ai ثم الصقه في صفحة الربط.' },
  groq: { name_ar: 'جروك', type: 'api_key', aliases: ['groq', 'جروك', 'قروك'], note: 'أنشئ مفتاحاً مجانياً من console.groq.com ثم الصقه في صفحة الربط.' },
  tavily: { name_ar: 'تافيلي', type: 'api_key', aliases: ['tavily', 'تافيلي'], note: 'بحث ويب للذكاء الاصطناعي — أنشئ مفتاحاً من app.tavily.com ثم الصقه في صفحة الربط.' },
  firecrawl: { name_ar: 'فاير كرول', type: 'api_key', aliases: ['firecrawl', 'فاير كرول', 'فايركرول'], note: 'زحف واستخراج صفحات الويب — أنشئ مفتاحاً من firecrawl.dev ثم الصقه في صفحة الربط.' },
  telegram: { name_ar: 'تيليجرام', type: 'channel', aliases: ['telegram', 'تيليجرام', 'تليغرام', 'تلغرام'], note: 'افتح رابط البوت واضغط Start — يتم الربط برمز الاقتران.' },
  whatsapp: { name_ar: 'واتساب', type: 'channel', aliases: ['whatsapp', 'واتساب', 'وتساب'], note: 'ربط يدوي للمالك فقط من الأجهزة المرتبطة الرسمية — الأتمتة غير الرسمية تعرّض الرقم للحظر.' },
  webhook: { name_ar: 'ويبهوك', type: 'webhook', aliases: ['webhook', 'ويبهوك', 'ويب هوك'], note: 'رابط استقبال أحداث من أي خدمة خارجية، موقّع بـ HMAC-SHA256.' },
  mcp: { name_ar: 'MCP', type: 'mcp', aliases: ['mcp', 'ام سي بي', 'إم سي بي'], note: 'نقطة MCP خاصة بك تربطها بأدوات خارجية بتوكن خاص.' },
  'custom-rest': { name_ar: 'خدمة REST مخصصة', type: 'rest', aliases: ['custom-rest', 'custom rest', 'rest', 'ريست', 'خدمة مخصصة', 'api مخصص'], note: 'عرّف أي خدمة REST برابطها ونقاطها وتتحول إلى أدوات يستدعيها الوكيل.' },
};
const OAUTH_PROVIDERS = {
  google: {
    name_ar: 'جوجل', clientIdEnv: 'GOOGLE_CLIENT_ID', clientSecretEnv: 'GOOGLE_CLIENT_SECRET',
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    defaultScopes: ['openid', 'email', 'profile'],
    setupStep: 'من Google Cloud Console افتح تطبيق OAuth وأضف رابط الرجوع (Authorized redirect URI) الخاص بالوكيل، ثم ضع GOOGLE_CLIENT_ID وGOOGLE_CLIENT_SECRET في أسرار الـWorker.',
    extraAuthParams: { access_type: 'offline', prompt: 'consent' },
  },
  github: {
    name_ar: 'جيت هب', clientIdEnv: 'GITHUB_CLIENT_ID', clientSecretEnv: 'GITHUB_CLIENT_SECRET',
    authorizeUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    defaultScopes: ['read:user', 'user:email'],
    setupStep: 'من GitHub Settings ثم Developer settings ثم OAuth Apps حدّث Authorization callback URL ليشمل رابط رجوع الوكيل، ثم ضع GITHUB_CLIENT_ID وGITHUB_CLIENT_SECRET في أسرار الـWorker.',
    extraAuthParams: {},
  },
};
function normalizeArabic(s) {
  return String(s || '').toLowerCase()
    .replace(/[ً-ٰٟ]/g, '').replace(/ـ/g, '')
    .replace(/[إأآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
    .replace(/\s+/g, ' ').trim();
}
// «اصنع لي رابط ربط GitHub» -> {type:'oauth',service:'github'}; null if none.
function parseConnectCommand(prompt) {
  const text = normalizeArabic(prompt);
  if (!text) return null;
  if (!/(رابط\s*ربط|اربطني|اربط|ربط|وصلني|وصل|connect|link)/.test(text)) return null;
  const entries = [];
  for (const [service, info] of Object.entries(SERVICE_CATALOG)) {
    for (const alias of info.aliases) entries.push([normalizeArabic(alias), service, info.type]);
  }
  entries.sort((a, b) => b[0].length - a[0].length);
  for (const [alias, service, type] of entries) {
    if (alias && text.includes(alias)) return { type, service };
  }
  return null;
}
const maskKey = (k) => (k ? `••••${String(k).slice(-4)}` : null);
const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g,
  (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function connectSecret(env) {
  const s = env.CONNECT_SECRET || env.SESSION_SECRET;
  if (!s) {
    const e = new Error('نظام الربط غير مفعّل: ناقص CONNECT_SECRET أو SESSION_SECRET في أسرار الـWorker');
    e.status = 501; throw e;
  }
  return s;
}
async function hmacKey(env) {
  return crypto.subtle.importKey('raw', enc.encode(connectSecret(env)),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
async function signToken(env, payload) {
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(env), enc.encode(body));
  return `${body}.${b64url(new Uint8Array(sig))}`;
}
async function verifyToken(env, token) {
  const [body, sig] = String(token || '').split('.');
  if (!body || !sig) return null;
  let sigBytes;
  try { sigBytes = unb64(sig.replace(/-/g, '+').replace(/_/g, '/')); } catch { return null; }
  const ok = await crypto.subtle.verify('HMAC', await hmacKey(env), sigBytes, enc.encode(body))
    .catch(() => false);
  if (!ok) return null;
  try {
    const payload = JSON.parse(dec.decode(unb64(body.replace(/-/g, '+').replace(/_/g, '/'))));
    if (payload.exp && payload.exp * 1000 < Date.now()) return null;
    return payload;
  } catch { return null; }
}
async function audit(env, userId, event, detail = {}) {
  try {
    const clean = {};
    for (const [k, v] of Object.entries(detail)) {
      if (!/secret|token|key|password|auth/i.test(k)) clean[k] = v;
    }
    await env.DB.prepare('INSERT INTO audit_log (user_id,event,detail,created_at) VALUES (?,?,?,?)')
      .bind(userId ?? null, event, JSON.stringify(clean).slice(0, 1000), nowIso()).run();
  } catch { /* audit is best effort, never blocks the action */ }
}
function randomCode(len = 8) {
  const bytes = randBytes(len); let out = '';
  for (let i = 0; i < len; i++) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}
async function createConnectLink(env, user, { type, service, scopes = [], ttlMinutes = 15, origin = '' } = {}) {
  if (!LINK_TYPES.includes(type)) throw new Error(`نوع ربط غير معروف: ${type} (المتاح: ${LINK_TYPES.join(', ')})`);
  const svc = service || (type === 'webhook' ? 'webhook' : type === 'mcp' ? 'mcp' : type === 'rest' ? 'custom-rest' : null);
  if (!svc) throw new Error('service مطلوب لهذا النوع (مثل github أو google أو openrouter)');
  const ttl = Math.min(Math.max(Number(ttlMinutes) || 15, 5), 1440);
  let code = randomCode(8);
  for (let i = 0; i < 5; i++) {
    const clash = await env.DB.prepare('SELECT id FROM connect_links WHERE code=? AND revoked_at IS NULL')
      .bind(code).first();
    if (!clash) break;
    code = randomCode(8);
  }
  const id = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + ttl * 60000);
  const token = await signToken(env, {
    lid: id, uid: user.id, type, service: svc,
    exp: Math.floor(expiresAt.getTime() / 1000), nonce: randId(),
  });
  await env.DB.prepare(
    `INSERT INTO connect_links (id,code,token_hash,user_id,type,service,scopes,single_use,expires_at,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .bind(id, code, await sha256Hex(token), user.id, type, svc,
      JSON.stringify(Array.isArray(scopes) ? scopes : [scopes]),
      ['api_key', 'oauth', 'channel'].includes(type) ? 1 : 0,
      expiresAt.toISOString(), nowIso()).run();
  await audit(env, user.id, 'link_create', { linkId: id, type, service: svc });
  const url = `${origin}/connect/${code}`;
  return { url, code, token, type, service: svc, expires_at: expiresAt.toISOString(), qr_payload: url };
}
async function findLink(env, tokenOrCode) {
  const input = String(tokenOrCode || '').trim();
  if (!input) return null;
  if (input.includes('.')) {
    const payload = await verifyToken(env, input);
    if (!payload?.lid) return null;
    const link = await env.DB.prepare('SELECT * FROM connect_links WHERE id=?').bind(payload.lid).first();
    if (!link || !timingSafeEqual(link.token_hash || '', await sha256Hex(input))) return null;
    return link;
  }
  return env.DB.prepare('SELECT * FROM connect_links WHERE code=?').bind(input.toUpperCase()).first();
}
async function validateLink(env, tokenOrCode) {
  const link = await findLink(env, tokenOrCode);
  if (!link) throw new Error('رابط الربط غير موجود أو غير صالح');
  if (link.revoked_at) throw new Error('تم إلغاء رابط الربط هذا');
  if (link.used_at) throw new Error('رابط الربط هذا مستخدم من قبل — اطلب رابطاً جديداً');
  if (Date.now() > Date.parse(link.expires_at)) throw new Error('انتهت صلاحية رابط الربط — اطلب رابطاً جديداً');
  return link;
}
async function consumeLink(env, link) {
  if (link.single_use) {
    await env.DB.prepare('UPDATE connect_links SET used_at=? WHERE id=? AND used_at IS NULL')
      .bind(nowIso(), link.id).run();
  }
}
function publicConnection(c, origin = '') {
  const out = {
    id: c.id, type: c.type, service: c.service, name: c.name || null,
    status: c.status, scopes: safeJson(c.scopes, []),
    masked_key: c.masked_key || null, base_url: c.base_url || null,
    model: c.model || null, created_at: c.created_at, updated_at: c.updated_at,
    last_event_at: c.last_event_at || null,
  };
  if (c.type === 'webhook') out.url = `${origin}/hooks/${c.id}`;
  if (c.type === 'mcp') out.url = `${origin}/mcp`;
  if (c.type === 'rest') {
    out.endpoints = safeJson(c.endpoints, []).map((e) => ({
      name: e.name, method: e.method, path: e.path, description: e.description || null,
    }));
  }
  if (c.type === 'channel') { out.channel = c.service; out.external_id = c.external_id ? maskKey(c.external_id) : null; }
  return out;
}
async function addConnection(env, conn) {
  const cnt = await env.DB.prepare('SELECT COUNT(*) AS c FROM connections WHERE user_id=?')
    .bind(conn.user_id).first();
  if (cnt.c >= 100) throw new Error('وصلت حد الاتصالات (100) — احذف اتصال قديم أول');
  const row = {
    id: crypto.randomUUID(), name: null, status: 'connected', scopes: '[]',
    masked_key: null, base_url: null, model: null, encrypted: null,
    token_hash: null, auth_type: null, endpoints: null, external_id: null,
    created_at: nowIso(), updated_at: nowIso(), last_event_at: null, ...conn,
  };
  await env.DB.prepare(
    `INSERT INTO connections (id,user_id,type,service,name,status,scopes,masked_key,base_url,model,
     encrypted,token_hash,auth_type,endpoints,external_id,created_at,updated_at,last_event_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(row.id, row.user_id, row.type, row.service, row.name, row.status, row.scopes,
      row.masked_key, row.base_url, row.model, row.encrypted, row.token_hash,
      row.auth_type, row.endpoints, row.external_id, row.created_at, row.updated_at,
      row.last_event_at).run();
  return row;
}
async function createWebhookConn(env, user, name, origin) {
  const secret = `whsec_${b64url(randBytes(24))}`;
  const conn = await addConnection(env, {
    user_id: user.id, type: 'webhook', service: 'webhook', name: name || 'ويبهوك',
    masked_key: maskKey(secret), encrypted: await byokEncrypt(env, { secret }),
  });
  await env.DB.prepare(
    'INSERT INTO webhooks (id,user_id,name,secret_enc,masked_key,created_at) VALUES (?,?,?,?,?,?)')
    .bind(conn.id, user.id, conn.name, conn.encrypted, conn.masked_key, nowIso()).run();
  await audit(env, user.id, 'connect', { connectionId: conn.id, type: 'webhook', service: 'webhook' });
  // secret returned ONCE here, to the owner; only masked afterwards.
  return { id: conn.id, url: `${origin}/hooks/${conn.id}`, secret, name: conn.name, masked_key: conn.masked_key };
}
async function createMcpConn(env, user, origin) {
  const token = `tkmcp_${b64url(randBytes(24))}`;
  const conn = await addConnection(env, {
    user_id: user.id, type: 'mcp', service: 'mcp', name: 'MCP',
    masked_key: maskKey(token), token_hash: await sha256Hex(token),
  });
  await audit(env, user.id, 'connect', { connectionId: conn.id, type: 'mcp', service: 'mcp' });
  const url = `${origin}/mcp`;
  return {
    id: conn.id, url, token, masked_key: conn.masked_key, // token shown ONCE
    manifest: {
      name: 'وكيل TAKER MCP', version: VERSION, protocolVersion: '2025-03-26',
      transport: 'streamable-http', url,
      auth: { type: 'bearer', header: 'Authorization: Bearer <token>' },
      capabilities: { tools: {} },
      tools: mcpToolList().map((t) => ({ name: t.name, description: t.description })),
    },
  };
}
function mcpToolList() {
  const props = {
    weather: { city: { type: 'string' } }, prayer_times: { city: { type: 'string' }, country: { type: 'string' } },
    currency: { amount: { type: 'number' }, from: { type: 'string' }, to: { type: 'string' } },
    translate: { text: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' } },
    news_search: { query: { type: 'string' } }, places_search: { query: { type: 'string' } },
    memory_save: { text: { type: 'string' } }, memory_recall: { query: { type: 'string' } },
    memory_delete: { id: { type: 'string' } },
    calendar_add: { title: { type: 'string' }, time: { type: 'string' } },
    calendar_delete: { id: { type: 'string' } },
    reminder_create: { text: { type: 'string' }, time: { type: 'string' }, repeat: { type: 'string' } },
    csv_analyze: { content: { type: 'string' } }, document_read: { content: { type: 'string' }, format: { type: 'string' } },
    image_edit_hook: { prompt: { type: 'string' } },
  };
  const fallback = Object.keys(KEY_GATED).concat(Object.keys(props),
    ['memory_list', 'calendar_list', 'text_to_speech', 'webhook_send', 'mcp_tools_list', 'mcp_call']);
  const source = EXTRA_TOOLS.length ? EXTRA_TOOLS : [...new Set(fallback)].map((id) => ({ id, description_ar: id }));
  return source.map((t) => ({
    name: t.id,
    description: t.description_ar || t.name_ar || t.id,
    inputSchema: { type: 'object', properties: props[t.id] || {}, additionalProperties: true },
  }));
}
async function createRestConn(env, user, body, origin) {
  const name = String(body.name || '').trim();
  const baseUrl = String(body.baseUrl || body.base_url || '').trim().replace(/\/+$/, '');
  const authType = body.authType || body.auth_type || 'none';
  if (!name) throw new Error('اسم الموصّل مطلوب');
  if (!['none', 'api_key', 'bearer', 'basic'].includes(authType)) {
    throw new Error(`نوع مصادقة غير مدعوم: ${authType}`);
  }
  if (!validatePublicUrl(baseUrl)) {
    throw new Error('ممنوع (SSRF): رابط الخدمة لازم يكون http/https عام، ما محلي/خاص/ميتاداتا');
  }
  let endpoints = body.endpoints;
  if (typeof endpoints === 'string') endpoints = safeJson(endpoints, null);
  if (!Array.isArray(endpoints) || !endpoints.length) {
    endpoints = [{ name: 'call', method: 'GET', path: '/', description: 'نقطة افتراضية' }];
  }
  for (const e of endpoints) {
    if (!e.name || !e.method || !e.path) throw new Error('كل نقطة تحتاج name و method و path');
    if (!/^(GET|POST|PUT|PATCH|DELETE)$/i.test(e.method)) throw new Error(`طريقة HTTP غير مدعومة: ${e.method}`);
  }
  const authValue = body.authValue ?? body.auth_value ?? null;
  const conn = await addConnection(env, {
    user_id: user.id, type: 'rest', service: 'custom-rest', name,
    masked_key: typeof authValue === 'string' && authValue ? maskKey(authValue) : null,
    base_url: baseUrl, auth_type: authType,
    endpoints: JSON.stringify(endpoints.map((e) => ({
      name: String(e.name), method: String(e.method).toUpperCase(),
      path: String(e.path).startsWith('/') ? String(e.path) : `/${e.path}`,
      description: e.description || null,
    }))),
    encrypted: await byokEncrypt(env, {
      authValue, authHeaderName: body.authHeaderName || body.auth_header_name || null,
      headers: (body.headers && typeof body.headers === 'object') ? body.headers : {},
    }),
  });
  await audit(env, user.id, 'connect', { connectionId: conn.id, type: 'rest', service: 'custom-rest', name });
  return publicConnection(conn, origin);
}
async function callRestConn(env, user, conn, body) {
  const endpoints = safeJson(conn.endpoints, []);
  let endpoint = endpoints.find((e) => e.name === (body.endpoint || body.endpoint_name));
  if (!endpoint && body.path) {
    endpoint = { name: 'adhoc', method: String(body.method || 'GET').toUpperCase(), path: String(body.path) };
  }
  if (!endpoint) throw new Error(`النقطة غير موجودة: ${body.endpoint || ''} (المتاح: ${endpoints.map((e) => e.name).join(', ')})`);
  const params = { ...(body.params || body.arguments || {}) };
  const pathPart = endpoint.path.replace(/\{(\w+)\}/g, (_, k) => {
    if (params[k] === undefined) throw new Error(`معامل المسار مفقود: ${k}`);
    const v = encodeURIComponent(String(params[k])); delete params[k]; return v;
  });
  const url = new URL(conn.base_url + (pathPart.startsWith('/') ? pathPart : `/${pathPart}`));
  if (!validatePublicUrl(url.toString())) throw new Error('ممنوع (SSRF): الرابط النهائي غير عام');
  let secret = {};
  try { secret = conn.encrypted ? await byokDecrypt(env, conn.encrypted) : {}; } catch { secret = {}; }
  const headers = { accept: 'application/json', ...(secret.headers || {}) };
  if (conn.auth_type === 'api_key' && secret.authValue) headers[secret.authHeaderName || 'x-api-key'] = secret.authValue;
  else if (conn.auth_type === 'bearer' && secret.authValue) headers.authorization = `Bearer ${secret.authValue}`;
  else if (conn.auth_type === 'basic' && secret.authValue) {
    const raw = typeof secret.authValue === 'string' ? secret.authValue
      : `${secret.authValue.username || ''}:${secret.authValue.password || ''}`;
    headers.authorization = `Basic ${b64(enc.encode(raw))}`;
  }
  const method = endpoint.method.toUpperCase();
  const init = { method, headers };
  if (method === 'GET' || method === 'DELETE') {
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  } else if (Object.keys(params).length) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(params);
  }
  const page = await safeFetch(url.toString(), init, { maxBytes: 512 * 1024 });
  let data; try { data = JSON.parse(page.text); } catch { data = page.text; }
  await env.DB.prepare('UPDATE connections SET last_event_at=?,updated_at=? WHERE id=?')
    .bind(nowIso(), nowIso(), conn.id).run();
  await audit(env, user.id, 'rest_call', { connectionId: conn.id, endpoint: endpoint.name, status: page.status });
  return { status: page.status, ok: page.status < 400, data, truncated: page.text.length >= 512 * 1024 };
}
async function testConnection(env, user, conn) {
  const probeUrl = conn.type === 'rest' ? conn.base_url
    : (conn.type === 'api_key' && conn.base_url ? conn.base_url : null);
  let result;
  if (probeUrl) {
    const t0 = Date.now();
    try {
      if (!validatePublicUrl(probeUrl)) throw new Error('ممنوع (SSRF): الرابط غير عام');
      const page = await safeFetch(probeUrl, { method: 'GET' }, { maxBytes: 4096 });
      result = { ok: page.status < 500, status: page.status, latency_ms: Date.now() - t0, live: true };
    } catch (e) {
      result = { ok: false, status: null, latency_ms: Date.now() - t0, live: true, error: e.message };
    }
  } else {
    result = {
      ok: conn.status === 'connected', status: null, live: false,
      detail: 'لا يوجد فحص حي لهذا النوع — الحالة من السجل فقط.',
    };
  }
  await audit(env, user.id, 'test', { connectionId: conn.id, type: conn.type, ok: result.ok });
  return { connectionId: conn.id, type: conn.type, service: conn.service, ...result };
}

// ---- /api/connections* (session auth) ----
async function handleConnections(env, request, user, rest, origin) {
  const method = request.method;
  const fail = (e) => err(/[\u0600-\u06FF]/.test(String(e.message)) ? e.message : 'فشل عملية الربط', e.status || 400);
  try {
    if (rest.length === 0 && method === 'GET') {
      const rows = await env.DB.prepare('SELECT * FROM connections WHERE user_id=? ORDER BY created_at DESC')
        .bind(user.id).all();
      const links = await env.DB.prepare(
        `SELECT id,code,type,service,expires_at,used_at,revoked_at,created_at FROM connect_links
         WHERE user_id=? AND revoked_at IS NULL AND used_at IS NULL AND expires_at>? ORDER BY created_at DESC LIMIT 20`)
        .bind(user.id, nowIso()).all();
      return json({
        connections: rows.results.map((c) => publicConnection(c, origin)),
        pending_links: links.results.map((l) => ({ ...l, url: `${origin}/connect/${l.code}` })),
        catalog: Object.entries(SERVICE_CATALOG).map(([service, i]) => ({
          service, name_ar: i.name_ar, type: i.type, note: i.note,
        })),
      });
    }
    if (rest[0] === 'audit' && method === 'GET') {
      const rows = await env.DB.prepare(
        'SELECT id,event,detail,created_at FROM audit_log WHERE user_id=? ORDER BY id DESC LIMIT 100')
        .bind(user.id).all();
      return json({ audit: rows.results.map((r) => ({ ...r, detail: safeJson(r.detail, {}) })) });
    }
    if (rest[0] === 'link' && method === 'POST') {
      if (!(await rateLimit(env, `link:${user.id}`, 30, 3600))) return err('روابط كتيرة، حاول بعد ساعة', 429);
      const { body, error } = await readBody(request);
      if (error) return error;
      let { type, service } = body;
      if (service && SERVICE_CATALOG[service] && !type) type = SERVICE_CATALOG[service].type;
      const link = await createConnectLink(env, user, {
        type, service, scopes: body.scopes || [],
        ttlMinutes: body.ttlMinutes ?? body.ttl_minutes ?? 15, origin,
      });
      return json({ ok: true, ...link }, 201);
    }
    if (rest[0] === 'webhook' && method === 'POST') {
      const { body, error } = await readBody(request);
      if (error) return error;
      return json({ ok: true, ...(await createWebhookConn(env, user, body.name, origin)) }, 201);
    }
    if (rest[0] === 'mcp' && method === 'POST') {
      return json({ ok: true, ...(await createMcpConn(env, user, origin)) }, 201);
    }
    if (rest[0] === 'rest' && method === 'POST') {
      const { body, error } = await readBody(request);
      if (error) return error;
      return json({ ok: true, connection: await createRestConn(env, user, body, origin) }, 201);
    }
    const id = rest[0];
    const conn = id ? await env.DB.prepare('SELECT * FROM connections WHERE id=? AND user_id=?')
      .bind(id, user.id).first() : null;
    if (rest.length === 1 && method === 'DELETE') {
      if (!conn) return err('الاتصال غير موجود', 404);
      await env.DB.batch([
        env.DB.prepare('DELETE FROM webhook_events WHERE hook_id=?').bind(id),
        env.DB.prepare('DELETE FROM webhooks WHERE id=?').bind(id),
        env.DB.prepare('DELETE FROM connections WHERE id=?').bind(id),
      ]);
      await audit(env, user.id, 'disconnect', { connectionId: id, type: conn.type, service: conn.service });
      return json({ ok: true, id });
    }
    if (!conn) return err('الاتصال غير موجود', 404);
    if (rest[1] === 'test' && method === 'POST') return json({ ok: true, ...(await testConnection(env, user, conn)) });
    if (rest[1] === 'call' && method === 'POST') {
      if (conn.type !== 'rest') return err('الاستدعاء المباشر لموصّلات REST فقط');
      const { body, error } = await readBody(request);
      if (error) return error;
      return json({ ok: true, ...(await callRestConn(env, user, conn, body)) });
    }
    if (rest[1] === 'events' && method === 'GET') {
      const rows = await env.DB.prepare(
        'SELECT id,payload,signature_ok,created_at FROM webhook_events WHERE hook_id=? ORDER BY id DESC LIMIT 50')
        .bind(id).all();
      return json({
        events: rows.results.map((r) => ({
          id: r.id, payload: safeJson(r.payload, r.payload),
          signature_ok: !!r.signature_ok, created_at: r.created_at,
        })),
      });
    }
    return err('غير موجود', 404);
  } catch (e) { return fail(e); }
}

// ---- public connect page + completion ----
function connectPageHtml(title, inner) {
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escHtml(title)} — وكيل TAKER</title>
<style>body{font-family:system-ui,sans-serif;background:#0b1220;color:#e8eef7;margin:0;padding:24px}
.card{max-width:480px;margin:40px auto;background:#131c2e;border:1px solid #24334d;border-radius:16px;padding:24px}
h1{font-size:20px;margin:0 0 8px}p{color:#a9b8cc;line-height:1.7}
label{display:block;margin:14px 0 6px;font-size:14px}
input{width:100%;box-sizing:border-box;padding:12px;border-radius:10px;border:1px solid #33465f;background:#0b1220;color:#fff}
button,a.btn{display:block;width:100%;box-sizing:border-box;text-align:center;margin-top:18px;padding:13px;border:0;border-radius:10px;background:#2563eb;color:#fff;font-size:16px;cursor:pointer;text-decoration:none}
code{background:#0b1220;padding:2px 6px;border-radius:6px;direction:ltr;display:inline-block;word-break:break-all}
.warn{color:#fbbf24}.ok{color:#34d399}.err{color:#f87171}</style></head>
<body><div class="card">${inner}</div></body></html>`;
}
function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
      ...SECURITY_HEADERS,
      // No JS on connect pages at all: plain form posts only.
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    },
  });
}
async function handleConnectPage(env, code, origin) {
  let link;
  try { link = await validateLink(env, code); }
  catch (e) {
    return htmlResponse(connectPageHtml('رابط ربط', `<h1>رابط الربط</h1><p class="err">${escHtml(e.message)}</p>`), 400);
  }
  await audit(env, link.user_id, 'link_redeem', { linkId: link.id, type: link.type, service: link.service });
  const info = SERVICE_CATALOG[link.service] || {};
  const nameAr = info.name_ar || link.service;
  const head = `<h1>ربط ${escHtml(nameAr)}</h1><p>${escHtml(info.note || '')}</p>
    <p>الرابط صالح حتى <code>${escHtml(link.expires_at)}</code>${link.single_use ? ' ولمرة واحدة فقط' : ''}.</p>`;
  const action = `/connect/${escHtml(link.code)}/complete`;
  let inner;
  if (link.type === 'api_key') {
    inner = `${head}<form method="post" action="${action}">
      <label>مفتاح API</label><input name="api_key" type="password" required autocomplete="off" placeholder="الصق المفتاح هنا">
      <label>رابط الخدمة (اختياري)</label><input name="base_url" type="url" placeholder="https://...">
      <label>النموذج (اختياري)</label><input name="model" type="text">
      <button type="submit">ربط الآن</button></form>
      <p>المفتاح بيتحفظ مشفّر (AES-GCM) وما بيظهر تاني أبدًا — بس آخر 4 حروف مقنّعة.</p>`;
  } else if (link.type === 'oauth') {
    inner = `${head}<a class="btn" href="/auth/${escHtml(link.service)}/start?link=${escHtml(link.code)}">تسجيل الدخول بـ ${escHtml(nameAr)}</a>
      <p>حيتم تحويلك لصفحة ${escHtml(nameAr)} الرسمية، وبعد الموافقة ترجع هنا والربط يكتمل تلقائيًا.</p>`;
  } else if (link.type === 'webhook') {
    inner = `${head}<form method="post" action="${action}">
      <label>اسم الويبهوك</label><input name="name" type="text" placeholder="ويبهوك">
      <button type="submit">إنشاء رابط الاستقبال</button></form>
      <p>حيظهر ليك رابط الاستقبال والسر مرة واحدة فقط — احفظهم.</p>`;
  } else if (link.type === 'mcp') {
    inner = `${head}<form method="post" action="${action}">
      <button type="submit">إنشاء نقطة MCP والتوكن</button></form>
      <p>التوكن حيظهر مرة واحدة فقط — احفظه. نقطة MCP: <code>${escHtml(origin)}/mcp</code></p>`;
  } else if (link.type === 'rest') {
    inner = `${head}<form method="post" action="${action}">
      <label>اسم الخدمة</label><input name="name" type="text" required>
      <label>رابط الخدمة الأساسي</label><input name="base_url" type="url" required placeholder="https://api.example.com">
      <label>مفتاح/توكن المصادقة (اختياري)</label><input name="auth_value" type="password" autocomplete="off">
      <button type="submit">ربط الخدمة</button></form>
      <p>الرابط لازم يكون عام (http/https) — العناوين المحلية/الخاصة محظورة.</p>`;
  } else if (link.type === 'channel' && link.service === 'telegram') {
    const username = env.TELEGRAM_BOT_USERNAME;
    inner = username
      ? `${head}<a class="btn" href="https://t.me/${escHtml(String(username).replace(/^@/, ''))}?start=${escHtml(link.code)}">فتح البوت في تيليغرام</a>
         <p>اضغط Start في البوت ليتم الربط برمز الاقتران <code>${escHtml(link.code)}</code>.</p>`
      : `${head}<p class="warn">ربط تيليغرام غير مفعّل بعد: ناقص TELEGRAM_BOT_USERNAME في أسرار الـWorker (اسم مستخدم البوت بدون @).</p>`;
  } else if (link.type === 'channel' && link.service === 'whatsapp') {
    inner = `${head}<p class="warn">تحذير: ربط واتساب بأدوات غير رسمية أو أتمتة قد يعرّض رقمك للحظر الدائم. لا يوجد ربط تلقائي هنا.</p>
      <p>الربط للمالك فقط ومن جهازه هو، عبر «الأجهزة المرتبطة» الرسمية داخل تطبيق واتساب فقط. لا تشارك رمز الاقتران <code>${escHtml(link.code)}</code> مع أي شخص.</p>`;
  } else {
    inner = `${head}<p>نوع الربط: <code>${escHtml(link.type)}</code> — الخدمة: <code>${escHtml(link.service)}</code></p>`;
  }
  return htmlResponse(connectPageHtml(`ربط ${nameAr}`, inner));
}
async function completeConnect(env, link, body, origin) {
  const owner = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(link.user_id).first();
  if (!owner) throw new Error('صاحب الرابط غير موجود');
  if (link.type === 'api_key') {
    const key = String(body.api_key || body.apiKey || '').trim();
    if (!key) throw new Error('مفتاح API مطلوب');
    const conn = await addConnection(env, {
      user_id: owner.id, type: 'api_key', service: link.service,
      scopes: link.scopes, masked_key: maskKey(key),
      base_url: body.base_url || body.baseUrl || null, model: body.model || null,
      encrypted: await byokEncrypt(env, { apiKey: key }),
    });
    await consumeLink(env, link);
    await audit(env, owner.id, 'connect', { connectionId: conn.id, type: 'api_key', service: link.service });
    return { connection: publicConnection(conn, origin), message_ar: `اتربط ${link.service} بنجاح. المفتاح محفوظ مشفّر ومقنّع: ${conn.masked_key}` };
  }
  if (link.type === 'oauth') {
    return { redirect: `/auth/${link.service}/start?link=${link.code}`, message_ar: 'كمّل تسجيل الدخول عند الخدمة' };
  }
  if (link.type === 'webhook') {
    const wh = await createWebhookConn(env, owner, body.name, origin);
    return { ...wh, message_ar: 'اتعمل الويبهوك. احفظ الرابط والسر — السر بيظهر مرة واحدة بس. وقّع الطلبات بـ HMAC-SHA256 في هيدر x-taker-signature بصيغة sha256=<hex>' };
  }
  if (link.type === 'mcp') {
    const mcp = await createMcpConn(env, owner, origin);
    return { ...mcp, message_ar: 'اتعملت نقطة MCP. احفظ التوكن — بيظهر مرة واحدة بس.' };
  }
  if (link.type === 'rest') {
    const conn = await createRestConn(env, owner, {
      name: body.name, base_url: body.base_url || body.baseUrl,
      authType: body.auth_value ? 'bearer' : 'none', authValue: body.auth_value || null,
      endpoints: body.endpoints,
    }, origin);
    return { connection: conn, message_ar: `اتربطت خدمة REST «${conn.name}» بنجاح.` };
  }
  if (link.type === 'channel') {
    if (link.service === 'whatsapp') {
      throw new Error('واتساب ربط يدوي للمالك فقط من الأجهزة المرتبطة الرسمية — لا تأكيد تلقائي (خطر حظر)');
    }
    if (!body.external_id) throw new Error('الاقتران بيكتمل من البوت نفسه بعد ضغط Start، ما من الصفحة دي');
    const conn = await addConnection(env, {
      user_id: owner.id, type: 'channel', service: link.service,
      scopes: link.scopes, external_id: String(body.external_id),
    });
    await consumeLink(env, link);
    await audit(env, owner.id, 'connect', { connectionId: conn.id, type: 'channel', service: link.service });
    return { connection: publicConnection(conn, origin), message_ar: 'اكتمل اقتران القناة بنجاح.' };
  }
  throw new Error(`نوع ربط غير مدعوم للإكمال: ${link.type}`);
}
async function handleConnectComplete(env, request, code, origin) {
  if (!(await rateLimit(env, `connect:${clientIp(request)}:${code}`, 20, 900))) {
    return err('محاولات كتيرة، حاول بعد 15 دقيقة', 429);
  }
  const isForm = (request.headers.get('content-type') || '').includes('form');
  let body = {};
  if (isForm) {
    const fd = await request.formData().catch(() => null);
    if (fd) for (const [k, v] of fd.entries()) body[k] = String(v);
  } else {
    const parsed = await readBody(request);
    if (parsed.error) return parsed.error;
    body = parsed.body;
  }
  try {
    const link = await validateLink(env, code);
    const result = await completeConnect(env, link, body, origin);
    if (result.redirect) {
      if (isForm) return Response.redirect(`${origin}${result.redirect}`, 302);
      return json({ ok: true, ...result });
    }
    if (isForm) {
      const secretLine = result.secret ? `<p>السر (مرة واحدة بس): <code>${escHtml(result.secret)}</code></p>` : '';
      const tokenLine = result.token ? `<p>التوكن (مرة واحدة بس): <code>${escHtml(result.token)}</code></p>` : '';
      const urlLine = result.url ? `<p>الرابط: <code>${escHtml(result.url)}</code></p>` : '';
      return htmlResponse(connectPageHtml('اكتمل الربط',
        `<h1 class="ok">اكتمل الربط</h1><p>${escHtml(result.message_ar || 'تمام')}</p>${urlLine}${secretLine}${tokenLine}`));
    }
    return json({ ok: true, ...result }, 201);
  } catch (e) {
    const msg = /[\u0600-\u06FF]/.test(String(e.message)) ? e.message : 'فشل إكمال الربط';
    if (isForm) return htmlResponse(connectPageHtml('فشل الربط', `<h1 class="err">فشل الربط</h1><p>${escHtml(msg)}</p>`), e.status || 400);
    return err(msg, e.status || 400);
  }
}

// ---- inbound webhook receiver ----
async function handleHook(env, request, id) {
  if (!(await rateLimit(env, `hook:${id}`, 120, 60))) return err('طلبات كتيرة', 429);
  const hook = await env.DB.prepare('SELECT * FROM webhooks WHERE id=?').bind(id).first();
  if (!hook) return err('الويبهوك غير موجود', 404);
  const raw = await request.text();
  if (enc.encode(raw).length > 256 * 1024) return err('حجم الطلب كبير جدًا', 413);
  const sigHeader = request.headers.get('x-taker-signature') || request.headers.get('x-signature') || '';
  let secret = null;
  try { secret = (await byokDecrypt(env, hook.secret_enc)).secret; } catch { secret = null; }
  let ok = false;
  if (secret && sigHeader) {
    const key = await crypto.subtle.importKey('raw', enc.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = await crypto.subtle.sign('HMAC', key, enc.encode(raw));
    const expected = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
    ok = timingSafeEqual(sigHeader.trim().replace(/^sha256=/i, '').toLowerCase(), expected);
  }
  if (!ok) return err('توقيع الويبهوك غير صالح', 401);
  const ins = await env.DB.prepare(
    'INSERT INTO webhook_events (hook_id,user_id,payload,signature_ok,created_at) VALUES (?,?,?,?,?)')
    .bind(id, hook.user_id, raw.slice(0, 65536), 1, nowIso()).run();
  // Keep only the latest 50 events per hook.
  await env.DB.prepare(
    `DELETE FROM webhook_events WHERE hook_id=? AND id NOT IN
     (SELECT id FROM webhook_events WHERE hook_id=? ORDER BY id DESC LIMIT 50)`)
    .bind(id, id).run();
  await env.DB.prepare('UPDATE connections SET last_event_at=?,updated_at=? WHERE id=?')
    .bind(nowIso(), nowIso(), id).run();
  await audit(env, hook.user_id, 'webhook_event', { connectionId: id, type: 'webhook' });
  return json({ ok: true, event_id: ins.meta.last_row_id });
}

// ---- MCP endpoint (JSON-RPC 2.0, bearer token owner scope) ----
async function handleMcp(env, request) {
  const auth = request.headers.get('authorization') || '';
  const token = auth.replace(/^Bearer\s+/i, '').trim();
  if (!token) return json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'محتاج Authorization: Bearer <token>' } }, 401);
  if (!(await rateLimit(env, `mcp:${(await sha256Hex(token)).slice(0, 16)}`, 120, 60))) {
    return json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'طلبات كتيرة، استنى دقيقة' } }, 429);
  }
  const conn = await env.DB.prepare(
    "SELECT * FROM connections WHERE type='mcp' AND token_hash=?").bind(await sha256Hex(token)).first();
  if (!conn) return json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'توكن MCP غير صالح' } }, 401);
  const owner = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(conn.user_id).first();
  if (!owner || owner.suspended) {
    return json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'الحساب موقوف' } }, 403);
  }
  const { body, error } = await readBody(request);
  if (error) return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON غير صالح' } }, 400);
  const id = body.id ?? null;
  const rpcOk = (result) => json({ jsonrpc: '2.0', id, result });
  const rpcErr = (code, message) => json({ jsonrpc: '2.0', id, error: { code, message } });
  if (typeof body.method === 'string' && body.method.startsWith('notifications/')) {
    return new Response(null, { status: 202, headers: SECURITY_HEADERS });
  }
  await env.DB.prepare('UPDATE connections SET last_event_at=? WHERE id=?').bind(nowIso(), conn.id).run();
  if (body.method === 'initialize') {
    return rpcOk({
      protocolVersion: body.params?.protocolVersion || '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: { name: 'وكيل TAKER MCP', version: VERSION },
    });
  }
  if (body.method === 'ping') return rpcOk({});
  if (body.method === 'tools/list') return rpcOk({ tools: mcpToolList() });
  if (body.method === 'tools/call') {
    const name = body.params?.name;
    if (!name) return rpcErr(-32602, 'محتاج params.name');
    try {
      const result = await executeExtraTool(env, owner, name, body.params?.arguments || {});
      await audit(env, owner.id, 'mcp_call', { connectionId: conn.id, tool: name });
      return rpcOk({
        content: [{ type: 'text', text: JSON.stringify(result) }],
        structuredContent: result, isError: false,
      });
    } catch (e) {
      return rpcOk({
        content: [{ type: 'text', text: e.message }],
        isError: true,
        ...(e.code === 'KEY_GATED' ? { code: e.code, env_key: e.envKey, signup: e.signup } : {}),
      });
    }
  }
  return rpcErr(-32601, `طريقة غير مدعومة: ${body.method}`);
}

// ---- OAuth start/callback (google/github, env client id/secret) ----
function oauthSetupError(service, origin, missing) {
  const p = OAUTH_PROVIDERS[service];
  const redirectUri = `${origin}/auth/${service}/callback`;
  return {
    error: `ربط ${p.name_ar} غير مفعّل بعد: ناقص ${missing.join(' و ')} في أسرار الـWorker. خطوة الإعداد: ${p.setupStep} رابط الرجوع المطلوب تسجيله: ${redirectUri}`,
    code: 'OAUTH_NOT_CONFIGURED', missing, redirect_uri: redirectUri, setup_ar: p.setupStep,
  };
}
async function handleOAuthStart(env, request, service, url, origin) {
  const p = OAUTH_PROVIDERS[service];
  if (!p) return err(`خدمة OAuth غير مدعومة: ${service} (المدعوم: google, github)`, 404);
  const missing = [p.clientIdEnv, p.clientSecretEnv].filter((k) => !env[k]);
  if (missing.length) {
    const payload = oauthSetupError(service, origin, missing);
    if ((request.headers.get('accept') || '').includes('text/html')) {
      return htmlResponse(connectPageHtml(`ربط ${p.name_ar}`,
        `<h1>ربط ${escHtml(p.name_ar)} غير مفعّل بعد</h1><p class="warn">${escHtml(payload.error)}</p>`), 501);
    }
    return json(payload, 501);
  }
  let userId = null; let linkCode = url.searchParams.get('link');
  if (linkCode) {
    try {
      const link = await validateLink(env, linkCode);
      if (link.type !== 'oauth' || link.service !== service) return err('رابط الربط ده ما بيطابق الخدمة');
      userId = link.user_id;
    } catch (e) { return err(e.message); }
  } else {
    const user = await getUser(env, request);
    if (!user) return err('لازم تسجل دخول أول أو تستخدم رابط ربط', 401);
    userId = user.id; linkCode = null;
  }
  const state = await signToken(env, {
    svc: service, uid: userId, link: linkCode,
    exp: Math.floor(Date.now() / 1000) + 15 * 60, nonce: randId(),
  });
  const params = new URLSearchParams({
    client_id: env[p.clientIdEnv],
    redirect_uri: `${origin}/auth/${service}/callback`,
    response_type: 'code', scope: p.defaultScopes.join(' '), state,
    ...p.extraAuthParams,
  });
  return Response.redirect(`${p.authorizeUrl}?${params.toString()}`, 302);
}
async function handleOAuthCallback(env, service, url, origin) {
  const p = OAUTH_PROVIDERS[service];
  if (!p) return err(`خدمة OAuth غير مدعومة: ${service}`, 404);
  const page = (title, inner, status = 200) => htmlResponse(connectPageHtml(title, inner), status);
  const missing = [p.clientIdEnv, p.clientSecretEnv].filter((k) => !env[k]);
  if (missing.length) {
    const payload = oauthSetupError(service, origin, missing);
    return page(`ربط ${p.name_ar}`, `<h1>ربط ${escHtml(p.name_ar)} غير مفعّل بعد</h1><p class="warn">${escHtml(payload.error)}</p>`, 501);
  }
  const code = url.searchParams.get('code');
  const stateRaw = url.searchParams.get('state');
  const providerError = url.searchParams.get('error');
  if (providerError) {
    return page('فشل الربط', `<h1 class="err">فشل الربط</h1><p>${escHtml(p.name_ar)} رد بخطأ: ${escHtml(providerError)}</p>`, 400);
  }
  const state = stateRaw ? await verifyToken(env, stateRaw) : null;
  if (!state || state.svc !== service || !state.uid) {
    return page('فشل الربط', '<h1 class="err">فشل الربط</h1><p>حالة OAuth (state) غير صالحة أو منتهية — أعد بدء الربط.</p>', 400);
  }
  if (!code) return page('فشل الربط', '<h1 class="err">فشل الربط</h1><p>رمز التفويض (code) مفقود.</p>', 400);
  const owner = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(state.uid).first();
  if (!owner) return page('فشل الربط', '<h1 class="err">فشل الربط</h1><p>الحساب غير موجود.</p>', 400);
  let data;
  try {
    const res = await fetch(p.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({
        client_id: env[p.clientIdEnv], client_secret: env[p.clientSecretEnv],
        code, redirect_uri: `${origin}/auth/${service}/callback`,
        grant_type: 'authorization_code',
      }).toString(),
    });
    const text = await res.text();
    try { data = JSON.parse(text); } catch { data = Object.fromEntries(new URLSearchParams(text)); }
    if (!res.ok || data.error || !data.access_token) {
      throw new Error(data.error_description || data.error || `HTTP ${res.status}`);
    }
  } catch (e) {
    return page('فشل الربط', `<h1 class="err">فشل الربط</h1><p>فشل تبادل رمز ${escHtml(p.name_ar)}: ${escHtml(e.message)}</p>`, 502);
  }
  const scopes = data.scope ? String(data.scope).split(/[ ,]+/).filter(Boolean) : p.defaultScopes;
  const conn = await addConnection(env, {
    user_id: owner.id, type: 'oauth', service, scopes: JSON.stringify(scopes),
    masked_key: maskKey(data.access_token),
    encrypted: await byokEncrypt(env, {
      access_token: data.access_token, refresh_token: data.refresh_token || null,
      token_type: data.token_type || 'Bearer', expires_in: data.expires_in || null,
      obtained_at: nowIso(),
    }),
  });
  if (state.link) {
    const link = await findLink(env, state.link).catch(() => null);
    if (link) await consumeLink(env, link);
  }
  await audit(env, owner.id, 'connect', { connectionId: conn.id, type: 'oauth', service });
  return page('اكتمل الربط',
    `<h1 class="ok">اكتمل ربط ${escHtml(p.name_ar)}</h1>
     <p>التوكن محفوظ مشفّر ومقنّع: <code>${escHtml(conn.masked_key)}</code>. تقدر تقفل الصفحة دي وترجع للتطبيق.</p>`);
}


// ---------- public status ----------
async function handleStatus(env) {
  let db = false; let health = {};
  try {
    await ensureSchema(env);
    await env.DB.prepare('SELECT 1').first();
    db = true;
    const rows = await env.DB.prepare('SELECT * FROM provider_health').all();
    health = Object.fromEntries(rows.results.map((r) => [r.provider_id, r]));
  } catch { db = false; }
  const count = (list) => {
    const c = { total: list.length, live: 0, configured: 0, needs_key: 0, external: 0 };
    for (const p of list) c[activationOf(env, p, health[p.id])]++;
    return c;
  };
  const providers = count([...PROVIDERS, ...BUILTIN_PROVIDERS]);
  const extraTools = count(EXTRA_TOOLS.map((t) => ({ ...t, envKey: t.envKey })));
  return json({
    ok: true, service: 'taker-agent', version: VERSION,
    uptime_seconds: Math.floor((Date.now() - (FIRST_SEEN_MS || (FIRST_SEEN_MS = Date.now()))) / 1000),
    uptime_note_ar: 'تقريبي: من أول طلب وصل لنسخة الـWorker دي (كل isolate ليه عدّاده)',
    first_seen_at: new Date(FIRST_SEEN_MS).toISOString(),
    providers, providers_live: providers.live,
    extra_tools: extraTools, db,
    cron: 'كل دقيقة (scheduled) — تنفيذ المهام المتكررة والتذكيرات المستحقة بتوقيت الخرطوم',
    time: nowIso(),
  });
}

// ---------- SPA + router ----------
function serveSpa() {
  // CSP tradeoff: the SPA is one embedded HTML file with an inline <script>
  // and <style>, so script-src/style-src need 'unsafe-inline' (a nonce/hash
  // would require rewriting the SPA at build time). Everything else stays
  // tight: connect-src 'self' only (SPA fetches relative /api paths),
  // img-src https:/data: for generated image URLs, no frames/objects.
  const html = SPA_HTML || '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>وكيل TAKER</title></head><body><h1>وكيل TAKER</h1><p>الواجهة لسه ما اتبنت في النسخة دي، لكن الـAPI شغال.</p></body></html>';
  return new Response(html, {
    headers: {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache',
      ...SECURITY_HEADERS,
      'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; connect-src 'self'; font-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    try {
      if (path === '/health') {
        let db = false;
        try { await ensureSchema(env); await env.DB.prepare('SELECT 1').first(); db = true; } catch { db = false; }
        return json({ ok: true, service: 'taker-agent', version: VERSION, db, time: nowIso() });
      }
      if (path === '/status' && request.method === 'GET') return handleStatus(env);
      // Public connect / webhook / MCP / OAuth routes (not SPA, not /api).
      const origin = url.origin;
      const seg = path.split('/').filter(Boolean);
      if (seg[0] === 'connect' && seg[1]) {
        await ensureSchema(env);
        if (seg.length === 2 && request.method === 'GET') return handleConnectPage(env, seg[1], origin);
        if (seg.length === 3 && seg[2] === 'complete' && request.method === 'POST') {
          return handleConnectComplete(env, request, seg[1], origin);
        }
        return err('غير موجود', 404);
      }
      if (seg[0] === 'hooks' && seg[1] && request.method === 'POST') {
        await ensureSchema(env);
        return handleHook(env, request, seg[1]);
      }
      if (path === '/mcp') {
        if (request.method !== 'POST') return err('MCP بيشتغل بـPOST JSON-RPC مع Authorization: Bearer <token>', 405);
        await ensureSchema(env);
        return handleMcp(env, request);
      }
      if (path === '/auth/google/login' || path === '/auth/google/login/status' ||
          path === '/auth/google/login-callback' || path === '/auth/google/internal-setup' ||
          path === '/auth/google/direct-setup') {
        return err('التسجيل برقم التلفون فقط', 410);
      }
      if (path === '/v1/models' && request.method === 'GET') return json({ object: 'list', data: [{ id: 'taker-agent', object: 'model', owned_by: 'taker' }] });
      if (path === '/v1/chat/completions' && request.method === 'POST') { await ensureSchema(env); return handleV1Chat(env, request); }
      if (seg[0] === 'auth' && seg[1] && seg[2] === 'start' && request.method === 'GET') {
        await ensureSchema(env);
        return handleOAuthStart(env, request, seg[1], url, origin);
      }
      if (seg[0] === 'auth' && seg[1] && seg[2] === 'callback' && request.method === 'GET') {
        await ensureSchema(env);
        return handleOAuthCallback(env, seg[1], url, origin);
      }
      if (!path.startsWith('/api/')) {
        if (request.method !== 'GET') return err('غير موجود', 404);
        return serveSpa();
      }
      await ensureSchema(env);
      const parts = path.split('/').filter(Boolean).slice(1); // after 'api'
      const [head, ...rest] = parts;
      const method = request.method;

      if (head === 'register' && rest[0] === 'phone' && rest[1] === 'status' && method === 'POST') return handlePhoneStatus(env, request);
      if (head === 'register' && rest[0] === 'phone' && method === 'POST') return handlePhoneRegister(env, request);
      if (head === 'phone' && rest[0] === 'telegram-confirm' && method === 'POST') return handleTelegramConfirm(env, request);
      if (head === 'internal' && rest[0] === 'wa-lookup' && method === 'POST') return handleWaLookup(env, request);
      if (head === 'register' && method === 'POST') return handleRegister(env, request);
      if (head === 'login' && method === 'POST') return handleLogin(env, request);
      if (head === 'logout' && method === 'POST') return handleLogout(env, request);
      if (head === 'admin') return handleAdmin(env, request, rest);

      const { user, error } = await requireUser(env, request);
      if (error) return error;

      if (head === 'me' && method === 'GET') {
        return json({ user: publicUser(user), usage: usageView(user, await usageToday(env, user.id)) });
      }
      if (head === 'chat' && rest.length === 0 && method === 'POST') return handleChat(env, request, user);
      if (head === 'chat' && rest[0] === 'history' && method === 'GET') {
        const rows = await env.DB.prepare(
          'SELECT id,role,content,model,created_at FROM conversations WHERE user_id=? ORDER BY id DESC LIMIT 100')
          .bind(user.id).all();
        return json({ messages: rows.results.reverse() });
      }
      if (head === 'tools' && rest.length === 0) return handleTools(env, request, user);
      if (head === 'connections') return handleConnections(env, request, user, rest, url.origin);
      if (head === 'api-keys') return handleApiKeys(env, request, user, rest);
      if (head === 'tasks') return handleTasks(env, request, user, url, rest);
      if (head === 'files') return handleFiles(env, request, user, url, rest[0]);
      if (head === 'byok') return handleByok(env, request, user, rest[0]);
      if (head === 'account' && rest[0] === 'password' && method === 'POST') return handlePassword(env, request, user);
      return err('غير موجود', 404);
    } catch {
      return err('حصل خطأ داخلي، حاول مرة أخرى', 500);
    }
  },

  // Cron: runs every minute; executes due recurring tasks (Khartoum time).
  // Only tasks users created themselves run — nothing autonomous beyond that.
  async scheduled(event, env, ctx) {
    await ensureSchema(env);
    const rows = await env.DB.prepare(
      'SELECT * FROM tasks WHERE enabled=1 AND running=0 ORDER BY id LIMIT 50').all();
    const due = rows.results.filter((t) => {
      const parsed = parseCron(t.cron);
      return parsed && cronDue(parsed, new Date(event.scheduledTime || Date.now()));
    });
    for (const task of due) {
      ctx.waitUntil(executeTask(env, task));
    }
  },
};

// Pure-ish helpers exported for smoke tests; Workers ignores extra exports.
export const __test = { normalizePhone,
  parseConnectCommand, normalizeArabic, parseCsv, toolCsvAnalyze,
  toolDocumentRead, toolImageGenerate, executeExtraTool, extraToolViews,
  isPrivateHost, validatePublicUrl, mcpToolList, formatToolReply,
  createConnectLink, handleStatus,
};
