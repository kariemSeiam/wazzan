#!/usr/bin/env python3
"""Draw the 1200x630 share cards from the built home pages. Run after build.py, then build again."""
import os
from pathlib import Path

from playwright.sync_api import sync_playwright

from check import DIST, serve

CARD = """
.top nav,.go,.pick,.out,.record,.lead,main>:not(.hero),footer{display:none!important}
body{width:1200px;height:630px;overflow:hidden;background:var(--brass)}
.wrap{width:1080px!important}.top{padding-top:26px}.brand{font-size:32px}.mark{width:44px;height:44px}
.hero{padding:26px 0 0}.hero .wrap{grid-template-columns:1fr 520px!important;gap:40px;align-items:center}
.say{padding:0!important}h1{font-size:46px!important}[lang=en] h1{font-size:43px!important}.weigh{margin:0}
"""

if __name__ == "__main__":
    base = serve(DIST)
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=os.environ.get("CHROMIUM") or None)
        for lang, path in (("en", "/"), ("ar", "/ar/")):
            page = browser.new_page(viewport={"width": 1200, "height": 630})
            page.goto(base + path)
            page.add_style_tag(content=CARD)
            page.evaluate("document.fonts.ready")
            page.wait_for_timeout(700)
            page.screenshot(path=Path(__file__).parent / f"social-{lang}.png")
        browser.close()
