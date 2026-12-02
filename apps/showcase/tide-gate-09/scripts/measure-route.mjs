import {chromium} from 'playwright';
import {writeFile,mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import os from 'node:os';
import {route} from '../assets/harbor/route.ts';
const output=process.argv[2];
if(!output)throw Error('Supply an external benchmark directory');
await mkdir(output,{recursive:true});
const browser = await chromium.launch({
 channel:'chrome',headless:false,args:['--disable-renderer-backgrounding'],
 chromiumSandbox: true,
});
try{
 const p=await browser.newPage({viewport:{width:1440,height:810},deviceScaleFactor:1});
 await p.goto(process.env.TIDE_URL??'http://localhost:4519/',{waitUntil:'domcontentloaded'});
 const startupDeadline=Date.now()+600000;
 let lastMilestone='',lastProgress=Date.now();
 while(true){
  const phase=await p.evaluate(()=>({
   input:document.documentElement.dataset.forgeaxInput,
   status:document.getElementById('forgeax-loading-status')?.textContent,
   detail:document.getElementById('forgeax-loading-detail')?.textContent,
   percent:document.getElementById('forgeax-loading-progress')?.getAttribute('aria-valuenow')
  }));
  if(phase.input==='open')break;
  const milestone=JSON.stringify(phase);
  if(milestone!==lastMilestone){
   console.log('Startup',milestone);lastMilestone=milestone;lastProgress=Date.now();
  }
  if(Date.now()>=startupDeadline||Date.now()-lastProgress>240000)throw Error('Startup stalled at '+milestone);
  try{await p.waitForFunction(()=>document.documentElement.dataset.forgeaxInput==='open',null,{timeout:20000,polling:250});}
  catch(error){if(error.name!=='TimeoutError')throw error;}
 }
 await p.locator('#forgeax-loading').waitFor({state:'hidden'});await p.bringToFront();
 const read=()=>p.evaluate(()=>globalThis.__forgeaxGameInspection.read('harbor.state'));
 const releaseUrl=new URL('forgeax-dist.json',p.url()).href;
 const releaseResponse=await p.request.get(releaseUrl);
 const releaseHash=releaseResponse.ok()?(await import('node:crypto')).createHash('sha256').update(await releaseResponse.body()).digest('hex'):null;
 const machine={loadAverageAtStart:os.loadavg(),cpu:os.cpus()[0].model,arch:os.arch(),os:os.version(),memoryGiB:os.totalmem()/2**30,browser:browser.version()};
 const environment=await p.evaluate(async()=>{const gpu=(await navigator.gpu.requestAdapter())?.info,cv=document.querySelector('#app');return {buffer:[cv.width,cv.height],gpu:gpu&&{vendor:gpu.vendor,architecture:gpu.architecture,description:gpu.description,device:gpu.device},devicePixelRatio:window.devicePixelRatio};});
 await p.evaluate(()=>{
  const canvas=document.querySelector('#app');
  window.routeDraws=[];window.routeLongTasks=[];window.routeComposites=[];window.routeRefreshTimes=[];
  new PerformanceObserver(list=>{for(const e of list.getEntries())window.routeLongTasks.push([e.startTime,e.duration]);}).observe({type:'longtask'});
  let previous=-1;
  function composite(time){window.routeRefreshTimes.push(time);const id=canvas.forgeaxFrameProgress?.completed?.frameId;if(id!==undefined&&id!==previous){window.routeComposites.push([time,id]);previous=id;}requestAnimationFrame(composite);}
  requestAnimationFrame(composite);
  window.addEventListener('forgeax:frame-submitted',event=>{if(event.target!==canvas)return;const d=event.detail;
   window.routeDraws.push([performance.now(),d.frameId,d.renderDrawIntervalMs,d.renderDrawCpuMs,d.engineUpdateMs,d.renderAwaitMs,d.renderQueuedMs,d.engineCreditWaitMs,d.renderStallReason,d.renderGraphCompiles,d.renderPipelineCreations,d.rhiCommands?.draws,d.rhiCommands?.renderPasses,d.rhiCommands?.computePasses,d.rhiCommands?.bindGroupCreates,d.rhiCommands?.bufferWriteBytes,d.rhiCommands?.bundlesExecuted]);
  },{capture:true});
  window.routeFrames=[];let last=-1;window.addEventListener('forgeax:frame-completed',e=>{if(e.target!==document.querySelector('#app')||e.detail?.presentation!=='ready'||e.detail.frameId<=last)return;last=e.detail.frameId;window.routeFrames.push([performance.now(),last,e.detail.renderSubmitToCompleteMs]);},{capture:true});});
 await p.keyboard.down('KeyJ');
 for(let attempt=0;attempt<32;attempt++){if((await read()).tour)break;await p.waitForTimeout(120);}
 await p.keyboard.up('KeyJ');
 const observations=[];const deadline=Date.now()+Math.max(210000,route.reduce((length,p,i)=>i?length+Math.hypot(p[0]-route[i-1][0],p[1]-route[i-1][1]):0,0)*600+45000);
 while(Date.now()<deadline){const state=await read();observations.push({at:await p.evaluate(()=>performance.now()),...state});if(!state.tour&&state.waypoint===(state.routeLength??route.length))break;
  if(observations.length===4&&!state.tour&&state.waypoint===0)throw Error('Tour did not start');await p.waitForTimeout(750);}
 const frames=await p.evaluate(()=>window.routeFrames),last=observations.at(-1),complete=!last.tour&&last.waypoint===(last.routeLength??route.length);
 const intervals=frames.slice(1).map((frame,i)=>frame[0]-frames[i][0]).sort((a,b)=>a-b);
 const quantile=q=>intervals[Math.floor((intervals.length-1)*q)]??null;
 const frameMs={median:quantile(.5),p95:quantile(.95),p99:quantile(.99),max:intervals.at(-1)??null};
 const telemetry=await p.evaluate(()=>({submitted:window.routeDraws,completedAtAnimationFrame:window.routeComposites,animationFrameTimes:window.routeRefreshTimes,longTasks:window.routeLongTasks,visibility:document.visibilityState}));
 const windowFps=[];
 for(let start=frames[0]?.[0]??0;start+1000<=(frames.at(-1)?.[0]??0);start+=1000)windowFps.push(frames.filter(frame=>frame[0]>=start&&frame[0]<start+1000).length);
 const data={machine,environment,releaseHash,player:p.url(),telemetry,windowFps,loadAverageAtEnd:os.loadavg(),quality:{resolution:[1440,810],antialias:'FXAA',tonemap:'ACES Filmic',bloom:true,planarReflectionScale:.45,shadows:true},complete,observations,frameMs,frames};await writeFile(resolve(output,'tour.json'),JSON.stringify(data));console.log({complete,leg:last.waypoint,distance:last.distance,frames:frames.length,average:frames.length>1?(frames.length-1)*1000/(frames.at(-1)[0]-frames[0][0]):0});
 if(!complete)process.exitCode=1;
}finally{await browser.close();}
