import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';

const root = resolve(process.argv[2] ?? 'dist');
const kinds = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.mp4': 'video/mp4',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
};
const server = createServer((req, res) => {
  try {
    const name = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    const path = resolve(root, `.${name === '/' ? '/index.html' : name}`);
    if (!path.startsWith(root + sep) || !['GET', 'HEAD'].includes(req.method)) throw Error();
    const st = statSync(path);
    if (!st.isFile()) throw Error();
    res.setHeader('Content-Type', kinds[extname(path)] || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Content-Length', st.size);
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    const start = Number(range?.[1] || 0),
      end = Number(range?.[2] || st.size - 1);
    if (range) {
      if (start > end || end >= st.size) throw Error();
      res.statusCode = 206;
      res.setHeader('Content-Range', `bytes ${start}-${end}/${st.size}`);
      res.setHeader('Content-Length', end - start + 1);
    }
    if (req.method === 'HEAD') res.end();
    else
      createReadStream(path, { start, end })
        .on('error', () => res.destroy())
        .pipe(res);
  } catch {
    res.writeHead(404);
    res.end();
  }
});
server.listen(Number(process.argv[3] ?? 47835), '127.0.0.1', () =>
  console.log(`http://127.0.0.1:${server.address().port}/`),
);
