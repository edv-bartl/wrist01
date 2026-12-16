#!/usr/bin/env python3
"""Draws the Wrist01 icon (a head speaking into a watch whose screen shows a KITT-style voice bar) as pixel art.

  python3 tools/make-icons.py            # needs Pillow (pip install pillow)

Writes
  resources/images/menu-icon-25x25.png      25x25   app menu icon, colour platforms (emery, gabbro)
  resources/images/menu-icon-25x25~bw.png   25x25   app menu icon, black-and-white platforms (flint)
  store/icon-80x80.png                      80x80   Pebble appstore: Small Icon
  store/icon-144x144.png                    144x144 Pebble appstore: Large Icon
  store/banner-720x320.png                  720x320 Pebble appstore: Banner Image (optional, one per platform)

The menu icon is drawn pixel by pixel on a 25x25 grid, the store icons show the same art on a navy square, scaled up
by a whole number. The banner is drawn on a 180x80 grid, four times the detail, and scaled up by 4.
"""
import os
from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# colours from the Pebble 64-colour palette (every channel 00, 55, AA or FF)
RED, ORANGE, AMBER = (255, 0, 0), (255, 85, 0), (255, 170, 0)
DARKRED, BLACK, WHITE = (85, 0, 0), (0, 0, 0), (255, 255, 255)
GRAY, SILVER, NAVY = (85, 85, 85), (170, 170, 170), (0, 0, 85)
PINK = (255, 85, 85)                              # lips: a soft tone, the red belongs to the KITT bar

# the head in profile, 12 x 19 pixels, facing right: H hair, S skin, E eye, R lips, D inside of the mouth, T shirt
HEAD = [
    "...HHHHH....",
    "..HHHHHHH...",
    ".HHHHHHHHH..",
    ".HHHHHHHHSS.",
    "HHHHHHHSSSS.",
    "HHHHHHSSSES.",
    "HHHHHHSSSSSS",
    "HHHHHHSSSSS.",
    "HHHHHSSSSSS.",
    ".HHHHSSSSRR.",
    ".HHHSSSSSDD.",
    "..HHSSSSSRR.",
    "...HSSSSSSS.",
    "....SSSSSS..",
    ".....SSSS...",
    ".....SSSS...",
    "...TTTTTTT..",
    "..TTTTTTTTT.",
    ".TTTTTTTTTTT",
]
HEAD_Y = 2                                       # the mouth (rows 9 to 11 of the head) sits at the height of the voice bar
WAVES = [[(12, 11), (12, 12), (12, 13)], [(14, 10), (14, 11), (14, 12), (14, 13), (14, 14)]]   # sound waves
BARS = [(18, 3), (20, 5), (22, 2)]               # x and half height of the voice bars


def art(mode):
    """The 25x25 icon. mode: 'color' (for light backgrounds), 'store' (for the navy store background), 'bw'."""
    img = Image.new("RGBA", (25, 25), (0, 0, 0, 0))
    px = img.load()
    bw = mode == "bw"
    body = BLACK if bw else (SILVER if mode == "store" else GRAY)
    strap = BLACK if bw else GRAY
    screen = WHITE if bw else BLACK
    bar, hot = (BLACK, BLACK) if bw else (RED, AMBER)
    wave = BLACK if bw else (AMBER if mode == "store" else ORANGE)
    hair = BLACK if bw else ((170, 85, 0) if mode == "store" else DARKRED)
    skin = WHITE if bw else (255, 170, 85)
    shirt = BLACK if bw else ((0, 170, 170) if mode == "store" else (0, 85, 170))
    lips = BLACK if bw else PINK
    inside = WHITE if bw else DARKRED

    def fill(x0, y0, x1, y1, c):
        for y in range(y0, y1 + 1):
            for x in range(x0, x1 + 1):
                px[x, y] = c + (255,)

    # the head
    colours = {"H": hair, "S": skin, "E": BLACK, "R": lips, "D": inside, "T": shirt}
    for r, row in enumerate(HEAD):
        for c, ch in enumerate(row):
            if ch != ".":
                px[c, HEAD_Y + r] = colours[ch] + (255,)
    if bw:                                                     # white skin on a white menu needs an outline
        solid = {(x, y) for y in range(25) for x in range(12) if px[x, y][3] and px[x, y][:3] == WHITE}
        for x, y in solid:
            for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                nx, ny = x + dx, y + dy
                if 0 <= nx < 25 and 0 <= ny < 25 and px[nx, ny][3] == 0:
                    # not next to the open mouth: the opening has to stay open
                    if not (HEAD_Y + 9 <= ny <= HEAD_Y + 11 and nx >= 11):
                        px[nx, ny] = BLACK + (255,)
    # the watch
    fill(18, 0, 22, 3, strap)                                  # strap above and below the case
    fill(18, 21, 22, 24, strap)
    fill(16, 4, 24, 20, body)                                  # case with rounded corners
    for x, y in ((16, 4), (24, 4), (16, 20), (24, 20)):
        px[x, y] = (0, 0, 0, 0)
    fill(18, 6, 22, 18, screen)                                # screen
    for x, half in BARS:                                       # KITT-style voice bar: columns growing from the middle
        fill(x, 12 - half, x, 12 + half, bar)
        px[x, 12] = hot + (255,)
    for w in WAVES:                                            # sound from the mouth to the watch
        for x, y in w:
            px[x, y] = wave + (255,)
    return img


def on_navy(size, k):
    """The coloured art on a navy square of size x size pixels, scaled by k."""
    img = Image.new("RGBA", (size, size), NAVY + (255,))
    a = art("store").resize((25 * k, 25 * k), Image.NEAREST)
    off = ((size - 25 * k) // 2, (size - 25 * k) // 2)
    img.alpha_composite(a, off)
    return img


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


def text(d, msg, x, y, font, k, colour):
    """Pixel text on an ImageDraw; one font pixel is k grid pixels."""
    for ch in msg:
        glyph = font[ch]
        for r, row in enumerate(glyph):
            for c, bit in enumerate(row):
                if bit == "X":
                    d.rectangle([x + c * k, y + r * k, x + (c + 1) * k - 1, y + (r + 1) * k - 1], fill=colour)
        x += (len(glyph[0]) + 1) * k


def banner():
    """720 x 320: the scene on a 180 x 80 grid with four times the detail of the menu icon, scaled up by 4."""
    img = Image.new("RGB", (180, 80), NAVY)
    d = ImageDraw.Draw(img)
    SKIN, SKIN_D = (255, 170, 85), (170, 85, 0)
    HAIR, SHIRT = (170, 85, 0), (0, 170, 170)

    # the head in profile, facing right
    d.polygon([(4, 80), (6, 68), (14, 63), (27, 62), (34, 66), (42, 74), (44, 80)], fill=SHIRT)            # shirt
    d.polygon([(13, 52), (12, 40), (24, 11), (31, 14), (34, 20), (35, 25), (34, 28), (38, 34), (40, 39),   # face and neck
               (37, 41), (38, 44), (38, 52), (36, 54), (35, 59), (31, 61), (27, 61), (27, 66), (14, 66)], fill=SKIN)
    d.polygon([(4, 46), (3, 31), (8, 19), (15, 11), (24, 8), (31, 10), (35, 15), (31, 17), (26, 21), (22, 26),
               (20, 33), (18, 37), (14, 40), (12, 49), (8, 52)], fill=HAIR)                                  # hair
    d.ellipse([15, 36, 20, 45], fill=SKIN, outline=SKIN_D)                                                 # ear
    d.rectangle([29, 27, 31, 28], fill=WHITE); d.rectangle([30, 27, 31, 28], fill=BLACK)                   # eye
    d.line([(27, 24), (33, 23)], fill=HAIR, width=1)                                                       # eyebrow
    d.polygon([(35, 42), (38, 42), (38, 44), (35, 45)], fill=PINK)                                         # upper lip
    d.rectangle([34, 46, 38, 49], fill=DARKRED)                                                            # open mouth
    d.line([(34, 46), (37, 46)], fill=WHITE)                                                               # teeth
    d.polygon([(35, 50), (38, 50), (37, 52), (35, 52)], fill=PINK)                                         # lower lip

    # sound from the mouth to the watch
    for r, colour in ((9, AMBER), (15, ORANGE), (21, RED)):
        d.arc([40 - r, 47 - r, 40 + r, 47 + r], -38, 38, fill=colour, width=2)

    # the watch with the KITT voice bar on its screen
    d.rectangle([73, 0, 85, 14], fill=GRAY); d.rectangle([73, 66, 85, 79], fill=GRAY)                      # straps
    d.rounded_rectangle([66, 12, 92, 68], radius=5, fill=SILVER)                                           # case
    d.rounded_rectangle([69, 16, 89, 64], radius=2, fill=BLACK)                                            # screen
    for x, half in ((71, 9), (75, 19), (79, 14), (83, 21), (87, 6)):
        d.rectangle([x, 40 - half, x + 1, 40 + half], fill=RED)
        d.rectangle([x, 39, x + 1, 40], fill=AMBER)

    # title, KITT scanner, tagline
    text(d, "WRIST01", 96, 12, FONT5, 2, WHITE)
    for i in range(13):                                                # scanner: the bright spot with a fading tail
        c = (ORANGE, RED, RED, DARKRED, DARKRED)[min(abs(i - 8), 4)] if abs(i - 8) < 5 else (35, 0, 0)
        d.rectangle([96 + i * 6, 36, 96 + i * 6 + 4, 40], fill=c)
    text(d, "OFFLINE VOICE NOTES", 96, 49, FONT3, 1, AMBER)
    return scaled(img.convert("RGBA"), 4)


def scaled(img, k):
    return img.resize((img.width * k, img.height * k), Image.NEAREST)


def save(img, rel):
    path = os.path.join(ROOT, rel)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    img.save(path)
    print(f"{rel}  {img.width}x{img.height}")


if __name__ == "__main__":
    save(art("color"), "resources/images/menu-icon-25x25.png")
    save(art("bw"), "resources/images/menu-icon-25x25~bw.png")
    save(on_navy(80, 3), "store/icon-80x80.png")
    save(on_navy(144, 5), "store/icon-144x144.png")
    save(banner(), "store/banner-720x320.png")
