import {mkdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {views} from '../assets/harbor/route.ts';

// Detect the full-width one-pixel discontinuity on a wet surface, leaving local fixtures out of the vote.
function inspectGround({pixels,width,height}){
 const columns=21, stride=width*4,span=Math.round(width/30);
 const from=Math.round(.62*height),to=Math.round(.964*height);
 let peak={row:0,jump:0,tiles:0};
 for(let y=from;y<to;y++){
  const changes=[];
  for(let tile=0;tile<columns;tile++){
   let delta=0;
   const x0=Math.round(width*(.025+tile*.0444));
   for(let x=x0;x<x0+span;x++){
    const i=y*stride+x*4;
    delta+=(pixels[i]-pixels[i-stride])*.299+(pixels[i+1]-pixels[i-stride+1])*.587+(pixels[i+2]-pixels[i-stride+2])*.114;
   }
   changes.push(delta/span);
  }
  changes.sort((a,b)=>a-b);
  const median=changes[Math.floor(columns/2)];
  const tiles=changes.filter(v=>Math.sign(median)*v>1).length;
  if(tiles>=15&&Math.abs(median)>Math.abs(peak.jump))peak={row:y,jump:median,tiles};
 }
 return peak;
}

export default async function verifyWetQuay(play){
 const dir=process.env.TIDE_EVIDENCE;
 if(!dir)throw Error('Set TIDE_EVIDENCE to an external evidence directory');
 await mkdir(dir,{recursive:true});
 const read='harbor.state',observations=[];
 const p=play.page;
 await p.locator('#forgeax-loading').waitFor({state:'hidden'});
 for(const [index,name] of ['01-landmark','02-promenade','03-turn'].entries()){
  await play.step(name,async()=>{
   const pose=views[name];
   await play.keyboard.press('Digit'+(index+1));
   await play.waitFor(s=>Math.hypot(s.x-pose[0],s.z-pose[1])<.04,{read,timeoutMs:15000});
   for(const [phase,key] of [['start',null],['forward','KeyW'],['return','KeyS']]){
    const start=await play.state(read);
    if(key)await play.keyboard.hold(key,s=>Math.hypot(s.x-start.x,s.z-start.z)>=.85,{read,timeoutMs:12000});
    await p.evaluate(()=>new Promise(resolve=>{
     let count=0;const listener=e=>{if(e.detail?.presentation==='ready'&&++count===4){window.removeEventListener('forgeax:frame-completed',listener,true);resolve();}};
     window.addEventListener('forgeax:frame-completed',listener,true);
    }));
    const file=name+'-'+phase+'.png';
    const bytes=await p.screenshot({path:join(dir,file)});
    const image=await p.evaluateHandle(async bytes=>{
     const raw=Uint8Array.from(atob(bytes),c=>c.charCodeAt(0));
     const img=await createImageBitmap(new Blob([raw],{type:'image/png'}));
     const context=new OffscreenCanvas(img.width,img.height).getContext('2d');
     context.drawImage(img,0,0);const data=context.getImageData(0,0,img.width,img.height);img.close();
     return {width:data.width,height:data.height,pixels:data.data};
    },bytes.toString('base64'));
    try{observations.push({file,pose:await play.state(read),peak:await image.evaluate(inspectGround)});}finally{await image.dispose();}
   }
  });
 }
 await writeFile(join(dir,'ground-edges.json'),JSON.stringify(observations,null,2));
 const failed=observations.filter(o=>Math.abs(o.peak.jump)>=4);
 if(failed.length)throw Error('Coherent ground boundary: '+failed.map(v=>v.file+' row '+v.peak.row+' jump '+v.peak.jump.toFixed(2)).join(', '));
}
