// Auto exposure meter module. Runtime uses the cooked WGSL string directly.
// The three entry points execute as ordered dispatches in one meter pass.
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> histogram: array<atomic<u32>>;
@group(0) @binding(2) var<storage, read_write> state: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read_write> candidate: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read> parameters: AutoExposureParameters;

var<workgroup> localHistogram: array<atomic<u32>, 64>;

fn accumulateSample(
  block: vec2<u32>,
  dimensions: vec2<u32>,
  scale: u32,
  halfResolution: bool,
) {
  let classified = classifyExposureBlock(source, parameters, block, dimensions, scale, halfResolution);
  for (var lane = 0u; lane < 4u; lane++) {
    let value = exposureBinWeights(classified[lane], scale);
    if (value.y > 0u) { atomicAdd(&localHistogram[value.x], value.y); }
    if (value.z > 0u) { atomicAdd(&localHistogram[value.x + 1u], value.z); }
  }
}

@compute @workgroup_size(128, 1, 1)
fn auto_exposure_clear(@builtin(local_invocation_index) localIndex: u32) {
  atomicStore(&histogram[localIndex], 0u);
}

@compute @workgroup_size(256, 1, 1)
fn auto_exposure_histogram(
  @builtin(local_invocation_index) localIndex: u32,
  @builtin(workgroup_id) workgroupId: vec3<u32>,
  @builtin(num_workgroups) numWorkgroups: vec3<u32>,
) {
  meterHistogram(localIndex, workgroupId, numWorkgroups, false);
}

@compute @workgroup_size(256, 1, 1)
fn auto_exposure_histogram_half(
  @builtin(local_invocation_index) localIndex: u32,
  @builtin(workgroup_id) workgroupId: vec3<u32>,
  @builtin(num_workgroups) numWorkgroups: vec3<u32>,
) {
  meterHistogram(localIndex, workgroupId, numWorkgroups, true);
}

fn meterHistogram(localIndex: u32, workgroupId: vec3<u32>, numWorkgroups: vec3<u32>, halfResolution: bool) {
  let dimensions = textureDimensions(source);
  let stride = select(4u, 2u, halfResolution);
  let sampleGrid = (dimensions.xy + vec2<u32>(stride - 1u)) / vec2<u32>(stride);
  let scale = HISTOGRAM_WEIGHT;

  // Each 16x16 group covers at most 1024 samples, keeping 13.19 sums inside a u32.
  if (localIndex < HISTOGRAM_SIZE) { atomicStore(&localHistogram[localIndex], 0u); }
  workgroupBarrier();
  let localGrid = vec2<u32>(localIndex % 16u, localIndex / 16u);
  let tileSize = vec2<u32>(16u);
  let blockStart = workgroupId.xy * tileSize + localGrid;
  let blockStride = numWorkgroups.xy * tileSize;
  for (var blockY = blockStart.y; blockY < sampleGrid.y; blockY += blockStride.y) {
    for (var blockX = blockStart.x; blockX < sampleGrid.x; blockX += blockStride.x) {
      accumulateSample(
        vec2<u32>(blockX, blockY),
        dimensions,
        scale,
        halfResolution,
      );
    }
  }
  workgroupBarrier();

  // The device-wide sum needs more than 32 bits. Use the low/carry pair from
  // Atomic 13.19 fixed-point histogram bin accumulation in a WebGPU storage buffer.
  if (localIndex < HISTOGRAM_SIZE) {
    let localCount = atomicLoad(&localHistogram[localIndex]);
    if (localCount > 0u) {
      let old = atomicAdd(&histogram[2u * localIndex], localCount);
      if (old + localCount < old) { atomicAdd(&histogram[2u * localIndex + 1u], 1u); }
    }
  }
}

@compute @workgroup_size(1, 1, 1)
fn auto_exposure_adapt() {
  var counts: array<f32, 64>;
  var total = 0.0;
  for (var index = 0u; index < HISTOGRAM_SIZE; index++) {
    let low = atomicLoad(&histogram[2u * index]);
    let carry = atomicLoad(&histogram[2u * index + 1u]);
    let count = f32(low) / f32(HISTOGRAM_WEIGHT) + f32(carry) * 8192.0;
    counts[index] = count;
    total += count;
  }
  candidate[0] = adaptExposureHistogram(counts, total, state[0], parameters);
}
