#!/usr/bin/env python3
"""Draw the Certain Harvest avatar (512x512 PNG, stdlib only).

Deep-navy field, a ring of small gold dots (many small positions), three
ascending gold steps and a white check: near-certain contracts harvested
in small size. No text, no external assets.
"""
import math
import struct
import zlib

S = 512
SS = 3  # supersampling factor for antialiasing
W = S * SS


def inside_rounded(x, y, x0, y0, x1, y1, r):
    cx = min(max(x, x0 + r), x1 - r)
    cy = min(max(y, y0 + r), y1 - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r


def dist_seg(x, y, ax, ay, bx, by):
    dx, dy = bx - ax, by - ay
    t = max(0.0, min(1.0, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(x - (ax + t * dx), y - (ay + t * dy))


def pixel(x, y):
    # x, y in 0..1 space. Background: vertical navy gradient.
    top = (10, 26, 48)
    bot = (16, 58, 74)
    bg = tuple(round(top[i] + (bot[i] - top[i]) * y) for i in range(3))
    col = bg
    # Ring of small dots.
    for k in range(28):
        a = 2 * math.pi * k / 28
        dx, dy = 0.5 + 0.415 * math.cos(a), 0.5 + 0.415 * math.sin(a)
        if math.hypot(x - dx, y - dy) < 0.012:
            col = (232, 184, 75)
    # Ascending steps (three gold bars).
    bars = [(0.24, 0.66), (0.40, 0.56), (0.56, 0.46)]
    for bx, by in bars:
        if inside_rounded(x, y, bx, by, bx + 0.13, 0.78, 0.02):
            col = (232, 184, 75)
    # White check over the steps.
    d = min(
        dist_seg(x, y, 0.30, 0.52, 0.45, 0.66),
        dist_seg(x, y, 0.45, 0.66, 0.74, 0.30),
    )
    if d < 0.035:
        col = (245, 248, 250)
    return col


rows = []
for j in range(S):
    row = bytearray()
    for i in range(S):
        acc = [0, 0, 0]
        for sj in range(SS):
            for si in range(SS):
                c = pixel((i * SS + si + 0.5) / W, (j * SS + sj + 0.5) / W)
                for k in range(3):
                    acc[k] += c[k]
        row += bytes(round(v / (SS * SS)) for v in acc)
    rows.append(b"\x00" + bytes(row))
raw = b"".join(rows)


def chunk(tag, data):
    return struct.pack(">I", len(data)) + tag + data + struct.pack(
        ">I", zlib.crc32(tag + data) & 0xFFFFFFFF
    )


png = (
    b"\x89PNG\r\n\x1a\n"
    + chunk(b"IHDR", struct.pack(">IIBBBBB", S, S, 8, 2, 0, 0, 0))
    + chunk(b"IDAT", zlib.compress(raw, 9))
    + chunk(b"IEND", b"")
)
with open("avatar.png", "wb") as fh:
    fh.write(png)
print(f"avatar.png {len(png)} bytes")
