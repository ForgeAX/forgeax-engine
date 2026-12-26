import { describe, expect, it } from 'vitest';
import { buildHandSdf } from '../geometry/hand-mesh.ts';
import { rig } from '../fp/fishing-pose.ts';

describe('anatomical grip volume',()=>{
  const right=buildHandSdf({gripRod:true});
  const left=buildHandSdf({gripRod:true,mirror:true});
  const crank=buildHandSdf({gripRod:true,mirror:true,gripCurl:rig.detail.leftCurl});
  it('preserves palm thickness across the center and both sides',()=>{
    const y=rig.detail.palmCenter[1]!;
    for(const field of [right,left,crank])for(const x of [-0.02,0,0.02]){
      expect(field([x,y,-0.02])).toBeLessThan(0);
      expect(field([x,y,0.022])).toBeLessThan(0);
      expect(field([x,y,-0.07])).toBeGreaterThan(0);
      expect(field([x,y,0.07])).toBeGreaterThan(0);
    }
  });
  it('joins the wrist, palm root and metacarpals without an internal gap',()=>{
    for(let y=-0.06;y<0.098;y+=0.002){
      expect(right([0,y,0])).toBeLessThan(0);
      expect(crank([0,y,0])).toBeLessThan(0);
    }
  });
  it('connects each finger root into the palm rather than a separate tube',()=>{
    for(const field of [right,left,crank])for(const x of [-0.039,-0.013,0.013,0.039]){
      for(let y=0.075;y<=0.098;y+=0.002){
        expect(field([x*rig.finger_spacing_scale,y,0])).toBeLessThan(0);
      }
    }
  });
  it('mirrors anatomy without flattening the left palm',()=>{
    for(let i=0;i<50;i++){
      const x=(i%7-3)*0.012,y=(i%11)*0.009,z=(i%9-4)*0.011;
      expect(left([-x,y,z])).toBeCloseTo(right([x,y,z]),12);
    }
  });
  it('keeps the opposing thumb curve inside connected skin',()=>{
    const c=rig.detail.thumbGripPoints;
    for(let i=0;i<=20;i++){
      const t=i/20,u=1-t;
      const p=[0,1,2].map(a=>u*u*u*c[0]![a]!+3*u*u*t*c[1]![a]!+3*u*t*t*c[2]![a]!+t*t*t*c[3]![a]!) as [number,number,number];
      expect(right(p)).toBeLessThan(0);
      expect(crank([-p[0],p[1],p[2]])).toBeLessThan(0);
    }
  });
});
