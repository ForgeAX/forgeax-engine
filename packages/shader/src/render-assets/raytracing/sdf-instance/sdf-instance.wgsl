__FX_RTPL_0__struct Instance { inverse:mat4x4f, ids:vec4u, field:vec4u, origin:vec4f, extent:vec4f, error:vec4f }
__FX_RTPL_1__
fn sdfInstanceMask(row:u32) -> u32 { return sdfInstanceWord(row,19u); }
fn sdfInstanceQuad(row:u32,quad:u32)->vec4u {
 let word=quad*4u;
 return vec4u(sdfInstanceWord(row,word),sdfInstanceWord(row,word+1u),
  sdfInstanceWord(row,word+2u),sdfInstanceWord(row,word+3u));
}
fn sdfInstanceWordsUsable(words:vec4u)->bool {
 let m=words&vec4u(0x7fffffffu);
 return all((m==vec4u(0u))|((m>=vec4u(0x00800000u))&(m<=vec4u(0x7f7fffffu))));
}
fn sdfInstanceValid(row:u32) -> bool {
 if(row>=sdfInstanceRowCount() || sdfInstanceRowCount()>1024u || sdfInstanceMask(row)>255u){return false;}
 let a=sdfInstanceQuad(row,0u);let b=sdfInstanceQuad(row,1u);
 let c=sdfInstanceQuad(row,2u);let d=sdfInstanceQuad(row,3u);
 let last=sdfInstanceQuad(row,8u);
 if(((a.w|b.w|c.w)&0x7fffffffu)!=0u || d.w!=0x3f800000u){return false;}
 if(last.w!=0u){return false;}
 return sdfInstanceWordsUsable(a) && sdfInstanceWordsUsable(b) &&
  sdfInstanceWordsUsable(c) && sdfInstanceWordsUsable(d) &&
  sdfInstanceWordsUsable(sdfInstanceQuad(row,6u)) && sdfInstanceWordsUsable(sdfInstanceQuad(row,7u)) &&
  sdfInstanceWordsUsable(last);
}
fn sdfInstanceAt(row:u32) -> Instance {
 let raw=instances[row].words;
 return Instance(mat4x4f(bitcast<vec4f>(raw[0]),bitcast<vec4f>(raw[1]),bitcast<vec4f>(raw[2]),bitcast<vec4f>(raw[3])),
  raw[4],raw[5],bitcast<vec4f>(raw[6]),bitcast<vec4f>(raw[7]),bitcast<vec4f>(raw[8]));
}
