"""Prepare the opt-in Cem Yuksel wWavy study using Python 3's standard library."""

import math
import sys
import zlib
from array import array
from hashlib import sha256
from io import BytesIO
from itertools import product
from pathlib import Path
from struct import pack, unpack_from
from subprocess import check_output
from tempfile import TemporaryDirectory
from zipfile import ZipFile

SOURCE = "https://www.cemyuksel.com/research/hairmodels/"
ARCHIVES = {
    "wWavy.zip": "0c342c822195954278834070d5a36ae31ac7c675e14eb50501330685729ff33e",
    "woman.zip": "b6cc0f1981743a889d17c338d266c56cbfeebb6648546c214c1a8dd990d2fa7f",
}
OUTPUT = Path(__file__).resolve().parent / "generated"


sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from research_mesh import write_mesh


def archive(name):
    data = check_output(
        [
            "curl",
            "--fail",
            "--silent",
            "--show-error",
            "--location",
            "--max-time",
            "120",
            SOURCE + name,
        ]
    )
    if sha256(data).hexdigest() != ARCHIVES[name]:
        raise ValueError(f"{name} no longer matches the studied dataset")
    return ZipFile(BytesIO(data))


def basis(p):
    # Original model looks along X with Z up. Turn the portrait slightly to show depth.
    x, y, z = p
    c, s = math.cos(0.42), math.sin(0.42)
    return (c * y + s * x, z, c * x - s * y)


def unit(v):
    length = math.hypot(*v) or 1
    return tuple(x / length for x in v)


def hair(data, out):
    magic, strands, points, flags, segments = unpack_from("<4s4I", data)
    if (magic, strands, points, flags, segments) != (b"HAIR", 50000, 2450000, 2, 48):
        raise ValueError("Unexpected wWavy topology")
    pos, normal, tangent, uv, color = (array("f") for _ in range(5))
    idx = array("I")
    for strand in range(0, strands, 4):
        path = [
            basis(unpack_from("<3f", data, 128 + 12 * (strand * 49 + j)))
            for j in range(0, 49, 2)
        ]
        base = len(pos) // 3
        tint = 0.45 + 0.55 * (((strand * 2654435761) & 0xFFFFFFFF) / 0xFFFFFFFF)
        for j, p in enumerate(path):
            lo, hi = path[max(0, j - 1)], path[min(24, j + 1)]
            t = unit(tuple(b - a for a, b in zip(lo, hi)))
            side = unit((t[1], -t[0], 0))
            n = (-t[2] * side[1], t[2] * side[0], t[0] * side[1] - t[1] * side[0])
            u = j / 24
            # Compensate for strand subsampling, then taper the last quarter.
            width = 0.15 * (1 - 0.88 * max(0, (u - 0.75) / 0.25))
            for sign in (-1, 1):
                pos.extend(p[k] + sign * width * side[k] for k in range(3))
                normal.extend(tuple(-v for v in n))
                tangent.extend((*t, 1))
                density = tint * (0.62 + 0.38 * min(1, u / 0.35))
                color.extend((density, density, density, 1))
                uv.extend((u, (sign + 1) / 2))
            if j < 24:
                a = base + 2 * j
                idx.extend((a, a + 1, a + 2, a + 2, a + 1, a + 3))
    write_mesh(
        out / "hair.glb",
        {
            "POSITION": (pos, 3),
            "NORMAL": (normal, 3),
            "TANGENT": (tangent, 4),
            "COLOR_0": (color, 4),
            "TEXCOORD_0": (uv, 2),
        },
        idx,
    )


def scalp_tint(points, fibers):
    # A root-density scalp tint represents the short hairs omitted by the ribbon LOD.
    # Keep sparse parts and the exposed face on the original head texture.
    cell = 3.0

    def bucket(p):
        return tuple(math.floor(v / cell) for v in p)

    occupied = {}
    count, _, _, segments = unpack_from("<4I", fibers, 4)
    for i in range(count):
        root = basis(unpack_from("<3f", fibers, 128 + 12 * (segments + 1) * i))
        occupied.setdefault(bucket(root), []).append(root)
    centers = {
        k: tuple(sum(axis) / len(group) for axis in zip(*group))
        for k, group in occupied.items()
    }
    offsets = list(product((-1, 0, 1), repeat=3))
    color = array("f")
    for p in zip(points[0::3], points[1::3], points[2::3]):
        x, y, z = bucket(p)
        nearest = cell * 1.5
        for dx, dy, dz in offsets:
            center = centers.get((x + dx, y + dy, z + dz))
            if center:
                nearest = min(nearest, math.dist(p, center))
        cover = min(1.0, max(0.0, (cell * 1.5 - nearest) / cell))
        cover = cover * cover * (3 - 2 * cover)
        color.extend((1 - 0.85 * cover, 1 - 0.90 * cover, 1 - 0.94 * cover, 1))
    return color


def portrait(obj, fibers, out):
    coords, normals, uvs = [], [], []
    groups = {
        key: ({}, array("f"), array("f"), array("f"), array("I"))
        for key in ["head", "eyes", "lashes"]
    }
    for line in obj.decode().splitlines():
        row = line.split()
        if not row:
            continue
        if row[0] == "v":
            coords.append(basis(map(float, row[1:4])))
        elif row[0] == "vn":
            normals.append(unit(basis(map(float, row[1:4]))))
        elif row[0] == "vt":
            uvs.append((float(row[1]), 1 - float(row[2])))
        elif row[0] == "usemtl":
            table, pos, norm, tex, idx = groups[
                {
                    "Material__11": "head",
                    "02_-_Default": "eyes",
                    "Material__12": "lashes",
                }[row[1]]
            ]
        elif row[0] == "f":
            for key in row[1:]:
                if key not in table:
                    v, t, n = (int(i) - 1 for i in key.split("/"))
                    table[key] = len(table)
                    pos.extend(coords[v])
                    norm.extend(normals[n])
                    tex.extend(uvs[t])
                idx.append(table[key])
    for name, (_, pos, norm, tex, idx) in groups.items():
        attributes = {"POSITION": (pos, 3), "NORMAL": (norm, 3), "TEXCOORD_0": (tex, 2)}
        if name == "head":
            attributes["COLOR_0"] = (scalp_tint(pos, fibers), 4)
        write_mesh(out / (name + ".glb"), attributes, idx)


def tga_png(data):
    w, h, bpp, desc = unpack_from("<HHBB", data, 12)
    if data[:3] != bytes((0, 0, 2)) or bpp != 24 or desc != 0:
        raise ValueError("Unsupported TGA")
    rgb = bytearray()
    for y in reversed(range(h)):
        row = data[18 + 3 * y * w : 18 + 3 * (y + 1) * w]
        line = bytearray(len(row))
        line[0::3], line[1::3], line[2::3] = row[2::3], row[1::3], row[0::3]
        rgb.append(0)
        rgb.extend(line)

    def chunk(tag, payload):
        return (
            pack(">I", len(payload))
            + tag
            + payload
            + pack(">I", zlib.crc32(tag + payload))
        )

    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(rgb))
        + chunk(b"IEND", b"")
    )


if __name__ == "__main__":
    OUTPUT.mkdir(exist_ok=True)
    with TemporaryDirectory(dir=OUTPUT.parent) as temp:
        dest = Path(temp)
        with archive("wWavy.zip") as curves:
            fibers = curves.read("wWavy.hair")
            hair(fibers, dest)
        with archive("woman.zip") as head:
            portrait(head.read("woman.obj"), fibers, dest)
            for name in ["head", "eye"]:
                (dest / (name + ".png")).write_bytes(tga_png(head.read(name + ".tga")))
        for f in dest.iterdir():
            f.replace(OUTPUT / f.name)
    print("Prepared 12,500 wWavy ribbons and the registered head, eyes and lashes.")
