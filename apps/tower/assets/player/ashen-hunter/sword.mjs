import {T,sin,cos,abs,mix,clamp,add,sub,mul,unit,vmix,curve,at,part,grid,rings,ell,tube,line,lace,loop,stud,disk} from './mesh-tools.mjs';
const powCenter=t=>Math.pow(1-t,4);
export const swordLength=1.602;
export function sword(){
 part('Greatsword');
 const blade=[[0,.0002,.0002],[.045,.012,.0036],[.112,.025,.0058],[.20,.040,.008],[.30,.043,.0086],[.50,.045,.0090],[.70,.047,.0091],[.91,.050,.0094],[1.083,.053,.0097],[1.18,.056,.010],[1.239,.060,.011],[1.272,.055,.011]];
 for(const face of [-1,1])for(const s of [-1,1]){const f=(w,y)=>{const [ww,dd]=at(blade,y),edge=[0,.13,.27,.72,1],depth=[.56,.51,1,.76,.026];let k=0;while(k<3&&edge[k+1]<w)k++;const d=mix(depth[k],depth[k+1],(w-edge[k])/(edge[k+1]-edge[k]));return [s*ww*w,y,face*dd*d]};const widths=[0,.13,.27,.72,1];
  for(let k=0;k<4;k++)grid(['fuller','forged','forged','honed'][k],1,blade.length-1,(u,v,i,j)=>f(mix(widths[k],widths[k+1],u),blade[j][0]),{rev:s*face<0,uv:(u,v)=>[(s>0?.5:-.5)*mix(widths[k],widths[k+1],u)+.5,blade[Math.round(v*(blade.length-1))][0]/1.272],col:(u,v)=>[.81+.17*v,.79+.17*v,.79+.18*v]});
  lace('patina',t=>add(f(.145,.234+t*.993),[0,0,.0005*face]),.00097,24);
  // An engraved architectural arcade remains low relief so the blade silhouette stays clean.
  for(let k=0;k<4;k++){const y=1.14-k*.068;lace('patina',t=>{const w=.19+.43*t,yy=y-.048+.047*t+.014*sin(t*Math.PI);return add(f(w,yy),[0,0,.0007*face])},.00115,7)}
 }
 // The guard is built as four dimensional ribs around pierced ogive windows, not printed silhouettes.
 for(const face of [-1,1]){const z=face*.0165;
  for(const s of [-1,1]){
   const cv=pts=>pts.map(([x,y,d=1])=>[x*s,y,z*d]);
   const crest=(u,v)=>{const x=.130*u,zbase=z*(.78+.28*sin(Math.PI*v)+.15*powCenter(u)),yt=1.325-.078*u+.005*sin(u*Math.PI*1.7),yb=1.200+.065*sin(Math.PI*u*.81)+.035*u;return [s*x,mix(yb,yt,v),zbase]};
   grid('darkIron',17,5,crest,{rev:s*face<0,us:1.1,vs:.50});lace('patina',t=>crest(t,.74),.00145,14);
   tube('iron',t=>curve(cv([[0,1.33],[.036,1.30],[.081,1.283],[.119,1.253],[.136,1.231]]),t),t=>[.011*(1-.81*t)+.0015,.009*(1-.77*t)+.0016],8,15);
   line('brass',cv([[0,1.339],[.035,1.31],[.080,1.293],[.119,1.26],[.136,1.231]]),t=>.0032*(1-.74*t),13,5);
   line('patina',cv([[.004,1.154],[.015,1.207],[.041,1.246],[.084,1.257],[.119,1.248],[.135,1.231]]),t=>.006-.003*t,15,7);
   line('pewter',cv([[.010,1.158],[.022,1.210],[.045,1.243],[.082,1.253],[.117,1.245]]),.0017,13,5);
   line('darkIron',cv([[.019,1.307],[.030,1.272],[.051,1.252],[.078,1.243],[.112,1.238]]),t=>.005-.002*t,12,6);
   line('brass',cv([[.012,1.29],[.022,1.266],[.025,1.232],[.015,1.199]]),.0022,10,5);
   stud('brass',[.113*s,1.254,z+.003*face],.0043);
  }
  const C=[0,1.282,z+.003*face];disk('iron',C,[face,0,0],[0,1,0],.019,.043,.006,8);for(const s of [-1,1])line('brass',[[0,1.335,z],[s*.016,1.289,z+.005*face],[s*.012,1.265,z+.004*face],[0,1.239,z]],.0019,8,5);
 }
 const handle=[[1.292,.022,.017],[1.326,.020,.017],[1.349,.016,.017],[1.383,.015,.015],[1.435,.016,.015],[1.474,.015,.014],[1.513,.016,.015],[1.525,.018,.017]];
 rings('leather',handle,18,{us:1.3,vs:1.45});for(let k=0;k<9;k++){const yy=1.338+k*.019;const p=(a,v)=>{let y=yy+(a/T-.5)*.018+(v-.5)*.010;let [rx,rz]=at(handle,y);return [sin(a)*(rx+.0019),y,cos(a)*(rz+.0019)]};grid('darkHide',17,2,(u,v)=>p(u*T,v),{us:1.1,vs:.10});lace('welts',t=>p(t*T,1),.0008,15)}
 for(const [y,w,r] of [[1.316,.021,.025],[1.336,.012,.020],[1.519,.010,.020],[1.534,.018,.024]]){
 rings('patina',[[y-w/2,r*.85,r*.85],[y-w*.30,r,r],[y+w*.32,r,r],[y+w/2,r*.84,r*.84]],16,{us:.8,vs:.2});}
 rings('iron',[[1.532,.018,.015],[1.548,.023,.019],[1.563,.032,.025],[1.576,.026,.020],[1.584,.016,.014],[1.594,.007,.008],[swordLength,.0003,.0003]],12,{us:.8,vs:.52});
 for(let k=0;k<8;k++){const a=T*k/8;line('brass',[[.017*sin(a),1.534,.015*cos(a)],[.023*sin(a),1.554,.020*cos(a)],[.032*sin(a),1.564,.025*cos(a)],[.018*sin(a),1.578,.017*cos(a)],[.004*sin(a),1.595,.006*cos(a)]],t=>.0023*(1-.6*t),9,5);}
}
