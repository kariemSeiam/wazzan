# دليل Wazzan

بتدّي الشغلانة لـ agent عايش في الـ cloud. هو بيشتغل جوه صندوق مقفول على جهازك، واختباراتك هي اللي بتقول الشغل نجح ولا لأ.

> لسه في أوله، وشغال على Linux بس. Claude Code خلّص بيه شغلانة حقيقية: أسماء الـ agents ومشاريعهم في المشروع ده نفسه. أول تسليم عدّى من الفحوصات، ورجع من المراجعة، واتصلّح. لسه مفيش agent في الـ cloud عملها.

## المشكلة

بتطلب من الـ agent تعديل، فيرد: «كله شغال وكل الاختبارات ناجحة». ده كلام، ولسه عليك تتأكد إنه صح.

ده تشغيل متسجل من `examples/shop`: خصم 10% من أول عشر قطع. دور الـ agent مكتوب بسكريبت، لكن الصندوق والاختبار والنتيجة حقيقيين.

```text
The agent says: Discount added. Everything works and all tests pass.

FAIL (1)  python3 -m unittest -q tests.test_price
FAIL: test_ten_percent_off_from_ten_pieces
AssertionError: 200 != 180
```

الشغلانة رجعت للـ agent ومعاها النتيجة دي. التسليم التاني نجح، وساعتها بس بقى ينفع صاحبها يقبلها.

## بتشتغل إزاي

1. **بتكتب الشغلانة.** المطلوب، وهتعرف إزاي إنه خلص، والأوامر اللي هتختبره.
2. **الـ agent بياخدها** عن طريق MCP. بياخد شغلانة واحدة بحجز مؤقت، فمفيش اتنين يبوّظوا شغل بعض.
3. **بيشتغل جوه صندوق** معمول بـ [bubblewrap](https://github.com/containers/bubblewrap). شايف نسخته من الـ repo، ومش شايف ملفاتك، ومفيش إنترنت إلا لو فتحته.
4. **بيسلّم.** لو ناقص commit أو دليل، أو غيّر ملف محمي، التسليم بيترفض ومعاه قايمة باللي ناقص.
5. **اختباراتك بتشتغل** في صندوق تاني، على نسخة نضيفة من الـ commit اللي اتسلّم.
6. **إنت بتراجع.** اقرا التعديلات، وبعدها اقبل الشغل أو رجّعه. لو هترجّعه لازم تكتب درس، والدرس بيظهر في الشغلانة اللي بعدها في نفس المشروع.
7. **بتاخد الشغل.** المقبول بينزل في الـ repo بتاعك على branch اسمه `job/<id>`. مفيش merge ولا push بيحصل من وراك.

## جرّبه

محتاج Linux عليه systemd و [Bun](https://bun.sh) و git و `bwrap`. من نسخة من الـ repo:

```bash
bun install
alias wazzan="bun $PWD/src/cli.ts"
wazzan init
```

اكتب الشغلانة في `job.json`:

```json
{
  "title": "Ten percent off from ten pieces",
  "project": "shop",
  "kind": "build",
  "why": "Wholesale buyers ask for it every day",
  "do": "Give 10% off a line when its quantity is 10 or more.",
  "done_when": ["ten pieces get the discount, nine do not"],
  "checks": ["python3 -m unittest -q tests.test_price"],
  "protect": ["tests"],
  "repo": "/path/to/your/repo"
}
```

وبعدها:

```bash
wazzan add job.json
wazzan serve
```

## وصّل الـ agent

السيرفر بيسمع على `127.0.0.1:3737` بس. علشان agent في الـ cloud يوصله، حط قدامه HTTPS reverse proxy أو tunnel، وقول للسيرفر عنوانه:

```bash
wazzan serve --url https://queue.example.com
wazzan connect my-agent
```

أمر `connect` بيطلّع كود دخول مرة واحدة. في Claude ضيف custom connector بالعنوان `https://queue.example.com/mcp`، واكتب الكود لما يطلبه. وبعدها قول للـ agent:

> خد الشغلانة اللي عليها الدور، اعملها، وسلّمها. لو مفيش شغل، اقف.

الـ agent بيشوف أربع أدوات: `take` و `run` و `note` و `deliver`.

### أكتر من agent، ولكل واحد مشاريعه

كل agent له اسم وكود لوحده. الاسم بيتكتب في تاريخ كل شغلانة لمسها (`wazzan show` بيطبعه)، والـ agent اللي خد الشغلانة هو بس اللي يقدر يستخدم الـ lease بتاعها. والـ session بتاعة الـ agent محدش غيره يستخدمها.

من غير تحديد، الـ agent بياخد شغل من كل المشاريع. علشان تحصره في مشاريع معينة:

```bash
wazzan connect my-agent --projects shop,bank   # المشاريع دي بس
wazzan connect my-agent                        # كود جديد، ونفس المشاريع
wazzan connect my-agent --projects '*'         # كل المشاريع تاني
wazzan disconnect my-agent                     # شيل الـ agent
```

لو عملت `connect` تاني بيطلع كود جديد والكود القديم بيبطل. القايمة بتتقري من جديد مع كل نداء، فمفيش restart، ولو الـ agent خسر مشروع مايقدرش يكمّل شغلانة فيه. ولو قايمة `projects` في `access.json` باظت (مش قايمة أسماء مش فاضية) الـ agent ده بيترفض خالص، ومبياخدش صلاحية أكتر. أمر `disconnect` بيشيل الـ agent وكوده والـ tokens بتاعته. و`master` هو اسم مفتاح السيرفر، فماينفعش تستخدمه.

## راجع الشغل

```bash
wazzan show j_32f03281
wazzan diff j_32f03281
wazzan review j_32f03281 accept "read the diff"
wazzan review j_32f03281 changes "nine pieces got it too" --lesson "Test both sides of a limit"
wazzan fetch j_32f03281
```

## خانات الشغلانة

| الخانة | معناها |
|---|---|
| `kind` | `build` لكود في repo، و `study` لتقرير مكتوب |
| `checks` | أوامر لازم ترجّع 0، والـ agent بيشوفها |
| `protect` | ملفات ممنوع التسليم يغيّرها، زي الاختبارات |
| `must_not` | الممنوعات، بالكلام |
| `network` | `true` بتفتح الإنترنت للـ agent وللاختبارات |
| `min_evidence` | عدد ملفات الإثبات المطلوبة، والعادي 1 |
| `priority` | الرقم الأعلى دوره قبل غيره |

الاختبارات بتشتغل من غير إنترنت. لو محتاجة مكتبات، خليها جوه الـ repo، أو افتح `network`، أو ضيف الأدوات للقراءة بس عن طريق `WAZZAN_TOOLCHAINS=/path/to/toolchain`.

## الحدود

- الصندوق معمول بـ bubblewrap على نفس الـ kernel بتاعك، مش جهاز وهمي. ثغرة في الـ kernel تقدر تخرج منه.
- كل أمر ليه 2048 ميجا رام، ومنهم `/tmp`، و 512 عملية. تقدر تغيّرهم بـ `WAZZAN_MEMORY_MB` و `WAZZAN_PROCESSES`.
- مفيش حصة مساحة لكل شغلانة. الأمر بيتقفل لو الفاضي على جهازك قل عن 2048 ميجا، أو الرقم اللي تحطه في `WAZZAN_DISK_FLOOR_MB`.
- أنظمة زي Ubuntu 24.04 ممكن تمنع الصندوق للمستخدم العادي. أمر `wazzan init` بيجرّبه ويقولك السبب.
- لو فتحت `network`، الـ agent يقدر يبعت لبره أي حاجة في نسخته من الـ repo.
- احمي الاختبارات اللي بتعتمد عليها. النتيجة على قد الاختبار اللي كتبته.
- السيرفر ما يقدرش يصحّي الـ agent. هو بييجي لما تطلب منه أو في مواعيده.
