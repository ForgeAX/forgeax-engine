"""Decode the *delivered* GLB for the orthographic studio. Bind-space skin matrices are identity."""
from pathlib import Path
import struct,json,sys,io,math
from array import array
from PIL import Image

def decode(path,out):
 data=Path(path).read_bytes()
 magic,version,size,jlen,jtag=struct.unpack_from('<4sIII4s',data)
 assert (magic,version,size,jtag)==(b'glTF',2,len(data),b'JSON')
 j=json.loads(data[20:20+jlen]);b=data[28+jlen:]
 def raw(i):
  v=j['bufferViews'][i];o=v.get('byteOffset',0);return b[o:o+v['byteLength']]
 def arr(i):
  a=j['accessors'][i];t={5126:'f',5125:'I',5123:'H'}[a['componentType']];ar=array(t);ar.frombytes(raw(a['bufferView']));return ar
 if 'skins' in j:
  sk=j['skins'][0]; ib=arr(sk['inverseBindMatrices']); world={}
  def walk(i,p):
   n=j['nodes'][i];t=n.get('translation',[0]*3);w=[p[k]+t[k] for k in range(3)];world[i]=w
   for c in n.get('children',[]):walk(c,w)
  walk(sk['skeleton'],[0,0,0])
  for k,i in enumerate(sk['joints']):
   assert max(abs(ib[16*k+12+n]+world[i][n]) for n in range(3))<1e-5
 ts=[]
 for tex in j['textures']:
  im=j['images'][tex['source']];p=Image.open(io.BytesIO(raw(im['bufferView']))).convert('RGBA');ts.append((p.width,p.height,p.tobytes()))
 mats=[]
 for m in j['materials']:
  p=m['pbrMetallicRoughness'];mats.append(struct.pack('<3f3f3i',*p['baseColorFactor'][:3],p['metallicFactor'],p['roughnessFactor'],m['normalTexture']['scale'],p['baseColorTexture']['index'],m['normalTexture']['index'],p['metallicRoughnessTexture']['index']))
 vv=array('f');ii=array('I');mi=array('I')
 part_counts={}
 for mesh in j['meshes']:
  cnt=0
  for pr in mesh['primitives']:
   a=pr['attributes']; vv0=len(vv)//16;pos=arr(a['POSITION']);nor=arr(a['NORMAL']);tan=arr(a['TANGENT']);uv=arr(a['TEXCOORD_0']);co=arr(a['COLOR_0']);idx=arr(pr['indices']);assert len(idx)%3==0 and max(idx)<len(pos)//3
   if 'JOINTS_0' in a:
    jt=arr(a['JOINTS_0']);wt=arr(a['WEIGHTS_0']);assert max(jt)<len(j['skins'][0]['joints']);assert all(abs(sum(wt[i:i+4])-1)<1e-5 for i in range(0,len(wt),4))
   for k in range(len(pos)//3):
    vv.extend(pos[3*k:3*k+3]);vv.extend(nor[3*k:3*k+3]);vv.extend(tan[4*k:4*k+4]);vv.extend(uv[2*k:2*k+2]);vv.extend(co[4*k:4*k+4])
   ii.extend((vv0+n for n in idx));cnt+=len(idx)//3;mi.extend([pr['material']]*(len(idx)//3))
  part_counts[mesh['name']]=cnt
 assert all(math.isfinite(x) for x in vv)
 with open(out,'wb') as f:
  f.write(struct.pack('<4I',len(vv)//16,len(ii)//3,len(mats),len(ts)))
  vv.tofile(f);ii.tofile(f);mi.tofile(f)
  for m in mats:f.write(m)
  for w,h,p in ts:f.write(struct.pack('<II',w,h));f.write(p)
 print(Path(path).name,part_counts,sum(part_counts.values()))
if __name__=='__main__':decode(*sys.argv[1:3])
