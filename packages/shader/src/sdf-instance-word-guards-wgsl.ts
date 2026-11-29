/** Binding-free raw Instance admission. The adapter supplies only the actual
 * sdfInstanceRowCount() and bounds-checked sdfInstanceWord(row,word) fetches. */
export const SDF_INSTANCE_WORD_GUARDS_WGSL = `
fn sdfInstanceMask(row:u32) -> u32 { return sdfInstanceWord(row,19u); }
fn sdfInstanceFloatUsable(word:u32) -> bool {
 let magnitude=word&0x7fffffffu;
 return magnitude==0u || (magnitude>=0x00800000u && magnitude<=0x7f7fffffu);
}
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
 // The inverse occupies four quads. Quads four and five carry integer metadata.
 if(((a.w|b.w|c.w)&0x7fffffffu)!=0u || d.w!=0x3f800000u){return false;}
 if(last.w!=0u && last.w!=0x3f800000u && last.w!=0x40000000u){return false;}
 return sdfInstanceWordsUsable(a) && sdfInstanceWordsUsable(b) &&
  sdfInstanceWordsUsable(c) && sdfInstanceWordsUsable(d) &&
  sdfInstanceWordsUsable(sdfInstanceQuad(row,6u)) && sdfInstanceWordsUsable(sdfInstanceQuad(row,7u)) &&
  sdfInstanceWordsUsable(last);
}
`;
