import {views,viewKey} from '../assets/harbor/route.ts';
export default async function inspectHarbor(play){
 const read='harbor.state';
 const start=await play.state(read);
 await play.step('walk',async()=>{
   await play.keyboard.hold('KeyW',s=>Math.hypot(s.x-start.x,s.z-start.z)>.28,{read,timeoutMs:12000});
 });
 for(const [index,[label,pose]] of Object.entries(views).entries()){
  await play.step(label,async()=>{
   await play.keyboard.press(viewKey(index));
   await play.waitFor(s=>Math.hypot(s.x-pose[0],s.z-pose[1])<.03,{read,timeoutMs:15000});
   await play.screenshot(label);
  });
 }
}
