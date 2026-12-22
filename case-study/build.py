"""Builds the case study into case-study/site, a folder that works on its own: python3 case-study/build.py
Needs Pillow, and demo/screenshots from `pnpm demo:screenshots`."""

import shutil
from pathlib import Path

from PIL import Image

HERE = Path(__file__).parent
ROOT = HERE.parent
SITE = HERE / "site"
ASSETS = ROOT / "apps" / "web" / "assets"

if SITE.exists():
    shutil.rmtree(SITE)
(SITE / "screens").mkdir(parents=True)

for name in ("index.html", "style.css"):
    shutil.copy(HERE / name, SITE / name)
shutil.copy(ASSETS / "tokens.css", SITE / "tokens.css")
shutil.copytree(ASSETS / "fonts", SITE / "fonts")
shutil.copytree(ASSETS / "licenses", SITE / "licenses")
shutil.copytree(ASSETS / "logo", SITE / "logo")

# The screenshots as WebP, at their own size, which is several times smaller.
for png in sorted((ROOT / "demo" / "screenshots").glob("*.png")):
    with Image.open(png) as image:
        image.save(SITE / "screens" / f"{png.stem}.webp", "WEBP", quality=86, method=6)

print(f"case study built in {SITE.relative_to(ROOT)}")
