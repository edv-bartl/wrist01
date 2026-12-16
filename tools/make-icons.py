#!/usr/bin/env python3
"""Draws the Wrist01 icons: a cassette worn as a watch, with a KITT-style voice bar on its label.

  python3 tools/make-icons.py            # needs Pillow (pip install pillow)

Writes
  resources/images/menu-icon-25x25.png      25x25   app menu icon, colour platforms (emery, gabbro)
  resources/images/menu-icon-25x25~bw.png   25x25   app menu icon, black-and-white platforms (flint)
  store/icon-80x80.png                      80x80   Pebble appstore: Small Icon
  store/icon-144x144.png                    144x144 Pebble appstore: Large Icon
  store/banner-720x320.png                  720x320 Pebble appstore: Banner Image (optional, one per platform)

The menu icon is drawn pixel by pixel on the 25x25 grid (it is shown that small). The store images show the same
cassette watch larger: drawn with rectangles and discs on a small grid (40, 48 or 180x80 pixels, no anti-aliasing) and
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
# A cassette worn as a watch: strap pieces left and right, label with a red KITT voice bar, two reels.
REEL = ["WWW", "WWWWW", "WW.WW", "WWWWW", "WWW"]                 # a reel: white disc with a dark hub (rows centred)


def menu_icon(bw):
    """The cassette watch, 25x25, transparent background."""
    img = Image.new("RGBA", (25, 25), (0, 0, 0, 0))
    px = img.load()
    body, label, bar, strap = (BLACK, WHITE, BLACK, BLACK) if bw else (GRAY, AMBER, RED, GRAY)
    window, reel = BLACK, WHITE

    def fill(x0, y0, x1, y1, c):
        for y in range(y0, y1 + 1):
            for x in range(x0, x1 + 1):
                px[x, y] = c + (255,)

    fill(0, 8, 2, 16, strap)                                   # strap pieces
    fill(22, 8, 24, 16, strap)
    fill(3, 4, 21, 20, body)                                   # cassette body with rounded corners
    for x, y in ((3, 4), (21, 4), (3, 20), (21, 20)):
        px[x, y] = (0, 0, 0, 0)
    fill(5, 5, 19, 11, label)                                  # label
    for x, half in ((8, 0), (10, 1), (12, 2), (14, 1), (16, 0)):   # voice bar on the label, growing from the middle
        fill(x, 8 - half, x, 8 + half, bar)
    fill(5, 13, 19, 19, window)                                # window with the reels
    for cx in (8, 16):
        for r, row in enumerate(REEL):
            for c, ch in enumerate(row):
                if ch == "W":
                    px[cx - len(row) // 2 + c, 14 + r] = reel + (255,)
    fill(11, 16, 13, 16, SILVER if not bw else WHITE)          # the tape between the reels
    return img


# ----------------------------------------------------------------------------------------------- the scene ---------
# The cassette watch is described in units, 60 wide and 44 high; scene() draws it scaled by s with an offset.
def scene(d, s, ox, oy, bg):
    """Cassette watch with a red KITT voice bar on its label. s: pixels per unit, (ox, oy): offset in pixels."""
    def P(x, y):
        return (round(x * s + ox), round(y * s + oy))

    def rect(x0, y0, x1, y1, fill, r=0):
        a, b = P(x0, y0), P(x1, y1)
        box = [a[0], a[1], max(a[0], b[0] - 1), max(a[1], b[1] - 1)]
        if r:
            d.rounded_rectangle(box, radius=max(1, round(r * s)), fill=fill)
        else:
            d.rectangle(box, fill=fill)

    def disc(cx, cy, r, fill):
        a, b = P(cx - r, cy - r), P(cx + r, cy + r)
        d.ellipse([a[0], a[1], b[0] - 1, b[1] - 1], fill=fill)

    rect(0, 14, 9, 31, GRAY, 2)                                # the strap, left and right
    rect(51, 14, 60, 31, GRAY, 2)
    rect(5, 2, 55, 43, AMBER, 4)                               # cassette body
    rect(10, 6, 50, 21, WHITE, 2)                              # label
    for x, half in ((22, 3), (26, 6), (30, 4), (34, 7), (38, 2)):      # KITT voice bar on the label
        rect(x, 13.5 - half, x + 2, 13.5 + half + 1, RED)
        rect(x, 13, x + 2, 14.5, AMBER)
    disc(14.5, 10, 1.8, RED)                                   # record dot
    rect(13, 25, 47, 39, BLACK, 5)                             # window with the two reels
    for cx in (22, 38):
        disc(cx, 32, 5.5, WHITE)
        disc(cx, 32, 2.6, BLACK)
        disc(cx, 32, 0.9, WHITE)
    rect(26, 33, 34, 34, GRAY)                                 # the tape between the reels


def square_icon(size, grid):
    """The scene on a navy square; drawn on a grid x grid pixel canvas and scaled up by size / grid."""
    img = Image.new("RGB", (grid, grid), NAVY)
    d = ImageDraw.Draw(img)
    s = grid * 0.9 / 60.0                                      # a margin of 5 percent on each side
    scene(d, s, (grid - 60 * s) / 2, (grid - 44 * s) / 2, NAVY)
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
    scene(d, 1.5, 4, 7, NAVY)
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
