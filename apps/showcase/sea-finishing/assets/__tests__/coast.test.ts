import {describe,it,expect} from 'vitest';
import {readdirSync,statSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {GameConfig,HarborReference as cfg} from '../shared/game-config.ts';
import {groundHeight,walkable,onSeawall,moveOnHarbor} from '../shared/harbor-navigation.ts';
import {smoothstep} from '../shared/island-layout.ts';
import {coastalDepthTexture} from '../materials/coastal-depth.ts';
import {coastalWaveAttenuation,prepareMooredBoatMotion,sampleBoatWaveMotion,sampleOceanSurface} from '../shared/ocean-waves.ts';
import {cookNativeOceanWaves} from '../shared/native-ocean.ts';
import {buildNativeOceanAssets} from '../environment/native-ocean.pack.ts';

describe('native coastal water and seawall',()=>{
 it('cooks the engine Single-Layer Water ocean and procedural texture family', async()=>{
  const built=await buildNativeOceanAssets();
  if(!built.ok) throw new Error(JSON.stringify(built.error));
  const assets=built.value;
  expect(assets['zone/ocean']?.kind).toBe('water-zone');
  expect(assets['body/ocean']?.kind).toBe('water-body');
  expect(assets['waves/ocean']?.kind).toBe('water-wave-set');
  expect(assets['material/water/ocean']).toMatchObject({
    kind: 'material',
    surface: { model: 'single-layer-water' },
    values: GameConfig.nativeOcean.optics,
  });
  expect(assets['material/water/far-mesh']).toMatchObject({
    kind: 'material',
    surface: { model: 'single-layer-water' },
    values: GameConfig.nativeOcean.optics,
  });
  expect(assets['generator/water-surface-fields']?.kind).toBe('texture-generator');
  expect(assets['texture/water/tiling-normal-height']?.kind).toBe('gpu-texture');
 });
 it('uses one native wave spectrum and damps waves by the real shelf depth',()=>{
  const calm=cookNativeOceanWaves(1), storm=cookNativeOceanWaves(1.85);
  expect(calm.waves.length).toBe(GameConfig.nativeOcean.spectrum.count);
  expect(storm.maxWaveHeightM).toBeGreaterThan(calm.maxWaveHeightM);
  expect(coastalWaveAttenuation(7.7,-29.9)).toBeLessThan(0.55);
  expect(coastalWaveAttenuation(-22,-165)).toBeGreaterThan(0.99);
 });

 it('matches live hull sampling at fixed berths across weather transitions',()=>{
  for(const z of [-29.9,-165]){
   const hull={x:7.7,z,yawRad:Math.PI/3,halfLengthM:3.1,halfBeamM:1.05};
   const moored=prepareMooredBoatMotion(hull);
   for(const waveScale of [0.5,1,1.85]){
    for(const timeSeconds of [0,0.7,34.2]){
     expect(moored(timeSeconds,waveScale)).toEqual(sampleBoatWaveMotion({...hull,timeSeconds,waveScale}));
    }
   }
  }
 });

 it('produces genuine 3D wave elevation and wave-coupled boat heave, pitch, and roll',()=>{
  const samples=[0,0.6,1.2,1.8,2.4,3.0].map(t=>sampleOceanSurface(0,-120,t,1));
  const heights=samples.map(s=>s.heightY);
  const spread=Math.max(...heights)-Math.min(...heights);
  expect(spread).toBeGreaterThan(0.25);

  const motions=[0,0.7,1.4,2.1,2.8,3.5].map(t=>sampleBoatWaveMotion({
   x:12,
   z:-90,
   yawRad:0,
   halfLengthM:3.0,
   halfBeamM:1.05,
   timeSeconds:t,
   waveScale:1,
  }));
  const heaveRange=Math.max(...motions.map(m=>m.heaveY))-Math.min(...motions.map(m=>m.heaveY));
  const pitchRange=Math.max(...motions.map(m=>m.pitchRad))-Math.min(...motions.map(m=>m.pitchRad));
  const rollRange=Math.max(...motions.map(m=>m.rollRad))-Math.min(...motions.map(m=>m.rollRad));
  expect(heaveRange).toBeGreaterThan(0.18);
  expect(pitchRange).toBeGreaterThan(0.025);
  expect(rollRange).toBeGreaterThan(0.03);
 });
 it('uses only procedural assets with no external models, textures, or HDRIs in client/assets',()=>{
  const assetsRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
  const forbiddenExt=new Set(['.glb','.gltf','.obj','.fbx','.dae','.blend','.hdr','.exr','.png','.jpg','.jpeg','.webp','.tga','.ktx2','.dds']);
  const offenders:string[]=[];
  const walk=(dir:string)=>{
   for(const name of readdirSync(dir)){
    const full=path.join(dir,name);
    const stat=statSync(full);
    if(stat.isDirectory()){
     if(name==='third-party')offenders.push(path.relative(assetsRoot,full));
     else walk(full);
    }else if(forbiddenExt.has(path.extname(name).toLowerCase())){
     offenders.push(path.relative(assetsRoot,full));
    }
   }
  };
  walk(assetsRoot);
  expect(offenders).toEqual([]);
 });
 it('has a shallow shelf that descends into deep water offshore',()=>{
  const depths=[[40,-32],[40,-34],[40,-40],[40,-70],[40,-150]].map(([x,z])=>-groundHeight(x!,z!));
  expect(depths[0]).toBeGreaterThan(0);
  expect(depths[0]).toBeLessThan(cfg.water.shallowDepthMeters*2);
  expect(depths.at(-1)).toBeGreaterThan(cfg.water.deepDepthMeters);
  for(let i=1;i<depths.length;i++) expect(depths[i]).toBeGreaterThan(depths[i-1]!);
 });
 it('keeps the L0 offshore fishing grounds deep and blends the coastal shelf before the depth-map edges',()=>{
  const spot=GameConfig.fishingSpots.spot_l0_reef!;
  expect(-groundHeight(spot.world_pos[0]!,spot.world_pos[2]!)).toBeCloseTo(spot.water_depth_m,0);
  const w=cfg.water;
  const [xmin,xmax,zmin,zmax]=w.depthBounds as [number,number,number,number];
  const feather=w.depthEdgeFeatherFraction;
  const left=xmin+(xmax-xmin)*feather,right=xmax-(xmax-xmin)*feather;
  const near=zmin+(zmax-zmin)*feather,far=zmax-(zmax-zmin)*feather;
  for(let i=0;i<=20;i++){
   const x=left+(right-left)*i/20,z=near+(far-near)*i/20;
   for(const [wx,wz] of [[x,near],[x,far],[left,z],[right,z]]){
    expect(-groundHeight(wx!,wz!)).toBeGreaterThanOrEqual(w.deepDepthMeters);
   }
  }
  const colorMix=(x:number,z:number)=>smoothstep(w.shallowDepthMeters,w.deepDepthMeters,-groundHeight(x,z));
  for(const [x,z,dx,dz] of [[0,-45,0,-1],[12,-45,0,-1]]){
   const samples=Array.from({length:121},(_,i)=>colorMix(x!+dx!*i,z!+dz!*i));
   expect(samples[0]).toBeLessThan(0.1);
   expect(samples.at(-1)).toBe(1);
   for(let i=1;i<samples.length;i++)expect(Math.abs(samples[i]!-samples[i-1]!)).toBeLessThan(0.12);
  }
  for(let x=-30;x<=30;x+=10)for(let z=-30;z<=30;z+=10){
   expect(colorMix(spot.world_pos[0]!+x,spot.world_pos[2]!+z)).toBeGreaterThan(0.95);
  }

 });
 it('encodes the actual seabed at texel centers without gamma correction',()=>{
  const texture=coastalDepthTexture(),n=cfg.water.depthTextureSize;
  const [xmin,xmax,zmin,zmax]=cfg.water.depthBounds as [number,number,number,number];
  expect(texture.colorSpace).toBe('linear');
  for(const [x,z] of [[256,24],[240,175],[300,230],[460,55]]){
   const expected=Math.max(0,Math.min(cfg.water.depthEncodingMeters,-groundHeight(xmin+(x!+.5)/n*(xmax-xmin),zmin+(z!+.5)/n*(zmax-zmin))));
   const actual=texture.data[(z!*n+x!)*4]!/255*cfg.water.depthEncodingMeters;
   expect(Math.abs(actual-expected)).toBeLessThanOrEqual(cfg.water.depthEncodingMeters/255);
  }
 });
 it('masks harbor walkways out of the ocean depth map',()=>{
  const texture=coastalDepthTexture(),n=cfg.water.depthTextureSize;
  const [xmin,xmax,zmin,zmax]=cfg.water.depthBounds as [number,number,number,number];
  const x=Math.floor((2.5-xmin)/(xmax-xmin)*n),z=Math.floor((-30-zmin)/(zmax-zmin)*n);
  expect(walkable(2.5,-30)).toBe(true);
  expect(texture.data[(z*n+x)*4]).toBe(0);
 });
 it('blocks the wall but leaves the middle pier entrance open',()=>{
  expect(onSeawall(-10,-23.1)).toBe(true);expect(walkable(-10,-23.1)).toBe(false);
  expect(onSeawall(2.5,-23.1)).toBe(false);expect(walkable(2.5,-23.0)).toBe(true);
  const [,z]=moveOnHarbor(2.5,-20,0,-20);expect(z).toBeCloseTo(-40);
  const [,blocked]=moveOnHarbor(-10,-15,0,-20);expect(blocked).toBeGreaterThan(-23.1);
 });
 it('encodes coastal obstacle impact proximity and outward rebound normal in depth texture GBA',()=>{
  const texture=coastalDepthTexture(),n=cfg.water.depthTextureSize;
  const [xmin,xmax,zmin,zmax]=cfg.water.depthBounds as [number,number,number,number];
  // Seawall toe boulders sit just seaward of z=-23.1 (around x=-10, z=-25)
  const wx=-10,wz=-25;
  const ix=Math.floor((wx-xmin)/(xmax-xmin)*n),iz=Math.floor((wz-zmin)/(zmax-zmin)*n);
  const idx=(iz*n+ix)*4;
  const prox=texture.data[idx+1]!/255;
  const nz=(texture.data[idx+3]!/255)*2-1;
  expect(prox).toBeGreaterThan(0.4);
  expect(nz).toBeLessThan(-0.2);
  // Open sea far from obstacles should have zero obstacle proximity
  const ox=Math.floor((0-xmin)/(xmax-xmin)*n),oz=Math.floor((-100-zmin)/(zmax-zmin)*n);
  expect(texture.data[(oz*n+ox)*4+1]).toBe(0);
 });

});
