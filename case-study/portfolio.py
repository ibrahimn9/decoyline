"""Turns case-study/shots into the portfolio page's WebP files, in case-study/portfolio:
python3 case-study/portfolio.py. Needs `pnpm case-study:shots` first, and Pillow.

Each screen gives <name>.webp, at most 1920 wide, and <name>-720.webp for the gallery. Phone
screens keep their shape. The details are parts of a screen that the text talks about, and the
card is what the project list shows."""

import shutil
from pathlib import Path

from PIL import Image

HERE = Path(__file__).parent
SOURCE = HERE / "shots"
TARGET = HERE / "portfolio"

# (screen, left, top, right, bottom), in the pixels of the shot (2880 x 1800).
DETAILS = {
    "detail-proof": ("proof", 256, 340, 2624, 1235),
    "detail-columns": ("columns", 768, 590, 2592, 1800),
    "detail-together": ("columns-together", 256, 360, 2592, 990),
    "detail-waiting": ("column-waiting", 768, 1150, 2592, 1780),
    "detail-mask": ("column-change", 768, 240, 2592, 960),
    "detail-slice": ("slice-tree", 256, 40, 2624, 1800),
    "detail-making": ("copy-making", 256, 470, 2624, 1430),
}


def save(image: Image.Image, name: str, width: int) -> None:
    width = min(width, image.width)
    size = (width, round(image.height * width / image.width))
    image.convert("RGB").resize(size, Image.Resampling.LANCZOS).save(
        TARGET / f"{name}.webp", quality=82, method=6
    )


if TARGET.exists():
    shutil.rmtree(TARGET)
TARGET.mkdir()
for path in sorted(SOURCE.glob("*.png")):
    with Image.open(path) as image:
        if image.width < image.height:
            save(image, path.stem, 780)
            continue
        save(image, path.stem, 1920)
        save(image, f"{path.stem}-720", 720)
# The card of the project list: the light Copies screen, 900 wide.
with Image.open(SOURCE / "copies-light.png") as image:
    save(image, "card", 900)
for name, (screen, *box) in DETAILS.items():
    with Image.open(SOURCE / f"{screen}.png") as image:
        save(image.crop(tuple(box)), name, 1920)
print(f"{len(list(TARGET.glob('*.webp')))} images in {TARGET.relative_to(HERE.parent)}")
