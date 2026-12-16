#!/usr/bin/env python3
"""Draws the Wrist01 icons: a head (silhouette) speaking into a watch whose screen shows a KITT-style voice bar.

  python3 tools/make-icons.py            # needs Pillow (pip install pillow)

Writes
  resources/images/menu-icon-25x25.png      25x25   app menu icon, colour platforms (emery, gabbro)
  resources/images/menu-icon-25x25~bw.png   25x25   app menu icon, black-and-white platforms (flint)
  store/icon-80x80.png                      80x80   Pebble appstore: Small Icon
  store/icon-144x144.png                    144x144 Pebble appstore: Large Icon
  store/banner-720x320.png                  720x320 Pebble appstore: Banner Image (optional, one per platform)

The menu icon is a plain glyph like the other Pebble menu icons (a watch with sound waves, drawn pixel by pixel on a
25x25 grid, it is shown that small). The store images show the full scene: it is drawn with polygons on a small grid
(40, 48 or 180x80 pixels, no anti-aliasing) and scaled up by a whole number, so the pixels stay square and sharp.
"""
import os
from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# colours from the Pebble 64-colour palette (every channel 00, 55, AA or FF)
RED, ORANGE, AMBER = (255, 0, 0), (255, 85, 0), (255, 170, 0)
DARKRED, BLACK, WHITE = (85, 0, 0), (0, 0, 0), (255, 255, 255)
GRAY, SILVER, NAVY, SKY = (85, 85, 85), (170, 170, 170), (0, 0, 85), (85, 170, 255)


# ----------------------------------------------------------------------------------------------- menu icon ---------
BARS25 = [(8, 2), (10, 4), (12, 6), (14, 3), (16, 1)]        # x and half height of the five voice bars
WAVES25 = [[(2, 8), (1, 9), (1, 10), (1, 11), (1, 12), (1, 13), (1, 14), (1, 15), (2, 16)],     # left, outer
           [(3, 10), (3, 11), (3, 12), (3, 13), (3, 14)]]                                       # left, inner


def menu_icon(bw):
    """A watch seen from the front with sound waves on both sides, 25x25, transparent background."""
    img = Image.new("RGBA", (25, 25), (0, 0, 0, 0))
    px = img.load()
    case, strap = (BLACK, BLACK) if bw else (GRAY, GRAY)
    screen = WHITE if bw else BLACK
    bar, hot = (BLACK, BLACK) if bw else (RED, AMBER)
    wave = BLACK if bw else ORANGE

    def fill(x0, y0, x1, y1, c):
        for y in range(y0, y1 + 1):
            for x in range(x0, x1 + 1):
                px[x, y] = c + (255,)

    fill(8, 0, 16, 3, strap)                                   # strap above and below the case
    fill(8, 21, 16, 24, strap)
    fill(5, 4, 19, 20, case)                                   # case with rounded corners
    for x, y in ((5, 4), (19, 4), (5, 20), (19, 20)):
        px[x, y] = (0, 0, 0, 0)
    fill(7, 6, 17, 18, screen)                                 # screen
    for x, half in BARS25:                                     # voice bar: columns growing from the middle line
        fill(x, 12 - half, x, 12 + half, bar)
        px[x, 12] = hot + (255,)
    for w in WAVES25:                                          # the same waves mirrored on the right
        for x, y in w:
            px[x, y] = wave + (255,)
            px[24 - x, y] = wave + (255,)
    return img


# ----------------------------------------------------------------------------------------------- the scene ---------
# The scene is described on a grid 96 units wide and 80 high; scene() draws it scaled by s with an offset.
BUST = [(3, 31), (8, 19), (15, 11), (24, 8), (31, 10), (35, 15), (35, 25), (34, 28), (38, 34), (40, 39), (37, 41),
        (38, 44), (38, 52), (36, 54), (35, 59), (31, 61), (27, 61), (27, 66), (34, 68), (42, 74), (44, 80), (4, 80),
        (6, 68), (14, 64), (14, 56), (10, 50), (4, 46)]
MOUTH = [(39, 45), (34, 47), (39, 49)]                         # the open mouth, cut into the face
EYE = (30, 26, 31, 27)


def scene(d, s, ox, oy, bg):
    """Head, sound waves, watch with the voice bar. s: pixels per unit, (ox, oy): offset in pixels."""
    def P(x, y):
        return (round(x * s + ox), round(y * s + oy))

    def rect(x0, y0, x1, y1, fill):                            # inclusive corners in units
        a, b = P(x0, y0), P(x1 + 1, y1 + 1)
        d.rectangle([a[0], a[1], max(a[0], b[0] - 1), max(a[1], b[1] - 1)], fill=fill)

    d.polygon([P(x, y) for x, y in BUST], fill=SKY)
    d.polygon([P(x, y) for x, y in MOUTH], fill=bg)
    rect(*EYE, fill=bg)
    w = max(1, round(2 * s))
    for r, colour in ((9, AMBER), (15, ORANGE), (21, RED)):    # sound from the mouth to the watch
        a, b = P(40 - r, 47 - r), P(40 + r, 47 + r)
        d.arc([a[0], a[1], b[0], b[1]], -38, 38, fill=colour, width=w)
    rect(73, -2, 85, 14, GRAY)                                 # straps
    rect(73, 66, 85, 82, GRAY)
    a, b = P(66, 12), P(93, 69)
    d.rounded_rectangle([a[0], a[1], b[0] - 1, b[1] - 1], radius=max(1, round(5 * s)), fill=SILVER)   # case
    a, b = P(69, 16), P(90, 65)
    d.rounded_rectangle([a[0], a[1], b[0] - 1, b[1] - 1], radius=max(0, round(2 * s)), fill=BLACK)   # screen
    for x, half in ((71, 9), (75, 19), (79, 14), (83, 21), (87, 6)):
        rect(x, 40 - half, x + 1, 40 + half, RED)
        rect(x, 39, x + 1, 40, AMBER)


def square_icon(size, grid):
    """The scene on a navy square; drawn on a grid x grid pixel canvas and scaled up by size / grid."""
    img = Image.new("RGB", (grid, grid), NAVY)
    d = ImageDraw.Draw(img)
    s = grid / 100.0                                           # a little margin around the 96-unit scene
    scene(d, s, (grid - 96 * s) / 2, (grid - 80 * s) / 2, NAVY)
    return img.resize((size, size), Image.NEAREST).convert("RGBA")


# ----------------------------------------------------------------------------------------------- the banner --------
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
    scene(d, 1.0, 0, 0, NAVY)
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
