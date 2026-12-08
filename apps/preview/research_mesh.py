"""Write indexed research meshes as an uncompressed glTF binary."""

import json
import sys
from struct import pack


def write_mesh(path, attrs, indices):
    data = bytearray()
    views, accessors = [], []

    def append(values, kind, components, index=False):
        if sys.byteorder != "little":
            values = values[:]
            values.byteswap()
        size = len(values) * values.itemsize
        views.append({"buffer": 0, "byteOffset": len(data), "byteLength": size})
        data.extend(values.tobytes())
        accessors.append(
            {
                "bufferView": len(views) - 1,
                "componentType": 5125 if index else 5126,
                "count": len(values) // components,
                "type": kind,
            }
        )
        return len(accessors) - 1

    fields = {}
    for name, (values, components) in attrs.items():
        fields[name] = append(values, "VEC" + str(components), components)
        if name == "POSITION":
            accessors[-1].update(
                min=[min(values[i::3]) for i in range(3)],
                max=[max(values[i::3]) for i in range(3)],
            )
    mesh = {
        "primitives": [
            {"attributes": fields, "indices": append(indices, "SCALAR", 1, True)}
        ]
    }
    doc = {
        "asset": {"version": "2.0"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0}],
        "meshes": [mesh],
        "buffers": [{"byteLength": len(data)}],
        "bufferViews": views,
        "accessors": accessors,
    }
    header = json.dumps(doc, separators=(",", ":")).encode()
    header += b" " * (-len(header) % 4)
    path.write_bytes(
        pack("<4sII", b"glTF", 2, 28 + len(header) + len(data))
        + pack("<I4s", len(header), b"JSON")
        + header
        + pack("<I4s", len(data), b"BIN\0")
        + data
    )
