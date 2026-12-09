import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MIN_IMAGE_BYTES = 10_000;

export function hasControlPathChars(p) {
  return /[\0\r\n]/.test(String(p));
}

export function expandHome(p) {
  const s = String(p || '');
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(os.homedir(), s.slice(2));
  return s;
}

function parsePng(buf) {
  if (buf.length < 24) return null;
  if (
    buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47 ||
    buf[4] !== 0x0d || buf[5] !== 0x0a || buf[6] !== 0x1a || buf[7] !== 0x0a
  ) {
    return null;
  }
  if (buf.toString('ascii', 12, 16) !== 'IHDR') return null;
  const w = buf.readUInt32BE(16);
  const h = buf.readUInt32BE(20);
  return w > 0 && h > 0 ? { w, h, format: 'png' } : null;
}

function parseWebp(buf) {
  if (buf.length < 30) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return null;
  const chunk = buf.toString('ascii', 12, 16);
  if (chunk === 'VP8 ') {
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
    const w = buf.readUInt16LE(26) & 0x3fff;
    const h = buf.readUInt16LE(28) & 0x3fff;
    return w > 0 && h > 0 ? { w, h, format: 'webp' } : null;
  }
  if (chunk === 'VP8L') {
    if (buf[20] !== 0x2f) return null;
    const bits = buf.readUInt32LE(21);
    const w = (bits & 0x3fff) + 1;
    const h = ((bits >> 14) & 0x3fff) + 1;
    return w > 0 && h > 0 ? { w, h, format: 'webp' } : null;
  }
  if (chunk === 'VP8X') {
    const w = (buf[24] | (buf[25] << 8) | (buf[26] << 16)) + 1;
    const h = (buf[27] | (buf[28] << 8) | (buf[29] << 16)) + 1;
    return w > 0 && h > 0 ? { w, h, format: 'webp' } : null;
  }
  return null;
}

const JPEG_SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function parseJpeg(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 1 < buf.length) {
    while (i < buf.length && buf[i] !== 0xff) i++;
    while (i < buf.length && buf[i] === 0xff) i++;
    if (i >= buf.length) break;
    const marker = buf[i++];
    if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (i + 1 >= buf.length) break;
    const len = buf.readUInt16BE(i);
    if (len < 2 || i + len > buf.length) break;
    if (JPEG_SOF.has(marker)) {
      if (len < 7 || i + 7 >= buf.length) break;
      const h = buf.readUInt16BE(i + 3);
      const w = buf.readUInt16BE(i + 5);
      return w > 0 && h > 0 ? { w, h, format: 'jpeg' } : null;
    }
    i += len;
  }
  return null;
}

export function parseImageBuffer(buf) {
  return parsePng(buf) || parseWebp(buf) || parseJpeg(buf);
}

export function imageDimensions(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const stat = fs.fstatSync(fd);
      const headLen = Math.min(stat.size, 65_536);
      const head = Buffer.allocUnsafe(headLen);
      fs.readSync(fd, head, 0, headLen, 0);
      const parsed = parseImageBuffer(head);
      if (parsed) return parsed;
      // Fallback for JPEGs with >64 KB EXIF/ICC headers before SOF
      if (headLen >= 2 && head[0] === 0xff && head[1] === 0xd8 && stat.size > headLen && stat.size <= 25_000_000) {
        const full = Buffer.allocUnsafe(stat.size);
        head.copy(full, 0);
        fs.readSync(fd, full, headLen, stat.size - headLen, headLen);
        return parseJpeg(full);
      }
      return null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

export function imageOk(filePath, minBytes = MIN_IMAGE_BYTES) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size < minBytes) return null;
    const dims = imageDimensions(filePath);
    return dims ? { w: dims.w, h: dims.h, bytes: st.size, format: dims.format } : null;
  } catch {
    return null;
  }
}

function pathExistsOrSymlink(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Atomically claim output PNG paths + `<stem>.prompt.txt` using O_CREAT|O_EXCL so concurrent runs
 * never overwrite existing images or prompt specs.
 */
export function claimImagePaths(baseDir, name, n, spec) {
  fs.mkdirSync(baseDir, { recursive: true });
  for (let k = 1; k <= 10_000; k++) {
    const cand = k === 1 ? name : `${name}-${k}`;
    const outs = Array.from({ length: n }, (_, i) =>
      path.join(baseDir, n === 1 ? `${cand}.png` : `${cand}-v${i + 1}.png`),
    );
    const promptFile = path.join(baseDir, `${cand}.prompt.txt`);
    if (outs.some(pathExistsOrSymlink)) continue;
    try {
      fs.writeFileSync(promptFile, `${spec}\n`, { encoding: 'utf8', flag: 'wx' });
      return { outs, promptFile };
    } catch (err) {
      if (err && err.code === 'EEXIST') continue;
      throw err;
    }
  }
  throw new Error(`unable to claim unique output path for ${name} after 10000 attempts`);
}

function parseAspectRatio(aspect) {
  if (!aspect) return null;
  const m = String(aspect).trim().match(/^([1-9]\d*):([1-9]\d*)$/);
  if (!m) return null;
  return Number(m[1]) / Number(m[2]);
}

export function aspectDrift(w, h, aspect, threshold = 0.08) {
  const want = parseAspectRatio(aspect);
  if (!want || !h) return false;
  return Math.abs(w / h - want) / want > threshold;
}

export function isInsideDir(target, dir) {
  const rel = path.relative(path.resolve(dir), path.resolve(target));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function mimeForPath(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  return 'image/png';
}
