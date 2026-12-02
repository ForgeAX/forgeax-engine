import type { RenderFeatureFullscreenProgramDeclaration } from '../plan';

export function distanceOutlineFloodEntryPoint(step: number): string {
  return step === 1 ? 'fs_main' : `fs_step_${step}`;
}

const DIST_HEADER = /* wgsl */ `
struct Output{@builtin(position) position:vec4<f32>,@location(0) uv:vec2<f32>};
@vertex fn vs_main(@builtin(vertex_index)i:u32)->Output{let p=vec2<f32>(f32((i<<1u)&2u),f32(i&2u));return Output(vec4<f32>(p*2-1,0,1),vec2<f32>(p.x,1-p.y));}
struct Params{normal:vec4<f32>,accent:vec4<f32>,shape:vec4<f32>,accentShape:vec4<f32>,miscA:vec4<f32>,miscB:vec4<f32>,opacity:vec4<f32>,distance:vec4<f32>,region:vec4<f32>,settings:vec4<f32>,fades:array<vec4<f32>,32>};
@group(1) @binding(0)var source:texture_2d<f32>;
@group(1) @binding(1)var sourceSampler:sampler;
@group(1) @binding(2)var<uniform> params:Params;
fn point(s:vec4<f32>)->vec2<i32>{let q=vec4<u32>(s);return vec2<i32>(i32(q.x+q.y*256u),i32(q.z+(q.w&127u)*256u));}
fn valid(s:vec4<f32>)->bool{return (u32(s.w)&1024u)!=0u;}
fn flags(s:vec4<f32>)->u32{return (u32(s.w)>>7u)&7u;}
fn seed(p:vec2<i32>,bits:u32)->vec4<f32>{let q=vec2<u32>(p);return vec4<f32>(f32(q.x&255u),f32(q.x>>8u),f32(q.y&255u),f32((q.y>>8u)|(bits<<7u)|1024u));}
fn rawDepth(v:vec4<f32>)->f32{let b=vec4<u32>(v);return bitcast<f32>(b.x|(b.y<<8u)|(b.z<<16u)|(b.w<<24u));}
fn inRegion(p:vec2<i32>)->bool{let q=vec2<f32>(p);return all(q>=params.region.xy)&&all(q<params.region.zw);}`;

const DIST_FLOOD_ENTRIES = Array.from({ length: 14 }, (_, index) => {
  const step = 2 ** index;
  return `@fragment fn ${distanceOutlineFloodEntryPoint(step)}(input: Output) -> @location(0) vec4<f32> { return flood(input, ${step}); }`;
}).join('\n');

const distParams = () => ({ byteSize: 672, defaultValue: new Uint8Array(672) });
const distDepthLoad = (msaa: boolean, varName: string) =>
  `var ${varName}=textureLoad(sceneDepth,q,0);${msaa ? `for(var i=1;i<4;i++){${varName}=max(${varName},textureLoad(sceneDepth,q,i));}` : ''}`;

const distSeedProgram = (msaa: boolean): RenderFeatureFullscreenProgramDeclaration => ({
  kind: 'fullscreen-program',
  name: msaa ? 'forgeax.outline.distance.seed.msaa' : 'forgeax.outline.distance.seed',
  source: `${DIST_HEADER}
@group(1) @binding(5)var focus:texture_2d<f32>;
@group(1) @binding(6)var accent:texture_2d<f32>;
@group(1) @binding(7)var large:texture_2d<f32>;
@group(1) @binding(3)var sceneDepth:${msaa ? 'texture_depth_multisampled_2d' : 'texture_depth_2d'};
@fragment fn fs_main(input:Output)->@location(0)vec4<f32>{let p=vec2<i32>(input.position.xy);if(!inRegion(p)){return vec4<f32>(0);}
let size=vec2<i32>(textureDimensions(sceneDepth));let q=clamp(vec2<i32>(input.uv*vec2<f32>(size)),vec2<i32>(0),size-1);${distDepthLoad(msaa, 'scene')}
let z=rawDepth(textureLoad(source,p,0));let epsilon=max(scene*.000002,1e-12);if(z<=0||z<scene-epsilon){return vec4<f32>(0);}
var bits=0u;if(rawDepth(textureLoad(focus,p,0))>=scene-epsilon&&rawDepth(textureLoad(focus,p,0))>0){bits|=1u;}if(rawDepth(textureLoad(accent,p,0))>=scene-epsilon&&rawDepth(textureLoad(accent,p,0))>0){bits|=2u;}if(rawDepth(textureLoad(large,p,0))>=scene-epsilon&&rawDepth(textureLoad(large,p,0))>0){bits|=4u;}return seed(p,bits);}
`,
  reads: [
    'scene-color',
    'outline-focus',
    'outline-accent',
    'outline-large',
    { key: 'scene-depth', sampleType: 'depth' },
  ],
  params: distParams(),
});

const distCompositeProgram = (msaa: boolean): RenderFeatureFullscreenProgramDeclaration => ({
  kind: 'fullscreen-program',
  name: msaa ? 'forgeax.outline.distance.composite.msaa' : 'forgeax.outline.distance.composite',
  source: `${DIST_HEADER}
@group(1) @binding(5)var seeds:texture_2d<f32>;
@group(1) @binding(3)var sceneDepth:${msaa ? 'texture_depth_multisampled_2d' : 'texture_depth_2d'};
fn linearDepth(p:vec2<i32>,size:vec2<i32>)->f32{let depthSize=vec2<i32>(textureDimensions(sceneDepth));let q=clamp(vec2<i32>((vec2<f32>(p)+.5)/vec2<f32>(size)*vec2<f32>(depthSize)),vec2<i32>(0),depthSize-1);${distDepthLoad(msaa, 'z')}return -(params.miscA.y*z+params.miscA.z)/(params.miscA.w*z+params.miscB.x);}
@fragment fn fs_main(input:Output)->@location(0)vec4<f32>{let p=vec2<i32>(input.position.xy);let base=textureLoad(source,p,0);if(!inRegion(p)){return base;}let s=textureLoad(seeds,p,0);if(!valid(s)){return base;}let at=point(s);if(all(at==p)){return base;}let d=length(vec2<f32>(p-at))-.5;let reach=params.shape.w;if(d>reach){return base;}
var fade=1.0;for(var i=0u;i<u32(params.distance.x);i++){let rect=params.fades[i*2u];let q=vec2<f32>(at)+.5;if(all(q>=rect.xy)&&all(q<=rect.zw)){fade=min(fade,params.fades[i*2u+1u].x);}}if(fade<=0){return base;}
let bits=flags(s);let focus=f32(bits&1u);let high=f32((bits>>1u)&1u);let large=f32((bits>>2u)&1u);let size=vec2<i32>(textureDimensions(source));let z=linearDepth(at,size);let detail=1-smoothstep(params.distance.y,params.distance.z,z);let grow=mix(1,params.miscB.z,focus)*mix(1,params.opacity.w,large*detail)*mix(params.distance.w,1,detail);
let width=mix(params.shape.x,params.accentShape.x,high)*grow;let glowRadius=mix(params.shape.y,params.accentShape.y,high)*grow;let glowStrength=mix(params.shape.z,params.accentShape.z,high);let here=linearDepth(p,size);let tolerance=params.miscB.y+z*.02;let visibility=(1-smoothstep(tolerance,tolerance*2.5,z-here))*fade;if(visibility<=0){return base;}
let core=clamp(width-d+.5,0,1);let tail=max(d-width,0);let glow=exp2(-3*tail/max(glowRadius,.001))*(1-smoothstep(reach*.65,reach,d));let breathe=1-params.accentShape.w*high*(.5+.5*sin(params.miscA.x*2.4));let tint=mix(params.normal.rgb,params.accent.rgb,high);let level=mix(params.normal.w,params.accent.w,high)*mix(1,params.miscB.w,focus);var alpha=mix(params.opacity.x,params.opacity.y,high);alpha=mix(alpha,max(alpha,params.opacity.z),max(focus,large));var color=mix(base.rgb,tint*level,core*alpha*visibility);color+=tint*level*glow*glowStrength*breathe*visibility*(1-core);return vec4<f32>(color,base.a);}
`,
  reads: ['scene-color', 'outline-seeds', { key: 'scene-depth', sampleType: 'depth' }],
  params: distParams(),
});

export const DISTANCE_OUTLINE_PROGRAMS: readonly RenderFeatureFullscreenProgramDeclaration[] = [
  distSeedProgram(false),
  distSeedProgram(true),
  {
    kind: 'fullscreen-program',
    name: 'forgeax.outline.distance.flood',
    source: `${DIST_HEADER}
fn flood(input:Output,stride:i32)->vec4<f32>{let p=vec2<i32>(input.position.xy);if(!inRegion(p)){return vec4<f32>(0);}var best=vec4<f32>(0);var bestDistance=0xffffffffu;let lo=vec2<i32>(params.region.xy);let hi=vec2<i32>(params.region.zw)-1;
for(var y=-1;y<=1;y++){for(var x=-1;x<=1;x++){let q=clamp(p+vec2<i32>(x,y)*stride,lo,hi);let candidate=textureLoad(source,q,0);if(!valid(candidate)){continue;}let delta=p-point(candidate);let distance=u32(delta.x*delta.x+delta.y*delta.y);if(distance<bestDistance){bestDistance=distance;best=candidate;}}}return best;}
${DIST_FLOOD_ENTRIES}
`,
    reads: ['scene-color'],
    params: distParams(),
  },
  distCompositeProgram(false),
  distCompositeProgram(true),
];

const vertex = /* wgsl */ `
struct Output { @builtin(position) position: vec4<f32>, @location(0) uv: vec2<f32> };
@vertex fn vs_main(@builtin(vertex_index) i: u32) -> Output {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return Output(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}
struct Params { visible: vec4<f32>, hidden: vec4<f32> };
@group(1) @binding(0) var source: texture_2d<f32>;
@group(1) @binding(1) var sourceSampler: sampler;
@group(1) @binding(2) var<uniform> params: Params;
`;
const depth = '@group(1) @binding(3) var depth: texture_depth_2d;';
const depthMsaa = '@group(1) @binding(3) var depth: texture_depth_multisampled_2d;';
const packed = /* wgsl */ `${vertex}
${depth}
@fragment fn fs_main(in: Output) -> @location(0) vec4<f32> {
  let z = textureLoad(depth, vec2<i32>(in.position.xy), 0);
  // Integer bytes are exact in rgba16float, including distant subnormal depths.
  // The consumer uses textureLoad, so the raw float bits are never filtered.
  let bits = bitcast<u32>(z);
  return vec4<f32>(vec4<u32>(bits, bits >> 8u, bits >> 16u, bits >> 24u) & vec4<u32>(255u));
}`;
const packedMsaa = /* wgsl */ `${vertex}
${depthMsaa}
@fragment fn fs_main(in: Output) -> @location(0) vec4<f32> {
  let p = vec2<i32>(in.position.xy);
  return vec4<f32>(textureLoad(depth, p, 0), textureLoad(depth, p, 1),
                  textureLoad(depth, p, 2), textureLoad(depth, p, 3));
}`;
const visibility = /* wgsl */ `
fn isVisible(selected: f32, scene: f32) -> bool {
  return selected >= scene - max(scene * 0.000002, 1e-12);
}
fn scenePixel(uv: vec2<f32>) -> vec2<i32> {
  let size = vec2<i32>(textureDimensions(depth));
  return min(vec2<i32>(uv * vec2<f32>(size)), size - vec2<i32>(1));
}`;
const classify = /* wgsl */ `${vertex}
${depth}
${visibility}
@fragment fn fs_main(in: Output) -> @location(0) vec4<f32> {
  let p = vec2<i32>(in.position.xy);
  let packed = vec4<u32>(textureLoad(source, p, 0));
  let selected = bitcast<f32>(packed.x | (packed.y << 8u) | (packed.z << 16u) | (packed.w << 24u));
  if (selected <= 0.0) { return vec4<f32>(0.0); }
  let scene = textureLoad(depth, scenePixel(in.uv), 0);
  let visible = select(0.0, 1.0, isVisible(selected, scene));
  return vec4<f32>(visible, 1.0 - visible, 1.0, 1.0);
}`;
const classifyMsaa = /* wgsl */ `${vertex}
${depthMsaa}
${visibility}
@fragment fn fs_main(in: Output) -> @location(0) vec4<f32> {
  let p = scenePixel(in.uv);
  let selected = textureLoad(source, p, 0);
  if (all(selected <= vec4<f32>(0.0))) { return vec4<f32>(0.0); }
  // Cross-sample depth comparisons misclassify sloped surfaces as self-occluded.
  for (var sample = 0; sample < 4; sample++) {
    if (selected[sample] > 0.0 && isVisible(selected[sample], textureLoad(depth, p, sample))) {
      return vec4<f32>(1.0, 0.0, 1.0, 1.0);
    }
  }
  return vec4<f32>(0.0, 1.0, 1.0, 1.0);
}`;
const horizontal = /* wgsl */ `${vertex}
@fragment fn fs_main(in: Output) -> @location(0) vec4<f32> {
  let p = vec2<i32>(in.position.xy);
  let size = vec2<i32>(textureDimensions(source));
  var edge = vec2<f32>(0.0);
  for (var x = -i32(params.visible.w); x <= i32(params.visible.w); x++) {
    let q = p + vec2<i32>(x, 0);
    if (all(q >= vec2<i32>(0)) && all(q < size)) { edge = max(edge, textureLoad(source, q, 0).rg); }
  }
  return vec4<f32>(edge, 0.0, 1.0);
}`;
const composite = (edgeAlpha: 'color.a' | '1.0') => /* wgsl */ `${vertex}
@group(1) @binding(3) var mask: texture_2d<f32>;
@group(1) @binding(4) var expanded: texture_2d<f32>;
@fragment fn fs_main(in: Output) -> @location(0) vec4<f32> {
  let p = vec2<i32>(in.position.xy);
  let size = vec2<i32>(textureDimensions(source));
  let color = textureLoad(source, p, 0);
  if (textureLoad(mask, p, 0).b > 0.5) { return color; }
  var edge = vec2<f32>(0.0);
  for (var y = -i32(params.visible.w); y <= i32(params.visible.w); y++) {
    let q = p + vec2<i32>(0, y);
    if (all(q >= vec2<i32>(0)) && all(q < size)) { edge = max(edge, textureLoad(expanded, q, 0).rg); }
  }
  let alpha = ${edgeAlpha};
  if (edge.x > 0.5 && params.hidden.w != 1.0) { return vec4<f32>(params.visible.rgb, alpha); }
  if (edge.y > 0.5 && params.hidden.w != 0.0) { return vec4<f32>(params.hidden.rgb, alpha); }
  return color;
}`;
const depthRead = { key: 'scene-depth', sampleType: 'depth' } as const;
const LEGACY_OUTLINE_PROGRAMS: readonly RenderFeatureFullscreenProgramDeclaration[] = [
  {
    kind: 'fullscreen-program' as const,
    name: 'forgeax.outline.depth',
    source: packed,
    reads: ['scene-color', depthRead],
  },
  {
    kind: 'fullscreen-program' as const,
    name: 'forgeax.outline.depth.msaa',
    source: packedMsaa,
    reads: ['scene-color', depthRead],
    depthSampleCount: 4 as const,
  },
  {
    kind: 'fullscreen-program' as const,
    name: 'forgeax.outline.classify',
    source: classify,
    reads: ['scene-color', depthRead],
  },
  {
    kind: 'fullscreen-program' as const,
    name: 'forgeax.outline.classify.msaa',
    source: classifyMsaa,
    reads: [{ key: 'scene-color', sampleType: 'unfilterable-float' as const }, depthRead],
    depthSampleCount: 4 as const,
  },
  {
    kind: 'fullscreen-program' as const,
    name: 'forgeax.outline.horizontal',
    source: horizontal,
    reads: ['scene-color'],
  },
  {
    kind: 'fullscreen-program' as const,
    name: 'forgeax.outline.composite',
    source: composite('color.a'),
    reads: ['scene-color', 'outline-mask', 'outline-expanded'],
  },
  {
    kind: 'fullscreen-program' as const,
    name: 'forgeax.outline.composite.premultiplied',
    // A painted stroke adds coverage even on a transparent Three canvas.
    source: composite('1.0'),
    reads: ['scene-color', 'outline-mask', 'outline-expanded'],
  },
].map((program) => ({ ...program, params: { byteSize: 32, defaultValue: new Uint8Array(32) } }));
export const OUTLINE_PROGRAMS: readonly RenderFeatureFullscreenProgramDeclaration[] = [
  ...LEGACY_OUTLINE_PROGRAMS,
  ...DISTANCE_OUTLINE_PROGRAMS,
];

/** Outline programs are graph-local producers, never encoded-output tail effects. */
export function isOutlinePostProcess(identity: string): boolean {
  return (
    identity === 'forgeax.outline' || OUTLINE_PROGRAMS.some((program) => program.name === identity)
  );
}
