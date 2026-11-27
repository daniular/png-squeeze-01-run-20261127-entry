// PNG Squeeze — a lossless PNG re-encoder for make.fun png-squeeze-01-run-20261127.
//
// One program, Node 22, standard library only. It reads every screenshot in
// /input/<id>/image.png (1280x720 RGBA, 8-bit) and writes the same pixels back
// as the smallest PNG it can find, losslessly, to /output/<id>/image.png.
//
// How it squeezes:
//  - it drops channels the picture does not need (palette when the picture
//    holds at most 256 colours, grey when every pixel is grey, grey+alpha or
//    RGB when the alpha channel is constant or keyable, RGBA only as a last
//    resort), and
//  - for each form it tries every fixed filter, a minimum-sum adaptive
//    choice, a fewest-pairs adaptive choice, and a brute-force per-row
//    choice that weighs each filter by actually deflating the row, then
//  - it re-deflates the winning filtered bytes under several zlib settings
//    and keeps the smallest stream. Everything is deterministic: no clock,
//    no randomness, so two runs write the same bytes.
//
// The entry point is main.ts at the repository root, run as `node main.ts`
// (or `node /bot/main.ts` by the grader) with MAKEFUN_INPUT_DIR and
// MAKEFUN_OUTPUT_DIR, defaulting to /input and /output.
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

/* ------------------------------------------------------------------ */
/* CRC-32 (the PNG polynomial), built once at load.                    */
/* ------------------------------------------------------------------ */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function u32be(bytes, at) {
  return ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
}

/* ------------------------------------------------------------------ */
/* PNG decoding: 8-bit, non-interlaced, colour types 0, 2, 3, 4, 6.    */
/* Returns { width, height, rgba } with rgba a Uint8Array of 4 bytes   */
/* per pixel, row-major. Throws on anything it cannot read.            */
/* ------------------------------------------------------------------ */
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paethPredict(left, above, aboveLeft) {
  const p = left + above - aboveLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - above);
  const pc = Math.abs(p - aboveLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return above;
  return aboveLeft;
}

function decodePng(bytes) {
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) throw new Error('not a PNG (bad signature)');
  }
  let at = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colourType = 0;
  let palette = null;
  let transparent = null;
  const idatParts = [];
  while (at + 8 <= bytes.length) {
    const length = u32be(bytes, at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      width = u32be(data, 0);
      height = u32be(data, 4);
      bitDepth = data[8];
      colourType = data[9];
      if (data[10] !== 0 || data[11] !== 0) throw new Error('unknown PNG compression/filter method');
      if (data[12] !== 0) throw new Error('interlaced PNG not supported');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      transparent = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + length;
  }
  if (width === 0 || height === 0) throw new Error('PNG without IHDR');
  if (bitDepth !== 8) throw new Error('PNG bit depth is not 8');
  if (!(colourType in CHANNELS)) throw new Error('unsupported PNG colour type ' + colourType);
  const channels = CHANNELS[colourType];
  const rawLength = height * (width * channels + 1);
  const idat = Buffer.concat(idatParts.map((p) => Buffer.from(p)));
  const raw = inflateSync(idat);
  if (raw.length < rawLength) throw new Error('PNG IDAT inflates short');
  const rgba = new Uint8Array(width * height * 4);
  const stride = width * channels;
  const prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    const row = raw.subarray(rowStart + 1, rowStart + 1 + stride);
    const recon = new Uint8Array(stride);
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? recon[x - channels] : 0;
      const above = prev[x];
      const aboveLeft = x >= channels ? prev[x - channels] : 0;
      const v = row[x];
      let value;
      if (filter === 0) value = v;
      else if (filter === 1) value = (v + left) & 0xff;
      else if (filter === 2) value = (v + above) & 0xff;
      else if (filter === 3) value = (v + ((left + above) >> 1)) & 0xff;
      else if (filter === 4) value = (v + paethPredict(left, above, aboveLeft)) & 0xff;
      else throw new Error('unknown PNG filter ' + filter);
      recon[x] = value;
    }
    prev.set(recon);
    const outBase = y * width * 4;
    for (let px = 0, s = 0; px < width; px++, s += channels) {
      const o = outBase + px * 4;
      if (colourType === 6) {
        rgba[o] = recon[s];
        rgba[o + 1] = recon[s + 1];
        rgba[o + 2] = recon[s + 2];
        rgba[o + 3] = recon[s + 3];
      } else if (colourType === 2) {
        rgba[o] = recon[s];
        rgba[o + 1] = recon[s + 1];
        rgba[o + 2] = recon[s + 2];
        rgba[o + 3] = 255;
      } else if (colourType === 0) {
        rgba[o] = recon[s];
        rgba[o + 1] = recon[s];
        rgba[o + 2] = recon[s];
        rgba[o + 3] = 255;
      } else if (colourType === 4) {
        rgba[o] = recon[s];
        rgba[o + 1] = recon[s];
        rgba[o + 2] = recon[s];
        rgba[o + 3] = recon[s + 1];
      } else {
        const index = recon[s];
        rgba[o] = palette[index * 3];
        rgba[o + 1] = palette[index * 3 + 1];
        rgba[o + 2] = palette[index * 3 + 2];
        rgba[o + 3] = transparent && index < transparent.length ? transparent[index] : 255;
      }
    }
  }
  return { width, height, rgba };
}

/* ------------------------------------------------------------------ */
/* PNG filtering: the five filters, applied to one row.                */
/* ------------------------------------------------------------------ */
function filterRow(type, current, previous, bpp, out) {
  const n = current.length;
  for (let x = 0; x < n; x++) {
    const left = x >= bpp ? current[x - bpp] : 0;
    const above = previous ? previous[x] : 0;
    const aboveLeft = x >= bpp && previous ? previous[x - bpp] : 0;
    const v = current[x];
    if (type === 0) out[x] = v;
    else if (type === 1) out[x] = (v - left) & 0xff;
    else if (type === 2) out[x] = (v - above) & 0xff;
    else if (type === 3) out[x] = (v - ((left + above) >> 1)) & 0xff;
    else out[x] = (v - paethPredict(left, above, aboveLeft)) & 0xff;
  }
}

/** Sum of the absolute values of filtered bytes read as signed bytes. */
function signedSum(bytes) {
  let total = 0;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    total += b >= 128 ? 256 - b : b;
  }
  return total;
}

/* ------------------------------------------------------------------ */
/* What the picture holds: opaque? grey? at most 256 colours?         */
/* ------------------------------------------------------------------ */
function analyseImage(rgba) {
  const pixels = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, pixels);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let tooMany = false;
  for (let i = 0, d = 0; i < pixels; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!tooMany) {
      const w = words[i];
      const seen = counts.get(w);
      if (seen === undefined) {
        if (counts.size === 256) tooMany = true;
        else counts.set(w, 1);
      } else {
        counts.set(w, seen + 1);
      }
    }
  }
  let colours = null;
  if (!tooMany) {
    colours = [...counts.entries()].map(([word, count]) => {
      const parts = new Uint8Array(new Uint32Array([word]).buffer);
      return { word, count, r: parts[0], g: parts[1], b: parts[2], a: parts[3] };
    });
  }
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value the picture may key by tRNS instead of
 * an alpha channel: every non-opaque pixel is exactly that value at alpha
 * 0, and no opaque pixel shares the value. Null when there is none.
 */
function transparentKeyOf(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const value = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = value;
    else if (key !== value) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const value = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (value === key) return null;
  }
  return key;
}

/** The picture's samples in colour type 0, 2, 4 or 6 (never 3). */
function samplesOf(rgba, colourType) {
  const pixels = rgba.length >>> 2;
  if (colourType === 6) return rgba;
  const perPixel = colourType === 0 ? 1 : colourType === 4 ? 2 : 3;
  const out = new Uint8Array(pixels * perPixel);
  for (let i = 0, d = 0, s = 0; i < pixels; i++, d += 4, s += perPixel) {
    if (colourType === 0) {
      out[s] = rgba[d];
    } else if (colourType === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

/**
 * A palette form: PLTE bytes, tRNS bytes (or null), and the index of every
 * pixel. Transparent entries come first so tRNS stays short; the rest are
 * ordered by count ('count') or by luminance ('luminance').
 */
function paletteForm(rgba, colours, order) {
  const luminance = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return luminance(x) - luminance(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const indexOf = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let lastTransparent = -1;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) lastTransparent = i;
  });
  const trns =
    lastTransparent < 0 ? null : Uint8Array.from(entries.slice(0, lastTransparent + 1), (c) => c.a);
  const pixels = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, pixels);
  const indices = new Uint8Array(pixels);
  for (let i = 0; i < pixels; i++) indices[i] = indexOf.get(words[i]);
  return { plte, trns, indices };
}

/* ------------------------------------------------------------------ */
/* Filtering a whole image by one choice: a fixed filter (0-4) for    */
/* every row, or an adaptive choice per row — 'minsum' (smallest sum   */
/* of absolute signed bytes), 'pairs' (fewest distinct byte pairs),   */
/* or 'brute' (each filter actually deflated after the 32 KiB written */
/* before the row, smallest kept).                                    */
/* ------------------------------------------------------------------ */
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function filteredData(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trials.push(row);
  }
  const seenPairs = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const current = samples.subarray(y * stride, (y + 1) * stride);
    const previous = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, current, previous, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const context = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, current, previous, bpp, trials[t].subarray(1));
      let cost;
      if (choice === 'minsum') {
        cost = signedSum(trials[t].subarray(1));
      } else if (choice === 'pairs') {
        stamp++;
        let distinct = 0;
        const row = trials[t].subarray(1);
        for (let i = 1; i < row.length; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seenPairs[pair] !== stamp) {
            seenPairs[pair] = stamp;
            distinct++;
          }
        }
        cost = distinct;
      } else {
        const options = { level: BRUTE_LEVEL, memLevel: 9 };
        if (context.length > 0) options.dictionary = context;
        cost = deflateSync(trials[t], options).length;
      }
      if (cost < bestCost) {
        bestCost = cost;
        type = t;
      }
    }
    raw.set(trials[type], at);
  }
  return raw;
}

/** The bytes a form's PLTE and tRNS chunks add to its file. */
function chunkOverhead(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

/** zlib settings the screen weighs every filtered choice with. */
const SCREEN_ZLIB = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

/** zlib settings the winner is re-deflated with; the smallest wins. */
const FINAL_ZLIB = [
  { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
];

const BYTES_PER_PIXEL = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/**
 * Screen every form and filter choice for one picture and return the two
 * smallest: { colourType, plte, trns, filtered, bytes } each, where bytes
 * counts the level-6 zlib stream plus the PLTE/tRNS chunk overhead.
 */
function screenImage(rgba, width, height) {
  const info = analyseImage(rgba);
  const ranked = [];
  const consider = (form, choice) => {
    const filtered = filteredData(form.samples, width, height, form.bpp, choice);
    const stream = deflateSync(filtered, SCREEN_ZLIB);
    const bytes = stream.length + chunkOverhead(form);
    ranked.push({ colourType: form.colourType, plte: form.plte, trns: form.trns, filtered, bytes });
  };
  if (info.colours !== null) {
    const byCount = paletteForm(rgba, info.colours, 'count');
    consider({ colourType: 3, bpp: 1, samples: byCount.indices, plte: byCount.plte, trns: byCount.trns }, 0);
    const byLuminance = paletteForm(rgba, info.colours, 'luminance');
    for (const choice of [0, 'minsum', 'brute']) {
      consider(
        { colourType: 3, bpp: 1, samples: byLuminance.indices, plte: byLuminance.plte, trns: byLuminance.trns },
        choice,
      );
    }
    if (!info.grey) {
      ranked.sort((a, b) => a.bytes - b.bytes);
      return ranked.slice(0, 2);
    }
  }
  const key = info.opaque ? null : transparentKeyOf(rgba, info.grey);
  let colourType;
  let trns = null;
  if (info.grey) {
    colourType = info.opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    colourType = info.opaque || key !== null ? 2 : 6;
    if (key !== null) {
      trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
    }
  }
  const samples = samplesOf(rgba, colourType);
  const form = { colourType, bpp: BYTES_PER_PIXEL[colourType], samples, plte: null, trns };
  for (const choice of [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute']) consider(form, choice);
  ranked.sort((a, b) => a.bytes - b.bytes);
  return ranked.slice(0, 2);
}

/* ------------------------------------------------------------------ */
/* PNG writing: only IHDR, PLTE, tRNS, IDAT, IEND, each CRC correct.   */
/* ------------------------------------------------------------------ */
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function ihdrBytes(width, height, colourType) {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = 8;
  data[9] = colourType;
  return data;
}

function encodePng(width, height, winner, idat) {
  const parts = [new Uint8Array(PNG_SIGNATURE), chunk('IHDR', ihdrBytes(width, height, winner.colourType))];
  if (winner.plte !== null) parts.push(chunk('PLTE', winner.plte));
  if (winner.trns !== null) parts.push(chunk('tRNS', winner.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** The smallest PNG of one picture: screen, re-deflate the best two with
 * zlib, then try the optimal parser on the winner and keep the smallest. */
function squeezeOne(rgba, width, height) {
  const bestTwo = screenImage(rgba, width, height);
  let best = null;
  for (const candidate of bestTwo) {
    for (const settings of FINAL_ZLIB) {
      const stream = deflateSync(candidate.filtered, settings);
      const bytes = stream.length + chunkOverhead(candidate);
      if (best === null || bytes < best.bytes) {
        best = { winner: candidate, idat: new Uint8Array(stream.buffer, stream.byteOffset, stream.length), bytes };
      }
    }
  }
  // The optimal parse is tried on the screened winner, except for palette
  // images: their whole file is ~12-17 KB, so the parse's gain there is
  // within noise (the practice palette pair gained 79 bytes on one and lost
  // on the other), and the time is better spent staying inside the 60 s wall.
  if (best.winner.colourType !== 3) {
    try {
      const optimal = deflateOptimal(best.winner.filtered);
      const bytes = optimal.length + chunkOverhead(best.winner);
      if (bytes < best.bytes) best = { winner: best.winner, idat: optimal, bytes };
    } catch {
      // The optimal parser failed or verified wrong: keep zlib's stream.
    }
  }
  return encodePng(width, height, best.winner, best.idat);
}

/* ------------------------------------------------------------------ */
/* Optimal-parsing DEFLATE, written for this entry (zopfli-style).    */
/*                                                                     */
/* Node's zlib (level 9) is a good deflater, but it parses greedily.  */
/* This one searches matches with hash chains, then picks the cheapest */
/* parse by dynamic programming over the whole input, first with      */
/* fixed-Huffman costs and again with costs from the first parse's    */
/* symbol frequencies, and finally writes the symbols with a dynamic  */
/* Huffman block (or a fixed one, whichever is smaller). Everything   */
/* is deterministic and bounded by work, never by the clock. If       */
/* anything about it fails, the caller falls back to zlib.             */
/* ------------------------------------------------------------------ */
const OPT_HASH_BITS = 15;
const OPT_HASH_SIZE = 1 << OPT_HASH_BITS;
const OPT_MAX_CHAIN = 64;
const OPT_MAX_MATCH = 258;
const OPT_WINDOW = 32768;
const OPT_MAX_BITS = 15;

/** DEFLATE length symbols: base length and extra bits per symbol 257-285. */
const LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
];
const LEN_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
/** DEFLATE distance symbols: base distance and extra bits per symbol 0-29. */
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
  3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];

/** The length symbol for a match length, plus its extra bits and value. */
function lengthSymbol(len) {
  let lo = 0;
  let hi = LEN_BASE.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid;
    else hi = mid - 1;
  }
  return { symbol: 257 + lo, extra: LEN_EXTRA[lo], value: len - LEN_BASE[lo] };
}

/** The distance symbol for a match distance, plus its extra bits and value. */
function distSymbol(dist) {
  let lo = 0;
  let hi = DIST_BASE.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= dist) lo = mid;
    else hi = mid - 1;
  }
  return { symbol: lo, extra: DIST_EXTRA[lo], value: dist - DIST_BASE[lo] };
}

function hashThree(data, i) {
  const v = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
  return (Math.imul(v, 2654435761) >>> (32 - OPT_HASH_BITS)) & (OPT_HASH_SIZE - 1);
}

/**
 * Find matches for every position: the longest match and, separately, the
 * longest match at a short distance (at most 512), which the parser weighs
 * as a second candidate because short distances are cheap to code.
 * Returns { bestLen, bestDist, nearLen, nearDist } as typed arrays.
 */
function findMatches(data) {
  const n = data.length;
  const head = new Int32Array(OPT_HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const bestLen = new Uint16Array(n);
  const bestDist = new Int32Array(n);
  const nearLen = new Uint16Array(n);
  const nearDist = new Int32Array(n);
  for (let i = 0; i + 3 <= n; i++) {
    const h = hashThree(data, i);
    const maxLen = Math.min(OPT_MAX_MATCH, n - i);
    let candidate = head[h];
    let steps = 0;
    let bl = 0;
    let bd = 0;
    let nl = 0;
    let nd = 0;
    while (candidate >= 0 && steps < OPT_MAX_CHAIN) {
      const dist = i - candidate;
      if (dist > OPT_WINDOW) break;
      if (bl === 0 || data[candidate + bl] === data[i + bl]) {
        let len = 0;
        while (len < maxLen && data[candidate + len] === data[i + len]) len++;
        if (len > bl) {
          bl = len;
          bd = dist;
        }
        if (dist <= 512 && len > nl) {
          nl = len;
          nd = dist;
        }
      }
      candidate = prev[candidate];
      steps++;
      if (bl >= 64) break;
    }
    bestLen[i] = bl;
    bestDist[i] = bd;
    nearLen[i] = nl;
    nearDist[i] = nd;
    prev[i] = head[h];
    head[h] = i;
  }
  return { bestLen, bestDist, nearLen, nearDist };
}

/**
 * Huffman code lengths for symbol frequencies, capped at maxBits.
 * Builds a Huffman tree, then repairs any overflow past maxBits the way
 * zlib does (moving one leaf down the tree per step), and finally checks
 * the Kraft sum; returns null when the lengths are not usable.
 */
function huffmanLengths(freqs, maxBits) {
  const n = freqs.length;
  const used = [];
  for (let s = 0; s < n; s++) if (freqs[s] > 0) used.push(s);
  if (used.length === 0) return new Uint8Array(n);
  if (used.length === 1) {
    const lengths = new Uint8Array(n);
    lengths[used[0]] = 1;
    return lengths;
  }
  // Huffman tree over leaves 0..n-1 plus internal nodes; parent links.
  const freq = [...freqs];
  const parent = new Int32Array(2 * n).fill(-1);
  const order = used.slice().sort((a, b) => freq[a] - freq[b] || a - b);
  const active = order.slice();
  let next = n;
  const depth = new Int32Array(2 * n);
  while (active.length > 1) {
    const a = active.shift();
    const b = active.shift();
    freq[next] = freq[a] + freq[b];
    parent[a] = next;
    parent[b] = next;
    depth[next] = 0;
    // Insert the new node keeping `active` sorted by frequency.
    let at = 0;
    while (at < active.length && freq[active[at]] < freq[next]) at++;
    active.splice(at, 0, next);
    next++;
  }
  const root = active[0];
  const lengths = new Uint8Array(n);
  for (const s of used) {
    let d = 0;
    let node = s;
    while (parent[node] !== -1) {
      d++;
      node = parent[node];
    }
    lengths[s] = d;
  }
  void root;
  void depth;
  // Repair overflow past maxBits: clamp the too-deep lengths to maxBits,
  // then deepen the cheapest symbols (least frequent first, longest first)
  // until the Kraft sum fits in one complete code. Integer Kraft units of
  // 2^-maxBits keep the check exact.
  let maxLen = 0;
  for (const s of used) if (lengths[s] > maxLen) maxLen = lengths[s];
  if (maxLen > maxBits) {
    for (const s of used) if (lengths[s] > maxBits) lengths[s] = maxBits;
    const kraftUnits = () => {
      let sum = 0;
      for (const s of used) sum += 1 << (maxBits - lengths[s]);
      return sum;
    };
    const limit = 1 << maxBits;
    while (kraftUnits() > limit) {
      let pick = -1;
      let pickKey = Infinity;
      for (const s of used) {
        if (lengths[s] >= maxBits) continue;
        const key = freqs[s] * 2 ** lengths[s];
        if (key < pickKey) {
          pickKey = key;
          pick = s;
        }
      }
      if (pick === -1) return null;
      lengths[pick]++;
    }
    // Complete the code: deepening can leave the Kraft sum under 1, and
    // an incomplete literal/length code is rejected by the decoder, so
    // shorten the longest codes until the sum is exactly the limit.
    while (kraftUnits() < limit) {
      let pick = -1;
      let pickLen = -1;
      for (const s of used) {
        if (lengths[s] > 1 && lengths[s] > pickLen) {
          pickLen = lengths[s];
          pick = s;
        }
      }
      if (pick === -1) return null;
      lengths[pick]--;
    }
  }
  // Verify the Kraft sum: a complete prefix code sums to exactly 1.
  let kraft = 0;
  for (const s of used) kraft += 2 ** -lengths[s];
  if (kraft > 1 + 1e-9) return null;
  return lengths;
}

/** Canonical Huffman codes from lengths: { codes, lengths }. */
function canonicalCodes(lengths) {
  const maxLen = Math.max(0, ...lengths);
  const counts = new Int32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) counts[l]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) {
    code = (code + counts[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l > 0) codes[s] = nextCode[l]++;
  }
  return { codes, lengths };
}

/** Reverse the low `len` bits of `code` (DEFLATE writes codes MSB-first). */
function reverseBits(code, len) {
  let rev = 0;
  for (let i = 0; i < len; i++) {
    rev = (rev << 1) | ((code >> i) & 1);
  }
  return rev;
}

/** Bit costs of every literal/length symbol and distance under fixed Huffman. */
function fixedCosts() {
  const litCost = new Float64Array(288);
  for (let s = 0; s < 288; s++) {
    litCost[s] = s <= 143 ? 8 : s <= 255 ? 9 : s <= 279 ? 7 : 8;
  }
  const distCost = new Float64Array(30).fill(5);
  return { litCost, distCost };
}

/** Bit costs from dynamic Huffman lengths (unused symbols cost the max). */
function dynamicCosts(litLengths, distLengths) {
  const litCost = new Float64Array(288);
  for (let s = 0; s < 288; s++) litCost[s] = litLengths[s] > 0 ? litLengths[s] : OPT_MAX_BITS;
  const distCost = new Float64Array(30);
  for (let s = 0; s < 30; s++) distCost[s] = distLengths[s] > 0 ? distLengths[s] : OPT_MAX_BITS;
  return { litCost, distCost };
}

/**
 * The cheapest parse of `data` under the given symbol costs, by dynamic
 * programming. Returns the symbol sequence: numbers 0-255 are literals,
 * and { len, dist } objects are matches. The parser weighs, at each
 * position, a literal, the longest match and the longest short-distance
 * match, over a small set of lengths (short lengths in full, the longest
 * length itself, and every length-code boundary in between).
 */
function optimalParse(data, matches, litCost, distCost) {
  const n = data.length;
  const lenCostOf = new Float64Array(OPT_MAX_MATCH + 1);
  for (let len = 3; len <= OPT_MAX_MATCH; len++) {
    const { symbol, extra } = lengthSymbol(len);
    lenCostOf[len] = litCost[symbol] + extra;
  }
  const distCostOf = new Float64Array(OPT_WINDOW + 1);
  for (let dist = 1; dist <= OPT_WINDOW; dist++) {
    const { symbol, extra } = distSymbol(dist);
    distCostOf[dist] = distCost[symbol] + extra;
  }
  const BOUNDARIES = [19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227];
  const dp = new Float64Array(n + 1).fill(Infinity);
  const choiceLen = new Int32Array(n + 1);
  const choiceDist = new Int32Array(n + 1);
  dp[0] = 0;
  for (let i = 0; i < n; i++) {
    const base = dp[i];
    if (!Number.isFinite(base)) continue;
    const literalCost = base + litCost[data[i]];
    if (literalCost < dp[i + 1]) {
      dp[i + 1] = literalCost;
      choiceLen[i + 1] = 0;
    }
    const candidates = [];
    if (matches.bestLen[i] >= 3) candidates.push([matches.bestLen[i], matches.bestDist[i]]);
    if (matches.nearLen[i] >= 3 && matches.nearDist[i] !== matches.bestDist[i]) {
      candidates.push([matches.nearLen[i], matches.nearDist[i]]);
    }
    for (const [longest, dist] of candidates) {
      const dCost = distCostOf[dist];
      // Lengths to weigh: every short length in full, the longest length
      // itself, and every length-code boundary in between.
      const top = Math.min(longest, 16);
      for (let len = 3; len <= top; len++) {
        const total = base + lenCostOf[len] + dCost;
        if (total < dp[i + len]) {
          dp[i + len] = total;
          choiceLen[i + len] = len;
          choiceDist[i + len] = dist;
        }
      }
      if (longest > 16) {
        for (const b of BOUNDARIES) {
          if (b <= 16 || b >= longest) continue;
          const total = base + lenCostOf[b] + dCost;
          if (total < dp[i + b]) {
            dp[i + b] = total;
            choiceLen[i + b] = b;
            choiceDist[i + b] = dist;
          }
        }
        const total = base + lenCostOf[longest] + dCost;
        if (total < dp[i + longest]) {
          dp[i + longest] = total;
          choiceLen[i + longest] = longest;
          choiceDist[i + longest] = dist;
        }
      }
    }
  }
  const symbols = [];
  let at = n;
  while (at > 0) {
    const len = choiceLen[at];
    if (len === 0) {
      symbols.push(data[at - 1]);
      at -= 1;
    } else {
      symbols.push({ len, dist: choiceDist[at] });
      at -= len;
    }
  }
  symbols.reverse();
  return symbols;
}

/** Symbol frequencies of a parse, for building Huffman lengths. */
function symbolFrequencies(symbols) {
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  for (const s of symbols) {
    if (typeof s === 'number') {
      litFreq[s]++;
    } else {
      litFreq[lengthSymbol(s.len).symbol]++;
      distFreq[distSymbol(s.dist).symbol]++;
    }
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}

/* ------------------------------------------------------------------ */
/* Writing a DEFLATE stream: bits go LSB-first into bytes; Huffman    */
/* codes go MSB-first within themselves.                               */
/* ------------------------------------------------------------------ */
class BitWriter {
  constructor(capacity) {
    this.bytes = new Uint8Array(capacity);
    this.at = 0;
    this.bitBuffer = 0;
    this.bitCount = 0;
  }
  writeBits(value, count) {
    this.bitBuffer |= value << this.bitCount;
    this.bitCount += count;
    while (this.bitCount >= 8) {
      this.bytes[this.at++] = this.bitBuffer & 0xff;
      this.bitBuffer >>>= 8;
      this.bitCount -= 8;
    }
  }
  writeCode(code, len) {
    this.writeBits(reverseBits(code, len), len);
  }
  finish() {
    if (this.bitCount > 0) {
      this.bytes[this.at++] = this.bitBuffer & 0xff;
      this.bitBuffer = 0;
      this.bitCount = 0;
    }
    return this.bytes.subarray(0, this.at);
  }
}

/** The fixed Huffman lengths of DEFLATE (RFC 1951 section 3.2.6). */
function fixedLitLengths() {
  const lengths = new Uint8Array(288);
  for (let s = 0; s < 288; s++) lengths[s] = s <= 143 ? 8 : s <= 255 ? 9 : s <= 279 ? 7 : 8;
  return lengths;
}

const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/**
 * Run-length encode the code lengths the way a dynamic header does:
 * 16 repeats the previous length 3-6 times, 17 repeats 0 for 3-10, 18
 * repeats 0 for 11-138. Returns the token list [{ symbol, extra, bits }].
 */
function rleLengths(lengths) {
  const tokens = [];
  let i = 0;
  while (i < lengths.length) {
    const value = lengths[i];
    if (value === 0) {
      let run = 0;
      while (i + run < lengths.length && lengths[i + run] === 0) run++;
      while (run >= 11) {
        const take = Math.min(run, 138);
        tokens.push({ symbol: 18, extra: take - 11, bits: 7 });
        run -= take;
        i += take;
      }
      if (run >= 3) {
        tokens.push({ symbol: 17, extra: run - 3, bits: 3 });
        i += run;
        run = 0;
      }
      while (run > 0) {
        tokens.push({ symbol: 0, extra: 0, bits: 0 });
        i++;
        run--;
      }
    } else {
      tokens.push({ symbol: value, extra: 0, bits: 0 });
      i++;
      let run = 0;
      while (i + run < lengths.length && lengths[i + run] === value) run++;
      while (run >= 3) {
        const take = Math.min(run, 6);
        tokens.push({ symbol: 16, extra: take - 3, bits: 2 });
        run -= take;
        i += take;
      }
      while (run > 0) {
        tokens.push({ symbol: value, extra: 0, bits: 0 });
        i++;
        run--;
      }
    }
  }
  return tokens;
}

/** Write one LZ77 symbol (literal or match) with the given code tables. */
function writeSymbol(writer, symbol, litCodes, distCodes) {
  if (typeof symbol === 'number') {
    writer.writeCode(litCodes.codes[symbol], litCodes.lengths[symbol]);
  } else {
    const ls = lengthSymbol(symbol.len);
    writer.writeCode(litCodes.codes[ls.symbol], litCodes.lengths[ls.symbol]);
    if (ls.extra > 0) writer.writeBits(ls.value, ls.extra);
    const ds = distSymbol(symbol.dist);
    writer.writeCode(distCodes.codes[ds.symbol], distCodes.lengths[ds.symbol]);
    if (ds.extra > 0) writer.writeBits(ds.value, ds.extra);
  }
}

/** A dynamic-Huffman block for the parse, written into `writer`. */
function emitDynamicInto(writer, symbols, litLengths, distLengths, isFinal) {
  const litCodes = canonicalCodes(litLengths);
  const distCodes = canonicalCodes(distLengths);
  let hlit = 288;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  const allLengths = [...litLengths.subarray(0, hlit), ...distLengths.subarray(0, hdist)];
  const tokens = rleLengths(allLengths);
  const clFreq = new Int32Array(19);
  for (const t of tokens) clFreq[t.symbol]++;
  const clLengths = huffmanLengths(clFreq, 7);
  if (clLengths === null) return false;
  const clCodes = canonicalCodes(clLengths);
  let hclen = 19;
  while (hclen > 4 && clLengths[CODE_LENGTH_ORDER[hclen - 1]] === 0) hclen--;
  writer.writeBits(isFinal ? 1 : 0, 1);
  writer.writeBits(2, 2);
  writer.writeBits(hlit - 257, 5);
  writer.writeBits(hdist - 1, 5);
  writer.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) writer.writeBits(clLengths[CODE_LENGTH_ORDER[k]], 3);
  for (const t of tokens) {
    writer.writeCode(clCodes.codes[t.symbol], clCodes.lengths[t.symbol]);
    if (t.bits > 0) writer.writeBits(t.extra, t.bits);
  }
  for (const s of symbols) writeSymbol(writer, s, litCodes, distCodes);
  writer.writeCode(litCodes.codes[256], litCodes.lengths[256]);
  return true;
}

/** A fixed-Huffman block for the parse, written into `writer`. */
function emitFixedInto(writer, symbols, isFinal) {
  const litCodes = canonicalCodes(fixedLitLengths());
  const distCodes = canonicalCodes(new Uint8Array(30).fill(5));
  writer.writeBits(isFinal ? 1 : 0, 1);
  writer.writeBits(1, 2);
  for (const s of symbols) writeSymbol(writer, s, litCodes, distCodes);
  writer.writeCode(litCodes.codes[256], litCodes.lengths[256]);
}

function adler32(data) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** Wrap raw DEFLATE bytes in a zlib stream (header 0x78 0x9C, Adler-32). */
function zlibWrap(deflateBytes, original) {
  const out = new Uint8Array(2 + deflateBytes.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(deflateBytes, 2);
  const view = new DataView(out.buffer);
  view.setUint32(2 + deflateBytes.length, adler32(original));
  return out;
}

/**
 * The optimal-parsing deflate of `data`, as a zlib stream. The input is
 * cut into blocks (each with its own Huffman tables, so mixed regions get
 * local codes); every block is parsed twice (fixed costs, then dynamic
 * costs from the first parse) and written dynamic or fixed, whichever is
 * smaller. Throws on any failure; the caller falls back to zlib.
 */
const OPT_BLOCK = 262144;

function deflateOptimal(data) {
  const writer = new BitWriter(data.length * 2 + 4096);
  const blocks = Math.max(1, Math.ceil(data.length / OPT_BLOCK));
  for (let b = 0; b < blocks; b++) {
    const start = b * OPT_BLOCK;
    const end = Math.min(data.length, start + OPT_BLOCK);
    const chunk = data.subarray(start, end);
    const isFinal = b === blocks - 1;
    const matches = findMatches(chunk);
    const fixed = fixedCosts();
    const parse1 = optimalParse(chunk, matches, fixed.litCost, fixed.distCost);
    const freq1 = symbolFrequencies(parse1);
    let litLengths = huffmanLengths(freq1.litFreq, OPT_MAX_BITS);
    let distLengths = huffmanLengths(freq1.distFreq, OPT_MAX_BITS);
    let symbols = parse1;
    if (litLengths !== null && distLengths !== null) {
      const dynamic = dynamicCosts(litLengths, distLengths);
      const parse2 = optimalParse(chunk, matches, dynamic.litCost, dynamic.distCost);
      const freq2 = symbolFrequencies(parse2);
      const litLengths2 = huffmanLengths(freq2.litFreq, OPT_MAX_BITS);
      const distLengths2 = huffmanLengths(freq2.distFreq, OPT_MAX_BITS);
      if (litLengths2 !== null && distLengths2 !== null) {
        symbols = parse2;
        litLengths = litLengths2;
        distLengths = distLengths2;
      }
    }
    // Weigh dynamic against fixed on scratch writers, then write the winner.
    const capacity = chunk.length * 2 + 4096;
    let dynamicBytes = Infinity;
    if (litLengths !== null && distLengths !== null) {
      const scratch = new BitWriter(capacity);
      if (emitDynamicInto(scratch, symbols, litLengths, distLengths, isFinal)) {
        dynamicBytes = scratch.finish().length;
      }
    }
    const scratchFixed = new BitWriter(capacity);
    emitFixedInto(scratchFixed, symbols, isFinal);
    const fixedBytes = scratchFixed.finish().length;
    if (dynamicBytes <= fixedBytes) {
      emitDynamicInto(writer, symbols, litLengths, distLengths, isFinal);
    } else {
      emitFixedInto(writer, symbols, isFinal);
    }
  }
  const deflateBytes = writer.finish();
  const stream = zlibWrap(deflateBytes, data);
  // Verify before trusting it: it must inflate back to the same bytes.
  const check = inflateSync(stream);
  if (check.length !== data.length) throw new Error('optimal deflate round-trip length mismatch');
  for (let i = 0; i < data.length; i++) {
    if (check[i] !== data[i]) throw new Error('optimal deflate round-trip mismatch at ' + i);
  }
  return stream;
}

/* Driver: every instance directory in /input, in sorted order.        */
/* ------------------------------------------------------------------ */
for (const id of readdirSync(INPUT_DIR).sort()) {
  const inputPath = join(INPUT_DIR, id, 'image.png');
  let stat;
  try {
    stat = statSync(inputPath);
  } catch {
    continue;
  }
  if (!stat.isFile()) continue;
  const image = decodePng(new Uint8Array(readFileSync(inputPath)));
  const png = squeezeOne(image.rgba, image.width, image.height);
  const outputDir = join(OUTPUT_DIR, id);
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(join(outputDir, 'image.png'), png);
}

/* ------------------------------------------------------------------ */
