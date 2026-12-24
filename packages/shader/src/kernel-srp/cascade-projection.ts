/** Use the admitted shadow VP, including cached maps. Each layout owns the fourth word. */
export function writeCascadeScales(out: Float32Array, matrix: number, dst: number): void {
  for (let row = 0; row < 3; ++row) {
    const i = matrix + row;
    const x = out[i] ?? 0;
    const y = out[i + 4] ?? 0;
    const z = out[i + 8] ?? 0;
    out[dst + row] = Math.max(1e-6, Math.sqrt(x * x + y * y + z * z));
  }
}
