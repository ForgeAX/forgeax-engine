// CSSOM identifier serialization, used by CSS.escape() on native hosts.
export function escapeCssIdentifier(value: string): string {
  const input = String(value);
  const first = input.charCodeAt(0);
  if (input === '-') return '\\-';

  let escaped = '';
  for (let index = 0; index < input.length; index++) {
    const code = input.charCodeAt(index);
    const character = input[index];
    const digit = code >= 0x30 && code <= 0x39;
    if (code === 0) {
      escaped += '\uFFFD';
    } else if (
      code <= 0x1f ||
      code === 0x7f ||
      (digit && (index === 0 || (index === 1 && first === 0x2d)))
    ) {
      escaped += `\\${code.toString(16)} `;
    } else if (
      code >= 0x80 ||
      digit ||
      code === 0x2d ||
      code === 0x5f ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a)
    ) {
      escaped += character;
    } else {
      escaped += `\\${character}`;
    }
  }
  return escaped;
}
