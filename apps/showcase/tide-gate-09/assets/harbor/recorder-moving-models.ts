import type {MeshAsset} from '@forgeax/engine/types';
import {Kit,patch} from './kit.ts';
import {chartRadius,chartBottom,chartTop,traceHeight,nibPoint,recorderKeys} from './recorder-motion.ts';

type RecorderKey = (typeof recorderKeys)[number];

export function recorderMovingModels(): Record<string, MeshAsset>{
 const kits=Object.fromEntries(recorderKeys.map((k): [RecorderKey, Kit]=>[k,new Kit()])) as Record<RecorderKey, Kit>;
 const tau=2*Math.PI;
 const wrap=(u: number,h: number,r: number): [number, number, number]=>[Math.sin((u-.5)*tau)*r,h,Math.cos((u-.5)*tau)*r];
 const radial=(u: number): [number, number, number]=>[Math.sin((u-.5)*tau),0,Math.cos((u-.5)*tau)];
 const {paper,float,water,pen,axle,weight}=kits;
 paper.add('tidal-chart',patch(96,1,(u,v)=>[wrap(u,chartBottom+(chartTop-chartBottom)*v,chartRadius),radial(u)]),[0,0,0]);
 paper.add('recorder-ink',patch(768,1,(u,v)=>[wrap(u,traceHeight(u)+(v-.5)*.014,chartRadius+.003),radial(u)]),[0,0,0]);
 float.ell('bronze',0,.046,0,.271,.168,.271);
 float.pipe('rail-brass',[0,.166,0],[0,.218,0],.075,.045,18);
 // A narrow meniscus catches the work lamp at the glass and float edges.
 for(const [r,t] of [[.397,.011],[.281,.010]] as const)float.ring('spindrift',0,.003,0,r,t,tau,[Math.PI/2,0,0],56);
 water.pipe('gauge-fluid',[0,0,0],[0,1,0],.401,.401,64);
 pen.box('rail-brass',-.723,.06,1.41,.388,.176,.20);
 pen.pipe('bronze',[-.72,.081,1.46],[-.31,.061,1.65],.041,.026);
 pen.pipe('metal',[-.31,.061,1.65],[nibPoint[0],.008,nibPoint[2]+.012],.029,.010);
 pen.ell('rubber',nibPoint[0],0,nibPoint[2]+.002,.017,.013,.017);
 const sheave=(d: number,r: number): void=>{
  for(const off of [-.072,.072])axle.ring('rail-brass',0,0,d+off,r,.031,tau,undefined,56);
  axle.ring('grip-rubber',0,0,d,r-.018,.050,tau,undefined,56);
  for(let i=0;i<6;i++){
   const a=i*Math.PI/3;axle.pipe('cabin-alloy',[0,0,d],[r*Math.cos(a),r*Math.sin(a),d],r*.087,r*.061);
  }
  axle.pipe('bronze',[0,0,d-.091],[0,0,d+.086],r*.26,r*.26,28);
  axle.pipe('porcelain',[0,r-.09,d+.068],[0,r-.016,d+.068],.015,.019,8);
 };
 sheave(0,.38);sheave(.21,.207);
 weight.pipe('bronze',[0,-.12,0],[0,.12,0],.103,.103,20);
 for(const key of ['float-line','pen-line','weight-line'] as const)kits[key].pipe('metal',[0,0,0],[0,1,0],.014,.014,8);
 return Object.fromEntries(Object.entries(kits).map(([name,kit])=>['mesh/recorder-'+name,kit.finish()]));
}
