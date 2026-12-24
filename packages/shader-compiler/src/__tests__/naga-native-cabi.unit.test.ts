import { afterEach, describe, expect, it } from 'vitest';

describe('Zero-WASM Native C-ABI Naga routing', () => {
  const g = globalThis as Record<string, unknown>;
  const prev = g.__forgeaxNative;

  afterEach(() => {
    if (prev === undefined) delete g.__forgeaxNative;
    else g.__forgeaxNative = prev;
  });

  it('routes compose, parse, validate, reflection, and free through __forgeaxNative.nagaCallJson without WASM', async () => {
    const ops: Array<Record<string, unknown>> = [];
    g.__forgeaxNative = {
      nagaCallJson(raw: string): string {
        const req = JSON.parse(raw) as Record<string, unknown>;
        ops.push(req);
        switch (req.op) {
          case 'compose_shader':
            return 'struct U { v: f32 }; @group(0) @binding(0) var<uniform> u: U; @compute @workgroup_size(1) fn main() { _ = u.v; }';
          case 'verify_normalized':
            return String(req.normalized);
          case 'parse':
            return '101';
          case 'validate':
            return '202';
          case 'emit_reflection':
            return JSON.stringify({
              schemaVersion: 'shader-reflection/3',
              uvSetCount: 0,
              boundGlobals: [],
              entryPoints: { compute: { main: { reads: [], workgroupSize: [1, 1, 1] } } },
            });
          case 'free_parsed':
          case 'free_validated':
          case 'validate_render_entries':
            return '';
          default:
            throw new Error(`Unexpected op: ${String(req.op)}`);
        }
      },
    };

    const naga = await import('../naga/index.js');
    const fp = await naga.getCompilerFingerprint();
    expect(fp.ok).toBe(true);
    if (fp.ok) expect(fp.value).toBe('native-cabi-naga-30.0.1');

    const compiler = (await naga.prepareNagaCompiler()).unwrap();
    const composed = compiler.composeProgram(
      '@compute @workgroup_size(1) fn main() {}',
      {},
      {},
      (src) => `${src}\n// normalized`,
    );
    expect(composed.source).toContain('// normalized');
    const refl = compiler.emitReflection(composed.module, '{}');
    expect(refl.ok).toBe(true);
    composed.module.free();

    expect(ops.map((o) => o.op)).toEqual([
      'compose_shader',
      'verify_normalized',
      'parse',
      'validate',
      'emit_reflection',
      'free_validated',
    ]);
  });
});
