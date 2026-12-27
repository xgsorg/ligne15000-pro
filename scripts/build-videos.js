'use strict';
/**
 * Compress the 104 course videos (12 CA FR/EN + 4 USA EN + 24 course
 * marketing/immobilier/investir FR/EN + 64 long-course
 * vente-en-ligne/tiktok/comptabilite/paie 8 modules FR/EN) to 854x480 and encrypt them into
 * videos.enc (chunked AES-256-GCM), safe to commit to the public repo —
 * unreadable without PRO_SECRET (Railway env var only).
 *
 * Why chunked: each 256 KiB plaintext chunk is encrypted separately
 * (16-byte GCM tag appended), so the server can decrypt ONLY the chunks
 * covering an HTTP Range request and stream/seek without ever holding a
 * whole video (or a plaintext copy) on disk.
 *
 * Format: "PROV1" | uint32BE header length | header JSON | chunk data.
 * Header: { version, chunkSize, tagBytes, files: { name: { size, offset,
 * chunks, iv (base64, 12 bytes), sha256 } } }. Chunk i of a file lives at
 * offset + i * (chunkSize + tagBytes); its nonce is the file IV with the
 * last 4 bytes XORed with i; AAD is "<name>:<i>". Key = HKDF(PRO_SECRET,
 * salt "ligne15000-pro", info "videos") — same derivation as server.js.
 *
 * Encoding (readable slide text, low bitrate): 854x480 lanczos, 12 fps,
 * libx264 CRF 28 capped at 80 kbit/s, AAC mono 36 kbit/s, subtitle track
 * kept (mov_text), faststart. Projected total for the 12 lessons is
 * ~68 MB (target < 80 MB).
 *
 * Usage: node scripts/build-videos.js [--skip-encode] [--jobs N]
 *        [--src DIR] [--compressed DIR]
 * Defaults: src ../digital-pro-content/videos,
 *           compressed ../digital-pro-content/videos-480 (outside repo).
 * Secret: env PRO_SECRET or local .pro-secret.local (NEVER commit it).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const args = process.argv.slice(2);
function argValue(flag, fallback) {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}
const skipEncode = args.includes('--skip-encode');
const jobs = Math.max(1, Math.min(6, Number(argValue('--jobs', '3')) || 3));
const srcDir = path.resolve(argValue('--src', path.join(root, '..', 'digital-pro-content', 'videos')));
const compressedDir = path.resolve(argValue('--compressed', path.join(root, '..', 'digital-pro-content', 'videos-480')));
const outPath = path.join(root, 'videos.enc');

let secret = String(process.env.PRO_SECRET || '').trim();
if (!secret) {
  try { secret = fs.readFileSync(path.join(root, '.pro-secret.local'), 'utf8').trim(); } catch {}
}
if (secret.length < 32) {
  console.error('PRO_SECRET manquant (32+ caractères) : env PRO_SECRET ou fichier .pro-secret.local');
  process.exit(1);
}

const NAMES = [];
for (let n = 1; n <= 6; n++) for (const lang of ['fr', 'en']) NAMES.push('module-' + n + '-' + lang + '.mp4');
for (let n = 1; n <= 4; n++) NAMES.push('usa-module-' + n + '-en.mp4');
for (const course of ['marketing', 'immobilier', 'investir']) {
  for (let n = 1; n <= 4; n++) for (const lang of ['fr', 'en']) {
    NAMES.push(course + '-module-' + n + '-' + lang + '.mp4');
  }
}
for (const course of ['vente-en-ligne', 'tiktok', 'comptabilite', 'paie']) {
  for (let n = 1; n <= 8; n++) for (const lang of ['fr', 'en']) {
    NAMES.push(course + '-module-' + n + '-' + lang + '.mp4');
  }
}

function probe(file) {
  const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,codec_name', '-show_entries', 'format=duration,size',
    '-of', 'json', file], { encoding: 'utf8' });
  const j = JSON.parse(out);
  return {
    width: j.streams[0] && j.streams[0].width,
    height: j.streams[0] && j.streams[0].height,
    codec: j.streams[0] && j.streams[0].codec_name,
    duration: Number(j.format.duration),
    size: Number(j.format.size),
  };
}

function encodeOne(name) {
  return new Promise((resolve, reject) => {
    const src = path.join(srcDir, name);
    const dst = path.join(compressedDir, name);
    const tmp = dst + '.tmp.mp4';
    const ff = spawn('ffmpeg', [
      '-v', 'error', '-y', '-i', src,
      '-map', '0:v:0', '-map', '0:a:0?', '-map', '0:s?',
      '-vf', 'scale=854:480:flags=lanczos', '-r', '12',
      '-c:v', 'libx264', '-preset', 'medium', '-crf', '28',
      '-maxrate', '80k', '-bufsize', '160k',
      '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-g', '48',
      '-c:a', 'aac', '-ac', '1', '-ar', '32000', '-b:a', '36k',
      '-c:s', 'mov_text',
      '-movflags', '+faststart', tmp,
    ], { stdio: ['ignore', 'inherit', 'inherit'] });
    ff.on('error', reject);
    ff.on('close', (code) => {
      if (code !== 0) return reject(new Error('ffmpeg a échoué pour ' + name + ' (code ' + code + ')'));
      fs.renameSync(tmp, dst);
      resolve(dst);
    });
  });
}

async function encodeAll() {
  fs.mkdirSync(compressedDir, { recursive: true });
  for (const name of NAMES) {
    if (!fs.existsSync(path.join(srcDir, name))) {
      console.error('Source manquante : ' + path.join(srcDir, name));
      process.exit(1);
    }
  }
  const queue = [...NAMES];
  const workers = Array.from({ length: Math.min(jobs, queue.length) }, async () => {
    while (queue.length) {
      const name = queue.shift();
      const t0 = Date.now();
      await encodeOne(name);
      const p = probe(path.join(compressedDir, name));
      console.log('encodé ' + name + ' : ' + (p.size / 1e6).toFixed(2) + ' Mo, ' +
        p.width + 'x' + p.height + ', ' + p.duration.toFixed(1) + ' s (' +
        ((Date.now() - t0) / 1000).toFixed(0) + ' s)');
    }
  });
  await Promise.all(workers);
}

const CHUNK = 256 * 1024, TAG = 16;
function encryptAll() {
  const key = Buffer.from(crypto.hkdfSync('sha256', secret, 'ligne15000-pro', 'videos', 32));
  // First pass: sizes/hashes so header offsets are known before writing.
  const meta = {};
  let plainTotal = 0;
  for (const name of NAMES) {
    const file = path.join(compressedDir, name);
    if (!fs.existsSync(file)) {
      console.error('Vidéo compressée manquante : ' + file + ' (relancer sans --skip-encode)');
      process.exit(1);
    }
    const p = probe(file);
    if (p.width !== 854 || p.height !== 480 || p.codec !== 'h264') {
      console.error('Format inattendu pour ' + name + ' : ' + JSON.stringify(p));
      process.exit(1);
    }
    const src = probe(path.join(srcDir, name));
    if (Math.abs(p.duration - src.duration) > 2) {
      console.error('Durée divergente pour ' + name + ' : ' + p.duration + ' vs source ' + src.duration);
      process.exit(1);
    }
    const sha = crypto.createHash('sha256');
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(1024 * 1024);
    let read;
    while ((read = fs.readSync(fd, buf, 0, buf.length, null)) > 0) sha.update(buf.subarray(0, read));
    fs.closeSync(fd);
    meta[name] = {
      size: p.size, duration: Math.round(p.duration * 10) / 10,
      chunks: Math.ceil(p.size / CHUNK),
      iv: crypto.randomBytes(12), sha256: sha.digest('hex'),
    };
    plainTotal += p.size;
  }
  // Header length depends on offsets, offsets depend on header length:
  // iterate to a fixed point (digit counts stabilise immediately).
  let headerLen = 0, header = null;
  for (let iter = 0; iter < 5; iter++) {
    let offset = 5 + 4 + headerLen;
    const files = {};
    for (const name of NAMES) {
      const m = meta[name];
      files[name] = {
        size: m.size, duration: m.duration, offset, chunks: m.chunks,
        iv: m.iv.toString('base64'), sha256: m.sha256,
      };
      offset += m.size + m.chunks * TAG;
    }
    header = Buffer.from(JSON.stringify(
      { version: 1, chunkSize: CHUNK, tagBytes: TAG, files }), 'utf8');
    if (header.length === headerLen) break;
    headerLen = header.length;
  }

  const tmpOut = outPath + '.tmp';
  const out = fs.openSync(tmpOut, 'w');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(header.length, 0);
  fs.writeSync(out, Buffer.from('PROV1'));
  fs.writeSync(out, lenBuf);
  fs.writeSync(out, header);
  for (const name of NAMES) {
    const m = meta[name];
    const fd = fs.openSync(path.join(compressedDir, name), 'r');
    const buf = Buffer.alloc(CHUNK);
    for (let i = 0; i < m.chunks; i++) {
      const want = Math.min(CHUNK, m.size - i * CHUNK);
      const got = fs.readSync(fd, buf, 0, want, i * CHUNK);
      if (got !== want) throw new Error('Lecture courte : ' + name + ' chunk ' + i);
      const nonce = Buffer.from(m.iv);
      nonce.writeUInt32BE((nonce.readUInt32BE(8) ^ i) >>> 0, 8);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
      cipher.setAAD(Buffer.from(name + ':' + i));
      const data = Buffer.concat([cipher.update(buf.subarray(0, want)), cipher.final()]);
      fs.writeSync(out, data);
      fs.writeSync(out, cipher.getAuthTag());
    }
    fs.closeSync(fd);
    console.log('chiffré ' + name + ' : ' + m.chunks + ' chunks');
  }
  fs.closeSync(out);
  fs.renameSync(tmpOut, outPath);
  // Remote modes (VIDEOS_ARCHIVE_URL / VIDEOS_ARCHIVE_URLS) read the header
  // from this small file instead of the archive itself.
  fs.writeFileSync(path.join(root, 'videos-header.json'), header);
  const encSize = fs.statSync(outPath).size;
  console.log('videos.enc écrit : ' + (encSize / 1e6).toFixed(2) + ' Mo chiffrés ' +
    '(' + NAMES.length + ' vidéos 854x480, clair ' + (plainTotal / 1e6).toFixed(2) + ' Mo, AES-256-GCM par chunk)');
  console.log('Parties déployées : split automatique en parties < 20 Mo (cible ~16 Mo).');
}

function splitParts(parts) {
  // Deployed form: videos.enc.part1..N (server reads them concatenated).
  const size = fs.statSync(outPath).size;
  const partSize = Math.ceil(size / parts);
  const fd = fs.openSync(outPath, 'r');
  for (let i = 1; i <= parts; i++) {
    const start = (i - 1) * partSize;
    const len = Math.min(partSize, size - start);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    fs.writeFileSync(outPath + '.part' + i, buf);
    console.log('videos.enc.part' + i + ' : ' + (len / 1e6).toFixed(2) + ' Mo');
  }
  fs.closeSync(fd);
  // Remove stale parts from a previous, larger split.
  for (let i = parts + 1; i <= 128; i++) {
    try { fs.unlinkSync(outPath + '.part' + i); } catch {}
  }
  fs.unlinkSync(outPath);
  console.log('videos.enc supprimé après split en ' + parts + ' parties (forme déployée).');
}
(async () => {
  if (!skipEncode) await encodeAll();
  encryptAll();
  // Default: auto-split into parts < 20 MB (target ~16 MB each).
  let parts = Number(argValue('--parts', '0')) || 0;
  if (!parts) parts = Math.max(1, Math.ceil(fs.statSync(outPath).size / (16 * 1000 * 1000)));
  parts = Math.max(1, Math.min(128, parts));
  if (parts > 1) splitParts(parts);
})().catch((err) => { console.error(err.message); process.exit(1); });
