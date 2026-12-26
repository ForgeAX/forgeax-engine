import sharp from 'sharp';

const [src, out] = process.argv.slice(2);
const meta = await sharp(src).metadata();
const left = Math.round(meta.width * 0.22);
const top = Math.round(meta.height * 0.56);
const width = Math.round(meta.width * 0.58);
const height = Math.round(meta.height * 0.42);
await sharp(src)
  .extract({ left, top, width, height })
  .resize({ width: 1200, kernel: 'lanczos3' })
  .toFile(out);
console.log(JSON.stringify({ left, top, width, height }));
