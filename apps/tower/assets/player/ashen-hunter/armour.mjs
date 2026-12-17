import {T,sin,cos,abs,sgn,pow,mix,clamp,smooth,add,sub,mul,unit,vmix,cross,rand,curve,at,ax,part,bind,grid,rings,ell,tube,loop,lace,line,stud,rectLoop,disk,weights,bone} from './mesh-tools.mjs';
const tint=k=>[k,k,k];
const skull=[[1.513,.026,.039,.015],[1.525,.044,.051,.012],[1.543,.059,.060,.008],[1.568,.068,.066,.006],[1.595,.076,.072,.004],[1.620,.079,.075,.001],[1.637,.081,.076,.001],[1.653,.081,.074,0],[1.673,.082,.077,0],[1.694,.080,.076,-.002],[1.716,.066,.064,-.004],[1.730,.036,.043,-.006],[1.734,.004,.008,-.008]];
const ga=(v,w)=>Math.exp(-v*v/(w*w));
function headSurf(y,a){const [rx,rz,zc]=at(skull,y);const x=rx*sin(a),f=Math.max(cos(a),0);let z=zc+rz*cos(a)+f*f*(.007*ga(abs(x)-.046,.023)*ga(y-1.625,.016)-.006*ga(abs(x)-.033,.016)*ga(y-1.650,.009)+.006*ga(abs(x)-.035,.025)*ga(y-1.663,.009)+.006*ga(x,.027)*ga(y-1.54,.015));return [x,y,z]}
export function face(){
 part('Body','head');
 grid('skin',40,skull.length-1,(u,v,i,j)=>headSurf(skull[j][0],T*u),{wrap:true,us:1.5,vs:1.2});
 rings('skin',[[1.458,.061,.057],[1.515,.061,.059],[1.546,.055,.056]],20);
 for(const s of [-1,1]){ell('skin',[s*.078,1.622,-.001],[.014,.028,.013],10,7);}
 // A separate nasal bridge, nostrils, lips, eyelid rims and irises are present under the scarf and fringe.
 rings('skin',[[1.611,.010,.007,0,.081],[1.616,.017,.011,0,.088],[1.620,.011,.011,0,.087],[1.637,.008,.009,0,.078],[1.650,.008,.006,0,.074]],14,{us:.3,vs:.5});
 for(const s of [-1,1]){ell('lid',[s*.012,1.617,.089],[.008,.005,.007],8,5);ell('black',[s*.010,1.615,.095],[.003,.0018,.0015],8,4)}
 line('lid',[[-.023,1.584,.079],[-.008,1.585,.084],[0,1.583,.085],[.009,1.585,.084],[.022,1.584,.08]],.0021,9,5);
 for(const s of [-1,1]){const cx=s*.033,cy=1.636,cz=.0750,ex=.016,ey=.0038;
  // The almond patch follows the brow, leaving a comparatively small pale eye instead of a white sphere.
  const ef=(u,v)=>{const h=sin(Math.PI*u),xx=mix(-1,1,u),xxw=cx+xx*ex,y=cy+(v-.5)*2*ey*h+s*xx*.0026;return [xxw,y,cz+.0047*h+.0018*h*sin(Math.PI*v)-s*xx*.0051]};
  grid('eye',13,4,ef,{us:.3,vs:.12});const cp=ef(.5,.5);disk('iris',add(cp,[0,0,.00035]),[1,0,0],[0,1,0],.00525,.00335,.0007,14);disk('black',add(cp,[0,0,.0011]),[1,0,0],[0,1,0],.00245,.0025,.0006,12);
  const lidP=(u,v)=>{const p=ef(u,1),rise=(.0035+.0017*sin(Math.PI*u))*v;return [p[0],p[1]+rise,p[2]+.0008+.0014*sin(Math.PI*v)]};
  grid('lid',11,2,lidP,{us:.30,vs:.13});
  for(let k=0;k<2;k++)lace(k?'brow':'lid',t=>add(ef(t,k),[0,0,.0008]),k?.0019:.0012,12);
  line('brow',[[s*.012,1.6425,.080],[s*.027,1.646,.080],[s*.047,1.648,.071],[s*.058,1.646,.062]],t=>[.0027*(1-.87*t),.002],10,5);
 }
 // Layered ash hair locks: elliptical ridged strips taper independently and follow the skull.
 grid('hairShade',34,9,(u,v)=>{const a=T*u,fr=Math.max(0,cos(a)),y=mix(1.590+.061*pow(fr,2),1.726,v),p=headSurf(y,a);return add(p,[.0025*sin(a),0,.0025*cos(a)])},{wrap:true,us:3,vs:1.3});
 for(let layer=0;layer<3;layer++){const count=[29,25,17][layer];
  for(let i=0;i<count;i++){const a=T*(i+.34*layer+.23*(rand(i+44*layer)-.5))/count,fr=Math.max(0,cos(a)),offset=(rand(i*7+layer)-.5),start=1.685+layer*.009+.007*rand(i+81),end=1.571+.050*pow(fr,2)+.016*rand(i+layer*31)+.010*layer;const drift=.47*(a<Math.PI?1:-1)*fr+offset*.33+.14;
   const p=(u,v)=>{const q=2*u-1,angle=a+drift*smooth(v)+.07*sin(5*v+a)+q*(.115+.035*rand(i*2+1))*pow(Math.max(.0001,sin(Math.PI*(.10+.90*v))),.61)*(1-.82*pow(v,2));const y=mix(start,end,v)+.004*cos(angle*3+v*4)*sin(Math.PI*v);let rad=.081-.020*smooth((y-1.654)/.027)+.0036*layer+.007*sin(v*Math.PI)+.004*sin(v*8+a*4)+.008*pow(v,3)+.005*(1-abs(q))*sin(Math.PI*v);const zscale=.99-.09*fr;return [sin(angle)*rad,y,cos(angle)*rad*zscale-.008+.005*fr]};
   const m=['hairShade','hair','hairSilver','hair','hairShade'][Math.floor(rand(i+layer*20+31)*5)];grid(m,3,6,p,{rev:true,us:.7,vs:1.4,col:(u,v)=>tint(.71+.20*sin(Math.PI*u)+.08*v)});
  }
 }
}
// Swept fringe parted off-centre. Curved, V-section locks layer over (but do not fill) the eye sockets.
function fringe(){
 part('Body','head');
 for(const dir of [-1,1])for(let i=0;i<11;i++){
  const a=i/10,sp=.007+.020*a,ey=1.644-.025*a+.009*(rand(i+32*dir)-.4),ex=dir*(.015+.065*a);
  const center=t=>{const y=mix(1.690+.006*rand(i),ey,t),x=mix(sp,ex,smooth(t))+.006*sin(t*Math.PI*1.8+i*.4)*t;let [rx]=at(skull,y);let ang=Math.asin(clamp(x/rx,-.98,.98)),p=headSurf(y,ang);return [x,y,p[2]+.0065+.008*sin(Math.PI*t)+.003*rand(i+dir*11)-.008*smooth((y-1.661)/.02)]};
  const P=(u,v)=>{const q=2*u-1,p=center(v),width=(.009+.003*rand(i*3+dir))*pow(Math.max(0,sin(Math.PI*(.10+.9*v))),.65)*(1-.52*v);return add(p,[q*width,q*width*.38*dir,.0028*(1-abs(q))*sin(Math.PI*v)])};
  grid(i%5===2?'hairSilver':i%3===0?'hairShade':'hair',3,7,P,{rev:true,us:.8,vs:1.0,col:(u,v)=>tint(.76+.20*sin(Math.PI*u))});
 }
}
export const chestRows=[[1.087,.120,.092,0],[1.115,.129,.099,0],[1.169,.133,.103,0],[1.222,.145,.111,0],[1.278,.157,.119,0],[1.343,.176,.126,.001],[1.392,.180,.124,.001],[1.434,.166,.108,0],[1.475,.136,.091,-.001],[1.495,.090,.074,-.002]];
function shell(a,y,lift=0){const [x,z,cz]=at(chestRows,y),s=sin(a),c=cos(a),f=Math.max(c,0);let rib=.0055*pow(abs(c),10)+.003*ga(abs(s)-.48,.29)*ga(y-1.376,.046)*f;return [(x+lift)*s,y,cz+(z+rib+lift)*c]}
export function onChest(x,y,face=1,off=0){const [rx]=at(chestRows,y);let a=Math.asin(clamp(x/rx,-.997,.997));if(face<0)a=Math.PI-a;return shell(a,y,off)}
export function cuirass(){
 fringe();
 part('Body','chest');
 rings('quilt',[[.874,.116,.083],[.950,.149,.102],[1.061,.134,.100],[1.16,.138,.097],[1.253,.153,.106],[1.345,.17,.109],[1.420,.178,.101],[1.47,.126,.076]],30,{weight:(u,v,p)=>weights('pelvis','chest',smooth((p[1]-1.08)/.20)),us:4,vs:3});
 const cf=(u,v)=>{const a=T*u,front=abs(cos(a)),ys=1.142-.046*pow(front,4),yt=1.471+.023*pow(front,3)-.051*pow(abs(sin(a)),8);return shell(a,mix(ys,yt,v))};
 grid('iron',48,12,cf,{wrap:true,us:4.4,vs:2.25,col:(u,v)=>tint(.82+.16*v)});
 for(const k of [0,1])loop(k?'pewter':'patina',a=>cf(a/T,k),k?.0023:.0026,48,5);
 for(const face of [-1,1]){
  const fore=face===1;
  const path=(xy,r=.00145,m='patina')=>lace(m,t=>{const [x,y]=curve(xy,t);return onChest(x,y,face,.0025)},r,xy.length*3);
  path([[0,1.116],[0,1.209],[0,1.295],[0,1.384],[0,1.486]],.0023,fore?'brass':'patina');
  for(const s of [-1,1]){
   const cy=(pts)=>pts.map(([x,y])=>[s*x,y]);
   // Repeated lancet arches and small curling thorns, articulated on the curved steel surface.
   for(const [y,w] of [[1.423,.071],[1.344,.094],[1.261,.081],[1.192,.054]]){
    path(cy([[.002,y-.029],[.011,y-.006],[w*.40,y+.011],[w*.75,y+.009],[w,y+.04]]));
    path(cy([[w*.33,y+.005],[w*.47,y+.026],[w*.65,y+.026],[w*.73,y+.019]]),.00105);
    path(cy([[w*.74,y+.011],[w*.86,y+.001],[w*.78,y-.007]]),.00095);
   }
   path(cy([[.008,1.469],[.037,1.451],[.079,1.447],[.112,1.456]]),.00135);
   path(cy([[.03,1.143],[.062,1.21],[.109,1.267],[.132,1.325],[.137,1.390]]),.00135,'pewter');
  }
 }
 const neckP=(u,v)=>{const a=T*u,fr=Math.max(0,cos(a)),rr=.078+.031*(1-v)+.004*sin(v*Math.PI);return [sin(a)*rr,1.465+.062*v-.024*fr+.006*pow(abs(sin(a)),4),cos(a)*(rr*.93)+.001]};
 grid('blueIron',30,4,neckP,{wrap:true,us:2.1,vs:.43});for(const v of [.16,.85])loop('patina',a=>neckP(a/T,v),.0016,28,4);
 // Waist tassets: pointed plates with a pronounced center ridge, front and back.
 bind('pelvis');
 for(const face of [-1,1])for(let j=0;j<3;j++){const yt=1.12-j*.065,w=.088-j*.011;
   const f=(u,v)=>{const q=u*2-1,y=yt-v*(.080+.044*(1-abs(q))),x=q*w*(1-.18*v),z=(.104+.012*j+.015*v+.017*(1-abs(q)))*face;return [x,y,z]};
   grid(j===1?'blueIron':'iron',12,3,f,{rev:face===1,us:1,vs:.67});lace('patina',t=>f(t,1),.0018,12);lace('pewter',t=>f(.5,t),.0014,5);
 }
}
const armCtr=(s,y)=>{const t=clamp((1.45-y)/.22),f=clamp((1.23-y)/.20);return [s*(.179+.098*t+.067*f),y,.002+.007*t+.024*f]};
function sleeveR(y){return at([[1.012,.032,.029],[1.043,.039,.037],[1.10,.042,.040],[1.17,.050,.050],[1.224,.047,.050],[1.254,.052,.056],[1.30,.057,.057],[1.386,.065,.064],[1.45,.071,.065],[1.474,.054,.053]],y)}
function armP(s,y,a,lift=0){const c=armCtr(s,y),[rx,rz]=sleeveR(y);return [c[0]+s*sin(a)*(rx+lift),y+.008*s*s*sin(a),c[2]+cos(a)*(rz+lift)]}
function armRim(s,y,w,mat,extra=0,slant=0){const P=(u,v)=>{const a=T*u,yy=y+w*(v-.5)+slant*sin(a);return armP(s,yy,a,.002+extra+.0018*sin(v*Math.PI))};grid(mat,18,2,P,{wrap:true,rev:s<0,us:1.7,vs:.22});return P}
function buildVambraces(s,q){
 // Vambraces leave the elbow free and step down into articulated gloves.
 bind('forearm.'+q);
 for(let j=0;j<3;j++){const y=1.213+j*.026;const P=(u,v)=>{const a=mix(-.45,2.05,u),yy=y+(v-.5)*.026+.007*sin(a*2+j*.63);return armP(s,yy,a,.004+.003*sin(Math.PI*v))};grid(j===1?'darkHide':'darkIron',12,3,P,{rev:s<0,us:1,vs:.25});lace('welts',t=>P(t,.02),.00145,11);}
 for(const y of [1.045,1.098,1.162,1.207]){const P=armRim(s,y,.020,y>1.18?'darkIron':'leather',y>1.18?.006:.003,.005);stud('patina',P(.14,.58),.0038)}
 const P=(u,v)=>{const a=mix(-1.10,2.92,u),y=mix(1.048+.011*cos(2*a),1.183+.027*cos(a-.35),v);return armP(s,y,a,.007+.009*sin(Math.PI*u)+.004*pow(Math.max(0,cos(a-.4)),10))};grid('chased',17,7,P,{rev:s<0,uv:(u,v)=>[u*2+.20,1-v]});
 for(const v of [0,1])lace('patina',t=>P(t,v),.0023,18);
 for(const u of [.08,.45,.85])lace(u===.45?'pewter':'patina',t=>P(u,.04+.90*t),.00135,8);
 for(const u of [.12,.78])for(const v of [.15,.87])stud('brass',P(u,v),.0029);
 for(const k of [0,1]){let dst=k?.87:.18;const edge=(u,v)=>{const base=P(u,dst+.045*sin((u-.36)*4)+(v-.5)*.105);return add(base,[s*.0018*sin(mix(-1.10,2.92,u)),0,.0018*cos(mix(-1.10,2.92,u))])};grid('darkIron',12,2,edge,{rev:s<0,us:1.25,vs:.12});lace('pewter',t=>edge(t,1),.0016,11);}
 for(const sign of [-1,1])lace('patina',t=>P(.30+sign*(.04+.14*t),.23+.56*t+.08*sin(Math.PI*t)),.0015,9);
}
export function arms(){
 for(const s of [-1,1]){const q=ax(s);part('Body','upperarm.'+q);
 const wt=(u,v,p)=>weights('forearm.'+q,'upperarm.'+q,smooth((p[1]-1.206)/.055));
 grid('darkHide',24,27,(u,v)=>{const y=mix(1.018,1.472,v),a=T*u;let wrinkle=.0031*sin(y*150+1.8*cos(a)+.65*sin(a*2))+.0018*sin(y*225-a*2)*sin(Math.PI*v);return armP(s,y,a,wrinkle)},{wrap:true,rev:s<0,us:2.5,vs:2.8,weight:wt});
 // Three downward-overlapping lames support the asymmetrical shoulder bells.
 for(let j=s>0?0:1;j<3;j++){
 const base=1.297+j*.046,h=.083+.008*j;const P=(u,v)=>{const a=T*u;let scallop=.012*Math.cos(4*a+.4)+.004*cos(8*a);
 let y=base+v*h+(1-v)*scallop-.023*sin(a);return armP(s,y,a,.006+.003*j+.018*pow(1-v,1.9))};
 grid(s>0?'blueIron':j===1?'darkHide':'darkIron',24,4,P,{wrap:true,rev:s<0,us:2,vs:.6});loop(s>0?'patina':'welts',a=>P(a/T,0),.0022,24,4);
 for(const a of [.12,1.39,2.95,4.87])stud(s>0?'brass':'pewter',P(a/T,.18),.0028);
 }
 // A compound bell with a high axillary cusp and a scalloped, rolled lip.
 if(s>0){const sx=.186,sy=1.422;const P=(u,v)=>{const a=T*u,ang=v*1.51,rad=sin(ang),scal=.011*cos(a*6)-.003*cos(12*a),x=sx+.025*v+.109*rad*sin(a),z=.109*rad*cos(a)-.002;
 return [x,sy+.105*cos(ang)-.02*v*sin(a)+scal*pow(v,3)+.021*pow(1-v,3),z]};grid('chased',48,10,P,{rev:true,wrap:true,uv:(u,v)=>[u*6+.5,v],col:(u,v)=>tint(.9+.1*(1-v))});loop('brass',a=>P(a/T,1),.0031,48,5);
 const relief=(a,v,rad=.00145)=>{const p=P((a%T+T)%T/T,v);return add(p,[sin(a)*rad,v<.4?rad:rad*.55,cos(a)*rad])};
 for(let k=0;k<6;k++){const a=k*T/6,step=T/6;
   lace('patina',t=>relief(a+.10*sin(t*Math.PI*1.3),.12+.86*t),.0017,12);
   for(const side of [-1,1]){
     lace('brass',t=>relief(a+side*.5*step*pow(t,.76),.34+.42*t+.10*sin(Math.PI*t)),.00145,9);
     lace('patina',t=>relief(a+side*.5*step*pow(t,.76),.65+.34*t+.065*sin(Math.PI*t)),.00135,9);
     lace('patina',t=>relief(a+side*(.12+.29*t)*step,.66-.14*sin(Math.PI*t)+.01*t),.00105,7);
   }
   stud('brass',relief(a,.88,.002),.003);
 }
 }else{const P=(u,v)=>{const a=u*T,ang=v*1.43;return [-.185-.012*v-.084*sin(ang)*sin(a),1.43+.072*cos(ang)-.017*sin(a)*v+.004*cos(4*a)*v,.084*sin(ang)*cos(a)]};
 grid('darkHide',28,7,P,{rev:false,wrap:true,us:2.1,vs:1});loop('welts',a=>P(a/T,1),.0028,28,5);
 for(const a of [.62,2.58,4.82]){for(const d of [-.11,.11])lace('leather',t=>P((a+d)/T,.24+.73*t),.0028,7);stud('pewter',P(a/T,.88),.0038)}
 }
 buildVambraces(s,q);
 }
}
