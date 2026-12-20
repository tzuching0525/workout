"""端對端測試（使用真正的 MediaPipe，在無頭 Edge/Chrome 執行）

上傳影片流程：python tools/run_video_test.py 影片.webm|.mp4 [輸出.json]
即時鏡頭流程：python tools/run_video_test.py 假鏡頭.y4m [輸出.json]
  （.y4m 會當成瀏覽器的假鏡頭輸入，可用 ffmpeg 轉檔：ffmpeg -i in.mp4 -vf fps=15 -pix_fmt yuv420p out.y4m）
"""
import functools
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.stdout.reconfigure(encoding="utf-8")
BROWSERS = [
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
]
RESULT = {}
DONE = threading.Event()


class _Keep:
    def __init__(self, path):
        self.path = path
        Path(path).mkdir(parents=True, exist_ok=True)

    def __enter__(self):
        return self.path

    def __exit__(self, *a):
        return False


def make_handler(video_path):
    class H(SimpleHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_GET(self):
            if self.path.startswith("/__video"):
                data = Path(video_path).read_bytes()
                self.send_response(200)
                ext = Path(video_path).suffix.lower()
                self.send_header("Content-Type", {".mp4": "video/mp4", ".mov": "video/quicktime"}.get(ext, "video/webm"))
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            super().do_GET()

        def do_POST(self):
            n = int(self.headers.get("Content-Length", 0))
            RESULT.update(json.loads(self.rfile.read(n) or b"{}"))
            self.send_response(204)
            self.end_headers()
            DONE.set()

    return functools.partial(H, directory=str(ROOT))


def main(video, out=None):
    browser = next((b for b in BROWSERS if os.path.exists(b)), None)
    server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(video))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    live = str(video).lower().endswith(".y4m")
    base = f"http://127.0.0.1:{server.server_port}"
    url = f"{base}/tests/live.html?secs=25" if live else f"{base}/tests/video.html?src=/__video&loose={os.environ.get('LOOSE', '0')}"
    extra = ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
             f"--use-file-for-fake-video-capture={video}"] if live else []
    t0 = time.time()
    # PROFILE_DIR：重複使用同一個瀏覽器設定檔（快取模型，加快批次測試）
    keep = os.environ.get("PROFILE_DIR")
    with (tempfile.TemporaryDirectory() if not keep else _Keep(keep)) as prof:
        proc = subprocess.Popen([
            browser, "--headless=new", "--no-first-run", f"--user-data-dir={prof}", "--mute-audio",
            "--autoplay-policy=no-user-gesture-required", "--window-size=1200,900",
            "--remote-debugging-port=0", *extra, url,
        ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        ok = DONE.wait(timeout=600)
        proc.kill()
        proc.wait()
    server.shutdown()
    if not ok:
        sys.exit("逾時：沒有收到結果")
    RESULT["harnessSec"] = round(time.time() - t0, 1)
    if out:
        Path(out).write_text(json.dumps(RESULT, ensure_ascii=False, indent=1), encoding="utf-8")
    if "error" in RESULT:
        sys.exit(f"頁面錯誤：{RESULT['error']}")
    print(json.dumps({k: RESULT[k] for k in RESULT if k not in ("samples",)}, ensure_ascii=False, indent=1)[:6000])


if __name__ == "__main__":
    main(*sys.argv[1:])
