import {definePack,definePackageId} from '@forgeax/engine/pack/source';
import {valueNoise} from '@forgeax/engine/modeling';
import {ok} from '@forgeax/engine/types';
export default definePack({schemaVersion:'2.0.0',packageId:definePackageId('113d30ea-615a-4733-bd23-a96d5caa7524'),parameters:[{name:'stormSeed',type:'u32',default:91}],build({values}){
 const width=512,height=256;const data=new Uint8Array(width*height*8),view=new DataView(data.buffer);
 function half(v:number){if(v<=.000061)return Math.round(v*16777216);const e=Math.floor(Math.log2(v));return ((e+15)<<10)+Math.round((v/2**e-1)*1024);}
 for(let j=0;j<height;j++)for(let i=0;i<width;i++){
  const u=i/width,v=j/height,theta=u*2*Math.PI,h=Math.max(0,Math.cos(v*Math.PI)),sun=Math.exp(2.8*(Math.cos(theta-.8)-1));
  const horizon=Math.exp(-h*5),x=Math.cos(theta)*Math.sin(v*Math.PI),z=Math.sin(theta)*Math.sin(v*Math.PI);
  const f=(s:number)=>valueNoise(x*.36+h*.72,z*.5+h*.41,s,Number(values.stormSeed));
  const n=f(6)*.55+f(18)*.26+f(54)*.13+f(125)*.06,cloud=Math.min(1,Math.max(0,(n-.37)*3.8))*Math.min(1,h*19);
  const base=[.021+.12*horizon+.26*sun*horizon,.041+.119*horizon+.09*sun*horizon,.095+.126*horizon];
  const o=(j*width+i)*8;for(let c=0;c<3;c++){const sky=(base[c]??0)*(1-cloud*.76)+cloud*(.026+c*.011+sun*.07);view.setUint16(o+c*2,half(v>.52?.026:sky),true);}view.setUint16(o+6,0x3c00,true);
 }
 return ok({'sky/blue-hour':{kind:'equirect',width,height,format:'rgba16float',colorSpace:'linear',data}});
}});
