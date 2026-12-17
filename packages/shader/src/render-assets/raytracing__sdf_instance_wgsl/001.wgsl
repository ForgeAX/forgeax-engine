
fn sdfInstanceRowCount() -> u32 { return arrayLength(&instances); }
fn sdfInstanceWord(row:u32,word:u32) -> u32 {
 if(row>=sdfInstanceRowCount() || word>=36u){return 0u;}
 return instances[row].words[word>>2u][word&3u];
}
