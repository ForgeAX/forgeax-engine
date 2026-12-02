import {chromium} from 'playwright';
import {mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {views,viewKey} from '../assets/harbor/route.ts';
const output=process.argv[2];if(!output)throw Error('Supply evidence directory outside the asset library');
await mkdir(output,{recursive:true});
const browser = await chromium.launch({
 channel:'chrome',headless:true,args:['--enable-unsafe-webgpu','--disable-renderer-backgrounding'],
 chromiumSandbox: true,
});
try{
 const p=await browser.newPage({viewport:{width:1440,height:810},deviceScaleFactor:1});
 p.on('pageerror',e=>console.error(e.message));p.on('console',m=>{if(m.type()==='error'||m.type()==='warning')console.log(m.text().slice(0,750));});await p.goto(process.env.TIDE_URL??'http://localhost:4519/',{waitUntil:'domcontentloaded'});
 await p.waitForFunction(()=>document.documentElement.dataset.forgeaxInput==='open',null,{timeout:120000,polling:200});
 await p.locator('#forgeax-loading').waitFor({state:'hidden',timeout:15000});
 async function settled(pose){const end=Date.now()+15000;while(Date.now()<end){const s=await p.evaluate(()=>globalThis.__forgeaxGameInspection.read('harbor.state'));if(s&&Math.hypot(s.x-pose[0],s.z-pose[1])<.04)return;await p.waitForTimeout(100);}throw Error('Player pose did not settle');}
 // Photo mode hides the live diagnostic HUD before the browser captures the unmodified game canvas.
 await p.addStyleTag({content:'#forgeax-status{visibility:hidden!important}'});
 for(const [i,[name,pose]] of Object.entries(views).entries()){
   await p.keyboard.down(viewKey(i));await settled(pose);await p.keyboard.up(viewKey(i));
   await p.waitForTimeout(750);await p.screenshot({path:resolve(output,name+'.png'),timeout:15000});console.log(name);
 }
}finally{await browser.close();}
