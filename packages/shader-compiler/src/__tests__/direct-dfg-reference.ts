// Independent Three.js r184 DFGLUT.js (MIT) source texture, little-endian RG16F.
// SHA256 b41ba8e2bd29fa007dfbf034d4d58b853f378062183847846b1f6d228f2c7e79.
const encoded =
  'tTDROkwxTTrSMxw57zUoOPM3pjbRODk1eTkQNPg5UjJTOvAwlDrJL786NS7aOgUt6DofLO064CrqOtEp4Tr/KDg25DhKNs44mTZe' +
  'OE43LDc5OKQ13DhiNG45xDLeOTQxKzoDMFk6Oi5tOuEsbjq6K186MypJOgopLTomKAo66CaUONc2lzjJNqM4dTa8OKw17jicND45' +
  'MjOXOYYx4jk4MBM6dS4pOvUsLTqsKyE6/ykEOrwo3DmQJ605GiZ4OfokrDmoNKw5ozSuOYA0rjkjNLE5DjPCOakx4DljMPw5tS4M' +
  'Oh0tFDrPKwc6/ynpOaMovjk8J4k5syVKOYgkBzlFI3c6IzJ2Oh8yczoEMmo6szFYOhQxRTo7MDQ6ti4mOjEtHjrvKws6DSrsOaEo' +
  'wDkbJ4c5gCVEOUkk+ji9Iqw4VSEHO8ovBjvKLwA7uC/0Onwv2zrqLrQ6AC6FOuwsXjrFKzY6ACoNOpko3DkHJ6A5YiVaOSQkCzlo' +
  'Irc4/SBfONEfaTu5LGg7uyxiO7ssVjuuLDs7eCwNOwoszzrjKpI6mClUOmcoFzrQJtM5PCWJOQIkNTkmItw4vSB9OFQfHTizHak7' +
  'aymoO28pozt7KZg7hyl/O3YpTjsnKQ47lSjCOrcnczo7JiM65yTQOZsjdjnZIRc5fiCyOOceSzhTHcc3HhzSO8sl0TvTJc078CXC' +
  'Ox8mrTtFJn07LSY+O8Ql7DoPJZM6OiQyOs4i0DlbIWk5KiD+OG4ejzjxHB84mxtiN90Z6TurIek7tyHlO+Uh3TtBIsk7pyKgO+wi' +
  'YjvNIg87RyKuOnUhRDqIINQ5SR9gOb4d6Th3HHA46BrxN1MZCDcbGPY76hz2O/sc8zs4Hew7vR3aO3wetzslH307eR8sO0wfxjqm' +
  'HlU6ux3aOb0cWjmdG9g4ABpVOKwYqzc8F7c2mBX8OzYX/DtZF/k75xf0O5YY5DuXGcY7qBqRO4QbQzvSG946ihtlOs0a4jnTGVc5' +
  'zRjKOLMXPjgTFm03vxRvNl4T/zsbEP87ORD8O8gQ+TsmEuo7KBTPO4QVnzvFFlQ7mhfwOs4XdjpxF+o5pBZWOacVvzinFCk4eRM1' +
  'N+oRLTahEAA8GwYAPGoG/jscCPo7TArtOxYN1TuzD6k7TRFjO3wSATsvE4U6RBP0OdISVzkNErU4IhEXODwQAzfTDvA1bQ0APHoA' +
  'ADyJAP47HQH7O3wC8Dv6BNo7gQixO80KbzuXDBA7ew2TOvEN/jnvDVk5ig2vOOkMCDgxDNU28Aq5NaMJADwAAAA8AQD/OxUA+ztZ' +
  'API7/QDdO98BtzscA3k7fAQdO9QFoDrVBgg6WgddOV4Hqjj3BvQ3SAasNnYFhjWfBA==';

export const referenceBytes = Uint8Array.from(atob(encoded), (value) => value.charCodeAt(0));

// Independent double-precision oracle for the dual-scale rational + Bernstein
// GGX DFG fit (g = a/(a+v), h = r/(r+sqrt(v)), RMS ~0.0038) with perceptual roughness.
export function referenceFit(roughness: number, cosine: number): readonly [number, number] {
  const r = Math.min(1, Math.max(0, roughness));
  const v = Math.min(1, Math.max(0, cosine));
  const a = r * r;
  const sv = Math.sqrt(v);
  const g = a / Math.max(a + v, 1e-5);
  const h = r / Math.max(r + sv, 1e-5);
  const h2 = h * h;
  const omr = 1 - r;
  const omr2 = omr * omr;
  const oms = 1 - sv;
  const oms2 = oms * oms;
  const br0 = 4 * r * omr2 * omr;
  const br1 = 6 * a * omr2;
  const br2 = 4 * a * r * omr;
  const br3 = a * a;
  const bs0 = oms2 * oms;
  const bs1 = 3 * sv * oms2;
  const bs2 = 3 * v * oms;
  const bs3 = v * sv;
  const essLoss =
    br0 * (0.0556640625 * bs0 - 0.106201171875 * bs1 - 0.041259765625 * bs2 + 0.1103515625 * bs3) +
    br1 * (-0.068359375 * bs0 + 0.1943359375 * bs1 - 0.07373046875 * bs2 - 0.340576171875 * bs3) +
    br2 *
      (0.036376953125 * bs0 + 0.011962890625 * bs1 + 0.34619140625 * bs2 + 0.391845703125 * bs3) +
    br3 * (-0.018310546875 * bs0 + 0.3056640625 * bs1 + 0.4658203125 * bs2 + 0.60791015625 * bs3) +
    0.611572265625 * g * (1 - g) -
    0.27978515625 * h * (1 - h) -
    0.08154296875 * g * omr +
    0.1259765625 * h * omr;
  const energy = Math.min(1, Math.max(0, 1 - essLoss));
  const u = 1 - v;
  const u2 = u * u;
  const f5 = u2 * u2 * u;
  const biasDelta =
    u *
      (r * (5.422661 - 8.505972 * sv + 3.180477 * v) +
        a * (3.077133 - 3.356553 * r + 0.563756 * a + 4.118037 * sv - 1.485924 * v) +
        g * (-0.625405 + 0.611493 * g - 2.779054 * r + 1.770059 * a) +
        h * (-0.840801 + 2.454665 * h - 0.903527 * h2 - 4.303969 * r - 0.457661 * a)) +
    f5 * (-2.773794 * r + 1.604709 * a + 0.694344 * h - 0.865551 * h2 - 0.253131 * g);
  const bias = Math.min(energy, Math.max(0, f5 + biasDelta));
  return [energy - bias, bias];
}

export const dfgTestReflectance = [
  [0, 0, 0],
  [0.04, 0.04, 0.04],
  [1, 1, 1],
  [0.8, 0.2, 0.05],
  [0.015, 0.003, 0],
  [1, 0, 0],
] as const;

export function referenceFitCompensation(
  r: number,
  nv: number,
  _nl: number,
  f0: readonly number[],
): readonly number[] {
  const v = referenceFit(r, nv);
  const ess = Math.max(v[0] + v[1], 1e-4);
  const scale = Math.max(1 / ess - 1, 0);
  return f0.map((f) => f * scale);
}
