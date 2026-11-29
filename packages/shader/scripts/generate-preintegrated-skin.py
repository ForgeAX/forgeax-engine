"""Regenerate the RGB skin transfer in brdf.wgsl. Use --check to verify it."""
import argparse
import math
from pathlib import Path

# d'Eon and Luebke, GPU Gems 3, Chapter 14, Table 14-1 (variance in mm^2).
VARIANCES = (0.0064, 0.0484, 0.187, 0.567, 1.99, 7.41)
WEIGHTS = ((.233, .455, .649), (.100, .336, .344), (.118, .198, 0),
           (.113, .007, .007), (.358, .004, 0), (.078, 0, 0))
WIDTH, HEIGHT = 33, 9
BEGIN = "// Begin generated preintegrated skin transfer."
END = "// End generated preintegrated skin transfer."


def integrate(cosine, spread, steps):
    if spread == 0:
        return (0, 0, 0)
    radius = 2.0 / spread
    theta = math.acos(cosine)
    total = [0.0] * 3
    light = [0.0] * 3
    for index in range(steps):
        angle = math.pi * (index + 0.5) / steps
        distance = 2 * radius * math.sin(angle / 2)
        irradiance = (max(math.cos(theta + angle), 0) + max(math.cos(theta - angle), 0)) / 2
        for variance, rgb in zip(VARIANCES, WEIGHTS):
            density = math.exp(-distance ** 2 / (2 * variance)) / math.sqrt(variance)
            for channel in range(3):
                weight = density * rgb[channel]
                total[channel] += weight
                light[channel] += weight * irradiance
    return tuple(max(0, value / mass - max(cosine, 0)) / math.pi
                 for value, mass in zip(light, total))


def quantize(value):
    # Store the positive additional Lambert response in 10 bits, range [0, 1/8].
    assert 0 <= value <= 0.125
    return round(value * 8184)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    grid = []
    rows = []
    for y in range(HEIGHT):
        words = []
        for x in range(WIDTH):
            rgb = integrate(2 * x / (WIDTH - 1) - 1, y / (HEIGHT - 1), 512)
            r, g, b = map(quantize, rgb)
            grid.append((r, g, b))
            words.append(f'{r | g << 10 | b << 20}u')
        rows.append('  ' + ', '.join(words) + ',')
    output = '\n'.join([BEGIN, f'const skinIntegral = array<u32, {WIDTH * HEIGHT}>(', *rows, ');', END])
    path = Path(__file__).resolve().parents[1] / 'src' / 'brdf.wgsl'
    original = path.read_text()
    start = original.index(BEGIN)
    updated = original[:start] + output + original[original.index(END, start) + len(END):]
    if args.check:
        if original != updated:
            raise SystemExit('Regenerate the skin integral')
        # Compare cell-centre interpolation to four-times denser circle quadrature.
        worst = 0.0
        for y in range(HEIGHT - 1):
            for x in range(WIDTH - 1):
                reference = integrate(2 * (x + 0.5) / (WIDTH - 1) - 1,
                                      (y + 0.5) / (HEIGHT - 1), 2048)
                i = y * WIDTH + x
                corners = (grid[i], grid[i + 1], grid[i + WIDTH], grid[i + WIDTH + 1])
                for channel in range(3):
                    value = sum(c[channel] for c in corners) / (4 * 8184)
                    worst = max(worst, abs(value - reference[channel]))
        assert worst < 0.003, worst
        middle = grid[(HEIGHT - 1) * WIDTH + WIDTH // 2]
        assert middle[0] > middle[1] > middle[2] > 0
        assert not any(any(rgb) for rgb in grid[:WIDTH])
        print(f'{(WIDTH - 1) * (HEIGHT - 1)} cell centres, peak absolute error {worst:.6f}')
    else:
        path.write_text(updated)


if __name__ == '__main__':
    main()
