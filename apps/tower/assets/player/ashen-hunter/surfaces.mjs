// Palette entries are sRGB swatches, converted to linear factors before publication.
// Every family gets periodic base-color, tangent normal and packed occlusion/roughness/metalness maps.
export const M={
 chased:['chased','73716e',.47,.86],hatFacing:['tooled','64574d',.67,0],
 forged:['tempered','939496',.39,.93],honed:['tempered','b5b2af',.32,.93],fuller:['tempered','625955',.46,.84],
 tornCoat:['torn','665a4e',.89,0],tornShade:['torn','59514b',.90,0],tornOverlay:['torn','65594e',.83,0],tornLining:['torn','622a36',.86,0],tornSash:['torn','823444',.85,0],
 iron:['steel','686768',.46,.90], blueIron:['steel','494d55',.52,.85], darkIron:['steel','514d4c',.55,.87],
 blade:['steel','929397',.36,.94], edge:['steel','b5a79a',.34,.90], patina:['steel','8b7055',.54,.78], brass:['steel','a38b6a',.43,.82], pewter:['steel','a09a8e',.49,.86],
 leather:['hide','514039',.70,0], darkHide:['hide','433c3a',.68,0], welts:['hide','705849',.66,0], boot:['hide','4b4140',.66,0], sole:['hide','302b2b',.86,0],
 coat:['weave','665c52',.88,0], coatShade:['weave','514b48',.90,0], hem:['weave','746357',.89,0], quilt:['weave','453f40',.89,0], trousers:['weave','56514f',.86,0], lining:['weave','632e39',.83,0], crimson:['weave','702936',.83,0], fold:['weave','51232b',.84,0], stitch:['weave','998571',.85,0],
 hat:['hide','4b4340',.62,0], hatLip:['hide','756152',.58,0],
 plume:['barb','712a3b',.77,0], plumeLight:['barb','8f374a',.78,0], plumeMid:['barb','602035',.79,0], rachis:['hide','75424a',.66,0],
 hair:['hair','a79e96',.67,0],hairShade:['hair','857f7e',.70,0],hairSilver:['hair','c0b7ac',.62,0],
 skin:['plain','bb9480',.69,0],lid:['plain','986e65',.72,0],brow:['hair','51433f',.81,0],eye:['plain','9b8c80',.33,0],iris:['plain','4e5755',.36,.05],black:['plain','30292a',.7,0],
 glass:['glass','812936',.24,.27],blood:['plain','4f1f28',.35,.18], wax:['hide','773e35',.78,0]
};
const B=(v,l=0,h=1)=>Math.min(h,Math.max(l,v)),mix=(a,b,t)=>a+(b-a)*t,sm=t=>t*t*(3-2*t);
export const lin=x=>x<=.04045?x/12.92:((x+.055)/1.055)**2.4;
export const factor=m=>[0,2,4].map(i=>lin(parseInt(M[m][1].slice(i,i+2),16)/255));
function hsh(x,y,seed){let h=Math.imul(x+71,374761393)+Math.imul(y+919,668265263)+Math.imul(seed,1274126177);h=Math.imul(h^(h>>>13),1274126177);return ((h^(h>>>16))>>>0)/4294967295}
function noise(u,v,n,seed=1,m=n){let x=u*n,y=v*m,i=Math.floor(x),j=Math.floor(y);const h=(a,b)=>hsh(((a%n)+n)%n,((b%m)+m)%m,seed);return mix(mix(h(i,j),h(i+1,j),sm(x-i)),mix(h(i,j+1),h(i+1,j+1),sm(x-i)),sm(y-j))}
const tt=2*Math.PI;
// A small, original chased ornament tile. Engraving and tooling are baked into the actual
// UV-aligned base/normal/ORM maps: unlike raised wire, these fine lines require no triangles.
function motif(S){
 const field=new Float32Array(S*S);
 function stamp(x,y,r,k){x*=S;y*=S;for(let j=Math.floor(y-r-1);j<=Math.ceil(y+r+1);j++)for(let i=Math.floor(x-r-1);i<=Math.ceil(x+r+1);i++){let z=k*B(r+.55-Math.hypot(i+.5-x,j+.5-y));let ix=((j%S+S)%S)*S+(i%S+S)%S;field[ix]=Math.max(field[ix],z)}}
 function path(points,r=1,k=1){let last=points[0];for(let j=0;j<points.length-1;j++){const a=points[Math.max(0,j-1)],b=points[j],c=points[j+1],d=points[Math.min(points.length-1,j+2)];let n=Math.max(2,Math.ceil(Math.hypot(c[0]-b[0],c[1]-b[1])*S*2));for(let i=0;i<=n;i++){let t=i/n;let p=b.map((v,k)=>.5*(2*v+(-a[k]+c[k])*t+(2*a[k]-5*v+4*c[k]-d[k])*t*t+(-a[k]+3*v-3*c[k]+d[k])*t*t*t));stamp(p[0],p[1],r,k);last=p}}}
 for(let side of [-1,1]){const P=(a,r,k)=>path(a.map(([u,v])=>[.5+side*u,v]),r,k);
 P([[0,.11],[.033,.19],[.077,.245],[.056,.285],[0,.345]],1.0,.97);
 P([[0,.325],[.044,.396],[.137,.456],[.257,.423],[.332,.344],[.346,.277],[.320,.239],[.287,.254],[.298,.290]],1.1,1);
 P([[.097,.432],[.148,.490],[.217,.510],[.286,.487],[.321,.442],[.302,.425],[.281,.446]],.68,.89);
 P([[.024,.362],[.073,.305],[.160,.282],[.212,.309],[.201,.352],[.176,.356],[.17,.331]],.8,.86);
 P([[0,.540],[.044,.589],[.142,.638],[.256,.629],[.346,.553],[.404,.501],[.425,.509]],1,1);
 P([[.045,.593],[.119,.563],[.169,.531],[.217,.544],[.212,.573],[.187,.579]],.75,.86);
 P([[0,.523],[.038,.473],[.076,.468],[.102,.489],[.079,.497]],.64,.95);
 P([[0,.662],[.032,.707],[.067,.739],[.053,.774],[0,.813]],.84,1);
 P([[.098,.641],[.14,.694],[.212,.704],[.264,.672],[.277,.633]],.74,.89);
 P([[.28,.14],[.349,.162],[.42,.151],[.50,.100]],.62,.78);
 P([[0,.869],[.079,.824],[.178,.793],[.303,.822],[.414,.86],[.5,.861]],.74,.90);
 for (const [x,y] of [[.11,.341],[.239,.386],[.376,.461],[.093,.72],[.303,.798]])stamp(.5+side*x,y,1.2,.95);}
 path([[.50,.065],[.50,.14],[.50,.29],[.50,.384],[.5,.55],[.5,.67],[.5,.78],[.5,.88]],.72,.92);return field;
}
function sampleMaterial(family,{u,v,a,b,c,d,g,f,grain}){
 let alpha=255,rgb=[1,1,1],val=.9,ht=.1,rough=.9,met=1,ao=1;
 if(family==='tempered'){
 const grind=.5+.5*Math.sin(tt*(u*137+.28*b+.4*d)),scrape=B(1-Math.abs(Math.sin(tt*(u*7+v*19+.08*c)))*70)*B((b-.48)*6);
 const pat=B((.52-f)*8)*(.55+.45*d)*(.65+.30*(1-v));
 const stain=B((.42-f+.20*(1-v)-.08*Math.cos(u*tt*2))*6.3)*B((b-.33)*3);
 val=.77+.18*f+.05*grind+.06*grain+.15*scrape;rgb=[val+pat*.07-stain*.18,val-pat*.09-stain*.44,val-pat*.13-stain*.45];rough=.79+.21*pat+.12*stain;met=1-.64*stain-.16*pat;ht=.15*grind+.15*c+.12*grain+.075*pat-.12*scrape;ao=1-.07*pat;
 }
 else if(family==='steel'||family==='chased'){let oxide=B((.42-f)*9)*(.45+g*.6),pits=B((.40-c)*6)*B((.55-b)*5),s1=B(1-Math.abs(Math.sin(tt*(u*2-v*7+.09*a)))*58)*B((b-.37)*5),s2=B(1-Math.abs(Math.sin(tt*(u*5+v*13+.11*b)))*82)*B((c-.51)*5);val=.74+.28*f+.07*grain-.13*pits+.16*(s1+s2);rgb=[val+oxide*.19,val-oxide*.048,val-oxide*.14];ht=.18*f+.10*d+.12*pits+.08*grain-.13*(s1+s2);rough=.79+.15*c+.27*oxide-.17*s1;met=1-oxide*.88-pits*.2;ao=1-.07*pits}
 else if(family==='hide'||family==='tooled'){let crack=B(1-Math.abs(b+.16*(c-.5)-.48)*50)*B((.66-a)*4);let pore=B((.35-d)*6);val=.76+.28*f+.10*grain+.085*crack-.07*pore;rgb=[val+.05*(a-.45),val,val-.045*(a-.45)];ht=.50*b+.14*c+.10*d-.20*crack-.12*pore+.07*grain;rough=.8+.21*(1-b)+.1*pore;ao=1-.11*pore}
 else if(family==='torn'){
  const ld=noise(u,v,8,16,4),md=noise(u,v,29,31,10),fd=noise(u+.006*b,v,89,24,26),fiber=.5+.5*Math.sin(tt*(u*137+.23*c));
  const tear=(v-.60)*1.7+(ld-.5)*.65+(md-.5)*.60+(fd-.5)*.47+(g-.5)*.18;
  const thin= B((tear-.39)*4.8),damage=B((tear-.26)*2.0),holes=tear>.624+fiber*.113;
  const lost=v>.956+.037*(ld-.5)+.025*(fd-.5)+.012*fiber;
  const worm=Math.abs(md+.14*(c-.5)-.49)<.018*(B((v-.36)*2.5)) && fd>.63 && ld>.57;
  alpha=holes||lost||worm?0:255;
  const warp=Math.cos(tt*(u*112+.10*b)),weft=Math.cos(tt*(v*156+.13*c)),rib=.4*warp+.32*weft+.25*Math.sin(tt*(u*55-v*76));
  val=.59+.38*f+.077*rib+.11*grain-.13*B((.43-ld)*5)+damage*.16+thin*.13;
  rgb=[val+.08*damage,val-.045*damage,val-.12*damage];
  ht=.22*rib+.13*g+.32*f+.27*damage*(1-fiber)+.05*fd;rough=.91+.07*c;ao=.96+.03*rib;
 }
 else if(family==='weave'){let warp=Math.cos(tt*(u*55+.09*b)),weft=Math.cos(tt*(v*49+.08*c)),diag=Math.sin(tt*(u*27-v*25));let fib=.4*warp+.36*weft+.22*diag;let stain=B((.45-f)*7),lint=B((g-.87)*8)*B((b-.4)*4);val=.74+.28*f+.088*fib+.09*grain-.07*stain+.10*lint;rgb=[val+stain*.085,val+stain*.012,val-stain*.035];ht=.26*fib+.11*g+.24*f+.09*lint;rough=.89+.09*d;ao=.97+.025*fib}
 else if(family==='hair'||family==='barb'){let w=family==='hair'?0:2;let f1=Math.cos(tt*(u*15+w*v+.38*noise(u,v,3,8))),f2=Math.sin(tt*(u*39+w*v+.22*b));val=.79+.13*f1+.075*f2+.08*b;rgb=[val,val,val];ht=.20*f1+.16*f2;rough=.82+.14*b}
 else if(family==='glass'){val=.86+.11*a+.035*Math.sin(tt*(u*9+.25*b));rgb=[val+.028,val,val];ht=.05*b;rough=.83+.15*f}
 else{val=.91+.08*f+.014*grain;rgb=[val,val,val];ht=.07*g+.07*f;rough=.90+.07*c}
 return {alpha,rgb,ht,rough,met,ao};
}
const memo={};
export function bake(family){if(memo[family])return memo[family];const S=family==='torn'?512:256,al=new Uint8Array(S*S*4),orm=new Uint8Array(al.length),nr=new Uint8Array(al.length),z=new Float32Array(S*S),decor=family==='chased'||family==='tooled'?motif(S):null;
 for(let y=0;y<S;y++)for(let x=0;x<S;x++){let u=(x+.5)/S,v=(y+.5)/S;
 let a=noise(u,v,5,7),b=noise(u,v,14,3),c=noise(u,v,39,11),d=noise(u,v,97,3),g=hsh(x,y,7),f=.42*a+.27*b+.18*c+.13*d,grain=g-.5;
 let {alpha,rgb,ht,rough,met,ao}=sampleMaterial(family,{u,v,a,b,c,d,g,f,grain});
 if(decor){const k=decor[y*S+x]*B(.86+.23*b+.09*c),border=(Math.abs(v-.075)<.0030||Math.abs(v-.937)<.0030)?.56:0,ink=Math.max(k,border),cr=B(1-Math.abs(b+.13*(d-.5)-.5)*64)*B((.56-a)*6);if(family==='chased'){rgb=[rgb[0]+.205*ink,rgb[1]+.086*ink,rgb[2]-.090*ink];ht+=.69*ink;rough-=.20*ink;}else{const wr=B((v-.68)*1.5)*(.47+d*.58);rgb=[rgb[0]+.21*ink+.08*wr+.13*cr,rgb[1]+.15*ink+.05*wr+.095*cr,rgb[2]+.055*ink+.017*wr+.06*cr];ht+=.52*ink-.17*cr;rough-=.11*ink;}}
 const j=(y*S+x)*4;for(let k=0;k<3;k++)al[j+k]=Math.round(255*B(rgb[k]));al[j+3]=alpha;orm[j+3]=255;orm[j]=Math.round(255*B(ao));orm[j+1]=Math.round(255*B(rough));orm[j+2]=Math.round(255*B(met));z[y*S+x]=ht;
 }
 for(let y=0;y<S;y++)for(let x=0;x<S;x++){const k=(y*S+x)*4,A=(xx,yy)=>z[((yy+S)%S)*S+(xx+S)%S],dx=(A(x+1,y)-A(x-1,y))*.62,dy=(A(x,y+1)-A(x,y-1))*.62,l=Math.hypot(dx,dy,1);nr[k]=Math.round(127.5*(1-dx/l));nr[k+1]=Math.round(127.5*(1-dy/l));nr[k+2]=Math.round(127.5*(1+1/l));nr[k+3]=255}
 return memo[family]={size:S,albedo:al,normal:nr,orm};
}
