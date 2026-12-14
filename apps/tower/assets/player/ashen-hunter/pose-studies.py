"""Render the shipped animation GLB, not the authoring pose function. Requires numpy, Pillow and a built studio.cpp."""
import io,json,math,struct,subprocess,sys
from pathlib import Path
import numpy as np
from PIL import Image,ImageDraw,ImageFont
src,studio,out,work=map(Path,sys.argv[1:5])
work.mkdir(parents=True,exist_ok=True)
raw=src.read_bytes();jlen=struct.unpack_from('<I',raw,12)[0];j=json.loads(raw[20:20+jlen]);buf=raw[28+jlen:]
def view(i):
 v=j['bufferViews'][i];a=v.get('byteOffset',0);return buf[a:a+v['byteLength']]
def arr(i):
 a=j['accessors'][i];dim={'VEC2':2,'VEC3':3,'VEC4':4,'MAT4':16,'SCALAR':1}[a['type']]
 return np.frombuffer(view(a['bufferView']),dtype={5126:'<f4',5125:'<u4',5123:'<u2'}[a['componentType']]).reshape(-1,dim)
def mat(p,q):
 x,y,z,w=q/np.linalg.norm(q);m=np.eye(4);m[:3,:3]=[[1-2*y*y-2*z*z,2*x*y-2*z*w,2*x*z+2*y*w],[2*x*y+2*z*w,1-2*x*x-2*z*z,2*y*z-2*x*w],[2*x*z-2*y*w,2*y*z+2*x*w,1-2*x*x-2*y*y]];m[:3,3]=p;return m
def asset_tex():
 mbytes=b'';tex=b''
 for m in j['materials']:
  p=m['pbrMetallicRoughness'];mbytes+=struct.pack('<3f3f3i',*p['baseColorFactor'][:3],p['metallicFactor'],p['roughnessFactor'],m['normalTexture']['scale'],p['baseColorTexture']['index'],m['normalTexture']['index'],p['metallicRoughnessTexture']['index'])
 for t in j['textures']:
  im=Image.open(io.BytesIO(view(j['images'][t['source']]['bufferView']))).convert('RGBA');tex+=struct.pack('<II',*im.size)+im.tobytes()
 return mbytes+tex
data=asset_tex();skin=j['skins'][0];ib=arr(skin['inverseBindMatrices']).reshape(-1,4,4).transpose(0,2,1)
prim=[];idx=[];mats=[];v0=0
for node,n in enumerate(j['nodes']):
 if 'mesh' not in n:continue
 for pr in j['meshes'][n['mesh']]['primitives']:
  a={k:arr(v) for k,v in pr['attributes'].items()};prim.append((node,a));indices=arr(pr['indices']).astype('u4').flatten();idx.extend(v0+indices);mats.extend([pr['material']]*(len(indices)//3));v0+=len(a['POSITION'])
static=np.array(idx,dtype='<u4').tobytes()+np.array(mats,dtype='<u4').tobytes()+data
def ns(v):return v/np.maximum(1e-10,np.linalg.norm(v,axis=-1,keepdims=True))
def frame(anim,phase,angle,i):
 T=[np.array(n.get('translation',[0,0,0]),dtype=float) for n in j['nodes']];R=[np.array(n.get('rotation',[0,0,0,1]),dtype=float) for n in j['nodes']]
 t=anim['extras']['actionDurationSeconds']*phase
 for ch in anim['channels']:
  tgt=ch['target'];sam=anim['samplers'][ch['sampler']];ts=arr(sam['input']).flatten();vals=arr(sam['output']);k=max(0,np.searchsorted(ts,t,side='right')-1);b=min(k+1,len(ts)-1);w=np.clip((t-ts[k])/max(1e-10,ts[b]-ts[k]),0,1)
  a0=vals[k];a1=vals[b];isrot=tgt['path']=='rotation'
  if isrot:
   dot=float(a0@a1)
   if dot<0:a1=-a1;dot=-dot
   if dot<.9995:
    an=np.arccos(np.clip(dot,-1,1));val=(np.sin((1-w)*an)*a0+np.sin(w*an)*a1)/np.sin(an)
   else:val=ns(a0*(1-w)+a1*w)
   R[tgt['node']]=val
  else:T[tgt['node']]=a0*(1-w)+a1*w
 world=np.zeros((len(T),4,4))
 def walk(k,parent):
  world[k]=parent@mat(T[k],R[k])
  for c in j['nodes'][k].get('children',[]):walk(c,world[k])
 for k in j['scenes'][0]['nodes']:walk(k,np.eye(4))
 pal=world[skin['joints']]@ib;vertices=[]
 for node,a in prim:
  if 'JOINTS_0' in a:
   mm=np.einsum('vl,vlab->vab',a['WEIGHTS_0'],pal[a['JOINTS_0']]);foo=lambda x:np.einsum('vij,vj->vi',mm[:,:3,:3],x);pos=foo(a['POSITION'])+mm[:,:3,3]
  else:
   mm=world[node];foo=lambda x:x@mm[:3,:3].T;pos=foo(a['POSITION'])+mm[:3,3]
  vertices.append(np.column_stack([pos,ns(foo(a['NORMAL'])),ns(foo(a['TANGENT'][:,:3])),a['TANGENT'][:,3],a['TEXCOORD_0'],a['COLOR_0']]))
 vv=np.vstack(vertices).astype('<f4');scene=work/'take.scene';dest=work/('take-%02d.tga'%i)
 scene.write_bytes(struct.pack('<4I',len(vv),len(mats),len(j['materials']),len(j['textures']))+vv.tobytes()+static)
 u=vv[:,0]*math.cos(math.radians(angle))-vv[:,2]*math.sin(math.radians(angle));y=vv[:,1];W,H=394,326
 height=max(1.75,(y.max()-y.min())*1.11,(u.max()-u.min())*H/W*1.13)
 subprocess.run([str(studio),str(scene),str(dest),str(W),str(H),str(height),str((u.min()+u.max())/2),str((y.min()+y.max())/2),str(angle),'4'],check=True)
 return Image.open(dest).convert('RGBA')
spec=[(.18,24),(.23,48),(.26,56),(.29,-63),(.31,27),(.36,36),(.42,78),(.39,63),(.39,28),(.39,-29),(.44,35),(.66,27),(.44,58),(.47,51),(.53,-50),(.55,55),(.47,28),(.47,47),(.45,-37),(.51,20),(.31,30),(.56,35),(.34,42),(.55,48),(.98,40)]
cw,ch=404,374
sheet=Image.new('RGB',(5*cw+40,5*ch+122),'#e3e0d9');d=ImageDraw.Draw(sheet);fonts=Path('/System/Library/Fonts/Supplemental')
ser=ImageFont.truetype(str(fonts/'Baskerville.ttc'),48);mono=ImageFont.truetype(str(fonts/'Andale Mono.ttf'),18)
d.text((28,16),'The Ashen Hunter   /   Motion Studies',font=ser,fill='#302d29');d.text((5*cw-225,41),'25  /  25  ACTIONS',font=mono,fill='#753f3f')
for i,an in enumerate(j['animations']):
 a=frame(an,*spec[i],i);x=24+(i%5)*cw;y=87+(i//5)*ch
 sheet.paste(a,(x,y),a);d.line((x+6,y+330,x+cw-16,y+330),fill='#ada69c');d.text((x+9,y+339),('%02d  '%(i+1))+an['name'],font=mono,fill='#3b3834')
sheet.save(out);(work/'take.scene').unlink(missing_ok=True)
