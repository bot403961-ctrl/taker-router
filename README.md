TAKER AGT (وكيل TAKER) — one endpoint over many free AI models with auto-fallback and tools

<p align="center"><img src="assets/logo-256.png" alt="شعار وكيل TAKER" width="160"></p>

# TAKER AGT — وكيل TAKER، وكيل الذكاء الاصطناعي المجاني + وكيل بكمبيوتر سحابي

نظام كامل: بوابة واحدة (OpenAI-compatible) وراها كل مزودي وأدوات الذكاء الاصطناعي
المجانية المستخرجة من free-for.dev (41 خدمة) + مزودي TAKER الحاليين
(Cloudflare Workers AI وGroq وDeepSeek)، مع تحويل تلقائي عند الفشل أو انتهاء الحصة،
ووكيل عنده كمبيوتر سحابي خاص بيهو، ومهام متكررة بالعربي.

## المرحلة 1 شغالة (2026-12-17)
- النماذج: Cloudflare Workers AI عبر Worker خاص (`worker/ai-gateway.js`، اسم
  `taker-router-ai`) بـAI binding ومفتاح مشترك في `.env` (`TAKER_ROUTER_AI_KEY`) —
  بدون API token وبدون نسخ مفاتيح يدويًا. النماذج: Qwen2.5 Coder 32B للبرمجة،
  GPT-OSS 120B للعام، Llama 3.2 11B vision للصور.
- التشغيل: `./start.sh` (الوكيل على `PORT`، افتراضي 8787) و`./start-wa-loop.sh`
  (حلقة واتساب). اللوجات والـPID في `logs/`، والبيانات في `data/` و`computer/` —
  كلها خارج Git.
- واتساب (تجربة المالك): البوت بيرد في محادثة نفسو («مراسلة نفسك») على **أي رسالة**
  بدون بادئة «بوت:» (البادئة القديمة لسه مقبولة وبتتشال). حماية الحلقة: ردودو بتبدأ
  بـ«🤖 وكيل TAKER:» وبيتجاهل أي رسالة بادئة بيها، وكل رسالة بتتعالج مرة واحدة
  بس بالـid (حالة محفوظة). ما بيقرأ ولا بيرد على محادثات الزبائن أبدًا.

## القاعدة الأساسية: بيشتغل حسب الطلب فقط
- الوكيل ما بيعمل أي حاجة من عندو. بيتحرك بس لما المستخدم يطلب (رسالة أو API).
- الاستثناء الوحيد: المهام المتكررة العملها المستخدم بنفسو — بتشتغل في وقتها لأنو هو الأمر بيها،
  ويقدر يوقفها أو يحذفها في أي وقت، وكل تشغيل بيتسجل.
- في الكود: كل تشغيل لازم يكون عندو origin صالح (`user_request` أو `user_scheduled_task`)،
  وغير كده بيترفض (on-demand guard + اختبار).
- وقت الخمول = خمول حقيقي: ما في حلقات بتاكل الحصة، المجدول بيشيك بس على مهام المستخدم المستحقة.
- عمليات الكمبيوتر السحابي بتشتغل بس بطلب المستخدم أو مهمة هو جدولها.

## خطة الإطلاق (بأمر TAKER)
1. **المرحلة 1 (البناء ده):** بوت خاص بـTAKER — وكيل + كل المزودين/الأدوات + كمبيوتر سحابي +
   حسب الطلب + مهام متكررة، جاهز يتوصل ببوت واتساب بتاعو. دخول للمالك فقط.
2. **المرحلة 2 (الباك-إند جاهز 2026-12-17):** تسجيل عام + لوحة مستخدم + أدمن
   (تحت). الواجهة في `public/`، والنشر/الإعلان قرار منفصل.

## التشغيل
```bash
cp .env.example .env   # املأ المفاتيح العندك بس؛ الفاضي بيتخطى تلقائيًا
node src/server.js     # Node >= 22، بدون أي حزم خارجية
npm test               # 76 اختبار (مرحلة 1 + مرحلة 2 + أدوات إضافية + ربط + تكامل HTTP)
```
على TAKER HOST: شغّلو كتطبيق Node على حساب المالك (بدون انتهاء خطة)،
`PORT` من البيئة، و`ROUTER_HOME` لمجلد الكمبيوتر السحابي، و`ROUTER_DB` لقاعدة SQLite.
الرام المطلوبة صغيرة (عملية Node واحدة، بدون حزم) — مناسبة لحدود الاستضافة الحالية.

## شنو شغال بدون أي مفتاح (متحقق حيًا 2026-12-17)
- توليد صور Pollinations (رابط صورة رجع 200 JPEG فعليًا).
- بحث ويب DuckDuckGo Lite (نتائج حقيقية بالعربي والإنجليزي).
- جلب روابط وقراءة نصها (fetch_url) مع حماية SSRF.
- الكمبيوتر السحابي كامل: ملفات، ترمنال، تشغيل كود Node/Python، عمليات ولوجات.
- إنشاء وإدارة المهام المتكررة بالعربي (تنفيذها محتاج مفتاح نموذج واحد على الأقل).
- **المحادثة/الوكيل محتاجين مفتاح نموذج واحد على الأقل** — الأسهل: OpenRouter أو
  Google AI Studio أو Cloudflare (عندو حساب أصلًا). بدون مفتاح، الخطأ بيرجع بالعربي
  مع قائمة المفاتيح الناقصة وروابط التسجيل.

## الوكيل
- `POST /v1/chat/completions` بصيغة OpenAI، `GET /v1/models`، `GET /v1/providers`، `GET /health`.
- `model: "auto"` بيصنف المهمة (برمجة/عام/رؤية) وبيختار النموذج الأنسب،
  و`auto-code` / `auto-general` / `auto-vision` صريحة، أو `provider/model` مباشرة.
- تحويل تلقائي: لو مزود فشل أو خلصت حصتو اليومية، البعدو بيشتغل.
- تتبع حصة يومية لكل مزود (SQLite، يوم الخرطوم).
- محول عام OpenAI-compatible driven by `providers.json` + محولات خاصة عند الحاجة.
  مزودين عنوان API بتاعهم ما مذكور في المصدر بيحتاجوا `*_BASE_URL` من لوحة تحكمهم —
  مكتوب صراحة في الجدول، ما مخترع.

## الوكيل والأدوات
`POST /v1/agent` — حلقة أدوات (function calling أصلي + بروتوكول ReAct للنمااذج الما بتدعمو)،
حد أقصى للخطوات، ذاكرة محادثة لكل مستخدم.
الأدوات: web_search (Tavily/Brave بمفتاح، وإلا DuckDuckGo)، fetch_url (Firecrawl بمفتاح،
وإلا جلب مباشر)، generate_image (Pollinations بدون مفتاح، Lumenfall بمفتاح)، shell، run_code،
list/read/write/edit/delete_file، start/stop/list_processes، process_log،
transcribe، composio_execute، azure_translate، assetfeed_analyze، claix_query (الأخيرة بمفاتيحها).

### المتصفح — المستوى المتحقق بصراحة
المستوى الحالي: **جلب وقراءة فقط** (fetch + استخراج نص)، ما متصفح حقيقي بيضغط ويسجل دخول.
متصفح headless اختياري لاحقًا لو الرام سمحت، بعلم بيئة — ما مبني هسي وما مدّعى.

## الكمبيوتر السحابي
مساحة دائمة محبوسة (jail) بتعيش بعد إعادة التشغيل:
```
computer/
  home/        بيت الوكيل
  projects/    مشاريعو
  downloads/   تنزيلات
  memory/      ذاكرة/ملفات دائمة
  logs/        لوجات العمليات
  .trash/      نسخ احتياطية قبل الحذف/الكتابة
  users/<id>/  كمبيوتر معزول لكل مستخدم (مرحلة 2)
```
- ترمنال: timeout، حد إخراج، بيئة بيضاء (ما بترث أسرار)، حبس مجلد عمل، قائمة أوامر مدمرة ممنوعة.
- ملفات: list/read/write/edit/delete (حذف = نسخة في .trash أولًا)، رفع/تنزيل عبر API.
- مدير عمليات: تشغيل/إيقاف/قائمة/لوج لبوتات وسيرفرات طويلة.
- **حدود العزل بصراحة:** ده workspace محبوس على سيرفر TAKER HOST، ما VM منفصلة.
  العزل = حبس مسارات + بيئة نظيفة + timeouts + denylist، بنفس مستخدم نظام التشغيل.
  ما في عزل نواة، والشبكة ما مقفولة على مستوى نظام التشغيل.

## المهام المتكررة (درجة أولى، بالعربي)
أمثلة شغالة في المحادثة والـAPI:
- «كل يوم 8 صباحًا لخص لي أخبار التقنية»
- «كل ساعة شيك على موقعي» / «كل 30 دقيقة شيك على السيرفر»
- «كل جمعة ابعت تقرير» / «كل شهر اعمل نسخة احتياطية»
- «وريني مهامي» / «وريني نتائج مهامي» / «أوقف مهمة X» / «شغّل مهمة X» / «احذف مهمة X» / «نفذ مهمة X»
- تأكيد بالعربي مع وقت التشغيل الجاي بتوقيت الخرطوم.
- API: `GET/POST /v1/tasks` (cron أو phrase)، `PATCH/DELETE /v1/tasks/:id`،
  `POST /v1/tasks/:id/pause|resume|run`، `GET /v1/tasks/:id/runs`، `GET /v1/task-runs`.
- موثوقية: منع تداخل، timeout لكل مهمة، تعويض تشغيل فات أثناء التوقف مرة واحدة
  (`TASK_CATCHUP=0` للإيقاف)، سجل فشل بالعربي، وتنبيه لو الحصص خلصت.
- التسليم: نتيجة كل تشغيل بتتخزن وتتقرأ بالـAPI/المحادثة. خطاف تسليم
  (`scheduler.setDeliveryHook`) جاهز لواتساب لاحقًا — ما مزيف، بدون خطاف ما في إرسال.

## المرحلة 2: معمارية جاهزة للإطلاق للناس (ما مبنية كواجهة هسي)
- نموذج بيانات متعدد مستخدمين: جدول users (owner/admin/user)، عزل workspace/ذاكرة/مهام/حصص لكل مستخدم.
- BYOK لكل مستخدم مشفر AES-256-GCM (`BYOK_ENCRYPTION_KEY`)، ما بيظهر ولا بيتسجل،
  ورسائل مفتاح المستخدم ما بتتحسب من حد خطتو. `PUT /v1/users/:id/byok`.
- نموذج Pally (2026-12-17): مجاني تقريبًا بلا حدود — حد أسبوعي سخي يتجدد كل أسبوع (مجاني 1000 / أساسية 3000 / أساسية+ 6000 / احترافية 12000، البرمجة = 3)، تحذير قبل بلوغ الحد، والمحادثة لا تتوقف عند الحد (نموذج أخف). الزائر 5 رسائل تجريبية/يوم.
  المالك/الأدمن بدون حد.
- حماية إساءة: rate limit، حبس لكل مستخدم، denylist أوامر، SSRF guard، حد حجم طلب.
### قائمة تحقق قبل الإطلاق العام
- [ ] تدفق تسجيل (إيميل + كود) وربط حسابات TAKER HOST وخططها فعليًا.
- [ ] قنوات واتساب/تيليجرام لكل مستخدم (ربط، حدود، موافقة) — ما قبل التحقق من شروط المنصات.
- [ ] بوابة خطط ودفع مربوطة بأسعار TAKER HOST الحالية.
- [ ] شروط استخدام وسياسة إساءة خاصة بالوكيل (تنفيذ كود/ترمنال للمستخدمين = خطر لازم حدود أقوى،
      ويفضل عزل حقيقي بحاويات قبل فتح الترمنال للعامة).
- [ ] سعة بصراحة: السيرفر المجاني الحالي (4GiB RAM) بيكفي عشرات المستخدمين النشطين،
      ما آلاف شغالين في نفس الوقت؛ الإطلاق العام محتاج سيرفرات إضافية وقياس حمل فعلي.
- [ ] تحقق حي لكل مزود بمفتاح حقيقي (الأسماء/الحدود بتتغير)، ومراقبة حصص وتنبيهات.
- [ ] نسخ احتياطي لقاعدة البيانات وكمبيوترات المستخدمين واختبار استرجاع.

## المرحلة 2: التسجيل العام ولوحة المستخدم (باك-إند جاهز)
الموقع: `GET /` بيقدم `public/index.html` مع SPA fallback للمسارات بدون امتداد،
وهيدرز أمان (`nosniff`، منع الإطارات، وCSP تحت).

### قرار CSP (مقايضة موثقة)
الواجهة ملف واحد `public/index.html` فيه سكربت وستايل inline، فالـCSP هو:
`default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline';
img-src 'self' data: https:; connect-src 'self'; frame-ancestors 'none'; form-action 'self'`.
- ليه `unsafe-inline` للسكربت/الستايل: بدونها الصفحة ميتة (الـJS كلو inline).
  المقايضة: لو حصل XSS بيقدر ينفذ سكربت inline — عشان كده كل محتوى مستخدم
  بيتهرّب في الواجهة (`esc()`) وفي صفحات الربط من السيرفر (`escHtml`)،
  و`connect-src 'self'` بيمنع تسريب البيانات لأي أصل خارجي، وما في سكربتات
  أو إطارات خارجية مسموحة أصلًا.
- التحسين المستقبلي: نقل JS الواجهة لملف خارجي + nonces، وساعتها نشيل
  `unsafe-inline` نهائيًا.

### الحسابات والجلسات
- `POST /api/register` {username, email, password, terms, website (honeypot)}:
  اسم 3-24 `[a-z0-9_]` (أسماء محجوزة ممنوعة زي taker/admin)، إيميل بصيغة صالحة
  مع حظر نطاقات الإيميل المؤقت الشائعة، كلمة سر ≥8 (scrypt)، موافقة شروط إلزامية،
  honeypot مليان = نجاح مزيف بدون إنشاء حساب، حد تسجيل لكل IP
  (`REGISTER_LIMIT_PER_HOUR`، افتراضي 20). الخطة الافتراضية free.
- **بصراحة: التحقق من ملكية الإيميل ما منفذ** — الخدمة دي ما عندها SMTP/مرسل بريد.
  التسجيل بيتحقق من الصيغة وبيحظر المؤقت بس؛ الإيميل ما مثبت إنو حق المسجل.
  استرجاع كلمة السر بالإيميل بالتالي ما موجود هسي.
- `POST /api/login` {identifier (اسم أو إيميل), password} مع قفل 15 دقيقة بعد
  5 محاولات غلط (`LOGIN_MAX_FAILURES`)، `POST /api/logout`، `GET /api/me`
  (المستخدم + usage_today/limit/remaining + BYOK مقنّع). الجلسة كوكي
  `taker_session` HttpOnly + SameSite=Lax (+Secure خلف https)، التوكن مخزن
  مهشّم SHA-256 في جدول sessions، صلاحية 30 يوم.
- `POST /api/account/password` {current_password, new_password} — بيقفل باقي الجلسات.
- حساب المالك `taker` (مرحلة 1) ما عندو إيميل/كلمة سر، فما بيدخل من الويب؛
  مسارات `/v1/*` بمفتاح API وحلقة واتساب زي ما هي بدون تغيير.

### لوحة المستخدم (جلسة مطلوبة، عزل كامل لكل مستخدم)
- `POST /api/chat` {prompt}: أوامر مهام بالعربي بتتنفذ مباشرة، وغيرها وكيل
  `user_request` بهوية المستخدم الحقيقية (حد الخطة + BYOK بينفرضوا في الوكيل).
  الموقوف مرفوض 403، والمحادثة لا تتوقف عند الحد الأسبوعي. `GET /api/chat/history`.
- مهام: `GET/POST /api/tasks` (cron+prompt أو phrase عربي)،
  `POST /api/tasks/:id/pause|resume|run`، `DELETE /api/tasks/:id`،
  `GET /api/tasks/:id/runs` — ملكية صارمة: مهمة غيرك = 404.
- ملفات كمبيوتر المستخدم المحبوس: `GET /api/files?path`،
  `GET/PUT/DELETE /api/files/content`.
- BYOK: `PUT/DELETE /api/byok` (https عام فقط، مشفر AES-256-GCM، الرد مقنّع)،
  `POST /api/byok/test` فحص حقيقي صغير مع SSRF guard (DNS + IP خاص مرفوض).
  رسائل BYOK ما بتتحسب من حد الخطة.

### الأدمن والمزودين (الـ41 + إضافات TAKER)
- `GET /api/admin/users`، `POST /api/admin/users/:id/suspend` {suspended}،
  `POST /api/admin/users/:id/plan` {plan} — دور admin/owner بس.
  ترقية أدمن: سجّل حساب عادي ثم رقّيه في القاعدة مباشرة، مثال:
  `sqlite3 data/router.db "UPDATE users SET role='admin' WHERE username='اسمك';"`
  (ما في endpoint ترقية — مقصود، سطح هجوم أقل).
- `GET /api/admin/providers`: كل المزودين مع تصنيف تفعيل —
  `live` (جاهز بمفتاح/بدون مفتاح)، `needs_key` (محتاج مفتاح/عنوان)،
  `external` (موثّق فقط أو خطاف مراقبة) — وآخر نتيجة فحص صحي + ملخص عدّاد.
  الدخول بجلسة أدمن/مالك أو هيدر `x-admin-token` = `ADMIN_TOKEN` في `.env`.
- `POST /api/admin/providers/:id/test`: فحص حقيقي أصغر ما يمكن — نموذج/بوابة:
  ping محادثة فعلي؛ أدوات عندها فحص مجاني (Pollinations صورة، Tavily/Brave بحث،
  Firecrawl جلب، Azure ترجمة) بتتفحص فعليًا؛ الباقي بيرجع بصراحة
  `ok:false` «محتاج مفتاح» أو «خارجي/ما في فحص مجاني آمن» — ما في نجاح مزيف.
  النتيجة والوقت والزمن بيتحفظوا في جدول `provider_health`، والأسرار ما بتتسجل.
  «كل الـ41 شغالين» بيتحقق بس لما مفاتيح `needs_key` تتضاف؛ `external`
  (حاسبات/مراقبة) بطبيعتها ما مزودي تشغيل.

## الأمان
- مفتاح API للوكيل ذاتو (`ROUTER_API_KEY`)؛ بدونو، localhost بس.
- الأسرار من البيئة فقط، ما بتتسجل، وبتتخفي من الأخطاء (redaction).
- SSRF guard على fetch_url (IP خاص/metadata/تحويلات)، حد حجم/معدل طلبات،
  ترمنال محبوس ببيئة نظيفة وقائمة ممنوعات.

## جدول التغطية الكامل (41 من free-for.dev + 3 إضافات TAKER)
| الخدمة | النوع | الحالة | متغير البيئة | التسجيل | الحد المجاني |
|---|---|---|---|---|---|
| Google AI Studio | مزود نماذج | محتاج مفتاح | `GOOGLE_AI_API_KEY` | https://aistudio.google.com/ | Gemini Flash 5 req/min, 20/day; Gemma 30/min, 14.4k/day (per source) |
| OpenRouter | بوابة وكيل | محتاج مفتاح | `OPENROUTER_API_KEY` | https://openrouter.ai/models?q=free | Free models (DeepSeek R1/V3, Llama, Moonshot) with rate limits |
| Gonka Broker | مزود نماذج | محتاج مفتاح | `GONKA_API_KEY` + `GONKA_BASE_URL` | https://gonkabroker.com/ | 1M+ free tokens/month, OpenAI-compatible |
| onomeo | بوابة وكيل | محتاج مفتاح | `ONOMEO_API_KEY` + `ONOMEO_BASE_URL` | https://onomeo.com/ | 35 free models, 60 req/5h; Claude/GPT via daily credits; open beta |
| Mediaworkbench.ai | مزود نماذج | محتاج مفتاح | `MEDIAWORKBENCH_API_KEY` + `MEDIAWORKBENCH_BASE_URL` | https://mediaworkbench.ai | 100,000 free words (Azure OpenAI, DeepSeek, Gemini) |
| Lumenfall.ai | أداة وكيل | محتاج مفتاح | `LUMENFALL_API_KEY` + `LUMENFALL_BASE_URL` | https://lumenfall.ai/ | FLUX.1 schnell free forever, unlimited for registered users |
| Pollinations.AI | أداة وكيل | شغال بدون مفتاح | — | https://pollinations.ai/ | Free image API, no signup/API key |
| Hugging Face | مزود نماذج | محتاج مفتاح | `HUGGINGFACE_API_KEY` | https://huggingface.co | Free up to 30k input chars/mo per source (inference credits vary) |
| Azure Cognitive Services | أداة وكيل | محتاج مفتاح | `AZURE_COGNITIVE_KEY` + `AZURE_COGNITIVE_ENDPOINT` | https://azure.microsoft.com/services/cognitive-services/ | Free tier, limited transactions (vision/translator/face/bots) |
| Portkey | بوابة وكيل | محتاج مفتاح | `PORTKEY_API_KEY` | https://portkey.ai/ | 10,000 requests/month gateway + observability |
| Respan | بوابة وكيل | محتاج مفتاح | `RESPAN_API_KEY` + `RESPAN_BASE_URL` | https://www.respan.ai/ | Gateway one format for 200+ models; 100k logs/month |
| Future AGI | بوابة وكيل | محتاج مفتاح | `FUTURE_AGI_API_KEY` + `FUTURE_AGI_BASE_URL` | https://futureagi.com | 100K AI-gateway requests/month + eval/observability |
| Weflayr | بوابة وكيل | محتاج مفتاح | `WEFLAYR_API_KEY` + `WEFLAYR_BASE_URL` | https://weflayr.com/ | OpenAI-compatible gateway free with own provider keys (BYOK) |
| App AI Gateway | بوابة وكيل | موثّق فقط | `APP_AI_GATEWAY_KEY` | https://appaigateway.com/ | 1,000 requests/month, iOS apps only (App Attest) |
| Cohesivity | بوابة وكيل | محتاج مفتاح | `COHESIVITY_API_KEY` + `COHESIVITY_BASE_URL` | https://cohesivity.ai | $5/month AI+search credits, agent backend (hosting/db/storage/LLMs) |
| Arize AX | مراقبة/تقييم | خطاف مراقبة | `ARIZE_API_KEY` | https://arize.com/ | 25k spans + 1GB/month |
| Braintrust | مراقبة/تقييم | خطاف مراقبة | `BRAINTRUST_API_KEY` | https://www.braintrustdata.com/ | 1,000 private eval rows/week |
| Clair | أداة وكيل | موثّق فقط | — | https://askclair.ai/ | Free for students |
| Claix | أداة وكيل | محتاج مفتاح | `CLAIX_API_KEY` + `CLAIX_BASE_URL` | https://www.claix.dev/ | 50 retrieve calls + 1,000 guard checks/month |
| Comet Opik | مراقبة/تقييم | خطاف مراقبة | `OPIK_API_KEY` | https://www.comet.com/site/products/opik/ | Open-source LLM evaluation |
| evalship | مراقبة/تقييم | خطاف مراقبة | `EVALSHIP_API_KEY` | https://evalship.com | 250,000 events/month (1 private repo) |
| Langfuse | مراقبة/تقييم | خطاف مراقبة | `LANGFUSE_SECRET_KEY` | https://langfuse.com/ | 50k observations/month, all features |
| LangWatch | مراقبة/تقييم | خطاف مراقبة | `LANGWATCH_API_KEY` | https://langwatch.ai | 1k traces/month |
| Latitude | مراقبة/تقييم | خطاف مراقبة | `LATITUDE_API_KEY` | https://latitude.so | 20K credits/month |
| Maxim | مراقبة/تقييم | خطاف مراقبة | `MAXIM_API_KEY` | https://www.getmaxim.ai | 10k monthly logs, BYOK evals |
| ReportGPT | مراقبة/تقييم | موثّق فقط | — | https://ReportGPT.app | Free with own API key (writing assistant) |
| telemetry.dev | مراقبة/تقييم | خطاف مراقبة | `TELEMETRY_DEV_API_KEY` | https://telemetry.dev | 10,000 spans/month |
| Transcript LOL | أداة وكيل | محتاج مفتاح | `TRANSCRIPT_LOL_API_KEY` + `TRANSCRIPT_LOL_BASE_URL` | https://transcript.lol/ | 2 transcriptions/day, WhatsApp/Telegram import |
| Zenable | مراقبة/تقييم | موثّق فقط | — | https://zenable.io | 100 MCP tool calls/day, 25 PR reviews/day |
| CometML | كمبيوتر خارجي | موثّق فقط | — | https://www.comet.com/site/ | Free for individuals/academics (MLOps tracking) |
| Maxim AI | مراقبة/تقييم | خطاف مراقبة | `MAXIM_AI_API_KEY` | https://getmaxim.ai/ | Free forever indie/small teams |
| Composio | أداة وكيل | محتاج مفتاح | `COMPOSIO_API_KEY` | https://composio.dev/ | 200+ tool integrations for agents |
| AssetFeed | أداة وكيل | محتاج مفتاح | `ASSETFEED_API_KEY` + `ASSETFEED_BASE_URL` | https://assetfeed.com/models | 100 credits; some browser models free |
| Brave Search API | أداة وكيل | محتاج مفتاح | `BRAVE_SEARCH_API_KEY` | https://brave.com/search/api/ | $5 monthly credits (card required for verification) |
| Tavily AI | أداة وكيل | محتاج مفتاح | `TAVILY_API_KEY` | https://tavily.com/ | 1,000 requests/month, no card |
| Firecrawl | أداة وكيل | محتاج مفتاح | `FIRECRAWL_API_KEY` | https://www.firecrawl.dev/ | 1,000 credits/month, no card |
| Google Colab | كمبيوتر خارجي | موثّق فقط | — | https://colab.research.google.com/ | Free Jupyter notebooks |
| Kaggle | كمبيوتر خارجي | موثّق فقط | — | https://www.kaggle.com/ | 30 GPU hours/week with phone verification |
| Paperspace | كمبيوتر خارجي | موثّق فقط | — | https://www.paperspace.com/ | Free plan: public projects, 5GB storage |
| Deepnote | كمبيوتر خارجي | موثّق فقط | — | https://deepnote.com | Unlimited personal projects, 5GB RAM machines |
| Datalore | كمبيوتر خارجي | موثّق فقط | — | https://datalore.jetbrains.com | 10GB storage, 120 runtime hours/month |
| Cloudflare Workers AI (TAKER existing) (إضافة TAKER) | مزود نماذج | محتاج مفتاح | `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` | https://dash.cloudflare.com/ | 10,000 neurons/day (his existing TAKER AI models) |
| Groq (إضافة TAKER) | مزود نماذج | محتاج مفتاح | `GROQ_API_KEY` | https://console.groq.com/ | Free tier with rate limits (account exists) |
| DeepSeek (إضافة TAKER) | مزود نماذج | محتاج مفتاح | `DEEPSEEK_API_KEY` | https://platform.deepseek.com/ | Low-cost API; free balance varies — verify before relying |

ملاحظات صدق:
- «محتاج مفتاح» = محول حقيقي شغال أول ما المفتاح يتحط؛ المزودين المحتاجين `*_BASE_URL`
  عنوانهم ما كان في المصدر، بيتحط من لوحة تحكمهم بعد التسجيل.
- «خطاف مراقبة» = تصدير traces اختياري (Langfuse أصلي + webhook عام لباقي الأدوات)،
  مقفول افتراضيًا؛ مكتبات SDK الخاصة بكل أداة ما مضمنة (حجم/رام).
- «موثّق فقط» = ما بيتنادى وقت التشغيل (كمبيوترات خارجية، iOS فقط، تطبيقات مستخدم نهائي) —
  موجود في السجل والتوثيق بدون ادعاء تكامل.
- أسماء النماذج والحدود بتتغير عند المزودين؛ كل نموذج قابل للتجاوز بمتغير `<PROVIDER>_MODEL`.

## تكامل المرحلة 2: أدوات إضافية + نظام الربط + الحالة والمراقبة (2026-12-17)

### الأدوات الإضافية داخل الوكيل (32 أداة)
`src/extra-tools.js` مربوطة في `Tools` (`src/tools.js`): تعريفاتها بتندمج في
`definitions()` والتنفيذ بيمرر `userId` الحقيقي (ذاكرة/تقويم/تذكيرات معزولة
لكل مستخدم، تخزينها `data/extra-tools/`). طقس، مواقيت صلاة، عملات (SDG بسعر
`SDG_PER_USD`)، أخبار، ترجمة، CSV/مستندات، ذاكرة، تقويم، أماكن، صور، OCR،
صوت، بريد، تيليجرام، GitHub، webhook/MCP خارجي — اللي محتاج مفتاح بيرجع خطأ
صريح باسم المفتاح ورابط التسجيل. `reminder_create` ما بيقيف عند مواصفة:
بيتعمل مهمة متكررة حقيقية للمستخدم فورًا (callback في `server.js` على مخزن
المهام) وبيرجع `task_created`. الأدمن بيشوف الـ32 في
`GET /api/admin/providers` بفئة `agent-tool-extra` مع حالة جاهزية، وفحصها
من نفس endpoint الاختبار.

### نظام روابط الربط (Connect)
`src/connect.js` مربوط في `server.js` (تخزين `data/connect/`، الأسرار مشفّرة
AES-256-GCM وما بتظهر إلا مقنّعة؛ سر الويبهوك وتوكن MCP بيظهروا مرة واحدة).
`PUBLIC_BASE_URL` بيحدد أصل الروابط، وبدونو بيشتق من هيدر الطلب.
- جلسة مستخدم: `POST /api/connections/link` {type,service,ttlMinutes} →
  رابط+كود+QR payload؛ `GET /api/connections` (+كتالوج الخدمات)؛
  `DELETE /api/connections/:id`؛ `GET /api/connections/audit`.
- `POST /api/connections/webhook` {name} → رابط+سر مرة واحدة؛ الاستقبال
  `POST /hooks/:id` بيتحقق توقيع HMAC-SHA256 (هيدر `x-taker-signature` أو
  `x-hub-signature-256`) وبيسجل الحدث، غلط التوقيع = 401.
- `POST /api/connections/mcp` → رابط+توكن مرة واحدة؛ `POST /mcp` بتوكن
  Bearer: JSON-RPC `initialize`/`ping`/`tools/list` (الأدوات الإضافية +
  chat/list_connections/call_rest_tool) و`tools/call` للأدوات الإضافية
  مقيدة بصاحب التوكن (ما في shell/ملفات عبر MCP).
- REST مخصص: `POST /api/connections/rest`،
  `POST /api/connections/rest/:id/test`،
  `POST /api/connections/rest/:id/call` {endpoint,params} (SSRF guard).
- صفحة الربط `GET /connect/:code` عربية صغيرة: نوع الخدمة/الصلاحيات/الانتهاء؛
  `api_key` فورم آمن بيبعت لـ`POST /connect/:code/complete` (استعمال واحد
  بينفرض في الوحدة)، `oauth` زر لـ`GET /auth/:service/start?code=` ثم
  `GET /auth/:service/callback` (state موقّع + إلغاء الرابط بعد النجاح =
  استعمال واحد). لو تطبيق OAuth ما مضبوط (`GOOGLE_CLIENT_ID/SECRET` أو
  `GITHUB_CLIENT_ID/SECRET`) الصفحة بترجع خطأ إعداد صريح مع رابط الرجوع
  المطلوب إضافته — ما في تدفق وهمي. روابط الرجوع:
  `<PUBLIC_BASE_URL>/auth/google/callback` و`/auth/github/callback` لازم
  تتضاف في تطبيقات OAuth الموجودة لـTAKER HOST.
- أمر محادثة: «اصنع لي رابط ربط GitHub» / «اربطني بي Tavily» بيشتغل في
  لوحة التحكم (`/api/chat`) وفي واتساب المالك (`/v1/agent`، مستخدم `taker`)؛
  الويبهوك وMCP بيتنشئوا فورًا والسر/التوكن بيظهروا في الرد مرة واحدة.
- الواجهة: تبويب «الاتصالات» في اللوحة (قائمة، إنشاء رابط بالخدمة،
  ويبهوك/MCP/REST، قطع اتصال، آخر أحداث التدقيق).

### الحالة والموثوقية
- `GET /status` عام: uptime، إصدار، مزودون/أدوات جاهزة، المجدول،
  الكمبيوتر/القاعدة، وعمر نبضة حلقة واتساب (`logs/wa-heartbeat.json`،
  الحلقة بتكتبها كل 30 ثانية؛ حية لو العمر < 90 ثانية). تبويب الاستخدام
  في اللوحة بيعرضها.
- `scripts/watchdog.sh`: إعادة تشغيل عند الانهيار بتراجع أسي 2→60 ثانية
  (بيتصفّر بعد تشغيل مستقر ≥60 ثانية)، تدوير لوج عند 5MiB، وإيقاف نظيف
  للابن عند SIGTERM. `start.sh`/`start-wa-loop.sh` بيشغّلوا تحت المراقب
  (ملف الـPID = المراقب، وابن العملية في `logs/<name>.child.pid`).
  `scripts/status.sh` بيطبع الـPIDs و`/health` و`/status` وعمر النبضة.

## English summary
وكيل TAKER v1: OpenAI-compatible endpoint over all 41 free-for.dev AI services
(registry-driven adapters, auto-fallback, daily quotas) plus Cloudflare/Groq/DeepSeek;
agent with tools (search, fetch, images, shell, code, files, processes), a persistent
jailed cloud computer, Arabic natural-language recurring tasks, on-demand-only guard,
multi-tenant-ready data model (isolated users, encrypted BYOK, plan limits).
Phase 1 is owner-only; public registration is Phase 2 (checklist above). Zero dependencies, Node >= 22.
