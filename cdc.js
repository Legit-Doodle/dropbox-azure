// Content-Defined Chunking (CDC) via a FastCDC-style Gear rolling hash.
//
// Why not fixed 8MB chunks? Insert ONE byte at the front of a fixed-chunked file and every
// subsequent boundary shifts by one, so every chunk's fingerprint changes → "delta sync"
// becomes "full re-upload". CDC instead places boundaries where the ROLLING HASH of the
// last few bytes matches a pattern, so boundaries are anchored to CONTENT, not offset.
// A small edit then changes only the chunk(s) around it; the rest keep their fingerprints
// and are skipped. This is how Dropbox/borg/restic get efficient delta sync.
import { createHash } from 'node:crypto';

// Deterministic 256-entry random table (fixed seed → every device chunks identically,
// which is required for cross-device/version dedup).
const GEAR = (() => {
  const t = new Uint32Array(256);
  let s = 0x01234567;
  for (let i = 0; i < 256; i++) { s = (Math.imul(s, 1103515245) + 12345) >>> 0; t[i] = s; }
  return t;
})();

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

// Adaptive target size: bigger files → bigger average chunks (fewer requests), small files
// → smaller chunks (finer dedup/resume). Returned as the number of mask bits (avg = 2^bits).
export function adaptiveAvgBits(size) {
  if (size <= 1 << 20) return 16;          // ≤1MB  → ~64KB avg
  if (size <= 1 << 26) return 18;          // ≤64MB → ~256KB avg
  if (size <= 1 << 30) return 20;          // ≤1GB  → ~1MB avg
  return 23;                               // >1GB  → ~8MB avg
}

// Split `buf` into content-defined chunks. Returns [{ start, end, size, bytes, fingerprint }].
export function cdcChunks(buf, { avgBits } = {}) {
  const bits = avgBits ?? adaptiveAvgBits(buf.length);
  const mask = (1 << bits) - 1;
  const min = 1 << Math.max(6, bits - 2);   // floor: avg/4 (avoid tiny chunks)
  const max = 1 << (bits + 2);              // ceiling: avg*4 (bound worst case)

  const chunks = [];
  let start = 0;
  let h = 0;
  for (let i = 0; i < buf.length; i++) {
    h = ((h << 1) + GEAR[buf[i]]) >>> 0;    // gear roll, kept to 32-bit unsigned
    const len = i - start + 1;
    if (len < min) continue;                 // enforce minimum chunk size
    if ((h & mask) === 0 || len >= max) {    // content boundary OR forced cut
      const bytes = buf.subarray(start, i + 1);
      chunks.push({ start, end: i + 1, size: bytes.length, bytes, fingerprint: sha256(bytes) });
      start = i + 1;
      h = 0;                                 // reset window at each boundary
    }
  }
  if (start < buf.length) {
    const bytes = buf.subarray(start, buf.length);
    chunks.push({ start, end: buf.length, size: bytes.length, bytes, fingerprint: sha256(bytes) });
  }
  return chunks;
}

// Smart compression policy (the article's key point): only compress when it's likely to
// pay. Already-compressed media (png/jpg/mp4/zip/…) barely shrink, so skip the CPU cost.
const INCOMPRESSIBLE = /^(image\/|video\/|audio\/|application\/(zip|gzip|x-7z-compressed|x-rar|pdf))/i;
export function shouldCompress(mimeType, size) {
  return size >= 1024 && !INCOMPRESSIBLE.test(mimeType || '');
}
