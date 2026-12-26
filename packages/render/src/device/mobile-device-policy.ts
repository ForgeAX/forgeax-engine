// Android WebView may expose only a coarse WebGPU architecture. Observe a family,
// never a full driver fingerprint. Release the one-pixel probe before device creation.
let observed: string | undefined;
export function androidGpuFamily(): string | undefined {
  if (observed !== undefined) return observed;
  try {
    const canvas =
      typeof OffscreenCanvas === 'function'
        ? new OffscreenCanvas(1, 1)
        : globalThis.document?.createElement('canvas');
    if (!canvas) return undefined;
    canvas.width = canvas.height = 1;
    const gl = canvas.getContext('webgl2');
    if (!gl || !('getExtension' in gl)) return undefined;
    try {
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      if (!ext) return undefined;
      const name = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL));
      observed = /\b(?:Adreno(?:\s*\(TM\))?[ -]*\d{3}|Mali[ -]*G\d{2,3})\b/i.exec(name)?.[0];
      return observed;
    } finally {
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
  } catch {
    return undefined;
  }
}

/** Interpret silicon independently of phone brands, reported frame time and host. */
export function mobileGpuPolicy(family: string | undefined) {
  const adreno = /\badreno(?:\s*\(tm\))?[ -]*(\d{3})\b/i.exec(family ?? '');
  const series = Number(adreno?.[1]);
  return {
    entryLevel: (series >= 610 && series < 620) || /\bmali[ -]*g(?:31|51|52)\b/i.test(family ?? ''),
    avoidVulkan: series >= 610 && series <= 615,
  };
}

export function mobileQualityRecommendation(facts: {
  readonly memoryGiB?: number;
  readonly logicalCores?: number;
  readonly gpuFamily?: string;
  readonly graphicsBackend?: string;
}) {
  if (facts.memoryGiB !== undefined && facts.memoryGiB <= 3) return 'low-memory';
  if (mobileGpuPolicy(facts.gpuFamily).entryLevel) return 'entry-gpu';
  const smallCpu = facts.logicalCores !== undefined && facts.logicalCores <= 4;
  const legacy = facts.graphicsBackend === 'gles' || facts.graphicsBackend === 'webgl2';
  return smallCpu && (legacy || (facts.memoryGiB ?? Infinity) <= 4) ? 'limited-cpu' : 'standard';
}

export function mobileSceneShortSide(level: 'low' | 'medium' | 'high' | 'epic' | 'cinematic') {
  return level === 'low' ? 540 : level === 'medium' ? 720 : undefined;
}
