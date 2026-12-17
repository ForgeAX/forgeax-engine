import {T,sin,cos,abs,sgn,pow,mix,clamp,smooth,add,sub,mul,unit,vmix,cross,rand,curve,at,ax,part,bind,bone,weights,grid,rings,ell,tube,loop,lace,line,stud,rectLoop,disk} from './mesh-tools.mjs';
import {onChest} from './armour.mjs';
const sgpow=(x,p)=>sgn(x)*pow(abs(x),p);
export function hands(){
 for(const s of [-1,1]){const q=ax(s);part('Body','hand.'+q);const U=[s*.58,0,-.815],N=[s*.815,0,.58];
 const H=(w,y,d)=>add(add([s*(.345+.019*clamp((1.036-y)/.10)),y,.034+.009*clamp((1.036-y)/.10)],mul(U,w)),mul(N,d));
 const rows=[[.929,.019,.010],[.943,.033,.016],[.969,.038,.024],[.990,.035,.024],[1.012,.026,.020],[1.034,.025,.023],[1.048,.028,.024]];
 grid('darkHide',18,rows.length-1,(u,v,i,j)=>{const [y,w,d]=rows[j];return H(sin(T*u)*w,y,cos(T*u)*d)},{wrap:true,rev:s<0,us:1,vs:1});
 const patch=(u,v)=>{let w=(u-.5)*(.058-.018*v),y=.950+.073*v+.006*cos(u*T)*v-.011*(1-v)*cos((u-.5)*2.5);return H(w,y,.019+.006*sin(Math.PI*u)+.002*sin(Math.PI*v))};
 grid('darkIron',9,4,patch,{rev:s<0,us:.6,vs:.63});lace('patina',t=>patch(t,0),.0014,9);
 for(let i=0;i<4;i++){const w=(i-1.5)*.0161,len=[.066,.077,.071,.054][i],y0=.947+.005*(i===0||i===3?1:0),ph=t=>H(w*(1+.19*t),y0-len*t,.006-.025*t*t+.0038*sin(Math.PI*t));
 const id='finger'+i+'.'+q,bend='finger'+i+'.tip.'+q;bone(id,'hand.'+q,ph(0));bone(bend,id,ph(.57));
 const rad=t=>{const r=(.0090-.0025*t)*(1-.63*smooth((t-.88)/.12))*(1+.09*sin(3*Math.PI*t));return [r,r*.88]};
 tube('boot',ph,rad,8,8,{weight:(u,v)=>weights(id,bend,smooth((v-.48)/.22)),us:.40,vs:.50});
 for(let k=0;k<2;k++){const t=k*.34+.16,r=.0088-k*.0007;const c=add(ph(t),mul(N,.0064));ell(k?'darkIron':'iron',c,[r*.73,.0085,r*.72],7,4,{weight:()=>k?bend:id});}
 }
 const tm=t=>curve([H(-.029,.998,0),H(-.048,.977,-.003),H(-.054,.955,-.010),H(-.055,.937,-.020)],t);
 bone('thumb.'+q,'hand.'+q,tm(0));tube('darkHide',tm,t=>.012*(1-.46*t),9,8,{weight:()=>'thumb.'+q});ell('darkIron',add(tm(.49),mul(N,.007)),[.008,.009,.007],8,5,{weight:()=>'thumb.'+q});
 }
}
function legc(s,y){return [s*(.142-.026*clamp((y-.10)/.44)-.028*clamp((y-.54)/.43)),y,-.009+.025*sin(clamp((y-.10)/.89)*Math.PI)]}
const pants=[[.400,.048,.042],[.457,.055,.052],[.487,.064,.065],[.522,.060,.066],[.555,.067,.064],[.601,.069,.069],[.675,.072,.074],[.762,.080,.085],[.871,.087,.090],[.941,.084,.087],[1.020,.069,.072]];
const boots=[[.064,.050,.062],[.085,.049,.059],[.119,.044,.050],[.167,.043,.047],[.21,.044,.047],[.266,.048,.050],[.329,.054,.056],[.392,.058,.061],[.432,.059,.061],[.451,.061,.058],[.465,.059,.057]];
function boot(s,y,a,l=0){const c=legc(s,y),[x,z]=at(boots,y);return add(c,[sin(a)*(x+l),.003*cos(a+.2),cos(a)*(z+l)])}
export function legs(){
 for(const s of [-1,1]){const q=ax(s);part('Body','shin.'+q);
 const wt=(u,v,p)=>weights('shin.'+q,'thigh.'+q,smooth((p[1]-.48)/.10));
 grid('trousers',22,28,(u,v)=>{const y=mix(.425,1.02,v),a=T*u,c=legc(s,y),[x,z]=at(pants,y),wr=(.0027+.0035*(1-v))*sin(y*119+2.4*sin(a)+sin(3*a+y*11))+.0023*sin(4*a+y*53);return add(c,[(x+wr)*sin(a),0,(z+wr)*cos(a)])},{wrap:true,weight:wt,us:2.3,vs:3.6});
 // An articulated knee cap with a center keel.
 const kp=(u,v)=>{const a=(u-.5)*2.5,y=.51+.102*v-.028*(1-v)*cos(a),c=legc(s,y);return add(c,[.059*sin(a),0,(.071+.007*sin(Math.PI*v)+.006*pow(cos(a),9))*cos(a)])};
 grid('darkIron',14,5,kp,{us:.8,vs:.7});lace('pewter',t=>kp(t,.92),.0015,12);
 grid('boot',22,25,(u,v)=>{const y=mix(.069,.467,v),a=T*u;return boot(s,y,a,.0040*sin(y*104+sin(a*2)*2+.4)+.0025*sin(a*3+.8+y*78))},{wrap:true,us:2,vs:2.7});
 const shin=(u,v)=>{const a=(u-.5)*1.52+s*.07,y=mix(.15+.012*cos(3*a),.45+.012*cos(2*a),v);return boot(s,y,a,.005)};grid('darkHide',11,7,shin,{us:.74,vs:2});
 for(let k=0;k<5;k++){const y=[.134,.193,.268,.349,.425][k],w=[.025,.021,.024,.032,.036][k],P=(u,v)=>{const a=T*u,yy=y+(v-.5)*w+s*.006*sin(a+k*.8);return boot(s,yy,a,.0065+.0018*sin(v*Math.PI))};
 grid('leather',20,2,P,{wrap:true,us:1.9,vs:.24});if(k>1)loop('darkHide',a=>P(a/T,.92),.0014,20,4);
 const a=s*.94,pt=P(a/T,.5),X=[cos(a),0,-sin(a)],Y=[0,1,0],n=[sin(a),0,cos(a)],C=add(pt,mul(n,.0024));rectLoop('pewter',C,X,Y,.014,.012,.0021);
 line('patina',[add(C,mul(X,-.011)),add(C,mul(X,.011))],.00125,2,4);stud('patina',P((a+s*.48)/T,.5),.0025);
 }
 const ankle=(u,v)=>{const a=(u-.5)*2.95,y=.113+v*.076+.009*cos(2*a+v);return boot(s,y,a,.006+.003*cos(a*2))};grid('darkHide',11,3,ankle,{us:.72,vs:.55});lace('welts',u=>ankle(u,0),.002,12);
 bind('foot.'+q);
 const cx=s*.143;
 // Each boot has a separate beveled outsole, raised heel, instep, welt and toe cap.
 const foot=(a,v,sole=false)=>{const hs=sole?[[.005,.053,.108,.023],[.010,.055,.109,.023],[.020,.055,.109,.023],[.025,.053,.105,.023]]:[[.021,.053,.104,.023],[.032,.055,.104,.024],[.046,.054,.100,.024],[.063,.051,.085,.014],[.085,.047,.066,-.002],[.109,.044,.052,-.008],[.124,.044,.048,-.010]];
 const [h,xr,zr,zc]=hs[v],c=cos(a),x=sgpow(sin(a),.79)*xr*(1+.10*c),z=sgpow(c,.83)*zr+zc;let y=h;if(sole)y+=.008*Math.exp(-((z+.024)**2)/.00032);else y+=.008*(1-c)*(v/6);return [cx+x+s*.070*z,y,z]};
 grid('sole',26,3,(u,v,i,j)=>foot(T*u,j,true),{wrap:true,us:1.8,vs:.24});grid('boot',28,6,(u,v,i,j)=>foot(T*u,j),{wrap:true,us:2.1,vs:.76});
 const soleC=[cx,.011,.016];grid('sole',26,1,(u,v)=>vmix(soleC,foot(T*u,0,true),v),{wrap:true});loop('welts',a=>foot(a,3,true),.002,28,4);
 rings('sole',[[0,.042,.036,cx,-.054],[.004,.047,.039,cx,-.054],[.019,.047,.039,cx,-.054],[.025,.045,.038,cx,-.054]],16,{exp:.58,us:.7,vs:.25});
 const cap=(u,v)=>{const a=(u-.5)*2.73;const p=foot(a,Math.min(3,Math.floor(v*3))),n=foot(a,Math.min(4,Math.floor(v*3)+1)),pos=vmix(p,n,v*3-Math.floor(v*3));return add(pos,[.0018*sin(a),.0016,.002*cos(a)])};
 grid('darkHide',15,4,cap,{us:.8,vs:.4});lace('welts',t=>cap(t,1),.0016,14);
 for(let j=0;j<2;j++){const pts=[[-.047,.053,.061],[-.029,.067,.065],[0,.071,.069],[.028,.067,.065],[.047,.053,.061]].map(p=>[p[0]+cx,p[1]+.010+j*.018,p[2]-j*.033]);tube('leather',t=>curve(pts,t),[.0055,.0025],6,10,{ref:[0,0,1]})}
 }
}
function beltP(a,y,l=0){return [( .145+l)*sin(a),y,(.112+l)*cos(a)]}
function bag(x,y,z,w,h,flip=1){const dz=.024;const form=(u,v)=>{const a=T*u;const r=.78+.22*sin(Math.PI*v);return [x+sgpow(sin(a),.58)*w*r,y-h*.5+h*v,z+sgpow(cos(a),.57)*dz*r]};
 grid('leather',22,5,form,{wrap:true,us:1.4,vs:.75});for(const v of [0,1]){grid('darkHide',20,1,(u,t)=>vmix([x,y+(v-.5)*h,z],form(u,v),t),{wrap:true,rev:v>0})}
 const flap=(u,v)=>{const xx=u*2-1;return [x+xx*w*(.92+.05*(1-v)),y+h*.5-.008-v*(h*.56+.012*(1-xx*xx)),z+flip*(dz+.003+.005*sin(Math.PI*v)-.005*pow(abs(xx),4))]};grid('welts',12,4,flap,{rev:flip===1,us:1,vs:.6,col:()=>[.70,.70,.68]});lace('leather',t=>flap(t,1),.002,11);const C=flap(.5,.7);rectLoop('patina',C,[1,0,0],[0,1,0],.008,.008,.0017);stud('brass',flap(.5,.95),.003);
 for(const u of [.13,.87])stud('patina',flap(u,.22),.0026);
}
function buildCrossedChestStraps(){
 for(const face of [-1,1])for(const s of [-1,1]){
  const top=1.47,bot=1.121,over=s>0?.0028:0;
  const P=(u,v)=>{const y=mix(bot,top,v),x=mix(-s*.110,s*.134,v),w=(u-.5)*.032;const p=onChest(x+w*.83,y-w*.54*s,face,.0025+over*Math.exp(-((v-.485)**2)/.004)+.0009*sin(Math.PI*u));return p};
  grid(s>0?'leather':'darkHide',5,23,P,{rev:face<0,us:.45,vs:3.5});for(const u of [.04,.96])lace('welts',t=>P(u,t),.00125,22);
  // Stitching and punched strap holes follow the hide around its curved surface.
  for(let j=1;j<15;j++){const v=j/16;if(j%3===0)stud('patina',P(.50,v),.0024);for(const u of [.11,.88]){const a=P(u,v),b=P(u,v+.009);tube('stitch',[a,b],.0008,3,1)}}
  if(s>0){const C=add(P(.5,.47),[0,0,.0022*face]),U=unit([.81,-.586,0]),V=unit([.586,.81,0]);rectLoop('pewter',C,U,V,.019,.016,.0031);line('brass',[add(C,mul(U,-.015)),add(C,mul(U,.014))],.0016,2,4)}
 }
 for(const s of [-1,1]){const a=onChest(s*.134,1.47,1,.010),b=onChest(s*.134,1.47,-1,.010);
 const P=(u,v)=>[mix(a[0],b[0],v)+(u-.5)*.031,1.470+.025*sin(Math.PI*v),mix(a[2],b[2],v)];grid('leather',3,10,P,{us:.3,vs:1.1});}

}
export function harness(){
 part('Body','chest');
 buildCrossedChestStraps();
 bind('pelvis');
 for(let k=0;k<2;k++){const P=(u,v)=>{const a=T*u,y=(k?1.100:1.150)+(v-.5)*(k?.022:.036)+.009*sin(a+.6)*(k?1:.35);return beltP(a,y,(k?.004:0)+.003*sin(v*Math.PI))};
 grid(k?'darkHide':'leather',42,3,P,{wrap:true,us:4.2,vs:.32});for(const v of [0,1])loop('welts',a=>P(a/T,v),.00155,40,4);
 if(!k){for(let i=1;i<17;i++){const a=(i+.4)*T/17;stud(i%3===0?'pewter':'darkIron',P(a/T,.5),.003)}}
 }
 for(const f of [-1,1]){const C=[0,1.15,f*.119];rectLoop('pewter',C,[1,0,0],[0,1,0],.022,.019,.0035);line('patina',[[-.019,1.149,C[2]+.001*f],[.015,1.151,C[2]+.001*f]],.002,2,5)}
 bag(-.008,1.05,.133,.054,.097);bag(-.085,1.062,-.103,.043,.076,-1);bag(.030,1.055,-.124,.053,.084,-1);
 // Pair of load-bearing tabs riveted to the armholes and visible under the harness.
 for(const side of [-1,1])for(const face of [-1,1]){const P=(u,v)=>{const x=side*(mix(.147,.122,v)+(u-.5)*.018),y=mix(1.423,1.302,v);return onChest(x,y,face,.0037)};grid('darkHide',3,6,P,{us:.26,vs:.78,weight:()=>'chest'});for(const t of [.22,.75])stud('patina',P(.5,t),.0025);}
 // Free end of the diagonal strap hangs from the opposite hip.
 const tab=(u,v)=>[-.105-.082*v+(u-.5)*.044,1.142-.173*v-.008*v*(1-abs(2*u-1)),.092+.027*v+.004*sin(u*Math.PI)];grid('leather',5,8,tab,{rev:true,us:.4,vs:1.05});for(const u of [.08,.92])lace('welts',t=>tab(u,t),.0012,7);
 bind('flask');
 const fC=[.119,1.049,.101];rings('glass',[[-.046,.012,.011],[-.041,.017,.016],[-.032,.018,.017],[.019,.017,.016],[.034,.013,.012],[.043,.009,.009]].map(([y,x,z])=>[y+fC[1],x,z,fC[0],fC[2]]),18,{us:.9,vs:.6});
 for(const [h,r,w] of [[-.042,.019,.009],[-.026,.0185,.005],[.02,.018,.006],[.035,.017,.010],[.046,.013,.013]]){
 rings('pewter',[[h-w/2,r*.92,r*.92],[h-w*.30,r,r],[h+w*.30,r,r],[h+w/2,r*.92,r*.92]].map(([y,x,z])=>[y+fC[1],x,z,fC[0],fC[2]]),14,{us:.6,vs:.2})}
 bind('pelvis');
 for(let j=0;j<4;j++){const C=[.118,1.104+.008*j,.102-.001*j];loop('patina',a=>[C[0]+.004*cos(a),C[1]+.006*sin(a),C[2]+.002*cos(a+j)],.0013,9,4)}
 // Suspended bronze astrolabe: chain links, outer hoop and an eight-point compass.
 const cp=t=>[.141+.034*t+.006*sin(t*Math.PI),1.132-.170*t,.075+.040*t];
 for(let k=0;k<13;k++){const C=cp(k/13),X=k%2?[.64,0,.768]:[1,0,0];loop('patina',a=>add(add(C,mul(X,.0038*cos(a))),[0,.0074*sin(a),0]),.00135,9,4)}
 const C=cp(1),X=[.90,0,-.436],Y=[0,1,0],N=cross(X,Y);disk('patina',C,X,Y,.024,.025,.005,24);
 for(const r of [.019,.0235])loop('brass',a=>add(add(add(C,mul(X,cos(a)*r)),mul(Y,sin(a)*r)),mul(N,.0034)),.0011,23,4);
 for(let k=0;k<8;k++){const a=T*k/8;lace('brass',t=>add(add(add(C,mul(X,cos(a)*t*.0175)),mul(Y,sin(a)*t*.0175)),mul(N,.0038)),.00095,3)}stud('pewter',add(C,mul(N,.005)),.0034);
}
