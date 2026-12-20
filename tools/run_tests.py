"""在無頭 Edge/Chrome 執行 tests/index.html 的合成動作測試並列出結果。

用法：python tools/run_tests.py
"""
import functools
import html
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading

sys.stdout.reconfigure(encoding="utf-8")
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BROWSERS = [
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    shutil.which("chromium") or "",
    shutil.which("google-chrome") or "",
]


class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass


def main(page="tests/index.html"):
    browser = next((b for b in BROWSERS if b and os.path.exists(b)), None)
    if not browser:
        sys.exit("找不到 Edge 或 Chrome")
    server = ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Quiet, directory=str(ROOT)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_port}/{page}"
    with tempfile.TemporaryDirectory() as prof:
        out = subprocess.run(
            [browser, "--headless=new", "--disable-gpu", "--no-first-run", "--mute-audio", f"--user-data-dir={prof}",
             "--virtual-time-budget=60000", "--dump-dom", url],
            capture_output=True, text=True, encoding="utf-8", timeout=180,
        ).stdout
    server.shutdown()
    m = re.search(r'<pre id="result">(.*?)</pre>', out, re.S)
    if not m:
        print(out[-3000:])
        sys.exit("沒有取得測試結果（頁面可能出錯）")
    results = json.loads(html.unescape(m.group(1)))
    fails = [r for r in results if not r["pass"]]
    for r in results:
        mark = "PASS" if r["pass"] else "FAIL"
        extra = ""
        if not r["pass"]:
            extra = f"  locks={r['locks']} reps={r['reps']} faults={r['faults']} missing={r['missing']} unexpected={r['unexpected']}"
        print(f"[{mark}] {r['name']}{extra}")
    print(f"\n{len(results) - len(fails)}/{len(results)} passed")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main(*sys.argv[1:])
