// The portable GLBs are serialized from the actual typed streams returned by ForgeAX MeshBuilder.
import { mkdirSync, writeFileSync } from 'node:fs';
import {join} from 'node:path';
import {PackageId} from '@forgeax/engine/pack/guid';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { publish, packageId } from './ashen-hunter.pack.ts';
import { HUNTER_BIND,HUNTER_INDEX,HUNTER_SWORD } from '../contracts/hunter-bind.ts';
import { HUNTER_ACTIONS,bakeHunterClip } from '../rig/hunter-clips.ts';
import { M, factor, bake } from './surfaces.mjs';
const output=process.argv[2]??fileURLToPath(new URL('../../../player/ashen-hunter/',import.meta.url));
mkdirSync(output,{recursive:true});
const bundle=publish(), {meshes,names,parents,rest,inverse}=bundle;
const data=Object.fromEntries(Object.entries(meshes).map(([n,r])=>[n,r.mesh.indices.length/3]));
const total=Object.values(data).reduce((a,b)=>a+b,0);
if(total>=50000 || total-data.Greatsword>40000)throw Error('Triangle budget exceeded: '+JSON.stringify(data));
function crc(a){let v=~0;for(const b of a){v^=b;for(let q=0;q<8;q++)v=v>>>1^(v&1?0xedb88320:0)}return (v^~0)>>>0}
function png(sz,rgba){const chunk=(tag,a)=>{const out=Buffer.alloc(12+a.length),body=Buffer.concat([Buffer.from(tag),a]);out.writeUInt32BE(a.length);body.copy(out,4);out.writeUInt32BE(crc(body),8+a.length);return out};const hdr=Buffer.alloc(13);hdr.writeUInt32BE(sz);hdr.writeUInt32BE(sz,4);hdr[8]=8;hdr[9]=6;const raw=Buffer.alloc((4*sz+1)*sz);for(let y=0;y<sz;y++)Buffer.from(rgba.buffer,rgba.byteOffset+y*sz*4,sz*4).copy(raw,y*(4*sz+1)+1);return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',hdr),chunk('IDAT',deflateSync(raw,{level:8})),chunk('IEND',Buffer.alloc(0))])}
const pngMemo={};
function addAnimationTakes(J,acc,swordNode){
  J.animations=[];for(const state of HUNTER_ACTIONS){
   const clip=bakeHunterClip(state),channels=[],samplers=[],timeCache=new Map();
   for(const t of clip.tracks){const gi=t.node===HUNTER_BIND.length?swordNode:t.node,rot=t.property==='rotation',stride=rot?4:3;
    if(state==='idle')J.nodes[gi][t.property]=Array.from(t.values.subarray(0,stride));
    const tkey=Buffer.from(t.times.buffer,t.times.byteOffset,t.times.byteLength).toString('base64');let ti=timeCache.get(tkey);
    if(ti==null){ti=acc(t.times,5126,'SCALAR',1,null,true);timeCache.set(tkey,ti)}
    const ai=samplers.length;samplers.push({input:ti,output:acc(t.values,5126,rot?'VEC4':'VEC3',stride),interpolation:'LINEAR'});channels.push({sampler:ai,target:{node:gi,path:t.property}});
   }
   J.animations.push({name:state,channels,samplers,extras:{loop:clip.loop,actionDurationSeconds:clip.duration}});
  }
}
function appendMeshPrimitives(a,acc,material){
const {mesh,sections}=meshes[a],ps=[];let v0=0;
 for(let k=0;k<sections.length;k++){const s=sections[k],at=mesh.attributes,sub=mesh.submeshes[k],idx=mesh.indices.subarray(sub.indexOffset,sub.indexOffset+sub.indexCount);const indices=Uint16Array.from(idx,i=>i-v0);if(indices.some(i=>i>=s.n))throw Error('section offset '+s.mat);
 let attrs={};for(const [key,g,n,typ] of [['position','POSITION',3,5126],['normal','NORMAL',3,5126],['uv','TEXCOORD_0',2,5126],['tangent','TANGENT',4,5126],['color','COLOR_0',4,5126],['skinIndex','JOINTS_0',4,5123],['skinWeight','WEIGHTS_0',4,5126]])if(at[key])attrs[g]=acc(at[key].subarray(v0*n,(v0+s.n)*n),typ,'VEC'+n,n,34962,key==='position');
 ps.push({attributes:attrs,indices:acc(indices,5123,'SCALAR',1,34963),material:material(s.mat),mode:4});v0+=s.n}
 return ps;
}
function writeGLB(group,file,animated=false){
 let J={asset:{version:'2.0',generator:'ForgeAX Engine / Ashen Hunter procedural atelier, r1'},scene:0,scenes:[{name:'Asset',nodes:[]}],nodes:[],meshes:[],buffers:[],bufferViews:[],accessors:[],materials:[],samplers:[{magFilter:9729,minFilter:9987,wrapS:10497,wrapT:10497}],textures:[],images:[]},chunks=[],nb=0,matIds={},texIds={};
 const append=(input,target)=>{while(nb%4){chunks.push(Buffer.alloc(1));nb++}const b=Buffer.isBuffer(input)?input:Buffer.from(input.buffer,input.byteOffset,input.byteLength);let i=J.bufferViews.length;J.bufferViews.push({buffer:0,byteOffset:nb,byteLength:b.length,...(target?{target}:{})});chunks.push(b);nb+=b.length;return i};
 const acc=(arr,type,size,n,target,measure=false)=>{const obj={bufferView:append(arr,target),componentType:type,count:arr.length/n,type:size};if(measure){obj.min=Array(n).fill(Infinity);obj.max=Array(n).fill(-Infinity);for(let i=0;i<arr.length;i++){let k=i%n;obj.min[k]=Math.min(obj.min[k],arr[i]);obj.max[k]=Math.max(obj.max[k],arr[i])}}J.accessors.push(obj);return J.accessors.length-1};
 const texture=(family,ch)=>{let id=family+'-'+ch;if(texIds[id]!=null)return texIds[id];const b=bake(family);pngMemo[id]??=png(b.size,b[ch]);let img=J.images.length;J.images.push({name:id,bufferView:append(pngMemo[id]),mimeType:'image/png'});texIds[id]=J.textures.length;J.textures.push({source:img,sampler:0});return texIds[id]};
 const material=name=>{if(matIds[name]!=null)return matIds[name];const [family,,rough,metal]=M[name],al=texture(family,'albedo'),no=texture(family,'normal'),orm=texture(family,'orm');matIds[name]=J.materials.length;
 J.materials.push({name,doubleSided:true,...(family==='torn'?{alphaMode:'MASK',alphaCutoff:.5}:{}),pbrMetallicRoughness:{baseColorFactor:[...factor(name),1],metallicFactor:metal,roughnessFactor:rough,baseColorTexture:{index:al},metallicRoughnessTexture:{index:orm}},normalTexture:{index:no,scale:.76},occlusionTexture:{index:orm,strength:1}});return matIds[name]};
 const rig=group.some(a=>a!=='Greatsword');let swordNode=-1;
 if(rig){J.nodes=names.map((name,i)=>({name,translation:rest[i].position}));for(let i=0;i<parents.length;i++)if(parents[i]>=0)(J.nodes[parents[i]].children??=[]).push(i);J.scenes[0].nodes.push(0);const ib=acc(Float32Array.from(inverse.flat()),5126,'MAT4',16,null);J.skins=[{name:'AshenHunter_Rig',skeleton:0,joints:names.map((_,i)=>i),inverseBindMatrices:ib}]}
 for(const a of group){const ps=appendMeshPrimitives(a,acc,material),meshName=(a==='Greatsword'?'SM_WP_':'SK_CH_')+'AshenHunter_'+a;
 let meshId=J.meshes.length;J.meshes.push({name:meshName,primitives:ps});const node=J.nodes.length;J.nodes.push({name:meshName,mesh:meshId,...(rig&&a!=='Greatsword'?{skin:0}:{})});if(animated&&a==='Greatsword'){swordNode=node;(J.nodes[HUNTER_INDEX['hand.R']].children??=[]).push(node)}else J.scenes[0].nodes.push(node);
 if(a==='Greatsword'){let ch=[];for(const [name,y] of [['Grip_Main',HUNTER_SWORD.main[1]],['Grip_Support',HUNTER_SWORD.support[1]]]){ch.push(J.nodes.length);J.nodes.push({name,translation:[0,y,0]})}J.nodes[node].children=ch}}
 if(animated)addAnimationTakes(J,acc,swordNode);
 while(nb%4){chunks.push(Buffer.alloc(1));nb++}J.buffers.push({byteLength:nb});const buf=Buffer.concat(chunks);let j=Buffer.from(JSON.stringify(J));j=Buffer.concat([j,Buffer.alloc((4-j.length%4)%4,32)]);let header=Buffer.alloc(20);header.write('glTF');header.writeUInt32LE(2,4);header.writeUInt32LE(28+j.length+buf.length,8);header.writeUInt32LE(j.length,12);header.write('JSON',16);let bh=Buffer.alloc(8);bh.writeUInt32LE(buf.length);bh.write('BIN\0',4);writeFileSync(join(output,file),Buffer.concat([header,j,bh,buf]));
}
if(process.argv.includes('--animated-only')){writeGLB(['Body','Coat','Scarf','Hat','Greatsword'],'Ashen_Hunter_Animated.glb',true);console.log('Exported',HUNTER_ACTIONS.length,'playable takes.');process.exit(0);}
writeGLB(['Body','Coat','Scarf','Hat'],'Ashen_Hunter.glb');writeGLB(['Greatsword'],'Ashen_Greatsword.glb');
const hmesh=meshes.Hat;let cursor=0,hatHeight=0;
for(const s of hmesh.sections){if(!/plume|rachis/i.test(s.mat)){for(let i=cursor;i<cursor+s.n;i++)hatHeight=Math.max(hatHeight,hmesh.mesh.attributes.position[i*3+1])}cursor+=s.n}
const bladeLength=meshes.Greatsword.mesh.aabb[4]-meshes.Greatsword.mesh.aabb[1];
const stats={units:'meters',axes:'+Y up; +Z forward; +X anatomical left',triangles:data,characterTriangles:total-data.Greatsword,totalTriangles:total,triangleLimit:50000,rigJoints:names.length,meshCount:5,nominalHeightWithoutPlume:1.78,measuredHeightWithoutPlume:hatHeight,measuredHeightWithPlume:hmesh.mesh.aabb[4],swordLengthMeters:bladeLength,measuredRatio:bladeLength/hatHeight,pose:'empty-handed A-pose',animationClips:0,forgePackageId:PackageId.format(packageId),surfaceFamilies:[...new Set(Object.values(meshes).flatMap(p=>p.sections.map(s=>M[s.mat][0])))],textureChannels:['sRGB base color (cutout alpha on torn cloth)','tangent-space normal','ORM: ambient occlusion / roughness / metallic'],forgeOutputs:Object.keys(bundle.assets).sort()};writeFileSync(join(output,'model-stats.json'),JSON.stringify(stats,null,2)+'\n');console.log(fileURLToPath(new URL('.',import.meta.url)),stats.triangles,total,names.length);
