import {mkdir, writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {views,viewKey} from '../assets/harbor/route.ts';

export default async function blindRound(play) {
  const output = process.env.TIDE_EVIDENCE;
  if (!output) throw Error('Set TIDE_EVIDENCE to a new review directory');
  await mkdir(output, {recursive:true});
  const fixedView = process.env.TIDE_FIXED_VIEW;
  if (fixedView && !Object.hasOwn(views, fixedView)) throw Error('Unknown fixed player view '+fixedView);
  const page = play.page;
  const read = 'harbor.state';
  await page.locator('#forgeax-loading').waitFor({state:'hidden'});
  await page.addStyleTag({content:'#forgeax-status{visibility:hidden!important}'});

  const receipts=[];
  let previous;
  async function capture(label) {
    const pose=await play.state(read);
    const distinctPose=previous&&(Math.hypot(pose.x-previous.pose.x,pose.z-previous.pose.z)>4||
      Math.abs(Math.atan2(Math.sin(pose.yaw-previous.pose.yaw),Math.cos(pose.yaw-previous.pose.yaw)))>.34||
      Math.abs(pose.pitch-previous.pose.pitch)>.34);
    for(let attempt=0;attempt<3;attempt++){
      const presented=await page.evaluate(()=>new Promise((resolve,reject)=>{
        const canvas=document.querySelector('#app'),start=performance.now(),after=canvas.forgeaxFrameProgress?.submitted?.frameId??0;
        let last=after,count=0;
        function tick(){
          const f=canvas.forgeaxFrameProgress?.completed;
          if(f?.presentation==='ready'&&f.frameId>last){count++;last=f.frameId;}
          const elapsed=performance.now()-start;
          if(count>=7&&elapsed>=650){resolve({after,completed:last,refreshes:count,elapsed});return;}
          if(elapsed>15000){reject(Error('No fresh player presentation'));return;}
          requestAnimationFrame(tick);
        }
        requestAnimationFrame(tick);
      }));
      const file=resolve(output,label+'.png');
      const png=await page.screenshot({timeout:20000});
      if(png.length<65000)throw Error('Unexpectedly low-detail capture for '+label);
      const sample=await page.evaluate(async encoded=>{
        const data=Uint8Array.from(atob(encoded),c=>c.charCodeAt(0));
        const img=await createImageBitmap(new Blob([data],{type:'image/png'}));
        const c=new OffscreenCanvas(48,27).getContext('2d');
        c.drawImage(img,0,0,48,27);img.close();
        return Array.from(c.getImageData(0,0,48,27).data).filter((_,i)=>i%4!==3);
      },png.toString('base64'));
      const change=previous?sample.reduce((sum,x,i)=>sum+Math.abs(x-previous.sample[i]),0)/sample.length:null;
      // Separate distant cuts from the preceding rendered picture even when rain,
      // reflections or a moving vehicle would make exact pixel comparison pass.
      if(distinctPose&&change<7.0)continue;
      await writeFile(file,png);
      receipts.push({label,pose,presented,previousPictureMeanDifference:change,attempt:attempt+1});
      await writeFile(resolve(output,'capture-view-receipts.json'),JSON.stringify(receipts,null,2));
      previous={pose,sample};return;
    }
    throw Error('Player pose changed, but its screenshot still matches the preceding view: '+label);
  }

  for (const [index,[label,pose]] of Object.entries(views).entries()) {
    if (fixedView && label !== fixedView) continue;
    await play.step(label,async () => {
      await play.keyboard.press(viewKey(index));
      await play.waitFor(s=>{
        const dx=pose[2]-pose[0],dz=pose[1]-pose[4],yaw=Math.atan2(dx,dz);
        const pitch=Math.atan2(pose[3]-s.eyeY,Math.hypot(dx,dz));
        return Math.hypot(s.x-pose[0],s.z-pose[1])<.04&&
          Math.abs(Math.atan2(Math.sin(s.yaw-yaw),Math.cos(s.yaw-yaw)))<.004&&Math.abs(s.pitch-pitch)<.004;
      },{read,timeoutMs:15000});
      await capture(label);
    });
  }
  if (fixedView) return;
  await play.step('08-arrival-path',async () => {
    await play.keyboard.press('Digit7');
    await play.waitFor(s=>Math.abs(s.x-26.5)<.04,{read,timeoutMs:12000});
    const start = await play.state(read);
    await play.keyboard.hold('KeyW', s => Math.hypot(s.x-start.x,s.z-start.z)>2.2,{read,timeoutMs:12000});
    await play.keyboard.hold('ArrowRight',s => s.yaw-start.yaw>.58,{read,timeoutMs:12000});
    await capture('08-arrival-path');
  });
  if(process.env.TIDE_CABIN_VIEW==='1'){
    await play.step('10-cabin-exit',async()=>{
      await play.keyboard.press('KeyJ');
      await play.waitFor(s=>s.tour===true&&s.x<=19.95&&s.x>=17.2&&Math.abs(s.z-7.52)<.50&&s.eyeY>4.65,{read,timeoutMs:230000});
      await play.keyboard.press('KeyJ');
      const start=await play.state(read);
      await play.keyboard.hold('ArrowLeft',s=>start.yaw-s.yaw>.68,{read,timeoutMs:12000});
      await capture('10-cabin-exit');
    });
  }

}
