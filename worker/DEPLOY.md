# وكيل TAKER Phase 2 — نشر الـWorker (للأجنت الرئيسي)

الملفات: `worker/router-site.js` (المصدر) + `scripts/build-worker.mjs`
(يبني `dist-worker/router-site.bundle.js` ويضمّن `public/index.html`
وملخص `providers.json` وملخص `extra-tools.json` — 32 أداة إضافية).
**ما اتنشر أي حاجة لسه** — الخطوات دي للتنفيذ بأمر TAKER فقط.

## 1) البناء
```bash
cd ~/workspace/taker-router-build
node scripts/build-worker.mjs        # يفشل بوضوح لو public/index.html ما موجودة
node --check dist-worker/router-site.bundle.js
```

## 2) إنشاء قاعدة D1 (مرة واحدة)
```bash
npx wrangler d1 create taker-router-db
```
خد الـ`database_id` من المخرجات وحطه في `wrangler.toml` تحت. الجداول
بتتعمل تلقائيًا (`CREATE TABLE IF NOT EXISTS`) عند أول طلب — ما في migration يدوي.
الجداول: users/sessions/usage/conversations/tasks/task_runs/files/
rate_limits/provider_health + memory_notes/calendar_events (ذاكرة ومواعيد
الأدوات) + connect_links/connections/webhooks/webhook_events/audit_log
(نظام روابط الربط).

## 3) wrangler.toml (في جذر المشروع أو مجلد نشر مؤقت)
```toml
name = "taker-router"
main = "dist-worker/router-site.bundle.js"
compatibility_date = "2026-12-01"

[ai]
binding = "AI"

[[d1_databases]]
binding = "DB"
database_name = "taker-router-db"
database_id = "<من خطوة 2>"

[triggers]
crons = ["* * * * *"]   # كل دقيقة: تنفيذ المهام المتكررة المستحقة (توقيت الخرطوم)

# الدومين: لازم منطقة takerhost.eu.cc تكون على Cloudflare في نفس الحساب.
# لو الـDNS بتاع eu.cc ما على Cloudflare، الـroute ما حيشتغل — البديل:
# انشر على workers.dev أولًا للتجربة، وبعد نقل/ربط المنطقة فعّل الـroute.
routes = [
  { pattern = "router.takerhost.eu.cc/*", zone_name = "takerhost.eu.cc" }
]
```

## 4) الأسرار (wrangler secret put — القيم ما بتتكتب في أي ملف)
```bash
openssl rand -base64 32 | npx wrangler secret put SESSION_SECRET
openssl rand -base64 32 | npx wrangler secret put BYOK_ENCRYPTION_KEY
openssl rand -base64 24 | npx wrangler secret put ADMIN_TOKEN
```
- `BYOK_ENCRYPTION_KEY`: base64 لـ32 بايت بالضبط. لو غاب، المفتاح بيُشتق
  من `SESSION_SECRET` بـSHA-256 (تغيير SESSION_SECRET بعدها بيخلي مفاتيح
  BYOK المحفوظة غير قابلة للفك) — الأفضل تحطه صراحة.
- مفاتيح مزودين اختيارية (أي واحد يتحط بيشتغل فورًا في التوجيه/البحث/الجلب،
  والغياب = تخطي بهدوء): `OPENROUTER_API_KEY`, `GROQ_API_KEY`,
  `GOOGLE_AI_API_KEY`, `DEEPSEEK_API_KEY`, `TAVILY_API_KEY`,
  `BRAVE_SEARCH_API_KEY`, `FIRECRAWL_API_KEY`, `COMPOSIO_API_KEY`، وأي
  `envKey` تاني من `providers.json`. مزود عنوانه ما في السجل بيحتاج
  `<ID>_BASE_URL` (مثال `GONKA_BASE_URL`)، وتجاوز النموذج بـ`<ID>_MODEL`.
- أسرار/متغيرات اختيارية جديدة (غيابها = خطأ عربي صريح باسم الناقص،
  ما نتيجة وهمية):
  - `CONNECT_SECRET`: توقيع روابط الربط HMAC؛ لو غاب بيُستخدم
    `SESSION_SECRET`. أسرار الاتصالات بتتشفر AES-GCM بمفتاح BYOK نفسه.
  - مفاتيح الأدوات: `OCR_API_KEY` (ocr.space)، `TELEGRAM_BOT_TOKEN`،
    `GITHUB_TOKEN`، `GMAIL_ACCESS_TOKEN`، و`GROQ_API_KEY` (تفريغ صوت).
  - OAuth الربط: `GOOGLE_CLIENT_ID`+`GOOGLE_CLIENT_SECRET` و/أو
    `GITHUB_CLIENT_ID`+`GITHUB_CLIENT_SECRET` — ولازم تسجيل رابط الرجوع
    `https://router.takerhost.eu.cc/auth/google/callback` (وgithub بالمثل)
    في تطبيق OAuth. بدونها `/auth/:service/start` بيرجع 501 بخطوة الإعداد.
  - `SDG_PER_USD` (افتراضي 12500 — سعر يدوي مُعلّم في الرد، الجنيه غير
    مدعوم في Frankfurter)، `MYMEMORY_EMAIL` (يرفع حد الترجمة)،
    `TELEGRAM_BOT_USERNAME` (رابط اقتران تيليغرام بدون @).

## 5) النشر والتحقق
```bash
npx wrangler deploy
curl https://router.takerhost.eu.cc/health
# {"ok":true,"service":"taker-router","version":"2.1.0","db":true,...}
curl https://router.takerhost.eu.cc/status
# عام: version + uptime تقريبي (لكل isolate) + عدّادات providers/extra_tools
# (live/configured/needs_key/external) + db + ملحوظة الكرون
curl -H "x-admin-token: <ADMIN_TOKEN>" https://router.takerhost.eu.cc/api/admin/providers
# بيشمل extra_tools (32 أداة) مع activation لكل واحدة
```

## المسارات الجديدة (أدوات + ربط)
- `GET /status` عام. `GET /api/tools` قائمة الأدوات وحالة الجاهزية؛
  `POST /api/tools` `{tool,args}` (جلسة): طقس Open-Meteo، صلاة Aladhan،
  عملات Frankfurter+SDG، ترجمة MyMemory، أخبار DDG Lite، أماكن Nominatim،
  ذاكرة/تقويم/تذكير في D1 (التذكير بيخلق مهمة مجدولة حقيقية)، CSV، قراءة
  مستند نصي، صورة Pollinations. الأدوات بمفتاح (OCR/STT/بريد/تيليغرام/
  GitHub) بدون مفتاح بترجع `KEY_GATED` + اسم الـenv ورابط التسجيل؛
  وبالمفتاح بتشتغل (github_repos/file/issues، telegram_notify، ocr_image،
  تفريغ Groq، Gmail بحث/مسودة/إرسال بتأكيد).
- الشات بيفهم عربي مباشرة: «الطقس في الخرطوم»، «مواقيت الصلاة»،
  «سعر الدولار»، «ترجم ... إلى الإنجليزية»، «تذكر أن...»، «وريني ذاكرتي»،
  «مواعيدي»، «ذكرني بكرة الساعة 9...»، «اصنع لي رابط ربط GitHub» (بيرجع URL).
- الربط: `POST /api/connections/link` `{type,service,ttlMinutes}` →
  توكن HMAC موقّع + كود 8 حروف + انتهاء؛ api_key/oauth/channel مرة واحدة.
  `GET /connect/:code` صفحة عربية (نموذج مفتاح/زر OAuth/معلومات قناة،
  بدون JS)، `POST /connect/:code/complete`. `GET /api/connections`
  (+روابط معلقة وكتالوج)، `DELETE /api/connections/:id`،
  `GET /api/connections/audit` (بدون أسرار أبدًا).
- ويبهوك: `POST /api/connections/webhook` → url+secret مرة واحدة؛
  الاستقبال `POST /hooks/:id` بهيدر `x-taker-signature: sha256=<HMAC hex>`
  وبيتسجل الحدث (آخر 50)؛ `GET /api/connections/:id/events` للمالك.
- MCP: `POST /api/connections/mcp` → توكن مرة واحدة (المحفوظ hash بس)؛
  `POST /mcp` JSON-RPC ‏(initialize/ping/tools/list/tools/call) بنطاق
  صاحب التوكن، Bearer auth.
- REST: `POST /api/connections/rest` + `/:id/test` + `/:id/call` مع حارس
  SSRF (http/https عام فقط؛ localhost/خاص/ميتاداتا/CGNAT/IPv6 خاص محظور،
  إعادة تحقق عند الاستدعاء والتحويلات).
- OAuth: `GET /auth/google|github/start` (+`?link=CODE`) و`/callback` —
  التوكنات مشفرة AES-GCM ومقنّعة.
- CSP الواجهة: `script-src/style-src 'unsafe-inline'` لأن الـSPA ملف واحد
  مضمّن بسكربت/ستايل داخلي (مقايضة موثقة في الكود)، و`connect-src 'self'`
  فقط و`img-src https: data:` لصور Pollinations.

## 6) أول أدمن
سجّل حساب عادي من الواجهة، بعدين رقّيه (واحد من الاتنين):
```bash
curl -X POST -H "x-admin-token: <ADMIN_TOKEN>" -H 'content-type: application/json' \
  -d '{"plan":"pro","role":"owner"}' \
  https://router.takerhost.eu.cc/api/admin/users/1/plan
# أو SQL مباشر:
npx wrangler d1 execute taker-router-db --remote \
  --command "UPDATE users SET role='owner' WHERE username='<اسمك>'"
```

## حدود معروفة بصراحة
- كمبيوتر المستخدم العام = ملفات في D1 (256KB/ملف، 100 ملف) — **بدون تنفيذ
  شل/كود للعامة** (الـWorker المشترك ما يقدر يعزل كود غريب بأمان).
- ما في تحقق إيميل (ما في SMTP): الحساب بيشتغل فورًا؛ الحماية = rate limit
  + honeypot + حظر إيميلات مؤقتة + إيقاف أدمن.
- أدوات الشات: بحث ويب + جلب رابط + توليد صورة + أوامر ملفات/مهام بالعربي +
  أدوات إضافية (طقس/صلاة/عملات/ترجمة/أخبار/أماكن/ذاكرة/مواعيد/تذكير) —
  نوايا عربية صريحة، ما حلقة أدوات ذاتية كاملة، وما متصفح بيضغط ويسجل دخول.
- قراءة PDF في الـWorker محدودة (نصوص Tj/TJ غير المضغوطة)؛ المضغوط/الممسوح
  بيرجع `extracted:false` صريح — البديل OCR بمفتاح أو نموذج رؤية.
- سعر الجنيه يدوي من `SDG_PER_USD` (12500 افتراضي) ومُعلّم كده في كل رد —
  ما سعر سوق لحظي.
- حارس SSRF بيحظر العناوين الخاصة حرفيًا وأسماء localhost/internal، لكن
  DNS-rebinding لاسم عام بيحل لعنوان خاص ما بيتمنع بالكامل في Workers.
- uptime في `/status` تقريبي لكل isolate، ما عمر النشر الكلي.
- واتساب في الربط: معلومات وتحذير يدوي للمالك فقط — ما ربط تلقائي (خطر حظر).
  اقتران تيليغرام بيحتاج `TELEGRAM_BOT_USERNAME` وبوت بيأكد الرمز برا الـWorker.
- المزودين الـdocumented-only (Colab/Kaggle/…) ما موصولين وقت التشغيل
  وبيظهروا `external` في لوحة الأدمن — بدون ادعاء اتصال.
- التراجع: `npx wrangler rollback` أو إعادة نشر bundle سابق.

## تحديث 2026-12-17: موقع ربط + تسجيل برقم التلفون + Google
- الواجهة موقع ربط: مركز اتصالات هو الرئيسية، كتالوج خدمات قابل للبحث
  (78 مدخلًا بحالة شغالة/تحتاج مفتاح/خارجية)، قسم مطورين بمفاتيح API
  (`/api/api-keys`، المفتاح hash فقط) ونقطة `POST /v1/chat/completions`
  متوافقة مع OpenAI و`GET /v1/models`. QR روابط الربط محلي داخل الصفحة
  (qrcode-generator MIT) — الرابط الموقّع ما بيطلع لخدمة خارجية.
- التسجيل الأساسي برقم التلفون فقط (بدون إيميل): `POST /api/register/phone`
  (رقم + اسم + كلمة مرور، +249 افتراضي) يرجع رمز 6 أرقام صالح 10 دقائق
  (hash فقط، حد محاولات 5، rate limit رقم/IP) ورابط
  `t.me/TAKERHOSTSupportbot?start=verify_<code>`. بوت الدعم
  (`auto_reply.py`) بيطلب مشاركة الرقم من تيليغرام ويرسل
  `POST /api/phone/telegram-confirm`؛ لازم رقم تيليغرام يطابق رقم التسجيل.
  الموقع بيتابع `POST /api/register/phone/status` وبيدخل المستخدم تلقائيًا.
  الدخول برقم التلفون + كلمة مرور؛ حسابات الإيميل القديمة شغالة.
  رقم واتساب الأساسي ما بيستخدم أبدًا لإرسال أكواد للعامة.
- المتابعة باستخدام Google: `GET /auth/google/login` +
  `/auth/google/login-callback` بدون رمز تحقق. رابط الرجوع
  `https://agent.takerhost.eu.cc/auth/google/login-callback` اتضاف
  واتحقق في مشروع taker-host-517809 (2026-12-17). سر العميل ما بيدخل
  الـWorker أبدًا: الكود بيتبعت server-to-server لنقطة
  `POST /api/auth/oauth/google/agent-exchange` في باك إند TAKER HOST
  (بيبدّلو بسرّه الموجود ويرجع البروفايل بس)، مصادقة بسر داخلي مشترك
  بيتولّد على السيرفر وبيتحفظ مشفّر AES-GCM في D1 عبر نقطة إعداد لمرة
  واحدة `POST /auth/google/internal-setup` (توكن إعداد مؤقت + انتهاء).
  حالة التفعيل: `GET /auth/google/login/status`.
