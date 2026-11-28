#!/usr/bin/env python3
"""Génère les icônes PNG de l'extension ZenParty (aucune dépendance)."""
import math
import os
import struct
import zlib

OUT_DIR = os.path.join(os.path.dirname(__file__), '..', 'public', 'extension', 'icons')


def chunk(kind, data):
    return (struct.pack('>I', len(data)) + kind + data +
            struct.pack('>I', zlib.crc32(kind + data) & 0xffffffff))


def write_png(path, size, rows):
    raw = b''.join(b'\x00' + bytes(row) for row in rows)
    with open(path, 'wb') as handle:
        handle.write(b'\x89PNG\r\n\x1a\n')
        handle.write(chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0)))
        handle.write(chunk(b'IDAT', zlib.compress(raw, 9)))
        handle.write(chunk(b'IEND', b''))


def sdf_round_rect(x, y, radius):
    """Distance signée à un carré arrondi de 100x100 centré sur (50, 50)."""
    half = 50.0
    qx = abs(x - half) - (half - radius)
    qy = abs(y - half) - (half - radius)
    return math.hypot(max(qx, 0.0), max(qy, 0.0)) + min(max(qx, qy), 0.0) - radius


def point_in_triangle(px, py, ax, ay, bx, by, cx, cy):
    def sign(x1, y1, x2, y2, x3, y3):
        return (x1 - x3) * (y2 - y3) - (y2 - y3) * (x3 - x1)
    d1 = sign(px, py, ax, ay, bx, by)
    d2 = sign(px, py, bx, by, cx, cy)
    d3 = sign(px, py, cx, cy, ax, ay)
    has_neg = d1 < 0 or d2 < 0 or d3 < 0
    has_pos = d1 > 0 or d2 > 0 or d3 > 0
    return not (has_neg and has_pos)


def render(size, ss=4):
    rows = []
    total = ss * ss
    for y in range(size):
        row = bytearray()
        for x in range(size):
            square = 0
            triangle = 0
            for sy in range(ss):
                for sx in range(ss):
                    px = ((x * ss + sx + 0.5) / (size * ss)) * 100.0
                    py = ((y * ss + sy + 0.5) / (size * ss)) * 100.0
                    if sdf_round_rect(px, py, 24.0) <= 0:
                        square += 1
                        if point_in_triangle(px, py, 38.0, 28.0, 38.0, 72.0, 76.0, 50.0):
                            triangle += 1
            alpha = round(255 * square / total)
            if square:
                ratio = triangle / square
                r = round(229 * (1 - ratio) + 255 * ratio)
                g = round(9 * (1 - ratio) + 255 * ratio)
                b = round(20 * (1 - ratio) + 255 * ratio)
            else:
                r = g = b = 0
            row.extend([r, g, b, alpha])
        rows.append(row)
    return rows


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    for size in (16, 32, 48, 128):
        path = os.path.join(OUT_DIR, 'icon%d.png' % size)
        write_png(path, size, render(size))
        print('✓ %s (%d octets)' % (os.path.relpath(path), os.path.getsize(path)))


if __name__ == '__main__':
    main()
