"""检验结果的中性度：真白物体应 R≈G≈B。片基估高会留下偏色。"""
import sys
import numpy as np
from PIL import Image

Image.MAX_IMAGE_PIXELS = None
src = sys.argv[1]
im = Image.open(src)
im.seek(0)
rgb = im.convert("RGB")
W, H = rgb.size
sw, sh = max(1, W // 8), max(1, H // 8)
a = np.asarray(rgb.resize((sw, sh), Image.BOX), dtype=np.float32)
flat = a.reshape(-1, 3)
lum = 0.299 * flat[:, 0] + 0.587 * flat[:, 1] + 0.114 * flat[:, 2]

print("file:", src.split("\\")[-1], f"{W}x{H}")
for pct in (2.0, 0.5):
    thr = np.percentile(lum, 100 - pct)
    sel = flat[lum >= thr]
    m = sel.mean(axis=0)
    spread = m.max() - m.min()
    print(f"  top{pct:4.1f}% brightest: mean RGB = {np.round(m,1)}  "
          f"spread = {spread:.1f}  ({'中性' if spread < 8 else '偏色'})")

# 中灰段（画面主体）也看一眼
mid = (lum > 90) & (lum < 160)
if mid.sum():
    m2 = flat[mid].mean(axis=0)
    print(f"  mid-tone (90..160)   : mean RGB = {np.round(m2,1)}  "
          f"spread = {m2.max()-m2.min():.1f}")
