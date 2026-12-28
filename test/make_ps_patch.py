"""Create a known-pixel patch + expected output for verifying host.jsx in real Photoshop."""
import json, os, sys
import numpy as np
from PIL import Image

outdir = sys.argv[1]
os.makedirs(outdir, exist_ok=True)

# 每列一个不同的输入值：R = x, G = 255-x, B = (3x) mod 256
W, H = 256, 32
x = np.arange(W, dtype=np.uint8)
R = x
G = (255 - x).astype(np.uint8)
B = ((x.astype(np.int32) * 3) % 256).astype(np.uint8)
img = np.zeros((H, W, 3), dtype=np.uint8)
img[:, :, 0] = R[None, :]
img[:, :, 1] = G[None, :]
img[:, :, 2] = B[None, :]
Image.fromarray(img).save(os.path.join(outdir, "ps_patch.png"))

BASE = [200.0, 190.0, 180.0]
BLK = [12.0, 10.0, 8.0]

def expect(v, base, blk):
    t = (v - blk) / (base - blk)
    t = min(1.0, max(0.0, t))
    return int(round(t * 255.0))

exp = np.zeros((H, W, 3), dtype=np.uint8)
for i, v in enumerate(x):
    exp[:, i, 0] = expect(int(v), BASE[0], BLK[0])
    exp[:, i, 1] = expect(int(G[i]), BASE[1], BLK[1])
    exp[:, i, 2] = expect(int(B[i]), BASE[2], BLK[2])
Image.fromarray(exp).save(os.path.join(outdir, "ps_patch_expected.png"))

json.dump({"base": BASE, "blk": BLK, "w": W, "h": H},
          open(os.path.join(outdir, "ps_patch_meta.json"), "w"))
print("patch   :", os.path.join(outdir, "ps_patch.png"))
print("expected:", os.path.join(outdir, "ps_patch_expected.png"))
