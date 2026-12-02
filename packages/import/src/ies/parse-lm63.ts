import type { Result } from '@forgeax/engine-types';
import { err, ok } from '@forgeax/engine-types';

export interface Lm63TypeC {
  readonly tilt: 'NONE';
  readonly verticalAnglesDeg: readonly number[];
  readonly horizontalAnglesDeg: readonly number[];
  readonly candela: readonly number[];
}

export interface Lm63ParseError {
  readonly code: 'invalid-ies' | 'unsupported-tilt' | 'unsupported-photometric-type';
  readonly reason: string;
}

function numericTokens(source: string, startLine: number): number[] {
  return source
    .split(/\r?\n/)
    .slice(startLine)
    .join(' ')
    .replaceAll(',', ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map(Number);
}

const strictlyIncreasing = (values: readonly number[]) =>
  values.every((value, index) => index === 0 || value > (values[index - 1] ?? Infinity));

const invalidIes = (reason: string) => err<Lm63ParseError>({ code: 'invalid-ies', reason });

export function parseLm63TypeC(source: string): Result<Lm63TypeC, Lm63ParseError> {
  const lines = source.split(/\r?\n/);
  const tiltLine = lines.findIndex((line) => /^\s*TILT\s*=/i.test(line));
  const tiltSource = tiltLine >= 0 ? lines[tiltLine] : undefined;
  if (tiltSource === undefined) return invalidIes('missing TILT declaration');
  const tilt = tiltSource
    .slice(tiltSource.indexOf('=') + 1)
    .trim()
    .toUpperCase();
  if (tilt !== 'NONE') return err({ code: 'unsupported-tilt', reason: `TILT=${tilt}` });

  const values = numericTokens(source, tiltLine + 1);
  // Ten lamp/geometry fields, then ballast factor, future use and input watts.
  const angleOffset = 13;
  if (values.length < angleOffset || !values.slice(0, angleOffset).every(Number.isFinite))
    return invalidIes('numeric header is incomplete or non-finite');
  const candelaMultiplier = values[2] as number;
  const verticalCount = values[3] as number;
  const horizontalCount = values[4] as number;
  const photometricType = values[5] as number;
  if (photometricType !== 1)
    return err({
      code: 'unsupported-photometric-type',
      reason: `photometric type ${photometricType} is not Type C`,
    });
  if (
    !Number.isInteger(verticalCount) ||
    !Number.isInteger(horizontalCount) ||
    verticalCount < 2 ||
    horizontalCount < 1
  )
    return invalidIes('angle counts are invalid');

  const verticalEnd = angleOffset + verticalCount;
  const horizontalEnd = verticalEnd + horizontalCount;
  const candelaEnd = horizontalEnd + verticalCount * horizontalCount;
  if (values.length < candelaEnd) return invalidIes('angle or candela table is incomplete');
  const verticalAnglesDeg = values.slice(angleOffset, verticalEnd);
  const horizontalAnglesDeg = values.slice(verticalEnd, horizontalEnd);
  const candela = values.slice(horizontalEnd, candelaEnd).map((value) => value * candelaMultiplier);
  const vStart = verticalAnglesDeg[0],
    vEnd = verticalAnglesDeg.at(-1),
    hStart = horizontalAnglesDeg[0],
    hEnd = horizontalAnglesDeg.at(-1);
  const validVertical =
    (vStart === 0 && (vEnd === 90 || vEnd === 180)) || (vStart === 90 && vEnd === 180);
  const validHorizontal =
    (hStart === 0 && (hEnd === 0 || hEnd === 90 || hEnd === 180 || hEnd === 360)) ||
    (hStart === 90 && hEnd === 270);
  if (
    !verticalAnglesDeg.every(Number.isFinite) ||
    !horizontalAnglesDeg.every(Number.isFinite) ||
    !candela.every(Number.isFinite) ||
    candelaMultiplier < 0 ||
    candela.some((value) => value < 0) ||
    !strictlyIncreasing(verticalAnglesDeg) ||
    !strictlyIncreasing(horizontalAnglesDeg) ||
    !validVertical ||
    !validHorizontal
  )
    return invalidIes('Type C angles or candela values are invalid');
  return ok({ tilt: 'NONE', verticalAnglesDeg, horizontalAnglesDeg, candela });
}
