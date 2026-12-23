#!/usr/bin/env python3
"""Open the built site in Chromium and fail on what a visitor would notice. Needs playwright; CHROMIUM may name a browser binary.

    python3 site/build.py && python3 site/check.py [screenshot directory]
"""
import functools
import http.server
import os
import sys
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

DIST = Path(__file__).resolve().parent / "dist"
PAGES = ["/", "/ar/", "/guide/", "/ar/guide/"]
PROBE = """() => {
  const out = [], W = document.documentElement.clientWidth;
  if (document.documentElement.scrollWidth > W) out.push('page scrolls sideways: ' + document.documentElement.scrollWidth + ' > ' + W);
  for (const e of document.querySelectorAll('main *, header *, footer *')) {
    const r = e.getBoundingClientRect();
    if (r.width && !e.closest('svg') && !e.closest('.pick input') && (r.left < -1 || r.right > W + 1)) out.push('outside the page: ' + e.tagName + '.' + e.className);
  }
  for (const e of document.querySelectorAll('nav a, .btn, .more, .pick label, button, .brand')) {
    const r = e.getBoundingClientRect(); if (r.width && r.height < 44) out.push('small target: ' + e.textContent.trim() + ' ' + r.height);
  }
  for (const h of document.querySelectorAll('h1,h2,h3')) {
    if (/[.]\\s*$/.test(h.textContent)) out.push('heading ends with a period: ' + h.textContent);
    const range = document.createRange(), tops = [];
    const walk = document.createTreeWalker(h, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) for (const m of walk.currentNode.data.matchAll(/\\S+/g)) {
      range.setStart(walk.currentNode, m.index); range.setEnd(walk.currentNode, m.index + m[0].length);
      const r = range.getBoundingClientRect(); tops.push((r.top + r.bottom) / 2);
    }
    const last = tops[tops.length - 1];
    if (tops.length > 2 && tops[0] < last - 12 && tops.filter(t => Math.abs(t - last) < 12).length === 1) out.push('one word alone on the last line: ' + h.textContent);
  }
  for (const p of document.querySelectorAll('.pan')) for (const c of p.children) if (c.scrollWidth > c.clientWidth + 1) out.push('cut text in the scale: ' + c.textContent);
  for (const f of ['800 20px Kufam', '400 16px Plex', '500 14px PlexMono']) if (!document.fonts.check(f)) out.push('font missing: ' + f);
  return out;
}"""


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass


def serve(directory: Path) -> str:
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Quiet, directory=str(directory)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return f"http://127.0.0.1:{server.server_port}"


def main() -> int:
    shots = Path(sys.argv[1]) if len(sys.argv) > 1 else None
    base, bad = serve(DIST), []
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=os.environ.get("CHROMIUM") or None)
        for width in (360, 768, 1280):
            for path in PAGES:
                page = browser.new_page(viewport={"width": width, "height": 800}, device_scale_factor=2 if width == 360 else 1)
                where = f"{path} at {width}"
                page.on("pageerror", lambda e, w=where: bad.append(f"{w}: script error {e}"))
                page.on("response", lambda r, w=where: r.status >= 400 and bad.append(f"{w}: {r.status} {r.url}"))
                page.goto(base + path)
                page.evaluate("document.fonts.ready")
                states = ["first", "second"] if "guide" not in path else ["page"]
                for state in states:
                    if state == "second":
                        page.click("label[for=r2]")
                        page.wait_for_timeout(700)
                        if not page.is_visible(".fact p.r") or page.is_visible(".fact p.w"):
                            bad.append(f"{where}: the second delivery does not show")
                    bad += [f"{where} ({state}): {x}" for x in page.evaluate(PROBE)]
                    if shots:
                        shots.mkdir(parents=True, exist_ok=True)
                        name = f"{path.strip('/').replace('/', '-') or 'en'}-{width}-{state}.png"
                        page.screenshot(path=shots / name, full_page=state != "second")
                page.close()
        browser.close()
    print("\n".join(dict.fromkeys(bad)) or f"clean: {len(PAGES)} pages at 3 widths")
    return bool(bad)


if __name__ == "__main__":
    sys.exit(main())
