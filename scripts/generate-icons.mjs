import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const resourcesDir = path.join(rootDir, 'resources');

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  crcTable[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBytes, data, crcBuf]);
}

function distToSegment(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const c1 = vx * wx + vy * wy;
  if (c1 <= 0) return Math.hypot(px - ax, py - ay);
  const c2 = vx * vx + vy * vy;
  if (c2 <= c1) return Math.hypot(px - bx, py - by);
  const t = c1 / c2;
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

function signedRoundedRectDist(px, py, halfW, halfH, radius) {
  const qx = Math.abs(px) - (halfW - radius);
  const qy = Math.abs(py) - (halfH - radius);
  const outDist = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const inDist = Math.min(Math.max(qx, qy), 0);
  return outDist + inDist - radius;
}

function renderIconRgba(size) {
  const pixels = Buffer.alloc(size * size * 4);
  const half = size / 2;
  const pad = size * 0.0625;
  const badgeHalf = half - pad;
  const radius = size * 0.22;

  // Checkmark segments in normalized [-1, 1] badge space mapped to pixel coordinates
  const p1 = [size * 0.29, size * 0.52];
  const p2 = [size * 0.44, size * 0.67];
  const p3 = [size * 0.72, size * 0.35];
  const strokeRadius = Math.max(1.4, size * 0.068);

  // Subtle top accent dot/bar inside rounded badge
  const barLeft = size * 0.28;
  const barRight = size * 0.72;
  const barY = size * 0.24;
  const barHalfH = Math.max(0.8, size * 0.025);

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const idx = (y * size + x) * 4;
      const cx = x + 0.5 - half;
      const cy = y + 0.5 - half;

      const dBadge = signedRoundedRectDist(cx, cy, badgeHalf, badgeHalf, radius);
      const badgeAlpha = Math.max(0, Math.min(1, 0.5 - dBadge));
      if (badgeAlpha <= 0) {
        pixels[idx] = 0;
        pixels[idx + 1] = 0;
        pixels[idx + 2] = 0;
        pixels[idx + 3] = 0;
        continue;
      }

      // Deep teal gradient (#0F5C56 -> #072C2C)
      const gradT = Math.min(1, Math.max(0, y / size));
      let r = Math.round(15 * (1 - gradT) + 7 * gradT);
      let g = Math.round(92 * (1 - gradT) + 44 * gradT);
      let b = Math.round(86 * (1 - gradT) + 44 * gradT);

      // Subtle inner highlight border
      if (dBadge > -Math.max(1.5, size * 0.03) && dBadge < 0) {
        r = Math.round(r * 0.7 + 45 * 0.3);
        g = Math.round(g * 0.7 + 212 * 0.3);
        b = Math.round(b * 0.7 + 191 * 0.3);
      }

      const px = x + 0.5;
      const py = y + 0.5;

      // Subtle accent bar (#2DD4BF)
      const dBar = distToSegment(px, py, barLeft, barY, barRight, barY) - barHalfH;
      const barAlpha = Math.max(0, Math.min(1, 0.5 - dBar));
      if (barAlpha > 0) {
        r = Math.round(r * (1 - barAlpha) + 45 * barAlpha);
        g = Math.round(g * (1 - barAlpha) + 212 * barAlpha);
        b = Math.round(b * (1 - barAlpha) + 191 * barAlpha);
      }

      // Cream checkmark (#FAFAF8)
      const d1 = distToSegment(px, py, p1[0], p1[1], p2[0], p2[1]);
      const d2 = distToSegment(px, py, p2[0], p2[1], p3[0], p3[1]);
      const dCheck = Math.min(d1, d2) - strokeRadius;
      const checkAlpha = Math.max(0, Math.min(1, 0.5 - dCheck));
      if (checkAlpha > 0) {
        r = Math.round(r * (1 - checkAlpha) + 250 * checkAlpha);
        g = Math.round(g * (1 - checkAlpha) + 250 * checkAlpha);
        b = Math.round(b * (1 - checkAlpha) + 248 * checkAlpha);
      }

      pixels[idx] = r;
      pixels[idx + 1] = g;
      pixels[idx + 2] = b;
      pixels[idx + 3] = Math.round(badgeAlpha * 255);
    }
  }
  return pixels;
}

function encodePng(size, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filter
  ihdr[12] = 0; // non-interlaced

  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter None
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }

  const compressed = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function encodeIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // ICON
  header.writeUInt16LE(entries.length, 4);

  const dirSize = 16 * entries.length;
  let offset = 6 + dirSize;
  const dirEntries = [];
  const dataBuffers = [];

  for (const { size, png } of entries) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0; // palette colors
    entry[3] = 0; // reserved
    entry.writeUInt16LE(1, 4); // planes
    entry.writeUInt16LE(32, 6); // bpp
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    dirEntries.push(entry);
    dataBuffers.push(png);
    offset += png.length;
  }

  return Buffer.concat([header, ...dirEntries, ...dataBuffers]);
}

mkdirSync(resourcesDir, { recursive: true });

const sizes = [256, 48, 32, 16];
const pngBySize = sizes.map((size) => ({
  size,
  png: encodePng(size, renderIconRgba(size)),
}));

writeFileSync(path.join(resourcesDir, 'icon.png'), pngBySize[0].png);
writeFileSync(path.join(resourcesDir, 'icon.ico'), encodeIco(pngBySize));
console.log('Generated resources/icon.png (256x256) and resources/icon.ico (256, 48, 32, 16).');
