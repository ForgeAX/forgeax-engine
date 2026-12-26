#!/usr/bin/env python3
"""Select tracked agent guidance for the shared English-only character gate."""
import argparse
import os
import subprocess
import sys
from pathlib import Path

from check_english_only import DEFAULT_CODE_EXTENSIONS, scan_text

SKILL_TEXT_EXTENSIONS = DEFAULT_CODE_EXTENSIONS | {
    ".md", ".mdx", ".html", ".css", ".json", ".txt", ".sh",
}

# Narrow, explicit exception for Skye's exact Chinese wake name inside the two
# English entrypoints that AI harnesses read to discover and trigger the skill.
EXACT_WAKE_ALLOWLIST = {
    "skills/skye/SKILL.md": ("\u5c0f\u5929",),
    "templates/AGENTS.md": ("\u5c0f\u5929",),
}


def mask_allowed_tokens(rel_path: str, text: str) -> str:
    tokens = EXACT_WAKE_ALLOWLIST.get(rel_path)
    if not tokens:
        return text
    masked = text
    for token in tokens:
        masked = masked.replace(token, " " * len(token))
    return masked


def main():
    # This gate reports the rejected characters themselves. Windows console
    # encodings must not turn a valid violation into an encoding failure.
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[2])
    args = parser.parse_args()
    try:
        root = args.root.resolve(strict=True)
        tracked = subprocess.check_output(
            ["git", "-C", str(root), "ls-files", "-z"], stderr=subprocess.PIPE,
        ).decode("utf-8").split("\0")
        paths = [
            name for name in tracked if name and (
                Path(name).name in {"AGENTS.md", "CLAUDE.md", "SKILL.md"}
                or (name.startswith("skills/")
                    and Path(name).suffix.lower() in SKILL_TEXT_EXTENSIONS
                    and Path(name).name not in {"SKILL.zh-CN.md", "SDK-AGENTS.zh-CN.md"})
            )
        ]
        # The shared scanner skips unreadable inputs. CI must not silently pass
        # when a tracked instruction file is missing or has invalid encoding.
        violations = []
        for name in paths:
            path = root / name
            if not path.resolve(strict=True).is_relative_to(root):
                raise ValueError(f"instruction path leaves repository: {name}")
            text = path.read_text(encoding="utf-8")
            rel = Path(name).as_posix()
            for line, col, c, cp, uname in scan_text(mask_allowed_tokens(rel, text)):
                violations.append((name, line, col, c, cp, uname))
        print(f"English-only agent guidance: {len(paths)} tracked files", flush=True)
        if not paths:
            return 0
        for name, line, col, c, cp, uname in violations:
            print(f"{name}:{line}:{col}: U+{cp:04X} {uname} ({c!r})")
        if violations:
            files = len({v[0] for v in violations})
            print(f"\n{len(violations)} violation(s) in {files} file(s)", file=sys.stderr)
            return 1
        print("All clean.", file=sys.stderr)
        return 0
    except (OSError, UnicodeError, ValueError, subprocess.CalledProcessError) as error:
        print(f"agent-docs-english: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
