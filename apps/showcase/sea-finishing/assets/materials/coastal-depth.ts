import type { TextureAsset } from '@forgeax/engine/types';
import { seeded } from '../geometry/reference-mesh.ts';
import { HarborReference } from '../shared/game-config.ts';
import { groundHeight, inRect, onSeawall } from '../shared/harbor-navigation.ts';

type ObstacleCircle = { readonly x: number; readonly z: number; readonly r: number };
type ObstacleSegment = { readonly x0: number; readonly z0: number; readonly x1: number; readonly z1: number; readonly halfW: number };

function collectCoastalObstacles(): { circles: ObstacleCircle[]; segments: ObstacleSegment[] } {
  const circles: ObstacleCircle[] = [];
  const segments: ObstacleSegment[] = [];
  const sw = HarborReference.seawall;
  const rng = seeded(HarborReference.seed);

  for (const s of sw.segments) {
    const [x0, z0, x1, z1] = s as [number, number, number, number];
    const length = Math.hypot(x1 - x0, z1 - z0);
    if (length < 1e-4) continue;
    const dx = (x1 - x0) / length;
    const dz = (z1 - z0) / length;
    segments.push({ x0, z0, x1, z1, halfW: sw.width_m / 2 + sw.facing_m });

    for (let a = sw.toe_spacing_m / 2; a < length; a += sw.toe_spacing_m) {
      const r = sw.toe_radius_m * (0.8 + rng() * 0.4);
      const off = sw.width_m / 2 + sw.toe_offset_m;
      circles.push({
        x: x0 + dx * a + dz * off,
        z: z0 + dz * a - dx * off,
        r,
      });
    }
  }

  return { circles, segments };
}

function nearPierDeck(wx: number, wz: number, margin: number): boolean {
  for (let ri = 1; ri < HarborReference.walk.rectangles.length; ri++) {
    const rect = HarborReference.walk.rectangles[ri]!;
    if (inRect(wx, wz, rect, -margin)) return true;
  }
  return false;
}

function sampleObstacleImpact(
  wx: number,
  wz: number,
  gh: number,
  impactRadius: number,
  obstacles: { readonly circles: readonly ObstacleCircle[]; readonly segments: readonly ObstacleSegment[] },
): { prox: number; nx: number; nz: number } {
  let minDist = impactRadius;
  let nx = 0;
  let nz = -1;

  for (const seg of obstacles.segments) {
    const dx = seg.x1 - seg.x0;
    const dz = seg.z1 - seg.z0;
    const len2 = dx * dx + dz * dz;
    const t = len2 > 1e-6 ? Math.max(0, Math.min(1, ((wx - seg.x0) * dx + (wz - seg.z0) * dz) / len2)) : 0;
    const cx = seg.x0 + t * dx;
    const cz = seg.z0 + t * dz;
    const vx = wx - cx;
    const vz = wz - cz;
    const rawD = Math.hypot(vx, vz);
    const d = Math.max(0, rawD - seg.halfW);
    if (d < minDist) {
      minDist = d;
      if (rawD > 1e-4) {
        nx = vx / rawD;
        nz = vz / rawD;
      }
    }
  }

  for (const c of obstacles.circles) {
    const vx = wx - c.x;
    const vz = wz - c.z;
    const rawD = Math.hypot(vx, vz);
    const d = Math.max(0, rawD - c.r);
    if (d < minDist) {
      minDist = d;
      if (rawD > 1e-4) {
        nx = vx / rawD;
        nz = vz / rawD;
      }
    }
  }

  // Steep rocky shoreline / cliff impact where terrain rises sharply out of the water
  if (gh > -0.9 && gh < 2.0) {
    const eps = 1.2;
    const gx = groundHeight(wx + eps, wz) - groundHeight(wx - eps, wz);
    const gz = groundHeight(wx, wz + eps) - groundHeight(wx, wz - eps);
    const slope = Math.hypot(gx, gz) / (2 * eps);
    if (slope > 0.35) {
      const rockDist = Math.max(0, -gh) / Math.max(slope, 0.35);
      const steepFactor = Math.min(1, (slope - 0.35) / 0.55);
      const effectiveD = rockDist + (1 - steepFactor) * impactRadius * 0.55;
      if (effectiveD < minDist) {
        minDist = effectiveD;
        const gLen = Math.hypot(gx, gz) || 1;
        nx = -gx / gLen;
        nz = -gz / gLen;
      }
    }
  }

  const rawProx = Math.max(0, Math.min(1, 1 - minDist / Math.max(impactRadius, 0.5)));
  const prox = rawProx * rawProx * (3 - 2 * rawProx);
  return { prox, nx, nz };
}

export function coastalDepthTexture(seabedColor=false):TextureAsset {
  const c=HarborReference.water as typeof HarborReference.water & { shoreImpactRadiusM?: number };
  const n=c.depthTextureSize;
  const [xmin,xmax,zmin,zmax]=c.depthBounds as [number,number,number,number];
  const data=new Uint8Array(n*n*4);
  const obstacles = seabedColor ? null : collectCoastalObstacles();
  const impactRadius = c.shoreImpactRadiusM ?? 3.6;
  const plazaRect = HarborReference.walk.rectangles[0]!;

  for(let z=0;z<n;z++)for(let x=0;x<n;x++){
    const wx=xmin+(x+.5)/n*(xmax-xmin),wz=zmin+(z+.5)/n*(zmax-zmin);
    const groundY=groundHeight(wx,wz);
    const isLandOrPlaza = groundY>=0 || onSeawall(wx,wz) || inRect(wx,wz,plazaRect);
    const underDeck = nearPierDeck(wx, wz, 0.2);
    const depth=!seabedColor&&(isLandOrPlaza||underDeck)?0:Math.max(0,-groundY);
    const value=Math.round(Math.min(1,depth/c.depthEncodingMeters)*255),i=(z*n+x)*4;
    data[i]=value;
    if(seabedColor){
      data[i+3]=255;
      for(let channel=0;channel<3;channel++){
        data[i+channel]=Math.round(HarborReference.materials.sand.color[channel]!*Math.exp(-depth*HarborReference.terrain.seabed_attenuation[channel]!)*255);
      }
    } else {
      const impact = nearPierDeck(wx, wz, 3.2) ? { prox: 0, nx: 0, nz: -1 } : sampleObstacleImpact(wx, wz, groundY, impactRadius, obstacles!);
      data[i+1]=Math.round(impact.prox*255);
      data[i+2]=Math.round((impact.nx*0.5+0.5)*255);
      data[i+3]=Math.round((impact.nz*0.5+0.5)*255);
    }
  }
  return {kind:'texture',shape:{viewDimension:'2d',extent:{width:n,height:n}},format:'rgba8unorm',colorSpace:'linear',mips:{kind:'generate'},data};
}
