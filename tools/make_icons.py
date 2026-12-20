"""產生 App 圖示（需要 Pillow）：python tools/make_icons.py"""
from pathlib import Path
from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parent.parent / "icons"
OUT.mkdir(exist_ok=True)
S = 1024


def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


def draw_icon(rounded: bool, pad: float) -> Image.Image:
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    bg = Image.new("RGB", (S, S))
    top, bottom = (18, 52, 90), (11, 18, 32)
    px = bg.load()
    for y in range(S):
        c = lerp(top, bottom, y / (S - 1))
        for x in range(S):
            px[x, y] = c
    mask = Image.new("L", (S, S), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, S - 1, S - 1], radius=int(S * 0.22) if rounded else 0, fill=255)
    img.paste(bg, (0, 0), mask)

    d = ImageDraw.Draw(img)
    k = 1 - 2 * pad  # 內容縮放（maskable 需要安全區）
    cx, cy = S / 2, S / 2 - S * 0.04 * k

    def R(x0, y0, x1, y1, r, fill):
        d.rounded_rectangle([cx + x0 * k, cy + y0 * k, cx + x1 * k, cy + y1 * k], radius=r * k, fill=fill)

    teal, ink = (45, 212, 191), (240, 253, 250)
    # 啞鈴
    R(-300, -22, 300, 22, 18, ink)                 # 握把
    for sgn in (-1, 1):
        R(sgn * 230 - 34, -150, sgn * 230 + 34, 150, 26, teal)   # 內側槓片
        R(sgn * 315 - 26, -105, sgn * 315 + 26, 105, 22, teal)   # 外側槓片
    # 姿勢骨架點（代表 AI 偵測）
    pts = [(-200, 250), (0, 190), (200, 250)]
    for a, b in zip(pts, pts[1:]):
        d.line([cx + a[0] * k, cy + a[1] * k, cx + b[0] * k, cy + b[1] * k], fill=teal, width=int(22 * k))
    for x, y in pts:
        r = 34 * k
        d.ellipse([cx + x * k - r, cy + y * k - r, cx + x * k + r, cy + y * k + r], fill=ink)
    # 打勾徽章
    bx, by, br = cx + 300 * k, cy - 260 * k, 105 * k
    d.ellipse([bx - br, by - br, bx + br, by + br], fill=(34, 197, 94))
    d.line([bx - 48 * k, by + 2 * k, bx - 10 * k, by + 42 * k, bx + 52 * k, by - 40 * k],
           fill=(255, 255, 255), width=int(26 * k), joint="curve")
    return img


base = draw_icon(rounded=True, pad=0.06)
for size, name in [(512, "icon-512.png"), (192, "icon-192.png"), (32, "favicon-32.png")]:
    base.resize((size, size), Image.LANCZOS).save(OUT / name)
# iOS 主畫面圖示：不透明、不要圓角（系統自己會裁切）
apple = draw_icon(rounded=False, pad=0.08).convert("RGB")
apple.resize((180, 180), Image.LANCZOS).save(OUT / "apple-touch-icon.png")
maskable = draw_icon(rounded=False, pad=0.14).convert("RGB")
maskable.resize((512, 512), Image.LANCZOS).save(OUT / "icon-maskable-512.png")
print("icons written to", OUT)
