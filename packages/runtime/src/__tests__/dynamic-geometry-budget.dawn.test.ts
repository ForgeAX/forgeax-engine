import { expect, it, vi } from 'vitest';
import { createRenderer } from '../createRenderer';

const MANIFEST_URL = `data:application/json,${encodeURIComponent(JSON.stringify({ entries: [] }))}`;

const MIB = 1024 * 1024;

it.each([
  undefined,
  128 * MIB,
  512 * MIB,
])('assembles the requested dynamic mesh budget (%s bytes)', async (bytes) => {
  const result = await createRenderer(
    null,
    {
      ...(bytes === undefined ? {} : { dynamicGeometryMeshBudgetBytes: bytes }),
    },
    { shaderManifestUrl: MANIFEST_URL },
  );
  const renderer = result.unwrap();
  try {
    expect(renderer.inspect().dynamicGeometry).toMatchObject({
      maxMeshBytes: bytes ?? 64 * MIB,
    });
  } finally {
    renderer.dispose();
  }
});

it.each([
  0,
  -1,
  1.5,
  NaN,
  Infinity,
  512 * MIB + 1,
])('rejects invalid assembled mesh budgets (%s)', async (bytes) => {
  const requestAdapter = vi.spyOn(navigator.gpu, 'requestAdapter');
  try {
    const result = await createRenderer(
      null,
      { dynamicGeometryMeshBudgetBytes: bytes },
      { shaderManifestUrl: MANIFEST_URL },
    );
    if (result.ok) result.value.dispose();
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(result.error.message).toContain('maxMeshBytes must be a positive safe integer');
    expect(requestAdapter).not.toHaveBeenCalled();
  } finally {
    requestAdapter.mockRestore();
  }
});
