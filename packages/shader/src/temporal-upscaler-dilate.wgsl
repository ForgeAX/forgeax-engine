@group(0) @binding(0) var sceneTemporal: texture_2d<f32>;
@group(0) @binding(1) var linearSampler: sampler;
@group(0) @binding(2) var<uniform> params: TemporalUpscalerParams;
@group(0) @binding(3) var dilatedOutput: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var edgeOutput: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(19) var<storage, read_write> prevAtomics: array<atomic<u32>>;
@group(0) @binding(20) var<storage, read_write> reprojectionFieldOut: array<vec4<u32>>;

var<workgroup> dilateTile: array<vec4<f32>, 100>;
var<workgroup> dilateZTile: array<f32, 100>;
var<workgroup> dilatePrevZTile: array<f32, 100>;
var<workgroup> dilateHasPrevZTile: array<u32, 100>;

struct TemporalUpscalerCachedAux {
  prevDeviceZ: f32,
  hasPrevDeviceZ: bool,
};

fn temporalUpscalerDilateSample(p: vec2<i32>, origin: vec2<i32>) -> vec4<f32> {
  let local = p - origin;
  return dilateTile[u32(local.y * 10 + local.x)];
}
fn temporalUpscalerDilateZSample(p: vec2<i32>, origin: vec2<i32>) -> f32 {
  let local = p - origin;
  return dilateZTile[u32(local.y * 10 + local.x)];
}
fn temporalUpscalerDilateAuxSample(p: vec2<i32>, origin: vec2<i32>) -> TemporalUpscalerCachedAux {
  let local = p - origin;
  let idx = u32(local.y * 10 + local.x);
  return TemporalUpscalerCachedAux(dilatePrevZTile[idx], dilateHasPrevZTile[idx] != 0u);
}

fn temporalUpscalerScatterClosestOccluder(
  validOutputPixel: bool,
  pixel: vec2<u32>,
  motionUv: vec2<f32>,
  prevClosestDeviceZ: f32,
) {
  let atomicCap = arrayLength(&prevAtomics);
  if (atomicCap < 2u) { return; }
  let viewportMax = max(vec2<u32>(params.inputSize), vec2<u32>(1u));
  let inputExtent = temporalUpscalerAtomicInputExtent(params);
  let extentF = vec2<f32>(inputExtent);
  let uv = (vec2<f32>(pixel) + 0.5) / params.inputSize;
  let prevViewportUv = uv - motionUv;
  let prevInputBufferUv = prevViewportUv * (vec2<f32>(viewportMax) / extentF);
  let minUv = vec2<f32>(-0.5) / extentF;
  let maxUv = (vec2<f32>(viewportMax) + vec2<f32>(0.5)) / extentF;
  let validHistoryCoord = validOutputPixel &&
    all(prevInputBufferUv > minUv) &&
    all(prevInputBufferUv < maxUv);
  if (!validHistoryCoord) { return; }

  let encodedVel = temporalUpscalerEncodeHoleFillingVelocity(motionUv * params.inputSize);
  let coord = prevInputBufferUv * extentF - vec2<f32>(0.5);
  let baseI = vec2<i32>(floor(coord));
  let frac = coord - vec2<f32>(baseI);
  let isOrtho = params.depthModel.z > 0.0;

  let clampedZ = clamp(prevClosestDeviceZ, 0.0, 1.999);
  let fp16Z = pack2x16float(vec2<f32>(clampedZ, 0.0)) & 0x3fffu;
  let perspWord = (fp16Z << TEMPORAL_UPSCALER_HOLE_FILL_BITS) | encodedVel;
  let orthoDepth = clamp(u32(round(clamp(clampedZ, 0.0, 1.0) * 8388607.0)), 0u, 8388607u) << 9u;
  let orthoWord0 = orthoDepth | ((encodedVel >> 9u) & 0x1ffu);
  let orthoWord1 = orthoDepth | (encodedVel & 0x1ffu);

  for (var i = 0u; i < 4u; i++) {
    let ox = i32(i & 1u);
    let oy = i32((i >> 1u) & 1u);
    let wx = select(1.0 - frac.x, frac.x, ox != 0);
    let wy = select(1.0 - frac.y, frac.y, oy != 0);
    let finalAdd = u32(round(wx * wy * 63.0));
    let tapI = baseI + vec2<i32>(ox, oy);
    if (finalAdd == 0u || any(tapI < vec2<i32>(0))) { continue; }
    let tapU = vec2<u32>(tapI);
    if (any(tapU >= viewportMax) || !temporalUpscalerIsPrevAtomicBufferPixel(tapU, inputExtent)) { continue; }
    let idx0 = temporalUpscalerPrevAtomicBufferIndex(tapU, 0u, inputExtent);
    if (idx0 >= atomicCap) { continue; }
    if (isOrtho) {
      let prev0 = atomicMax(&prevAtomics[idx0], orthoWord0);
      if (prev0 < orthoWord0) {
        let idx1 = temporalUpscalerPrevAtomicBufferIndex(tapU, 1u, inputExtent);
        if (idx1 < atomicCap) {
          atomicMax(&prevAtomics[idx1], orthoWord1);
        }
      }
    } else {
      atomicMax(&prevAtomics[idx0], perspWord);
    }
  }
}

@compute @workgroup_size(8, 8)
fn temporal_upscaler_dilate(@builtin(global_invocation_id) id: vec3<u32>,
  @builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) lane: u32) {
  let maxExtent = vec2<i32>(textureDimensions(sceneTemporal)) - vec2<i32>(1);
  let origin = vec2<i32>(group.xy * 8u) - vec2<i32>(1);
  let y0 = (lane * 6554u) >> 16u;
  let x0 = lane - y0 * 10u;
  let p0 = clamp(origin + vec2<i32>(i32(x0), i32(y0)), vec2<i32>(0), maxExtent);
  let s0 = loadSceneTemporal(p0);
  let a0 = loadSceneTemporalAux(p0);
  dilateTile[lane] = s0;
  dilateZTile[lane] = select(temporalUpscalerDeviceZ(s0), a0.currDeviceZ, a0.currDeviceZ > 0.0);
  dilatePrevZTile[lane] = a0.prevDeviceZ;
  dilateHasPrevZTile[lane] = select(0u, 1u, a0.hasPrevDeviceZ);
  if (lane < 36u) {
    let n1 = lane + 64u;
    let y1 = (n1 * 6554u) >> 16u;
    let x1 = n1 - y1 * 10u;
    let p1 = clamp(origin + vec2<i32>(i32(x1), i32(y1)), vec2<i32>(0), maxExtent);
    let s1 = loadSceneTemporal(p1);
    let a1 = loadSceneTemporalAux(p1);
    dilateTile[n1] = s1;
    dilateZTile[n1] = select(temporalUpscalerDeviceZ(s1), a1.currDeviceZ, a1.currDeviceZ > 0.0);
    dilatePrevZTile[n1] = a1.prevDeviceZ;
    dilateHasPrevZTile[n1] = select(0u, 1u, a1.hasPrevDeviceZ);
  }
  workgroupBarrier();
  let viewportMax = max(vec2<u32>(params.inputSize), vec2<u32>(1u));
  if (any(id.xy >= viewportMax)) { return; }
  let p = vec2<i32>(id.xy);
  let ext = temporalUpscalerDilateExtended(p, origin);
  textureStore(dilatedOutput, p, ext.result.dilated);
  textureStore(edgeOutput, p, ext.result.edge);

  let rfCap = viewportMax.x * viewportMax.y;
  let rfIdx = id.y * viewportMax.x + id.x;
  if (temporalUpscalerDecodeFeatureFlags(params.resurrection.z).reprojectionField && arrayLength(&prevAtomics) >= 128u && arrayLength(&reprojectionFieldOut) >= rfCap && rfIdx < arrayLength(&reprojectionFieldOut)) {
    reprojectionFieldOut[rfIdx] = ext.rfWord;
    temporalUpscalerScatterClosestOccluder(ext.bestValidMotion, id.xy, ext.result.dilated.xy, ext.bestPrevZ);
  }
}
