import {T,sin,cos,abs,sgn,pow,mix,clamp,smooth,add,sub,mul,unit,cross,vmix,rand,curve,bone,weights,part,bind,grid,rings,ell,tube,loop,lace,line,stud,disk} from './mesh-tools.mjs';
function tint(x){return [x,x*.98,x*.97]}
const wrap=a=>Math.atan2(sin(a),cos(a)), tri=x=>1-abs(2*(x-Math.floor(x)) -1);
function cPanel(layer,i,a0,a1,mat){
 const id=layer*19+i,half=(a1-a0)*.5,mid=(a0+a1)*.5,zero=.5+.5*cos(mid), low= layer===0?.335+.103*zero+.052*sin(mid*3+1.6):.585+.085*zero+.097*sin(mid*3+2);
 const start=1.126+(layer===1?.015:0),n=layer===0?23:17,m=layer===0?7:5;
 function hem(u){const tip=pow(Math.max(0,1-abs(u-(.24+.48*rand(id+21)))*2.5),1.15);return low+.076*(1-tip)-.118*tip+.039*sin(u*9+id)+.048*tri(u*(3+i%4)+id*.13)+.064*tri(u*11+id*.81)-.041*tri(u*7+2)-.056*pow(tri(u*4.3+id*.26),7)}
 const ang=(u,v)=>mix(a0,a1,u)+(v*v)*(.052*sin(mid*2+.3)+.048*sin(u*3+mid));
 function point(u,v,lift=0){
  const a=ang(u,v),y=mix(start,hem(u),v),dy=1.13-y,al=clamp(dy/.78);
  const fl=(.009+.031*al)*(sin(a*11+dy*2.15+.55*sin(a*3))+.50*sin(a*17-dy*4))+.008*sin(a*29+dy*3.5)*al;
  const side=layer===1?.012+.011*v:0, front=Math.max(cos(a),0);
  return [sin(a)*(.136+.22*al+.006*sin(mid+v*4)+fl+side+lift),y,cos(a)*(.102+.105*al+fl*.85+side+lift)+.005*al-.007*sin(a*3+v*4)*al+.008*front*al];
 }
 const chain='tail.'+i,par=layer===0?chain:'tail.'+(i%8);
 if(layer===0){bone(chain+'.upper','pelvis',point(.5,0));bone(chain+'.lower',chain+'.upper',point(.5,.52))}
 const wt=(u,v)=>v<.43?weights('pelvis',par+'.upper',smooth(v/.43)):weights(par+'.upper',par+'.lower',smooth((v-.43)/.51));
 const opt={rev:true,keepU:true,keepV:true,uv:(u,v)=>[(i%2?1-u:u)+i*.317+layer*.55,v],weight:wt,col:(u,v)=>{const wear=smooth((v-.70)/.30);return [.67+.31*wear,.68+.18*wear,.68+.09*wear]}};
 grid(layer?'tornOverlay':mat==='coatShade'?'tornShade':'tornCoat',n,m,(u,v)=>point(u,v),opt);
 if(layer===0){grid('tornLining',n,3,(u,v)=>point(u,v,-.0070),{...opt,rev:false,col:(u,v)=>tint(.65+.26*v)});}
 // Piped seams follow the actual folds and stop before the torn ends.
 for(const w of [0,1]){tube(layer?'welts':'hem',t=>point(w,.02+t*.79,.0015),t=>.0015*(1-.65*t),4,8,{weight:(u,v)=>wt(w,v*.81)})}

}
export function coat(){
 part('Coat','chest');
 rings('coatShade',[[1.085,.133,.099],[1.15,.129,.094],[1.24,.147,.107],[1.35,.17,.116],[1.418,.181,.103],[1.473,.135,.082],[1.495,.078,.064]],32,{us:4,vs:2.4,weight:(u,v,p)=>weights('spine','chest',smooth((p[1]-1.16)/.19))});
 // High cut-away collar, open and edged on both sides at the throat.
 const col=(u,v)=>{let a=.47+u*(T-.94),front=Math.max(0,cos(a));const y=1.455+v*(.106-.041*front+.013*sin(a)*sin(a)),r=.078+v*.038;return [r*sin(a),y,cos(a)*(.073+.021*v)+.001]};
 grid('darkHide',34,5,col,{rev:false,us:3,vs:.7});lace('hatLip',t=>col(t,1),.0027,34);for(const u of [0,1])lace('welts',t=>col(u,t),.0022,6);
 // Eight long gores and six shorter hip panels; an angular offset leaves a real front split.
 const edges=[.025,.72,1.48,2.29,3.15,3.93,4.80,5.56,T-.035];
 for(let i=0;i<8;i++)cPanel(0,i,edges[i]-.018,edges[i+1]+.018,i%3===1?'coatShade':'coat');
 for(let i=0;i<8;i++)if(i!==0&&i!==7)cPanel(1,i,edges[i]-.095,edges[i+1]+.13,i%3===0?'darkHide':'coat');
 // Torn center vent: longer than its side gores, with a glimpse of the separate legs on either side.
 for(const side of [-1,1]){const q=side===1?0:4,p=(u,v)=>{const h=side===1?.285:.347,t=tri(u*5.3+side*.1);
 const y=mix(1.105,h+.108*abs(2*u-1)+.075*t+.022*sin(18*u),v),d=(1.13-y)/.82,x=(u-.5)*(.119+.058*v)-.026*v+.018*sin(v*4.1);
 return [x,y,side*(.103+.082*d+.011*sin(u*11+v*3)+.006*sin(u*19-v*5))]};grid('tornShade',18,8,p,{rev:side>0,uv:(u,v)=>[u+.23,v],weight:(u,v)=>v<.45?weights('pelvis','tail.'+q+'.upper',smooth(v/.45)):weights('tail.'+q+'.upper','tail.'+q+'.lower',smooth((v-.45)/.45))});}
 // The red girdle tails are tied on the right hip (negative X), in front of the coat.
 for(let k=0;k<2;k++){const key='sash.'+k;const pos=(u,v)=>{let end=.25+k*.22+.095*abs(2*u-1)+.034*tri(u*5.4+k);const a=-.60-.20*v-.12*k+.11*sin(v*6+.3*k),y=mix(1.128,end,v),d=(1.13-y)/.82,rx=.157+.202*d,rz=.118+.108*d;let w=(.046-.010*k)*(.65+.4*sin(v*2.3))*(1-.53*pow(v,4)),f=.006*sin(u*15+v*4)+.003*sin(u*22-v*3);return [sin(a)*rx+(u-.5)*w*1.65,y+.003*sin(u*11+v*4),cos(a)*rz+.015+f];};bone(key+'.top','pelvis',pos(.5,0));bone(key+'.end',key+'.top',pos(.5,.53));const wt=(u,v)=>v<.48?weights('pelvis',key+'.top',smooth(v/.45)):weights(key+'.top',key+'.end',smooth((v-.48)/.45));grid(k?'tornLining':'tornSash',15,12,pos,{rev:true,weight:wt,uv:(u,v)=>[u*.81+.20*k,v]});}
}
export function scarf(){
 part('Scarf','neck');
 const top=(a)=>1.608+.010*cos(a)-.005*sin(a)+.003*cos(3*a+.4);
 const sc=(a,t,dr=0)=>{const fy=Math.max(0,cos(a)),y=mix(1.504-.027*fy,top(a),t),r0=.066+.014*sin(Math.PI*t)-.005*t;
 let wave=.0028*sin(30*t-1.9*sin(a*2)+a)+.0022*sin(t*43-a*2)+.0013*sin(a*6+13*t);return [sin(a)*(r0+wave+dr),y,cos(a)*(r0*.86+.012*fy+wave+dr)+.011+.023*fy*t];};
 grid('fold',36,12,(u,v)=>sc(T*u,v),{wrap:true,us:2,vs:1.25});
 for(let k=0;k<4;k++){const path=(u,v)=>{const a=T*u,t=.12+k*.217+.115*sin(a+.98*k)+.072*sin(2*a+.63*k)+(v-.5)*.116;return sc(a,clamp(t,.005,.997),.0015+.0027*sin(Math.PI*v))};grid(k===1?'fold':'crimson',36,3,path,{wrap:true,us:2.0,vs:.27});}
 const face=(u,v)=>{const a=(u-.5)*2.39,t=.49+.49*v-.32*(1-v)*Math.max(0,cos(a-.18))+.15*sin(a+.4)*(1-v*.7);return sc(a,clamp(t),.0018+.0022*sin(a*6+v*16+.9*sin(a)))};grid('crimson',24,8,face,{us:1.6,vs:.42,col:(u,v)=>tint(.67+.23*v+.07*sin((u-.5)*5+v*14))});
 for(let i=0;i<2;i++){const p=(u,v)=>{const h=.115+.055*i;return [.045-.017*i+(.026+v*.007)*(u-.5)+.018*sin(v*2.8+i),1.548-v*h+.012*v*v*tri(4*u+.5),-.066-v*.063-.004*sin(u*14+v*4)]};const bn='scarf.tail.'+i;bone(bn,'neck',p(.5,0));grid('fold',9,6,p,{us:.3,vs:.7,weight:(u,v)=>weights('neck',bn,smooth(v))})}
}
export function hat(){
 part('Hat','head');
 // Continuous annular brim folds into three horns; the crown and inner sweatband leave a head cavity.
 const br=(a,v)=>{const spikes=pow(.5-.5*cos(3*a+.10),1.12),pet=pow(.5+.5*cos(3*a+.10),1.5),inn=[.083*sin(a),1.663+.002*cos(a),.092*cos(a)-.002];let outer=[sin(a)*(.102+.077*pet),1.647+.130*spikes+.020*pow(Math.max(0,cos(a)),5)+.002*sin(5*a+.5),cos(a)*(.106+.056*pet)-.002];let x=mix(inn[0],outer[0],v),y=mix(inn[1],outer[1],pow(v,1.27))-.011*sin(Math.PI*v)*(.35+.48*pet),z=mix(inn[2],outer[2],v);return [x,y,z]};
 grid('hat',90,7,(u,v)=>br(T*u,v),{wrap:true,rev:true,us:4.3,vs:.80,col:(u,v)=>tint(.81+.18*pow(v,3))});
 grid('hatFacing',72,3,(u,v)=>add(br(T*u,v),[0,-.0035,0]),{wrap:true,uv:(u,v)=>[u*3,v]});
 loop('hatLip',a=>br(a,1),.00225,90,5);loop('leather',a=>br(a,.951),.0011,72,4);
 rings('hat',[[1.657,.083,.092],[1.675,.084,.093],[1.695,.083,.091],[1.722,.070,.075],[1.741,.047,.053],[1.751,.020,.025],[1.754,.001,.001]],38,{us:2.7,vs:.9,mod:(p,a,j)=>add(p,[.002*sin(3*a+j*.32),.0018*sin(a*6+j*.4),.002*sin(a*5+.5)])});
 rings('leather',[[1.659,.081,.091],[1.662,.085,.095],[1.681,.085,.094],[1.684,.083,.093]],42,{us:2.8,vs:.22});
 rings('darkHide',[[1.651,.076,.087],[1.670,.077,.086],[1.679,.078,.086]],32,{rev:true,us:2.4,vs:.20});
 // Discreet chased hat seams and hand-tacks following the hide rather than a flat decal.
 for(let k=0;k<3;k++){const a0=k*T/3;for(const s of [-1,1]){lace('patina',t=>add(br(a0+s*(.045+.65*t),.64+.23*cos(t*2.1)),[0,.0016,0]),.00115,12);for(let j=0;j<4;j++){const p=br(a0+s*(.21+j*.13),.91);stud('pewter',p,.00165)} }}
 const deboss=(a,v)=>{const n=unit(cross(sub(br(a,v+.001),br(a,v-.001)),sub(br(a+.001,v),br(a-.001,v))));return add(br(a,v),mul(n,-.0052))};
 for(let k=0;k<3;k++){const a=(k+.5)*T/3;for(const side of [-1,1]){
   lace('welts',t=>deboss(a+side*(.015+.68*t),.92-.38*sin(t*Math.PI*.93)-.11*t),.00135,14);
   lace('patina',t=>deboss(a+side*(.06+.39*t),.79-.23*t+.046*sin(t*T)),.00095,9);
   stud('patina',deboss(a+side*.48,.73),.0019);
 }}
 // Individual arched feathers with an asymmetric, notched vane and a real quill.
 const specs=[[-.304,1.565,-.148,.020],[-.278,1.638,-.183,.020],[-.244,1.698,-.195,.018],[-.223,1.714,-.102,.018]];
 for(let k=0;k<specs.length;k++){const [x,y,z,w]=specs[k],path=t=>curve([[-.053,1.718,-.039],[-.081,1.766+k*.003,-.050],[-.151-.002*k,1.787+k*.003,-.073-k*.008],[x*.826,mix(1.79,y,.29),z*.81],[x,y,z]],t);
  tube('rachis',path,t=>.0018*(1-.96*t),4,18);
  const frame=(v)=>{const d=unit(sub(path(Math.min(1,v+.001)),path(Math.max(0,v-.001))));return [path(v),d,unit(cross(d,[.08,.20,1]))]};
  for(const side of [-1,1]){
   const web=(u,v)=>{const [c,d,b]=frame(v),env=pow(Math.max(.00001,sin(Math.PI*v)),.61),width=w*env*(side<0?.62:1);return add(c,add(mul(b,side*width*u*.58),mul(d,.010*u*env)))};
   grid(k%2?'plumeMid':'plume',1,24,web,{rev:side<0,us:.6,vs:2});
   const N=22;
   for(let j=0;j<N;j++){const t=(j+.42)/N,dv=(.65+.29*rand(j+19*k))/N;
    const P=(u,v)=>{const v0=clamp(t+(v-.5)*dv*(1-u)),[c,d,b]=frame(v0),env=pow(Math.max(.00001,sin(Math.PI*v0)),.63),width=w*(.72+.35*rand(j*7+k))*(side<0?.74:1);
     return add(c,add(mul(b,side*env*width*(.26+.75*u)),mul(d,env*(.002+(.025+.013*t)*pow(u,1.2)))))};
    grid((j+k)%7===0?'plumeLight':(k+j)%3===1?'plumeMid':'plume',2,1,P,{rev:side>0,us:.45,vs:.24});
   }
  }
 }
 const clasp=[-.055,1.725,-.043];stud('brass',clasp,.007);
}
