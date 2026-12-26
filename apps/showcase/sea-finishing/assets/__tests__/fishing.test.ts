import { describe, expect, it, vi } from 'vitest';
import { FishingState, type FishingInput } from '../fp/fishing-state.ts';
import { add, axisX, fishingPose, guidePoint, multiply, rig, rodPoint, rotate, segment, sub, v3, type Q4, type V3 } from '../fp/fishing-pose.ts';
import { fishMouthAnchor, FISH_Z_HEAD, FISH_Z_TAIL } from '../geometry/fish-mesh.ts';
import { fishHangingRotation, fishMouthWorld, hookedFishPose, hookedTacklePoses, rotateInspection } from '../fp/hooked-fish.ts';
import { buildFishingReelMeshes } from '../geometry/fishing-reel.ts';
import { referenceMaterials } from '../materials/reference-materials.ts';
import { buildHarborWorkers } from '../world/harbor-workers.ts';
import { fishBuyerBossMaterialKeys } from '../geometry/fish-buyer-boss.ts';
import { GameConfig, skyOfDayRows } from '../shared/game-config.ts';
import { DEFAULT_GEAR_PREVIEW, ROD_PREVIEW_OPTIONS, isFirstPersonHandEntity, previewShowsClassicRod, previewShowsRodVariant } from '../shared/fishing-channel.ts';
import { cookProceduralSky } from '../environment/procedural-sky.ts';

const released: FishingInput = {cast:false,reel:false,cancel:false,active:true,canCast:true};
function advance(state: FishingState, seconds: number, input: Partial<FishingInput> = {}) {
  for (let t=0; t<seconds; t+=1/60) state.update(1/60,{...released,...input});
}
function cast() {
  const s = new FishingState(); s.update(0,released);
  advance(s,rig.charge_seconds,{cast:true}); s.update(1/60,released);
  expect(s.phase).toBe('casting'); advance(s,rig.cast_seconds);
  expect(s.phase).toBe('waiting'); return s;
}
function hook() {
  const s = cast(); advance(s,rig.bite_delay_seconds);
  expect(s.phase).toBe('bite'); s.update(1/60,{...released,cast:true});
  expect(s.phase).toBe('hooking'); advance(s,rig.hook_seconds); return s;
}
describe('first person fishing',()=>{
  it('keeps cached rod geometry identical to the full solve across idle, steering and reeling',()=>{
    const rest=fishingPose(0,0,rig.idle_bend_m,0);
    for(const [bend,crank,steer] of [[rig.idle_bend_m,0,0],[0.5,1,1],[rig.idle_bend_m,2,0],[0.3,0,-1]] as const){
      const motion={steer,support:0.7};
      expect(fishingPose(0.4,0.02,bend,crank,motion,rest)).toEqual(fishingPose(0.4,0.02,bend,crank,motion));
    }
  });
  it('hides all first-person hands and keeps only procedural rod choices',()=>{
    expect(ROD_PREVIEW_OPTIONS.map(option=>option.value)).toEqual(['classic','carbon','telescopic']);
    expect(DEFAULT_GEAR_PREVIEW).toEqual({rod:'classic'});
    expect(previewShowsClassicRod(DEFAULT_GEAR_PREVIEW)).toBe(true);
    const carbon={...DEFAULT_GEAR_PREVIEW,rod:'carbon' as const};
    const telescopic={...DEFAULT_GEAR_PREVIEW,rod:'telescopic' as const};
    expect(previewShowsRodVariant(carbon,'carbon')).toBe(true);
    expect(previewShowsRodVariant(carbon,'telescopic')).toBe(false);
    expect(previewShowsRodVariant(telescopic,'telescopic')).toBe(true);
    expect(isFirstPersonHandEntity('fp_right_arm')).toBe(true);
    expect(isFirstPersonHandEntity('fp_left_sleeve')).toBe(true);
    expect(isFirstPersonHandEntity('fp_rod_0')).toBe(false);
  });
  it('retrieves without a fish and stops winding when R is released',()=>{
    const s=cast();advance(s,0.5,{reel:true});
    expect(s.phase).toBe('retrieving');expect(s.distance).toBeLessThan(s.castDistance);
    const distance=s.distance,crank=s.crank;advance(s,0.5);
    expect(s.distance).toBe(distance);expect(s.crank).toBe(crank);
    expect(s.lineVisible).toBe(true);
  });
  it('counter-steering relieves tension and same-direction steering adds tension',()=>{
    const neutral=hook(),counter=hook(),same=hook();
    for(let i=0;i<60;i++){
      neutral.update(1/60,{...released,reel:true});
      counter.update(1/60,{...released,reel:true,steer:-Math.sign(counter.fishSide)});
      same.update(1/60,{...released,reel:true,steer:Math.sign(same.fishSide)});
    }
    expect(counter.tension).toBeLessThan(neutral.tension);expect(same.tension).toBeGreaterThan(neutral.tension);
    const before=counter.steer;advance(counter,1,{active:false,steer:1});expect(counter.steer).toBe(before);
  });
  it('uses Q for left and E for right for missed and successful rhythm presses, even after release',()=>{
    const rhythm={hits:8,cyclesPerSecond:0.3,hitWindow:1,judgementWindowRatios:[0.25,0.5,0.75,1] as const,feedbackSeconds:0.4,roundSeconds:5,targetRange:[0.14,0.86] as const};
    const modifiers={rhythm};
    const random=vi.spyOn(Math,'random').mockReturnValue(0.9);
    try {
      const s=hook(); s.update(1/60,{...released,modifiers});
      expect(s.rhythmKey).toBe('E'); expect(s.rhythmTarget).toBeGreaterThan(0.5);
      s.update(1/60,{...released,modifiers,steer:-1,rhythmPressed:'Q'});
      expect(s.rhythmJudgement?.grade).toBe('miss');
      advance(s,0.25,{modifiers}); expect(s.steer).toBeLessThan(-0.7);
      random.mockReturnValue(0.1);
      // The next target lies on the left; the current E hit must still pull right.
      s.update(1/60,{...released,modifiers,steer:1,rhythmPressed:'E'});
      expect(s.rhythmHits).toBe(1);
      expect(s.rhythmKey).toBe('Q'); expect(s.rhythmTarget).toBeLessThan(0.5);
      advance(s,1.05,{modifiers}); expect(s.steer).toBeGreaterThan(0.9);
      const p=fishingPose(s.pitch,0,s.bend,s.crank,{steer:s.steer,lateralBend:s.lateralBend});
      expect(rotate(p.fp_fishing_rig!.quat,guidePoint(rig.rod_end_m,s.bend,s.lateralBend))[0]).toBeGreaterThan(0.5);
    } finally { random.mockRestore(); }
  });
  it('sweeps the rod farther and holds a tapped direction before smoothly returning',()=>{
    const s=hook();
    s.update(1/60,{...released,rhythmPressed:'Q'});
    advance(s,0.75); expect(s.steer).toBeLessThan(-0.9);
    advance(s,0.8); expect(Math.abs(s.steer)).toBeLessThan(0.12);
    const left=fishingPose(0.2,0,0.4,0,{steer:-1}),right=fishingPose(0.2,0,0.4,0,{steer:1});
    const a=add(left.fp_fishing_rig!.pos,rotate(left.fp_fishing_rig!.quat,guidePoint(rig.rod_end_m,0.4,-rig.detail.steerBend)));
    const b=add(right.fp_fishing_rig!.pos,rotate(right.fp_fishing_rig!.quat,guidePoint(rig.rod_end_m,0.4,rig.detail.steerBend)));
    expect(b[0]-a[0]).toBeGreaterThan(2.1);
  });
  it('anchors the hook point to every fish family lip through rotation and scaling, with a continuous leader',()=>{
    const families=['silvery','pomfret','perch','bream','mackerel','cod','mahi','billfish','tuna'] as const;
    const mouth:V3=[3,-0.4,-14],bobber:V3=[3,0,-14];
    for(const family of families){
      const anchor=fishMouthAnchor(family);
      expect(anchor[2]).toBeGreaterThanOrEqual(FISH_Z_HEAD);
      if(family==='billfish')expect(anchor[2]).toBeLessThan(FISH_Z_HEAD+0.2);
      for(const size of [0.25,0.8,2.5]){
        const yaw:Q4=[0,Math.sin(0.72),0,Math.cos(0.72)];
        const fish=hookedFishPose(family,mouth,multiply(yaw,axisX(-0.37)),size);
        const actual=fishMouthWorld(family,fish);
        expect(Math.hypot(...sub(actual,mouth))).toBeLessThan(1e-8);
        const hooked=hookedTacklePoses(family,fish,bobber);
        const start=(key:string)=>add(hooked[key]!.pos,rotate(hooked[key]!.quat,[0,-hooked[key]!.scale[1]/2,0]));
        const end=(key:string)=>add(hooked[key]!.pos,rotate(hooked[key]!.quat,[0,hooked[key]!.scale[1]/2,0]));
        expect(Math.hypot(...sub(start('fishing_hook_arc_0'),mouth))).toBeLessThan(1e-8);
        expect(Math.hypot(...sub(start('fishing_hook_leader'),bobber))).toBeLessThan(1e-8);
        expect(Math.hypot(...sub(end('fishing_hook_leader'),end('fishing_hook_shank')))).toBeLessThan(1e-8);
        expect(Math.hypot(...sub(end(`fishing_hook_arc_${rig.detail.idleHookSegments-1}`),start('fishing_hook_shank')))).toBeLessThan(1e-8);
      }
    }
  });
  it('suspends a landed fish tail down while its mouth remains attached to the hook',()=>{
    const mouth: V3 = [1, 2, -3];
    for (const family of ['silvery', 'billfish', 'pomfret'] as const) {
      for (const yaw of [0, Math.PI / 2, Math.PI]) {
        const q = multiply([0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)], fishHangingRotation);
        const fish = hookedFishPose(family, mouth, q, 0.8);
        expect(rotate(q, [0, 0, 1])[1]).toBeCloseTo(1);
        expect(add(fish.pos, rotate(q, [0, 0, FISH_Z_TAIL * 0.8]))[1]).toBeLessThan(fish.pos[1]);
        expect(Math.hypot(...sub(fishMouthWorld(family, fish), mouth))).toBeLessThan(1e-8);
      }
    }
  });
  it('flips the displayed catch head down and back up without stopping at either pole', () => {
    let orientation = fishHangingRotation;
    for (let i = 0; i < 180; i++) orientation = rotateInspection(orientation, 0, Math.PI / 180);
    expect(rotate(orientation, [0, 0, 1])[1]).toBeCloseTo(-1);
    for (let i = 0; i < 180; i++) orientation = rotateInspection(orientation, 0, Math.PI / 180);
    expect(rotate(orientation, [0, 0, 1])[1]).toBeCloseTo(1);
    for (let i = 0; i < 500; i++) orientation = rotateInspection(orientation, 0.01, -0.02);
    expect(Math.hypot(...orientation)).toBeCloseTo(1);
  });
  it('bends the blank under physical fish load, relaxes as the fish tires, and preserves rod length',()=>{
    const small=hook(), large=hook();
    const smallLoad={sustainKgf:1,burstKgf:2,lineCapacityKgf:12};
    const largeLoad={sustainKgf:5,burstKgf:9,lineCapacityKgf:12,isLargeFish:true};
    advance(small,1.2,{modifiers:smallLoad,ease:true});
    advance(large,1.2,{modifiers:largeLoad,ease:true});
    expect(large.currentForceKgf).toBeGreaterThan(small.currentForceKgf);
    expect(large.bend).toBeGreaterThan(small.bend+0.15);
    advance(large,2,{modifiers:largeLoad,ease:true});
    expect(large.fishBehavior).toBe('sprint');
    const sprintBend=large.bend;
    advance(large,2.35,{modifiers:largeLoad,ease:true});
    expect(large.fishBehavior).toBe('tired');
    expect(large.bend).toBeLessThan(sprintBend-0.12);
    let length=0,previous=rodPoint(0,sprintBend,0.2);
    for(let i=1;i<=100;i++){
      const point=rodPoint(rig.rod_end_m*i/100,sprintBend,0.2);
      length+=Math.hypot(point[0]-previous[0],point[1]-previous[1],point[2]-previous[2]);
      previous=point;
    }
    expect(length).toBeCloseTo(rig.rod_end_m,3);
    expect(rodPoint(rig.rod_end_m,sprintBend,0)[1]).toBeLessThan(rodPoint(rig.rod_end_m,0,0)[1]-0.3);
    large.transition('idle');
    expect(large.bend).toBe(rig.idle_bend_m);
    expect(large.lateralBend).toBe(0);
  });
  it('switches smoothly from two-hand casting support to the crank',()=>{
    const s=new FishingState();s.update(0,released);advance(s,rig.charge_seconds,{cast:true});
    expect(s.support).toBeGreaterThan(0.99);
    const before=s.pitch;s.update(1/60,released);expect(Math.abs(s.pitch-before)).toBeLessThan(0.03);
    advance(s,rig.cast_seconds+0.7);expect(s.support).toBeLessThan(0.01);
    const p=fishingPose(0.5,0,0,0,{support:1});
    const anchor=add(p.fp_left_arm!.pos,rotate(p.fp_left_arm!.quat,v3(rig.detail.leftGrip)));
    const target=rodPoint(rig.detail.castSupportAlong,0);
    for(let i=0;i<3;i++)expect(anchor[i]).toBeCloseTo(target[i]!,9);
  });
  it('uses a non-reversing finger curl and mirrored upward/inward thumb controls',()=>{
    expect(rig.grip_curl_rad).toBeLessThan(1.4);
    expect(rig.detail.leftCurl).toBeLessThan(1.4);
    const thumb=rig.detail.thumbGripPoints;
    expect(thumb[0]![0]).toBeGreaterThan(0);
    expect(thumb[3]![0]).toBeGreaterThan(thumb[0]![0]);
    expect(rig.detail.handMin[1]).toBeLessThan(-0.27);
    const palm=rig.detail.palmCenter,leftGrip=rig.detail.leftGrip;
    expect(Math.hypot(leftGrip[0]!-palm[0]!,leftGrip[1]!-palm[1]!,leftGrip[2]!-palm[2]!)).toBeLessThan(0.03);
  });
  it('keeps guide rings, threads and sleeve anchors attached through side pulls',()=>{
    for(const steer of [-1,0,1]){
      const p=fishingPose(0.4,0.02,0.35,2,{steer}),root=p.fp_fishing_rig!;
      const tip=guidePoint(rig.rod_end_m,0.35,steer*rig.detail.steerBend);
      const line=p[`fp_thread_${rig.rod_segments-1}`]!;
      const end=add(line.pos,rotate(line.quat,[0,line.scale[1]/2,0]));
      for(let i=0;i<3;i++)expect(end[i]).toBeCloseTo(tip[i]!,9);
      for(const side of ['left','right'] as const){
        const hand=side==='right'?p.fp_right_arm!:p.fp_left_arm!;
        const sleeve=p[`fp_${side}_sleeve`]!;
        // 袖口开口中心与手腕锚点精确重合；从手腕指向肩部的袖管朝上、朝身体后方并向外展开。
        const sleeveWrist=add(sleeve.pos,rotate(sleeve.quat,[0,-0.075,0]));
        const handWrist=add(hand.pos,rotate(hand.quat,[0,-0.075,0]));
        for(let i=0;i<3;i++)expect(sleeveWrist[i]).toBeCloseTo(handWrist[i]!,8);
        const cameraArm=rotate(root.quat,rotate(sleeve.quat,[0,-1,0]));
        // 从腕部指向肩部：相机空间向上并向外；不是从手腕横向折出去。
        expect(cameraArm[1]).toBeGreaterThan(0.65);
        expect(cameraArm[2]).toBeLessThan(-0.1);
        expect((side==='right'?1:-1)*cameraArm[0]).toBeGreaterThan(0.15);
        const thumbLocal:V3=side==='right'?[1,0,0]:[-1,0,0];
        const thumb=rotate(root.quat,rotate(hand.quat,thumbLocal));
        expect(thumb[1]).toBeGreaterThan(0.25);
        expect((side==='right'?-1:1)*thumb[0]).toBeGreaterThan(0.1);
        expect(sleeve.scale).toEqual([1,1,1]);
        expect(p[`fp_${side}_cuff`]!.scale).toEqual([0,0,0]);
        expect(p[`fp_${side}_upper_arm`]!.scale).toEqual([0,0,0]);
      }
    }
    const l=fishingPose(0,0,0,0,{steer:-1}),r=fishingPose(0,0,0,0,{steer:1});
    expect(rotate(l.fp_fishing_rig!.quat,rodPoint(rig.rod_end_m,0))[0]).toBeLessThan(0);
    expect(rotate(r.fp_fishing_rig!.quat,rodPoint(rig.rod_end_m,0))[0]).toBeGreaterThan(0);
  });
  it('uses detailed reel geometry and identical shoreline materials across all terrain batches',()=>{
    const meshes=buildFishingReelMeshes();
    for(const mesh of Object.values(meshes))expect(mesh).toBeDefined();
    const materials=referenceMaterials();
    for(const key of ['grass','grass_alt','rock'])expect(materials[`material/reference/${key}`]).toEqual(materials['material/reference/sand']);
  });
  it('casts, hooks, reels with controlled tension, lands and returns to idle',()=>{
    const s=hook();
    for(let n=0;n<3600 && s.phase==='reeling';n++) s.update(1/60,{...released,reel:s.tension<0.55});
    expect(s.phase).toBe('landing');
    expect(s.crank).not.toBe(0);
    advance(s,rig.land_seconds+rig.recover_seconds+0.1);
    expect(s.phase).toBe('idle'); expect(s.lineVisible).toBe(false);
  });
  it('escapes when the bite is missed or the line is over-tensioned',()=>{
    const missed=cast(); advance(missed,rig.bite_delay_seconds+rig.bite_window_seconds+2/60);
    expect(missed.phase).toBe('escaped');
    const tight=hook(); advance(tight,3.2,{reel:true});
    expect(tight.phase).toBe('escaped');
  });
  it('pauses safely on unlock and requires key release before resuming',()=>{
    const s=cast(); const elapsed=s.elapsed;
    advance(s,10,{active:false,cast:true}); expect(s.elapsed).toBe(elapsed);
    advance(s,1,{cast:true}); expect(s.elapsed).toBe(elapsed);
    s.update(1/60,released); s.update(1/60,released); expect(s.elapsed).toBeGreaterThan(elapsed);
  });
  it('rejects casts onto land and cancels cleanly',()=>{
    const s=new FishingState(); s.update(0,released);
    s.update(1/60,{...released,cast:true,canCast:false}); expect(s.phase).toBe('idle'); expect(s.blocked).toBe(true);
    const waiting=cast(); waiting.update(1/60,{...released,cancel:true});
    expect(waiting.phase).toBe('retrieving'); expect(waiting.lineVisible).toBe(true);
    advance(waiting,waiting.distance/rig.retrieve_mps+rig.recover_seconds+0.2);
    expect(waiting.phase).toBe('idle'); expect(waiting.lineVisible).toBe(false);
  });
  it('keeps both palms exactly on the rod grip and rotating crank target',()=>{
    for(let i=0;i<24;i++) {
      const p=fishingPose(0.4,0.03,0.25,i*Math.PI/12);
      const right=add(p.fp_right_arm!.pos,rotate(p.fp_right_arm!.quat,v3(rig.grip_local)));
      const left=add(p.fp_left_arm!.pos,rotate(p.fp_left_arm!.quat,v3(rig.detail.leftGrip)));
      const target=rodPoint(rig.grip_along_m,0);
      for(let j=0;j<3;j++) { expect(right[j]).toBeCloseTo(target[j]!,9); expect(left[j]).toBeCloseTo(p.fp_reel_knob!.pos[j]!,9); }
      for(const transform of Object.values(p)) {
        expect([...transform.pos,...transform.quat,...transform.scale].every(Number.isFinite)).toBe(true);
        expect(Math.hypot(...transform.quat)).toBeCloseTo(1,8);
      }
    }
  });
  it('aligns line segments to their endpoints in any direction',()=>{
    for(const b of [[0,-2,0],[0,2,0],[3,4,-5]] as [number,number,number][]) {
      const p=segment([0,0,0],b,0.1), end=add(p.pos,rotate(p.quat,[0,p.scale[1]/2,0]));
      for(let i=0;i<3;i++) expect(end[i]).toBeCloseTo(b[i]!,9);
    }
  });
});
describe('procedural harbor assets',()=>{
  it('assembles each configured worker with no external model references',()=>{
    const entities=buildHarborWorkers();
    for(const worker of GameConfig.workers) {
      if (worker.outfit === 'fish_buyer_boss') {
        for (const material of fishBuyerBossMaterialKeys) {
          expect(entities[`worker_${worker.id}_${material}`], material).toBeDefined();
        }
        continue;
      }
      for (const part of ['skin','eye','iris','hair','shirt','pants','shoe','nail']) {
        expect(entities[`worker_${worker.id}_${part}`]).toBeDefined();
      }
      expect(entities[`worker_${worker.id}_helmet`]).toBeUndefined();
    }
    for(const e of Object.values(entities)) {
      const parent=e.components?.ChildOf as {parent?:string}|undefined;
      if(parent?.parent) expect(entities[parent.parent]).toBeDefined();
    }
  });
  it('generates finite half-float sky pixels without reading an HDR file',()=>{
    const sky=cookProceduralSky(skyOfDayRows[0]!).unwrap();
    expect(sky.data.byteLength).toBe(sky.width*sky.height*8);
    const data=new Uint16Array(sky.data.buffer,sky.data.byteOffset,sky.data.byteLength/2);
    expect(data.some(value=>(value&0x7c00)===0x7c00)).toBe(false);
  });
});
