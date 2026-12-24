#!/usr/bin/env python3
"""Build the site into site/dist. Standard library only.

    python3 site/build.py            # preview: every page says noindex
    python3 site/build.py --live     # the public build

What the pages show of a run comes from site/demo.json, recorded by scripts/demo.ts. The guides are README.md
and docs/GUIDE.ar.md.
"""
import argparse
import hashlib
import html
import json
import re
import shutil
from pathlib import Path

SITE = Path(__file__).resolve().parent
ROOT = SITE.parent
DIST = SITE / "dist"
NAME = "Wazzan"
HOST = "https://wazzan.kariem.dev"
REPO = "https://github.com/kariemSeiam/wazzan"
DEMO = json.loads((SITE / "demo.json").read_text())
esc = html.escape

T = {
    "en": {
        "dir": "ltr", "home": "/", "guide": "/guide/", "other": ("ar", "عربي", "/ar/", "/ar/guide/"),
        "title": f"{NAME}: agents take the work, your machine checks it",
        "desc": "A work queue for cloud agents. The agent works in a sealed box on your machine, and your own checks decide whether the work passes.",
        "skip": "Skip to content", "guide_word": "Guide", "guide_title": f"{NAME} guide",
        "h1": "Agents take the work<br>Your machine checks it",
        "lead": "Give a job to an agent that lives in the cloud. It works in a sealed box on your machine, and your own checks decide whether the work passes.",
        "cta": "Read the guide", "source": "Source on GitHub",
        "scale": "The agent's claim against the measured result", "first": "First delivery", "second": "Second delivery",
        "says": "The agent says", "measured": "Your check measured", "wrong_note": "It goes back with this output", "right_note": "Now you can review it",
        "claims": (DEMO["wrong"]["says"], DEMO["right"]["says"]),
        "record": "Recorded from the demo in the repository. The agent’s side is scripted. The box, the check and the output are real.",
        "steps_h": "One job, from your file<br>to your yes",
        "steps": [
            ("You write the job", "What to do, how you will know it is finished, and the commands that check it."),
            ("The agent takes it", "It connects over MCP and gets one brief with a lease, so two runs cannot overwrite each other."),
            ("It works in a box", "It gets its own copy of your repository. When it stops halfway, its notes wait for the next run."),
            ("Your checks run", "They run on a fresh clone of the delivered commit, in a second box the agent never enters."),
            ("You decide", "Read the diff, then accept it and fetch the branch, or send it back with a lesson for the next brief."),
        ],
        "refuse_h": "“Done” is not enough<br>to hand it in",
        "refuse_p": "The agent tried to deliver before it committed anything. This is the answer it got.",
        "box_h": "What the agent can reach",
        "yes_h": "Inside the box", "no_h": "Outside it",
        "yes": ["Its own copy of the repository", "The brief, with your checks in it", "A folder for proof files", "The programs in <code>/usr</code>, read only"],
        "no": ["Your home folder and other files", "Your environment and its keys", "The network, unless you open it", "The clone your checks run in"],
        "box_p": "The test suite tries to get out: host files, planted links, git config that runs code, and the network.",
        "limits_h": "Know this before you use it",
        "limits": [
            "It is early software and runs on Linux only.",
            "Claude Code finished a real job through it: names and projects for agents in this repository. The first delivery passed the checks, came back from review, and was fixed. No agent in the cloud has done it yet.",
            "The box is bubblewrap on your kernel, not a virtual machine.",
            "Memory and processes are capped for each command. Disk has no quota per job, only a floor your machine keeps free.",
            "The server cannot wake an agent. The agent comes when you ask it or on its own schedule.",
        ],
        "start_h": "Start with one small job", "start_p": "You need Linux with systemd, Bun, git and bubblewrap.", "copy": "Copy", "copied": "Copied",
        "foot": f'{NAME} is MIT licensed and made by <a href="https://kariem.dev">Kariem Seiam</a>. The name is Arabic for the one who weighs.',
    },
    "ar": {
        "dir": "rtl", "home": "/ar/", "guide": "/ar/guide/", "other": ("en", "English", "/", "/guide/"),
        "title": f"{NAME}: الـ agent ياخد الشغل، وجهازك يراجعه",
        "desc": "طابور شغل للـ agents اللي عايشة في الـ cloud. الـ agent بيشتغل جوه صندوق مقفول على جهازك، واختباراتك هي اللي بتقول الشغل نجح ولا لأ.",
        "skip": "روح للمحتوى", "guide_word": "الدليل", "guide_title": f"دليل {NAME}",
        "h1": "الشغل على الـ agent<br>والميزان عندك",
        "lead": "ادّي الشغلانة لـ agent عايش في الـ cloud. هيشتغل جوه صندوق مقفول على جهازك، واختباراتك هي اللي هتقول الشغل نجح ولا لأ.",
        "cta": "اقرا الدليل", "source": "الكود على GitHub",
        "scale": "كلام الـ agent قدام النتيجة المقاسة", "first": "التسليم الأول", "second": "التسليم التاني",
        "says": "الـ agent بيقول", "measured": "اختبارك قاس", "wrong_note": "الشغل بيرجعله ومعاه النتيجة دي", "right_note": "دلوقتي تقدر تراجعه",
        "claims": ("ضفت الخصم. كله شغال وكل الاختبارات ناجحة.", "الخصم بقى يبدأ من عشر قطع، مش حداشر."),
        "record": "متسجل من التجربة اللي في الـ repo، وكلام الـ agent مترجم. دور الـ agent مكتوب بسكريبت، لكن الصندوق والاختبار والنتيجة حقيقيين.",
        "steps_h": "رحلة الشغلانة<br>من ملفك لموافقتك",
        "steps": [
            ("إنت بتكتب الشغلانة", "المطلوب إيه، وهتعرف إزاي إنه خلص، والأوامر اللي هتختبره."),
            ("الـ agent بياخدها", "بيدخل عن طريق MCP وياخد شغلانة واحدة بحجز مؤقت، فمفيش اتنين يبوّظوا شغل بعض."),
            ("بيشتغل جوه الصندوق", "معاه نسخة لوحده من الـ repo. ولو وقف في النص، ملاحظاته بتستنى اللي بعده."),
            ("اختباراتك بتشتغل", "على نسخة نضيفة من الـ commit اللي اتسلّم، في صندوق تاني الـ agent ما بيدخلوش."),
            ("القرار ليك", "اقرا التعديلات، واقبل الشغل وخد الـ branch، أو رجّعه ومعاه درس للشغلانة اللي بعدها."),
        ],
        "refuse_h": "كلمة «خلصت»<br>مش كفاية للتسليم",
        "refuse_p": "الـ agent حاول يسلّم قبل ما يعمل أي commit. ده الرد اللي جاله.",
        "box_h": "الـ agent يوصل لإيه",
        "yes_h": "جوه الصندوق", "no_h": "بره الصندوق",
        "yes": ["نسخته من الـ repo", "تفاصيل الشغلانة واختباراتك", "فولدر لملفات الإثبات", "البرامج اللي في <code dir=\"ltr\">/usr</code>، قراءة بس"],
        "no": ["ملفاتك وفولدراتك التانية", "متغيرات جهازك ومفاتيحها", "الإنترنت، إلا لو فتحته", "النسخة اللي اختباراتك بتشتغل عليها"],
        "box_p": "الاختبارات نفسها بتحاول تهرب من الصندوق: ملفات الجهاز، ولينكات مزروعة، وإعدادات git بتشغّل كود، والإنترنت.",
        "limits_h": "اعرف ده قبل ما تستخدمه",
        "limits": [
            "لسه في أوله، وشغال على Linux بس.",
            "Claude Code خلّص بيه شغلانة حقيقية: أسماء الـ agents ومشاريعهم في المشروع ده نفسه. أول تسليم عدّى من الفحوصات، ورجع من المراجعة، واتصلّح. لسه مفيش agent في الـ cloud عملها.",
            "الصندوق معمول بـ bubblewrap على نفس الـ kernel بتاعك، مش جهاز وهمي.",
            "الرام والعمليات ليهم حد لكل أمر. المساحة ملهاش حصة لكل شغلانة، بس جهازك بيحتفظ بجزء فاضي.",
            "السيرفر ما يقدرش يصحّي الـ agent. هو بييجي لما تطلب منه أو في مواعيده.",
        ],
        "start_h": "ابدأ بشغلانة صغيرة", "start_p": "محتاج Linux عليه systemd، و Bun و git و bubblewrap.", "copy": "انسخ", "copied": "اتنسخ",
        "foot": f'<bdi>{NAME}</bdi> برخصة MIT، من عمل <a href="https://kariem.dev">كريم صيام</a>. الاسم من «وزّان»، اللي بيوزن.',
    },
}

START = f"""git clone {REPO}
cd {NAME.lower()} && bun install
alias {NAME.lower()}="bun $PWD/src/cli.ts"
{NAME.lower()} init"""

BEAM = """<svg class="beam" viewBox="0 0 400 92" aria-hidden="true">
<path class="post" d="M200 36V92"/><g class="arm"><path d="M92 36H308"/><circle cx="100" cy="36" r="6"/><circle cx="300" cy="36" r="6"/><path class="needle" d="M200 36V8"/></g>
<circle class="pivot" cx="200" cy="36" r="11"/></svg>"""
MARK = '<svg class="mark" viewBox="0 0 32 32" aria-hidden="true"><path d="M4 9l24 5M16 11.5V29M7 10v7M25 13.500v9"/><path class="pan" d="M2.500 17h9M20.500 22.500h9"/></svg>'


def digits(n: int, lang: str) -> str:
    return str(n).translate(str.maketrans("0123456789", "٠١٢٣٤٥٦٧٨٩")) if lang == "ar" else str(n)


def inline(s: str) -> str:
    s = esc(s, quote=False)
    s = re.sub(r"`([^`]+)`", r'<code dir="ltr">\1</code>', s)
    s = re.sub(r"\*\*([^*]+)\*\*", r"<strong>\1</strong>", s)
    return re.sub(r"\[([^\]]+)\]\(([^)]+)\)", r'<a href="\2">\1</a>', s)


def markdown(src: str) -> str:
    """The subset the two guides use. Anything else raises, so a page never shows raw markup."""
    out, lines, i = [], src.strip().split("\n"), 0
    while i < len(lines):
        l = lines[i]
        if not l.strip():
            i += 1
        elif l.startswith("```"):
            j = lines.index("```", i + 1)
            out.append(f'<pre dir="ltr" tabindex="0"><code>{esc(chr(10).join(lines[i + 1:j]))}</code></pre>')
            i = j + 1
        elif m := re.match(r"(#{1,3}) (.+)", l):
            n = len(m[1])
            out.append(f"<h{n}>{inline(m[2])}</h{n}>")
            i += 1
        elif l.startswith("|"):
            rows = []
            while i < len(lines) and lines[i].startswith("|"):
                rows.append([c.strip() for c in lines[i].strip("|").split("|")])
                i += 1
            head = "".join(f"<th>{inline(c)}</th>" for c in rows[0])
            body = "".join("<tr>" + "".join(f"<td>{inline(c)}</td>" for c in r) + "</tr>" for r in rows[2:])
            out.append(f"<table><thead><tr>{head}</tr></thead><tbody>{body}</tbody></table>")
        elif l.startswith(">"):
            block = []
            while i < len(lines) and lines[i].startswith(">"):
                block.append(lines[i][1:].strip())
                i += 1
            out.append(f"<blockquote><p>{inline(' '.join(b for b in block if not b.startswith('[!')))}</p></blockquote>")
        elif m := re.match(r"(- |\d+\. )", l):
            tag, items = ("ul" if m[1] == "- " else "ol"), []
            while i < len(lines) and re.match(r"(- |\d+\. )", lines[i]):
                items.append("<li>" + inline(re.sub(r"^(- |\d+\. )", "", lines[i])) + "</li>")
                i += 1
            out.append(f"<{tag}>{''.join(items)}</{tag}>")
        elif re.match(r"[<!]|\s", l):
            raise SystemExit(f"markdown the site cannot render: {l!r}")
        else:
            out.append(f"<p>{inline(l)}</p>")
            i += 1
    return "\n".join(out)


def page(lang: str, path: str, title: str, body: str, live: bool, css: str) -> None:
    t = T[lang]
    guide = path.endswith("guide/")
    code, label, home, guide_url = t["other"]
    twin = guide_url if guide else home
    en, ar = (path, twin) if lang == "en" else (twin, path)
    robots = "" if live else '<meta name="robots" content="noindex">'
    doc = f"""<!doctype html>
<html lang="{lang}" dir="{t['dir']}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{esc(title)}</title>
<meta name="description" content="{esc(t['desc'])}">{robots}
<link rel="canonical" href="{HOST}{path}">
<link rel="alternate" hreflang="en" href="{HOST}{en}"><link rel="alternate" hreflang="ar" href="{HOST}{ar}">
<meta property="og:title" content="{esc(title)}"><meta property="og:description" content="{esc(t['desc'])}">
<meta property="og:url" content="{HOST}{path}"><meta property="og:type" content="website"><meta property="og:image" content="{HOST}/social-{lang}.png">
<meta name="twitter:card" content="summary_large_image"><meta name="theme-color" content="#f4bc3a">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<link rel="preload" href="/fonts/kufam-700-900.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/{css}">
</head>
<body>
<a class="skip" href="#main">{t['skip']}</a>
<header class="top"><div class="wrap">
<a class="brand" href="{t['home']}">{MARK}<span>{NAME}</span></a>
<nav><a href="{t['guide']}"{' aria-current="page"' if guide else ''}>{t['guide_word']}</a><a class="gh" href="{REPO}">GitHub</a><a href="{twin}" lang="{code}" hreflang="{code}">{label}</a></nav>
</div></header>
<main id="main">
{body}
</main>
<footer><div class="wrap"><p>{t['foot']}</p></div></footer>
</body>
</html>
"""
    target = DIST / path.strip("/") / "index.html"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(doc)


def home(lang: str) -> str:
    t = T[lang]
    tail = lambda d: "\n".join(x for x in d["output"].split("\n") if re.match(r"FAIL:|AssertionError|Ran |OK|FAILED", x))
    wrong_value = DEMO["wrong"]["output"].split("AssertionError: ")[1].split("\n")[0].replace("!=", "≠")
    run = lambda d, cls: f'<pre class="{cls}" dir="ltr" tabindex="0"><code>$ {esc(d["cmd"])}\n{esc(tail(d))}\nexit {d["exit"]}</code></pre>'
    steps = "".join(
        f'<li><span class="n" aria-hidden="true">{digits(i, lang)}</span><div><h3>{h}</h3><p>{p}</p></div></li>' for i, (h, p) in enumerate(t["steps"], 1))
    items = lambda xs: "".join(f"<li>{x}</li>" for x in xs)
    return f"""<section class="hero"><div class="wrap">
<div class="say"><h1>{t['h1']}</h1><p class="lead">{t['lead']}</p>
<p class="go"><a class="btn" href="{t['guide']}">{t['cta']}</a><a class="more" href="{REPO}">{t['source']}</a></p></div>
<form class="scale" aria-label="{esc(t['scale'])}">
<div class="pick"><input type="radio" name="run" id="r1" checked><label for="r1">{t['first']}</label><input type="radio" name="run" id="r2"><label for="r2">{t['second']}</label></div>
<div class="weigh">{BEAM}
<div class="pan claim"><b>{t['says']}</b><p class="w">{t['claims'][0]}</p><p class="r">{t['claims'][1]}</p></div>
<div class="pan fact"><b>{t['measured']}</b><p class="w big bad" dir="ltr">{esc(wrong_value)}</p><p class="r big" dir="ltr">OK</p><small class="w">{t['wrong_note']}</small><small class="r">{t['right_note']}</small></div>
</div>
<div class="out">{run(DEMO['wrong'], 'w')}{run(DEMO['right'], 'r')}</div>
<p class="record">{t['record']}</p>
</form>
</div></section>
<section class="wrap steps"><h2>{t['steps_h']}</h2><ol>{steps}</ol></section>
<section class="wrap refuse"><div><h2>{t['refuse_h']}</h2><p>{t['refuse_p']}</p></div><pre dir="ltr" tabindex="0"><code>{esc(DEMO['refusal'])}</code></pre></section>
<section class="wrap box"><h2>{t['box_h']}</h2><div class="cols"><div class="in"><h3>{t['yes_h']}</h3><ul>{items(t['yes'])}</ul></div><div class="ex"><h3>{t['no_h']}</h3><ul>{items(t['no'])}</ul></div></div><p>{t['box_p']}</p></section>
<section class="wrap limits"><h2>{t['limits_h']}</h2><ul>{items(t['limits'])}</ul></section>
<section class="start"><div class="wrap"><div><h2>{t['start_h']}</h2><p>{t['start_p']}</p><p class="go"><a class="btn" href="{t['guide']}">{t['cta']}</a></p></div>
<div class="cmd"><pre dir="ltr" tabindex="0"><code id="cmd">{esc(START)}</code></pre><button type="button" data-done="{t['copied']}">{t['copy']}</button></div></div></section>
<script>
const b=document.querySelector(".cmd button"),w=b.textContent;
b.onclick=()=>navigator.clipboard.writeText(document.getElementById("cmd").textContent).then(()=>{{b.textContent=b.dataset.done;setTimeout(()=>b.textContent=w,1600)}});
</script>"""


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--live", action="store_true", help="allow search engines")
    live = ap.parse_args().live
    shutil.rmtree(DIST, ignore_errors=True)
    DIST.mkdir()
    shutil.copytree(SITE / "fonts", DIST / "fonts")
    style = (SITE / "site.css").read_text()
    css = f"site.{hashlib.sha256(style.encode()).hexdigest()[:8]}.css"
    (DIST / css).write_text(style)
    (DIST / "icon.svg").write_text((SITE / "icon.svg").read_text())
    for f in SITE.glob("social-*.png"):
        shutil.copy(f, DIST)
    guides = {"en": ROOT / "README.md", "ar": ROOT / "docs/GUIDE.ar.md"}
    for lang, t in T.items():
        page(lang, t["home"], t["title"], home(lang), live, css)
        page(lang, t["guide"], t["guide_title"], f'<article class="wrap guide">{markdown(guides[lang].read_text())}</article>', live, css)
    page("en", "/404/", "Page not found", f'<section class="wrap guide"><h1>This page is not here</h1><p><a href="/">{NAME} home</a></p><p lang="ar" dir="rtl"><a href="/ar/">الصفحة دي مش موجودة. ارجع للرئيسية</a></p></section>', False, css)
    (DIST / "404/index.html").rename(DIST / "404.html")
    (DIST / "404").rmdir()
    urls = [T[l][k] for l in T for k in ("home", "guide")]
    (DIST / "robots.txt").write_text(f"User-agent: *\nAllow: /\nSitemap: {HOST}/sitemap.xml\n" if live else "User-agent: *\nDisallow: /\n")
    (DIST / "sitemap.xml").write_text('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
                                      + "".join(f"<url><loc>{HOST}{u}</loc></url>" for u in urls) + "</urlset>\n")
    print(f"built {len(urls)} pages, {'live' if live else 'preview (noindex)'}")


if __name__ == "__main__":
    main()
