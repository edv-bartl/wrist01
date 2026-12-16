#!/usr/bin/env python3
"""Draws the Wrist01 icons: a classic studio microphone with sound waves.

  python3 tools/make-icons.py            # needs Pillow (pip install pillow)

Writes
  resources/images/menu-icon-25x25.png      25x25   app menu icon, colour platforms (emery, gabbro)
  resources/images/menu-icon-25x25~bw.png   25x25   app menu icon, black-and-white platforms (flint)
  store/icon-80x80.png                      80x80   Pebble appstore: Small Icon
  store/icon-144x144.png                    144x144 Pebble appstore: Large Icon
  store/banner-720x320.png                  720x320 Pebble appstore: Banner Image (optional, one per platform)

The menu icon is drawn pixel by pixel on the 25x25 grid (it is shown that small). The store images show the same
microphone larger: drawn with rectangles and discs on a small grid (40, 48 or 180x80 pixels, no anti-aliasing) and
scaled up by a whole number, so the pixels stay square and sharp.
"""
import os
from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# colours from the Pebble 64-colour palette (every channel 00, 55, AA or FF)
RED, ORANGE, AMBER = (255, 0, 0), (255, 85, 0), (255, 170, 0)
DARKRED, BLACK, WHITE = (85, 0, 0), (0, 0, 0), (255, 255, 255)
GRAY, SILVER, NAVY, SKY = (85, 85, 85), (170, 170, 170), (0, 0, 85), (85, 170, 255)


# ----------------------------------------------------------------------------------------------- menu icon ---------
# A classic studio microphone in its holder, with sound waves on both sides. Drawn pixel by pixel on the 25x25 grid.
def menu_icon(bw):
    """The microphone, 25x25, transparent background."""
    img = Image.new("RGBA", (25, 25), (0, 0, 0, 0))
    px = img.load()
    cap, grille, holder, w1, w2 = (WHITE, BLACK, BLACK, BLACK, BLACK) if bw else (SILVER, GRAY, AMBER, ORANGE, RED)

    def fill(x0, y0, x1, y1, c):
        for y in range(y0, y1 + 1):
            for x in range(x0, x1 + 1):
                px[x, y] = c + (255,)

    fill(8, 1, 16, 12, BLACK if bw else GRAY)                  # capsule: outline (dark grey / black) around the metal grille
    for x, y in ((8, 1), (16, 1), (8, 12), (16, 12)):
        px[x, y] = (0, 0, 0, 0)
    fill(9, 2, 15, 11, cap)
    for y in range(3, 11, 2):                                  # grille: a dotted pattern
        for x in range(10, 15, 2):
            px[x, y] = grille + (255,)
    fill(5, 8, 6, 14, holder)                                  # holder: a U around the capsule
    fill(18, 8, 19, 14, holder)
    fill(6, 15, 18, 16, holder)
    fill(11, 17, 13, 20, holder)                               # stem and base
    fill(7, 21, 17, 22, holder)
    fill(8, 23, 16, 23, holder)
    for x in (2, 22):                                          # sound waves, inner and outer
        fill(x, 4, x, 8, w1)
    for x in (0, 24):
        fill(x, 5, x, 7, w2)
    return img


# ----------------------------------------------------------------------------------------------- the scene ---------
# The microphone is described in units, 62 wide and 52 high; scene() draws it scaled by s with an offset.
def scene(d, s, ox, oy, bg):
    """Studio microphone with sound waves. s: pixels per unit, (ox, oy): offset in pixels."""
    def P(x, y):
        return (round(x * s + ox), round(y * s + oy))

    def rect(x0, y0, x1, y1, fill, r=0):
        a, b = P(x0, y0), P(x1, y1)
        box = [a[0], a[1], max(a[0], b[0] - 1), max(a[1], b[1] - 1)]
        if r:
            d.rounded_rectangle(box, radius=max(1, round(r * s)), fill=fill)
        else:
            d.rectangle(box, fill=fill)

    cx, cy = 31, 17
    w = max(1, round(2.5 * s))
    for r, colour in ((22, AMBER), (27, ORANGE), (31, RED)):   # sound waves left and right of the microphone
        a, b = P(cx - r, cy - r), P(cx + r, cy + r)
        box = [a[0], a[1], b[0] - 1, b[1] - 1]
        d.arc(box, -32, 32, fill=colour, width=w)
        d.arc(box, 148, 212, fill=colour, width=w)
    a, b = P(cx - 15, 14), P(cx + 15, 40)                      # holder: a U around the capsule
    d.arc([a[0], a[1], b[0] - 1, b[1] - 1], 0, 180, fill=AMBER, width=w)
    rect(cx - 16, 14, cx - 13, 27, AMBER)                      # the two upper ends of the U
    rect(cx + 13, 14, cx + 16, 27, AMBER)
    rect(cx - 2.5, 39, cx + 2.5, 47, AMBER)                    # stem
    rect(cx - 10, 47, cx + 10, 51, AMBER, 2)                   # base
    rect(cx - 8, 2, cx + 8, 31, SILVER, 8)                     # capsule with grille
    for y in range(7, 29, 5):
        rect(cx - 7, y, cx + 7, y + 1, GRAY)
    for x in (-4, 0, 4):
        rect(cx + x, 5, cx + x + 1, 28, GRAY)
    rect(cx - 6, 8, cx - 5, 26, WHITE)                         # a highlight inside the capsule, on the left


def square_icon(size, grid):
    """The scene on a navy square; drawn on a grid x grid pixel canvas and scaled up by size / grid."""
    img = Image.new("RGB", (grid, grid), NAVY)
    d = ImageDraw.Draw(img)
    s = grid * 0.9 / 62.0                                      # a margin of 5 percent on each side
    scene(d, s, (grid - 62 * s) / 2, (grid - 52 * s) / 2, NAVY)
    return img.resize((size, size), Image.NEAREST).convert("RGBA")


# pixel fonts for the banner (only the letters it needs): 5x7 for the title, 3x5 for the tagline
FONT5 = {
    "W": ["X...X", "X...X", "X...X", "X.X.X", "X.X.X", "XX.XX", "X...X"],
    "R": ["XXXX.", "X...X", "X...X", "XXXX.", "X.X..", "X..X.", "X...X"],
    "I": ["XXXXX", "..X..", "..X..", "..X..", "..X..", "..X..", "XXXXX"],
    "S": [".XXXX", "X....", "X....", ".XXX.", "....X", "....X", "XXXX."],
    "T": ["XXXXX", "..X..", "..X..", "..X..", "..X..", "..X..", "..X.."],
    "0": [".XXX.", "X...X", "X..XX", "X.X.X", "XX..X", "X...X", ".XXX."],
    "1": ["..X..", ".XX..", "..X..", "..X..", "..X..", "..X..", ".XXX."],
}
FONT3 = {
    "O": ["XXX", "X.X", "X.X", "X.X", "XXX"], "F": ["XXX", "X..", "XX.", "X..", "X.."],
    "L": ["X..", "X..", "X..", "X..", "XXX"], "I": ["XXX", ".X.", ".X.", ".X.", "XXX"],
    "N": ["XXX", "X.X", "X.X", "X.X", "X.X"], "E": ["XXX", "X..", "XXX", "X..", "XXX"],
    "V": ["X.X", "X.X", "X.X", "X.X", ".X."], "C": ["XXX", "X..", "X..", "X..", "XXX"],
    "T": ["XXX", ".X.", ".X.", ".X.", ".X."], "S": ["XXX", "X..", "XXX", "..X", "XXX"],
    " ": ["..", "..", "..", "..", ".."],
}


def text(d, msg, x, y, font, k, colour, gap=1):
    """Pixel text on an ImageDraw; one font pixel is k grid pixels, gap font pixels between the letters."""
    for ch in msg:
        glyph = font[ch]
        for r, row in enumerate(glyph):
            for c, bit in enumerate(row):
                if bit == "X":
                    d.rectangle([x + c * k, y + r * k, x + (c + 1) * k - 1, y + (r + 1) * k - 1], fill=colour)
        x += len(glyph[0]) * k + gap


def banner():
    """720 x 320: the scene on a 180 x 80 grid (four times the detail of the menu icon), scaled up by 4."""
    img = Image.new("RGB", (180, 80), NAVY)
    d = ImageDraw.Draw(img)
    scene(d, 1.45, 4, 2, NAVY)
    text(d, "WRIST01", 100, 12, FONT5, 2, WHITE)
    for i in range(12):                                         # KITT scanner: the bright spot with a fading tail
        c = (ORANGE, RED, RED, DARKRED, DARKRED)[abs(i - 7)] if abs(i - 7) < 5 else DARKRED
        d.rectangle([100 + i * 6, 36, 100 + i * 6 + 4, 40], fill=c)
    text(d, "OFFLINE VOICE NOTES", 100, 49, FONT3, 1, AMBER)
    return img.resize((720, 320), Image.NEAREST).convert("RGBA")


def save(img, rel):
    path = os.path.join(ROOT, rel)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    img.save(path)
    print(f"{rel}  {img.width}x{img.height}")


if __name__ == "__main__":
    save(menu_icon(False), "resources/images/menu-icon-25x25.png")
    save(menu_icon(True), "resources/images/menu-icon-25x25~bw.png")
    save(square_icon(80, 40), "store/icon-80x80.png")
    save(square_icon(144, 48), "store/icon-144x144.png")
    save(banner(), "store/banner-720x320.png")
