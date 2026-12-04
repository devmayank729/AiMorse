// A fake multi-provider chat site used by the integration tests.
// It mimics the DOM structure aimorse expects from ChatGPT (/chatgpt), Gemini (/gemini)
// and an unknown site with no known selectors (/plain), plus login/CAPTCHA/limit states.
import http from "node:http";
import zlib from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pageHtml = fs.readFileSync(path.join(here, "page.html"), "utf8");

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
/** Noisy gradient PNG so the file is comfortably above aimorse's minimum size. */
export function makePng(width, height) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let seed = 7;
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      const noise = seed % 40;
      raw[row + 1 + x * 3] = (x * 255) / width + noise;
      raw[row + 2 + x * 3] = (y * 255) / height + noise;
      raw[row + 3 + x * 3] = 128 + noise;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const pngCache = new Map();

export function startMockServer(port = 0) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const image = url.pathname.match(/^\/img\/(\d+)x(\d+)\.png$/);
    if (image) {
      const key = `${image[1]}x${image[2]}`;
      if (!pngCache.has(key)) pngCache.set(key, makePng(Number(image[1]), Number(image[2])));
      res.writeHead(200, { "content-type": "image/png", "cache-control": "max-age=3600" });
      res.end(pngCache.get(key));
      return;
    }
    // Test hook: redirect to a DIFFERENT origin (localhost vs 127.0.0.1) to prove post-redirect origin validation.
    if (url.pathname === "/redir") {
      res.writeHead(302, { location: `http://localhost:${server.address().port}/chatgpt` });
      res.end();
      return;
    }
    if (url.pathname === "/challenge") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><title>Just a moment...</title><body><h1>Verify you are human</h1></body>");
      return;
    }
    const flavor = url.pathname.split("/")[1];
    if (["chatgpt", "gemini", "plain"].includes(flavor)) {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(pageHtml.replace("__FLAVOR__", flavor));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = await startMockServer(Number(process.argv[2] ?? 4567));
  console.log(`mock site on http://127.0.0.1:${server.address().port}/chatgpt`);
}
