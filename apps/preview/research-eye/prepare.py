"""Convert the pinned U2Eyes research meshes and keep the original UV charts."""

from array import array
from hashlib import sha256
from math import hypot
from pathlib import Path
from struct import unpack_from, iter_unpack
from subprocess import check_output
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from research_mesh import write_mesh

SOURCE = "https://raw.githubusercontent.com/benoit-bossavit/U2Eyes/a0633fb49bde4cd693b22de760ba220f8300faaf/Assets/"
FILES = {
    "Eyeball/eyeball.3ds": (
        "eye",
        "1c81767660d62a305ebc2fd11a1dd424262ff902e1ce819df1cdf20c8e6ff83d",
    ),
    "eye_region.3ds": (
        "lids",
        "c338a40ef586514c202bc2df7bb8f416c64f45c57a87df3b7bab923f8df33393",
    ),
    "Resources/IrisTextures/eyeball_green.png": (
        "eye",
        "eac4e6c5576ddb63dde2e9b1a908634431914a84bf402aa4fd528dfecf2c7de8",
    ),
    "Resources/SkinTextures/f01_color.png": (
        "lids",
        "a7c6d9849c266debfb6dec6e1c04fe1dbefc9845b9604209561c138d819b08b3",
    ),
}
OUTPUT = Path(__file__).resolve().parent / "generated"


def smooth_lids(vertices, uv, triangles):
    # Loop subdivision of the author cage, including its two open boundaries.
    from collections import defaultdict
    from math import cos, pi

    points = [(*p, *t) for p, t in zip(vertices, uv)]
    for _ in range(2):
        opposite, neighbors = defaultdict(list), defaultdict(set)
        for a, b, c in triangles:
            for i, j, k in ((a, b, c), (b, c, a), (c, a, b)):
                opposite[tuple(sorted((i, j)))].append(k)
                neighbors[i].add(j)
                neighbors[j].add(i)
        border = defaultdict(list)
        for (i, j), other in opposite.items():
            if len(other) == 1:
                border[i].append(j)
                border[j].append(i)
        result = []
        for i, p in enumerate(points):
            ring = border[i] or neighbors[i]
            n = len(ring)
            beta = (
                0.125
                if border[i]
                else (0.625 - (0.375 + 0.25 * cos(2 * pi / n)) ** 2) / n
            )
            result.append(
                tuple(
                    (1 - n * beta) * v + beta * sum(points[j][k] for j in ring)
                    for k, v in enumerate(p)
                )
            )
        mid = {}
        for (i, j), other in opposite.items():
            mid[i, j] = mid[j, i] = len(result)
            if len(other) == 2:
                result.append(
                    tuple(
                        (3 * (a + b) + c + d) / 8
                        for a, b, c, d in zip(
                            points[i], points[j], points[other[0]], points[other[1]]
                        )
                    )
                )
            else:
                result.append(tuple((a + b) / 2 for a, b in zip(points[i], points[j])))
        faces = []
        for a, b, c in triangles:
            x, y, z = mid[a, b], mid[b, c], mid[c, a]
            faces.extend(((a, x, z), (x, b, y), (z, y, c), (x, y, z)))
        points, triangles = result, faces
    # The Unity scene shrinkwraps the inner lid margin to the globe. Its
    # sclera has radius 1.205; a slight overlap closes the rasterized rim.
    inner = set()
    for (a, b), adjacent in opposite.items():
        if len(adjacent) == 1 and hypot(*points[a][:3]) < 2:
            inner.update((a, mid[a, b], b))
    adjacency = defaultdict(set)
    for a, b, c in triangles:
        adjacency[a].update((b, c))
        adjacency[b].update((a, c))
        adjacency[c].update((a, b))
    offsets = {}
    for i in inner:
        p = points[i]
        offsets[i] = tuple(v * (1.195 / hypot(*p[:3]) - 1.0) for v in p[:3])
    frontier = inner
    for _ in range(6):
        following = {j for i in frontier for j in adjacency[i] if j not in offsets}
        for j in following:
            prior = [offsets[i] for i in adjacency[j] if i in frontier]
            offsets[j] = tuple(0.7 * sum(axis) / len(prior) for axis in zip(*prior))
        frontier = following
    for i, shift in offsets.items():
        p = points[i]
        points[i] = tuple(v + dv for v, dv in zip(p[:3], shift)) + p[3:]
    return [p[:3] for p in points], [p[3:] for p in points], triangles


def mesh(data, out):
    # The two pinned 3DS files each contain one indexed triangle object.
    fields = {}

    def visit(start, end):
        while start < end:
            kind, length = unpack_from("<HI", data, start)
            p, stop = start + 6, start + length
            if length < 6 or stop > end:
                raise ValueError("Invalid 3DS chunk length")
            if kind in (0x4D4D, 0x3D3D, 0x4100):
                visit(p, stop)
            elif kind == 0x4000:
                visit(data.index(0, p, stop) + 1, stop)
            elif kind in (0x4110, 0x4120, 0x4140):
                (count,) = unpack_from("<H", data, p)
                fmt, size = {
                    0x4110: ("<3f", 12),
                    0x4120: ("<4H", 8),
                    0x4140: ("<2f", 8),
                }[kind]
                fields[kind] = list(
                    iter_unpack(fmt, data[p + 2 : p + 2 + count * size])
                )
            start = stop

    visit(0, len(data))
    pos = [(x * 100, z * 100, -y * 100) for x, y, z in fields[0x4110]]
    uv = [(u, 1 - v) for u, v in fields[0x4140]]
    faces = [row[:3] for row in fields[0x4120]]
    if out.stem == "lids":
        pos, uv, faces = smooth_lids(pos, uv, faces)
    norms = [[0.0, 0.0, 0.0] for _ in pos]
    indices = array("I")
    for a, b, c in faces:
        indices.extend((a, b, c))
        u = [p - q for p, q in zip(pos[b], pos[a])]
        v = [p - q for p, q in zip(pos[c], pos[a])]
        for k in range(3):
            n = u[(k + 1) % 3] * v[(k + 2) % 3] - u[(k + 2) % 3] * v[(k + 1) % 3]
            for i in (a, b, c):
                norms[i][k] += n
    flat = lambda rows: array("f", (v for row in rows for v in row))
    write_mesh(
        out,
        {
            "POSITION": (flat(pos), 3),
            "NORMAL": (
                flat([tuple(v / (hypot(*n) or 1) for v in n) for n in norms]),
                3,
            ),
            "TEXCOORD_0": (flat(uv), 2),
        },
        indices,
    )


def main():
    OUTPUT.mkdir(exist_ok=True)
    for path, (name, digest) in FILES.items():
        data = check_output(["curl", "-fsSL", "--max-time", "120", SOURCE + path])
        if sha256(data).hexdigest() != digest:
            raise ValueError(f"Unexpected content for {path}")
        if path.endswith(".3ds"):
            mesh(data, OUTPUT / (name + ".glb"))
        else:
            (OUTPUT / (name + ".png")).write_bytes(data)


if __name__ == "__main__":
    main()
