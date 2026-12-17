TAKER Router — one endpoint over many free AI models with auto-fallback and tools

# TAKER Router — راوتر الذكاء الاصطناعي المجاني + وكيل بكمبيوتر سحابي

نظام كامل: بوابة واحدة (OpenAI-compatible) وراها كل مزودي وأدوات الذكاء الاصطناعي
المجانية المستخرجة من free-for.dev (41 خدمة) + مزودي TAKER الحاليين
(Cloudflare Workers AI وGroq وDeepSeek)، مع تحويل تلقائي عند الفشل أو انتهاء الحصة،
ووكيل عنده كمبيوتر سحابي خاص بيهو، ومهام متكررة بالعربي.

## المرحلة 1 شغالة (2026-12-17)
- النماذج: Cloudflare Workers AI عبر Worker خاص (`worker/ai-gateway.js`، اسم
  `taker-router-ai`) بـAI binding ومفتاح مشترك في `.env` (`TAKER_ROUTER_AI_KEY`) —
  بدون API token وبدون نسخ مفاتيح يدويًا. النماذج: Qwen2.5 Coder 32B للبرمجة،
  GPT-OSS 120B للعام، Llama 3.2 11B vision للصور.
- التشغيل: `./start.sh` (الراوتر على `PORT`، افتراضي 8787) و`./start-wa-loop.sh`
  (حلقة واتساب). اللوجات والـPID في `logs/`، والبيانات في `data/` و`computer/` —
  كلها خارج Git.
- واتساب (تجربة المالك): البوت بيرد بس في محادثة نفسو («مراسلة نفسك») على رسائل
  تبدأ بـ«بوت:» — مثال: `بوت: كل يوم 8 صباحًا لخص لي أخبار التقنية`.
  ما بيقرأ ولا بيرد على محادثات الزبائن أبدًا، وردودو بتبدأ بـ🤖 عشان ما يرد على نفسو.

## القاعدة الأساسية: بيشتغل حسب الطلب فقط
- الوكيل ما بيعمل أي حاجة من عندو. بيتحرك بس لما المستخدم يطلب (رسالة أو API).
- الاستثناء الوحيد: المهام المتكررة العملها المستخدم بنفسو — بتشتغل في وقتها لأنو هو الأمر بيها،
  ويقدر يوقفها أو يحذفها في أي وقت، وكل تشغيل بيتسجل.
- في الكود: كل تشغيل لازم يكون عندو origin صالح (`user_request` أو `user_scheduled_task`)،
  وغير كده بيترفض (on-demand guard + اختبار).
- وقت الخمول = خمول حقيقي: ما في حلقات بتاكل الحصة، المجدول بيشيك بس على مهام المستخدم المستحقة.
- عمليات الكمبيوتر السحابي بتشتغل بس بطلب المستخدم أو مهمة هو جدولها.

## خطة الإطلاق (بأمر TAKER)
1. **المرحلة 1 (البناء ده):** بوت خاص بـTAKER — راوتر + كل المزودين/الأدوات + كمبيوتر سحابي +
   حسب الطلب + مهام متكررة، جاهز يتوصل ببوت واتساب بتاعو. دخول للمالك فقط.
2. **المرحلة 2 (لاحقًا):** إطلاق للناس تسجل. المعمارية جاهزة من هسي (تحت)، لكن ما في صفحة
   تسجيل شغالة ولا إعلان في المرحلة دي.

## التشغيل
```bash
cp .env.example .env   # املأ المفاتيح العندك بس؛ الفاضي بيتخطى تلقائيًا
node src/server.js     # Node >= 22، بدون أي حزم خارجية
npm test               # 20 اختبار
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

## الراوتر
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
- حدود يومية زي TAKER HOST: مجاني 10 / أساسية 50 / أساسية+ 100 / احترافية 200، البرمجة = 3.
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

## الأمان
- مفتاح API للراوتر ذاتو (`ROUTER_API_KEY`)؛ بدونو، localhost بس.
- الأسرار من البيئة فقط، ما بتتسجل، وبتتخفي من الأخطاء (redaction).
- SSRF guard على fetch_url (IP خاص/metadata/تحويلات)، حد حجم/معدل طلبات،
  ترمنال محبوس ببيئة نظيفة وقائمة ممنوعات.

## جدول التغطية الكامل (41 من free-for.dev + 3 إضافات TAKER)
| الخدمة | النوع | الحالة | متغير البيئة | التسجيل | الحد المجاني |
|---|---|---|---|---|---|
| Google AI Studio | مزود نماذج | محتاج مفتاح | `GOOGLE_AI_API_KEY` | https://aistudio.google.com/ | Gemini Flash 5 req/min, 20/day; Gemma 30/min, 14.4k/day (per source) |
| OpenRouter | بوابة راوتر | محتاج مفتاح | `OPENROUTER_API_KEY` | https://openrouter.ai/models?q=free | Free models (DeepSeek R1/V3, Llama, Moonshot) with rate limits |
| Gonka Broker | مزود نماذج | محتاج مفتاح | `GONKA_API_KEY` + `GONKA_BASE_URL` | https://gonkabroker.com/ | 1M+ free tokens/month, OpenAI-compatible |
| onomeo | بوابة راوتر | محتاج مفتاح | `ONOMEO_API_KEY` + `ONOMEO_BASE_URL` | https://onomeo.com/ | 35 free models, 60 req/5h; Claude/GPT via daily credits; open beta |
| Mediaworkbench.ai | مزود نماذج | محتاج مفتاح | `MEDIAWORKBENCH_API_KEY` + `MEDIAWORKBENCH_BASE_URL` | https://mediaworkbench.ai | 100,000 free words (Azure OpenAI, DeepSeek, Gemini) |
| Lumenfall.ai | أداة وكيل | محتاج مفتاح | `LUMENFALL_API_KEY` + `LUMENFALL_BASE_URL` | https://lumenfall.ai/ | FLUX.1 schnell free forever, unlimited for registered users |
| Pollinations.AI | أداة وكيل | شغال بدون مفتاح | — | https://pollinations.ai/ | Free image API, no signup/API key |
| Hugging Face | مزود نماذج | محتاج مفتاح | `HUGGINGFACE_API_KEY` | https://huggingface.co | Free up to 30k input chars/mo per source (inference credits vary) |
| Azure Cognitive Services | أداة وكيل | محتاج مفتاح | `AZURE_COGNITIVE_KEY` + `AZURE_COGNITIVE_ENDPOINT` | https://azure.microsoft.com/services/cognitive-services/ | Free tier, limited transactions (vision/translator/face/bots) |
| Portkey | بوابة راوتر | محتاج مفتاح | `PORTKEY_API_KEY` | https://portkey.ai/ | 10,000 requests/month gateway + observability |
| Respan | بوابة راوتر | محتاج مفتاح | `RESPAN_API_KEY` + `RESPAN_BASE_URL` | https://www.respan.ai/ | Gateway one format for 200+ models; 100k logs/month |
| Future AGI | بوابة راوتر | محتاج مفتاح | `FUTURE_AGI_API_KEY` + `FUTURE_AGI_BASE_URL` | https://futureagi.com | 100K AI-gateway requests/month + eval/observability |
| Weflayr | بوابة راوتر | محتاج مفتاح | `WEFLAYR_API_KEY` + `WEFLAYR_BASE_URL` | https://weflayr.com/ | OpenAI-compatible gateway free with own provider keys (BYOK) |
| App AI Gateway | بوابة راوتر | موثّق فقط | `APP_AI_GATEWAY_KEY` | https://appaigateway.com/ | 1,000 requests/month, iOS apps only (App Attest) |
| Cohesivity | بوابة راوتر | محتاج مفتاح | `COHESIVITY_API_KEY` + `COHESIVITY_BASE_URL` | https://cohesivity.ai | $5/month AI+search credits, agent backend (hosting/db/storage/LLMs) |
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

## English summary
TAKER Router v1: OpenAI-compatible endpoint over all 41 free-for.dev AI services
(registry-driven adapters, auto-fallback, daily quotas) plus Cloudflare/Groq/DeepSeek;
agent with tools (search, fetch, images, shell, code, files, processes), a persistent
jailed cloud computer, Arabic natural-language recurring tasks, on-demand-only guard,
multi-tenant-ready data model (isolated users, encrypted BYOK, plan limits).
Phase 1 is owner-only; public registration is Phase 2 (checklist above). Zero dependencies, Node >= 22.
