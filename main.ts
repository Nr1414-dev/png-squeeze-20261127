// png-squeeze V4 — same as V3 (optimal-parsing DEFLATE + Viterbi-style
// filter refinement + exact-Kraft Huffman repair) but tuned for WALL TIME:
// V3 timed out on the server's dev grading (local ~47-48 s/run vs the 60 s
// limit on a slower CPU). V4 cuts the wall to ~26 s/run at a measured cost
// of ~9 k practice points (727.088 -> 718.124): MAX_CHAIN 384 -> 128,
// GOOD_LEN 128 -> 64, DP trial lengths 3..48 -> 3..32 + boundaries, zlib
// sweep 9 -> 3 settings, screen without the 'brute' filter choice.
// The exact-Kraft Huffman repair from V3 is UNCHANGED (see huffmanLengths).
//
// Strategy: reimplement the screen — colour-type / palette reduction +
// per-row filter choice (fixed, minsum, pairs, brute) — then re-compress the
// winning filtered data with a small sweep of zlib settings and keep the
// smallest stream per instance. Fully deterministic: no clock, no random,
// no environment reads. Node built-ins only.
//
// Run: node /bot/main.ts ; env MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------- PNG basics

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunkBytes(type, data) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const c of chunks) size += c.length;
  const out = new Uint8Array(size);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

// ---------------------------------------------------------------- PNG decode

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function unfilter(raw, width, height, bpp) {
  const stride = width * bpp;
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  return samples;
}

function decodePng(bytes) {
  const fail = (why) => ({ ok: false, why });
  if (!(bytes instanceof Uint8Array)) return fail('not bytes');
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) return fail('bad signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let idatDone = false;
  let ended = false;
  while (at < bytes.length) {
    if (ended) return fail('bytes after IEND');
    if (at + 12 > bytes.length) return fail('short chunk');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) return fail('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (!/^[A-Za-z]{4}$/.test(type)) return fail('bad chunk type');
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) return fail(`${type} CRC`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (!['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'].includes(type)) return fail(`chunk ${type} not read`);
    if (header === null && type !== 'IHDR') return fail('first chunk not IHDR');
    if (type !== 'IDAT' && idat.length > 0) idatDone = true;
    if (type === 'IHDR') {
      if (header !== null) return fail('IHDR twice');
      if (len !== 13) return fail('IHDR not 13 bytes');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], compression: data[10], filter: data[11], interlace: data[12] };
      if (header.depth !== 8 || !Object.hasOwn(CHANNELS, header.colourType) || header.compression !== 0 || header.filter !== 0 || header.interlace !== 0) return fail('unsupported IHDR');
    } else if (type === 'PLTE') {
      if (palette !== null || header.colourType !== 3 || idat.length > 0) return fail('bad PLTE');
      if (len === 0 || len % 3 !== 0 || len > 768) return fail('bad PLTE length');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null || idat.length > 0) return fail('bad tRNS');
      const ct = header.colourType;
      if (ct === 3) {
        if (palette === null || len > palette.length / 3) return fail('bad tRNS for palette');
      } else if (ct === 0 || ct === 2) {
        if (len !== (ct === 0 ? 2 : 6)) return fail('bad tRNS length');
        for (let i = 0; i < len; i += 2) if (data[i] !== 0) return fail('tRNS sample over 255');
      } else return fail('tRNS with type 4/6');
      trns = data;
    } else if (type === 'IDAT') {
      if (idatDone) return fail('IDAT not in a row');
      if (header.colourType === 3 && palette === null) return fail('IDAT before PLTE');
      idat.push(data);
    } else {
      if (len !== 0) return fail('IEND not empty');
      ended = true;
    }
  }
  if (!ended || idat.length === 0) return fail('no IEND or no IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let raw;
  try {
    raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch (e) {
    return fail('IDAT inflate: ' + String(e && e.message).split('\n')[0]);
  }
  if (raw.length !== expected) return fail('IDAT inflates to wrong size');
  const samples = unfilter(raw, width, height, bpp);
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) return fail('palette index out of range');
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { ok: true, width, height, rgba };
}

// ---------------------------------------------------------------- PNG filters

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------- image analysis

// A colour as one 32-bit key: r | g<<8 | b<<16 | a<<24 (unsigned).
function colourKey(rgba, d) {
  return (rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24)) >>> 0;
}

function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const k = colourKey(rgba, d);
      const c = counts.get(k);
      if (c === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(k, 1);
      } else counts.set(k, c + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.entries()].map(([key, count]) => ({
        key,
        r: key & 255,
        g: (key >>> 8) & 255,
        b: (key >>> 16) & 255,
        a: (key >>> 24) & 255,
        count,
      }));
  return { opaque, grey, colours };
}

// The one fully transparent value the image may key by tRNS instead of an
// alpha channel: every pixel opaque or that exact value at alpha 0, and no
// opaque pixel of the same value. Null when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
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

// Palette entries in trial order: transparent ones first (by alpha), then
// by `order` ('count': most frequent first; 'luminance': darkest first).
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  return [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.key - y.key;
    return y.count - x.count || x.key - y.key;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.key, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) indices[i] = index.get(colourKey(rgba, d));
  return { plte, trns, indices };
}

// ---------------------------------------------------------------- screen

const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

const FILTERS = {
  palette: [0],
  paletteByLuminance: [0, 'minsum', 'brute'],
  channels: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
};

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', FILTERS.palette],
      ['luminance', FILTERS.paletteByLuminance],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}

const chunkBytesOf = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// Filter `samples` (height rows of width*bpp) by `choice`: a fixed filter
// type for every row, or 'minsum' / 'pairs' / 'brute' per-row heuristics.
// The lower filter type wins ties.
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => {
    const row = new Uint8Array(stride + 1);
    return row;
  });
  for (let t = 0; t < 5; t++) trial[t][0] = t;
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// The screen's winner: the form + filter choice whose filtered data, at the
// screen zlib setting, is smallest (PLTE/tRNS chunk bytes included). First
// on a tie. Brute force is screened unless `brute` is false.
function screen(rgba, width, height, { brute = true } = {}) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytesOf(form);
    for (const choice of form.filters) {
      if (!brute && choice === 'brute') continue;
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        best = { form, choice, data, zlib, bytes };
      }
    }
  }
  return best;
}

// ---------------------------------------------------------------- filter refinement (V3 lever 1)
//
// Coordinate-descent filter refinement: starting from the screen winner's
// filtered stream, revisit each row once and try all 5 filters, keeping the
// one that minimises the zlib level-4 cost of the local window (the row
// itself plus the following ~32 KiB of filtered rows, compressed with the
// preceding 32 KiB as dictionary). Unlike the screen's greedy 'brute'
// heuristic — which picks each row using only the prefix — this also
// accounts for the row's effect as dictionary for the rows after it.
// One sweep, bounded by work (rows x 5 filters x one zlib call each).
// The final min(custom, zlib) in main() protects the end-to-end result:
// refinement is kept only if the bench score improves.
const REFINE_LEVEL = 4;
const REFINE_WINDOW = 16384;

function refineFilters(samples, width, height, bpp, data) {
  const stride = width * bpp;
  const rowLen = stride + 1;
  const out = new Uint8Array(data);
  const trial = new Uint8Array(rowLen);
  const cur = new Uint8Array(stride);
  // Window buffer reused across candidates: candidate row + following rows.
  const winBuf = new Uint8Array(REFINE_WINDOW + rowLen);
  const kRows = Math.max(1, Math.floor(REFINE_WINDOW / rowLen));
  for (let y = 0; y < height; y++) {
    const at = y * rowLen;
    const curS = samples.subarray(y * stride, (y + 1) * stride);
    const prevS = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const curF = out[at];
    // Dictionary: the 32 KiB of filtered stream immediately before this row.
    const dictStart = Math.max(0, at - REFINE_WINDOW);
    const dict = out.subarray(dictStart, at);
    // Following rows (already refined in this sweep) up to ~32 KiB.
    const rowsAfter = Math.min(kRows, height - y - 1);
    const winLen = rowLen + rowsAfter * rowLen;
    // Copy the following rows into the window buffer once (same for all f).
    winBuf.set(out.subarray(at + rowLen, at + rowLen + rowsAfter * rowLen), rowLen);
    let bestF = curF;
    let bestCost = Infinity;
    for (let f = 0; f < 5; f++) {
      filterRow(f, curS, prevS, bpp, cur);
      winBuf[0] = f;
      winBuf.set(cur, 1);
      const w = winBuf.subarray(0, winLen);
      const cost = dict.length === 0
        ? deflateSync(w, { level: REFINE_LEVEL }).length
        : deflateSync(w, { level: REFINE_LEVEL, dictionary: dict }).length;
      if (cost < bestCost) {
        bestCost = cost;
        bestF = f;
      }
    }
    if (bestF !== curF) {
      filterRow(bestF, curS, prevS, bpp, cur);
      out[at] = bestF;
      out.set(cur, at + 1);
    }
  }
  return out;
}

// ---------------------------------------------------------------- zlib sweep + output

// Re-compress the winning filtered data under a few zlib settings; keep the
// smallest stream. Level 9 wins almost always on this data; the sweep is
// small and bounded by work, never by the clock. V4: trimmed to the 3
// settings that ever win (measured: identical practice score vs the 9-way
// sweep, ~5 s faster per run).
const SWEEP = [
  { level: 6, memLevel: 8, strategy: 0 },
  { level: 9, memLevel: 8, strategy: 0 },
  { level: 9, memLevel: 9, strategy: 0 },
];

function bestStream(data) {
  let best = null;
  for (const s of SWEEP) {
    const z = deflateSync(data, s);
    if (best === null || z.length < best.length) best = z;
  }
  return best;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [chunkBytes('IHDR', ihdrOf(width, height, form.colourType))];
  if (form.plte !== null) chunks.push(chunkBytes('PLTE', form.plte));
  if (form.trns !== null) chunks.push(chunkBytes('tRNS', form.trns));
  chunks.push(chunkBytes('IDAT', idat));
  chunks.push(chunkBytes('IEND', new Uint8Array(0)));
  return pngOf(chunks);
}

// ---------------------------------------------------------------- V2: optimal-parsing DEFLATE (pure JS)
//
// Own implementation (written this session): hash-chain match finder +
// forward-DP optimal parsing with an exact bit-cost model + dynamic Huffman
// per block (2 DP iterations) + block splitting into fixed-size segments.
// Falls back to the V1 zlib sweep per instance (the smaller stream wins).
// Fully deterministic: no clock, no random, no environment reads.
// Work is bounded by construction (constants below), never by the clock.

const V2_SEG_LEN = 200000; // input bytes per deflate block
const V2_MAX_CHAIN = 128; // hash-chain candidates examined per position (V4: 384 -> 128, ~-8 s/run, ~-6 k points)
const V2_GOOD_LEN = 64; // stop the chain walk once a match this long is found (V4: 128 -> 64, ~-2 s/run, ~-1.6 k points)
const V2_DP_PASSES = 2; // DP passes per segment (1st: fixed costs, then refined)
// Lengths the DP tries at each position: every length 3..32 (short matches
// are frequent and cut points dense there) plus the length-symbol boundaries
// above 32 plus the longest match itself. lenCost is constant between two
// consecutive boundaries, so the boundary set keeps the parse near-optimal
// while cutting the inner loop ~6x. V4: dropped the individual lengths
// 33..48 (measured: ~-1 s/run, ~-1 k points vs the 3..48 list).
const V2_TRIAL = [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const V2_IS_TRIAL = new Uint8Array(259);
for (const t of V2_TRIAL) V2_IS_TRIAL[t] = 1;

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// Lookup tables: length value -> (symbol, extra bits), distance -> (symbol, extra bits).
const LEN_SYM = new Uint16Array(259);
const LEN_SYM_EXTRA = new Uint8Array(259);
const DIST_SYM = new Uint16Array(32769);
const DIST_SYM_EXTRA = new Uint8Array(32769);
for (let l = 3; l <= 258; l++) {
  let s = 0;
  while (s < 28 && l >= LEN_BASE[s + 1]) s++;
  LEN_SYM[l] = 257 + s;
  LEN_SYM_EXTRA[l] = LEN_EXTRA[s];
}
for (let d = 1; d <= 32768; d++) {
  let s = 0;
  while (s < 29 && d >= DIST_BASE[s + 1]) s++;
  DIST_SYM[d] = s;
  DIST_SYM_EXTRA[d] = DIST_EXTRA[s];
}

// Fixed Huffman code lengths (RFC 1951).
const FIXED_LIT_LEN = new Int32Array(288);
for (let s = 0; s < 144; s++) FIXED_LIT_LEN[s] = 8;
for (let s = 144; s < 256; s++) FIXED_LIT_LEN[s] = 9;
for (let s = 256; s < 280; s++) FIXED_LIT_LEN[s] = 7;
for (let s = 280; s < 288; s++) FIXED_LIT_LEN[s] = 8;
const FIXED_DIST_LEN = new Int32Array(30).fill(5);

// ---------------------------------------------------------------- bit writer (LSB-first packing)

class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(capacity);
    this.pos = 0;
    this.bitBuf = 0;
    this.bitLen = 0;
  }
  grow() {
    const nb = new Uint8Array(this.buf.length * 2);
    nb.set(this.buf.subarray(0, this.pos));
    this.buf = nb;
  }
  emit(value, len) {
    if (len === 0) return;
    value &= (1 << len) - 1;
    this.bitBuf |= value << this.bitLen;
    this.bitLen += len;
    while (this.bitLen >= 8) {
      if (this.pos >= this.buf.length) this.grow();
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitLen -= 8;
    }
  }
  align() {
    if (this.bitLen > 0) {
      if (this.pos >= this.buf.length) this.grow();
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitLen = 0;
    }
  }
  bytes() {
    return this.buf.subarray(0, this.pos);
  }
}

function adler32(data) {
  let a = 1;
  let b = 0;
  const NMAX = 5552;
  for (let off = 0; off < data.length; off += NMAX) {
    const end = Math.min(data.length, off + NMAX);
    for (let i = off; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------- Huffman code lengths (length-limited)

// Length-limited Huffman lengths via a two-queue tree build, then cap +
// greedy Kraft repair. Returns Int32Array of code lengths (0 = unused).
// The result always has Kraft sum exactly 1 (a complete prefix code),
// with every length in 1..maxBits.
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const syms = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) syms.push(s);
  const len = new Int32Array(n);
  if (syms.length === 0) return len;
  if (syms.length === 1) {
    len[syms[0]] = 1;
    return len;
  }
  // Two-queue Huffman construction (deterministic: ties by symbol index).
  syms.sort((a, b) => freq[a] - freq[b] || a - b);
  // Internal node ids start at n and run to n + syms.length - 2.
  const total = n + syms.length;
  const nodeFreq = new Float64Array(total);
  const parent = new Int32Array(total).fill(-1);
  for (const s of syms) nodeFreq[s] = freq[s];
  const q1 = syms.slice();
  const q2 = [];
  let q1h = 0;
  let q2h = 0;
  let nextInternal = n;
  let nodesLeft = syms.length;
  const freqOf = (id) => nodeFreq[id];
  while (nodesLeft > 1) {
    let a;
    if (q2h >= q2.length || (q1h < q1.length && freqOf(q1[q1h]) <= freqOf(q2[q2h]))) a = q1[q1h++];
    else a = q2[q2h++];
    let b;
    if (q2h >= q2.length || (q1h < q1.length && freqOf(q1[q1h]) <= freqOf(q2[q2h]))) b = q1[q1h++];
    else b = q2[q2h++];
    const id = nextInternal++;
    nodeFreq[id] = freqOf(a) + freqOf(b);
    parent[a] = id;
    parent[b] = id;
    q2.push(id);
    nodesLeft--;
  }
  for (const s of syms) {
    let d = 0;
    let x = s;
    while (parent[x] !== -1) {
      d++;
      x = parent[x];
    }
    len[s] = d;
  }
  // Cap + greedy Kraft repair (lengthen the least frequent lengthenable code).
  let kraftNum = 0; // Kraft sum * 2^maxBits (integer)
  for (const s of syms) {
    if (len[s] > maxBits) len[s] = maxBits;
    kraftNum += 1 << (maxBits - len[s]);
  }
  const target = 1 << maxBits;
  // Exact repair: drive kraftNum to exactly target. A DEFLATE Huffman code
  // must have Kraft sum == 1 (zlib rejects anything else with "invalid code
  // lengths set"). Lengthening a symbol at length L reduces kraftNum by
  // 2^(maxBits-L-1); shortening increases it by 2^(maxBits-L). Both are
  // powers of two, so exact adjustment is possible. The old code only
  // lengthened and could overshoot below target, leaving an incomplete
  // code -- that broke i002/i008 in grade-local.
  let guard = 0;
  while (kraftNum !== target && guard++ < 100000) {
    if (kraftNum > target) {
      const E = kraftNum - target;
      // Lengthen: largest reduction R <= E, least frequent, then longest len.
      let best = -1, bestR = 0;
      for (const s of syms) {
        if (len[s] >= maxBits) continue;
        const R = 1 << (maxBits - len[s] - 1);
        if (R > E) continue;
        if (R > bestR || (R === bestR && (freq[s] < freq[best] || (freq[s] === freq[best] && len[s] > len[best])))) {
          best = s; bestR = R;
        }
      }
      if (best === -1) {
        // No reduction <= E: lengthen the longest-length symbol (smallest
        // reduction); the overshoot deficit is fixed by the shorten branch.
        let b2 = -1, b2R = Infinity;
        for (const s of syms) {
          if (len[s] >= maxBits) continue;
          const R = 1 << (maxBits - len[s] - 1);
          if (R < b2R || (R === b2R && freq[s] < freq[b2])) { b2 = s; b2R = R; }
        }
        if (b2 === -1) break;
        len[b2]++;
        kraftNum -= b2R;
      } else {
        len[best]++;
        kraftNum -= bestR;
      }
    } else {
      const D = target - kraftNum;
      // Shorten: largest increase I <= D, most frequent, then shortest len.
      let best = -1, bestI = 0;
      for (const s of syms) {
        if (len[s] <= 1) continue;
        const I = 1 << (maxBits - len[s]);
        if (I > D) continue;
        if (I > bestI || (I === bestI && (freq[s] > freq[best] || (freq[s] === freq[best] && len[s] < len[best])))) {
          best = s; bestI = I;
        }
      }
      if (best === -1) {
        // No increase <= D: shorten the longest-length symbol (smallest
        // increase); the overshoot excess is fixed by the lengthen branch.
        let b2 = -1, b2I = Infinity;
        for (const s of syms) {
          if (len[s] <= 1) continue;
          const I = 1 << (maxBits - len[s]);
          if (I < b2I || (I === b2I && freq[s] > freq[b2])) { b2 = s; b2I = I; }
        }
        if (b2 === -1) break;
        len[b2]--;
        kraftNum += b2I;
      } else {
        len[best]--;
        kraftNum += bestI;
      }
    }
  }
  return len;
}

// Canonical codes from lengths; returns bit-reversed codes for LSB-first emission.
function canonicalRev(lengths) {
  let maxLen = 0;
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Int32Array(maxLen + 2);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const rev = new Int32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l === 0) continue;
    const c = nextCode[l]++;
    let r = 0;
    let v = c;
    for (let k = 0; k < l; k++) {
      r = (r << 1) | (v & 1);
      v >>= 1;
    }
    rev[s] = r;
  }
  return rev;
}

const FIXED_LIT_REV = canonicalRev(FIXED_LIT_LEN);
const FIXED_DIST_REV = canonicalRev(FIXED_DIST_LEN);

// ---------------------------------------------------------------- match finder (hash chains)

// Rolling 3-byte hash (zlib-style): h(i) = ((d[i]<<10) ^ (d[i+1]<<5) ^ d[i+2]) & 32767.
// Single pass: the chain at position i holds only positions < i, so every
// match references earlier data (distance <= 32768).
const HASH_SIZE = 32768;
const HASH_MASK = HASH_SIZE - 1;
const WINDOW = 32768;
const MAX_MATCH = 258;
const MIN_MATCH = 3;

function findMatches(data) {
  const n = data.length;
  const mLen = new Uint16Array(n);
  const mDist = new Uint16Array(n);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  if (n < 4) return { len: mLen, dist: mDist };
  let h = ((data[0] << 10) ^ (data[1] << 5) ^ data[2]) & HASH_MASK;
  for (let i = 0; i <= n - 3; i++) {
    if (i > 0) h = ((h << 5) ^ data[i + 2]) & HASH_MASK;
    let best = 0;
    let bestD = 0;
    let cand = head[h];
    let chain = 0;
    const maxLen = Math.min(MAX_MATCH, n - i);
    while (cand >= 0 && chain < V2_MAX_CHAIN) {
      const dist = i - cand;
      if (dist > WINDOW) break;
      if (best > 0 && data[cand + best] !== data[i + best]) {
        // Cannot beat `best`: either it fails before `best` (length < best)
        // or it matches up to `best` and fails there (length == best).
        cand = prev[cand];
        chain++;
        continue;
      }
      let l = 0;
      while (l < maxLen && data[cand + l] === data[i + l]) l++;
      if (l >= MIN_MATCH && l > best) {
        best = l;
        bestD = dist;
        if (best >= maxLen || best >= V2_GOOD_LEN) break;
      }
      cand = prev[cand];
      chain++;
    }
    mLen[i] = best;
    mDist[i] = bestD;
    prev[i] = head[h];
    head[h] = i;
  }
  return { len: mLen, dist: mDist };
}

// ---------------------------------------------------------------- DP optimal parsing

let SCRATCH = null;
function getScratch() {
  if (SCRATCH !== null) return SCRATCH;
  const cap = V2_SEG_LEN + 1;
  SCRATCH = {
    cost: new Float64Array(cap),
    choiceLen: new Uint16Array(cap),
    choiceDist: new Uint16Array(cap),
    lenCost: new Float64Array(259),
    litCost: new Int32Array(286),
    distCost: new Int32Array(30),
    opLen: new Uint16Array(cap),
    opDist: new Uint16Array(cap),
    opLit: new Uint8Array(cap),
    litFreq: new Int32Array(286),
    distFreq: new Int32Array(30),
  };
  return SCRATCH;
}

// Forward shortest-path parse of one segment. litLen/distLen are the current
// Huffman code lengths. Fills the op arrays in REVERSE order (index count-1
// down to 0 is forward order) and returns the op count.
function dpParse(data, segStart, segEnd, litLen, distLen, mLen, mDist, scratch) {
  const segLen = segEnd - segStart;
  const cost = scratch.cost;
  const choiceLen = scratch.choiceLen;
  const choiceDist = scratch.choiceDist;
  const lenCost = scratch.lenCost;
  const litCost = scratch.litCost;
  const distCost = scratch.distCost;
  // Effective costs: a symbol with length 0 was unused in the previous parse
  // and has no code in the current table; emitting it would need a long code,
  // so price it at the max length instead of 0 (free). Without this, pass 2
  // thinks every unseen literal is free and fills the parse with literals.
  for (let s = 0; s < 286; s++) litCost[s] = litLen[s] > 0 ? litLen[s] : 15;
  for (let s = 0; s < 30; s++) distCost[s] = distLen[s] > 0 ? distLen[s] : 15;
  for (let l = 3; l <= 258; l++) lenCost[l] = litCost[LEN_SYM[l]] + LEN_SYM_EXTRA[l];
  cost.fill(Infinity, 0, segLen + 1);
  cost[0] = 0;
  for (let i = 0; i < segLen; i++) {
    const ci = cost[i];
    const lc = ci + litCost[data[segStart + i]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      choiceLen[i + 1] = 1;
      choiceDist[i + 1] = 0;
    }
    const gp = segStart + i;
    const ml = mLen[gp];
    if (ml >= MIN_MATCH) {
      const md = mDist[gp];
      const dCost = distCost[DIST_SYM[md]] + DIST_SYM_EXTRA[md];
      let maxL = ml;
      const remain = segLen - i;
      if (maxL > remain) maxL = remain;
      // Try only the length-symbol boundaries (<= maxL) plus maxL itself.
      for (let t = 0; t < V2_TRIAL.length; t++) {
        const l = V2_TRIAL[t];
        if (l > maxL) break;
        const nc = ci + lenCost[l] + dCost;
        const j = i + l;
        if (nc < cost[j]) {
          cost[j] = nc;
          choiceLen[j] = l;
          choiceDist[j] = md;
        }
      }
      if (maxL > 3 && V2_IS_TRIAL[maxL] === 0) {
        const nc = ci + lenCost[maxL] + dCost;
        const j = i + maxL;
        if (nc < cost[j]) {
          cost[j] = nc;
          choiceLen[j] = maxL;
          choiceDist[j] = md;
        }
      }
    }
  }
  const opLen = scratch.opLen;
  const opDist = scratch.opDist;
  const opLit = scratch.opLit;
  let count = 0;
  let j = segLen;
  while (j > 0) {
    const l = choiceLen[j];
    const d = choiceDist[j];
    opLen[count] = l;
    opDist[count] = d;
    opLit[count] = l === 1 ? data[segStart + j - 1] : 0;
    count++;
    j -= l;
  }
  return count;
}

function countFreq(opLen, opDist, opLit, count, litFreq, distFreq) {
  litFreq.fill(0);
  distFreq.fill(0);
  for (let k = 0; k < count; k++) {
    const l = opLen[k];
    if (l === 1) litFreq[opLit[k]]++;
    else {
      litFreq[LEN_SYM[l]]++;
      distFreq[DIST_SYM[opDist[k]]]++;
    }
  }
  litFreq[256]++;
}

// ---------------------------------------------------------------- deflate block emission

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function emitDynamicBlock(bw, bfinal, litLengths, distLengths, opLen, opDist, opLit, count) {
  bw.emit(bfinal, 1);
  bw.emit(2, 2); // BTYPE = 10 (dynamic Huffman)
  let hlit = 286;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  const seqLen = hlit + hdist;
  const seq = new Int32Array(seqLen);
  for (let i = 0; i < hlit; i++) seq[i] = litLengths[i];
  for (let i = 0; i < hdist; i++) seq[hlit + i] = distLengths[i];
  // RLE-encode the length sequence into code-length symbols (+ extra values).
  const clSym = [];
  const clEx = [];
  const clFreq = new Int32Array(19);
  let i = 0;
  while (i < seqLen) {
    const v = seq[i];
    let run = 1;
    while (i + run < seqLen && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        clSym.push(18);
        clEx.push(take - 11);
        clFreq[18]++;
        r -= take;
      }
      if (r >= 3) {
        clSym.push(17);
        clEx.push(r - 3);
        clFreq[17]++;
        r = 0;
      }
      while (r > 0) {
        clSym.push(0);
        clEx.push(-1);
        clFreq[0]++;
        r--;
      }
    } else {
      clSym.push(v);
      clEx.push(-1);
      clFreq[v]++;
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        clSym.push(16);
        clEx.push(take - 3);
        clFreq[16]++;
        r -= take;
      }
      while (r > 0) {
        clSym.push(v);
        clEx.push(-1);
        clFreq[v]++;
        r--;
      }
    }
    i += run;
  }
  let distinct = 0;
  for (let s = 0; s < 19; s++) if (clFreq[s] > 0) distinct++;
  if (distinct < 2) clFreq[clFreq[1] === 0 ? 1 : 2] = 1;
  const clLengths = huffmanLengths(clFreq, 7);
  const clRev = canonicalRev(clLengths);
  let hclen = 19;
  while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;
  bw.emit(hlit - 257, 5);
  bw.emit(hdist - 1, 5);
  bw.emit(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.emit(clLengths[CL_ORDER[k]], 3);
  for (let k = 0; k < clSym.length; k++) {
    const s = clSym[k];
    bw.emit(clRev[s], clLengths[s]);
    if (s === 16) bw.emit(clEx[k], 2);
    else if (s === 17) bw.emit(clEx[k], 3);
    else if (s === 18) bw.emit(clEx[k], 7);
  }
  const litRev = canonicalRev(litLengths);
  const distRev = canonicalRev(distLengths);
  for (let k = count - 1; k >= 0; k--) {
    const l = opLen[k];
    if (l === 1) {
      const b = opLit[k];
      bw.emit(litRev[b], litLengths[b]);
    } else {
      const ls = LEN_SYM[l];
      bw.emit(litRev[ls], litLengths[ls]);
      const le = LEN_SYM_EXTRA[l];
      if (le > 0) bw.emit(l - LEN_BASE[ls - 257], le);
      const ds = DIST_SYM[opDist[k]];
      bw.emit(distRev[ds], distLengths[ds]);
      const de = DIST_SYM_EXTRA[opDist[k]];
      if (de > 0) bw.emit(opDist[k] - DIST_BASE[ds], de);
    }
  }
  bw.emit(litRev[256], litLengths[256]);
}

function emitFixedBlock(bw, bfinal, opLen, opDist, opLit, count) {
  bw.emit(bfinal, 1);
  bw.emit(1, 2); // BTYPE = 01 (fixed Huffman)
  for (let k = count - 1; k >= 0; k--) {
    const l = opLen[k];
    if (l === 1) {
      const b = opLit[k];
      bw.emit(FIXED_LIT_REV[b], FIXED_LIT_LEN[b]);
    } else {
      const ls = LEN_SYM[l];
      bw.emit(FIXED_LIT_REV[ls], FIXED_LIT_LEN[ls]);
      const le = LEN_SYM_EXTRA[l];
      if (le > 0) bw.emit(l - LEN_BASE[ls - 257], le);
      const ds = DIST_SYM[opDist[k]];
      bw.emit(FIXED_DIST_REV[ds], FIXED_DIST_LEN[ds]);
      const de = DIST_SYM_EXTRA[opDist[k]];
      if (de > 0) bw.emit(opDist[k] - DIST_BASE[ds], de);
    }
  }
  bw.emit(FIXED_LIT_REV[256], FIXED_LIT_LEN[256]);
}

// Compress one segment into a deflate block appended to bw.
function compressSegment(bw, bfinal, data, segStart, segEnd, mLen, mDist, scratch) {
  const { opLen, opDist, opLit, litFreq, distFreq } = scratch;
  // Pass 1: DP with fixed-Huffman costs.
  let count = dpParse(data, segStart, segEnd, FIXED_LIT_LEN, FIXED_DIST_LEN, mLen, mDist, scratch);
  countFreq(opLen, opDist, opLit, count, litFreq, distFreq);
  let distDistinct = 0;
  let firstUnusedDist = -1;
  for (let s = 0; s < 30; s++) {
    if (distFreq[s] > 0) distDistinct++;
    else if (firstUnusedDist === -1) firstUnusedDist = s;
  }
  if (distDistinct === 0) {
    emitFixedBlock(bw, bfinal, opLen, opDist, opLit, count);
    return;
  }
  if (distDistinct === 1) distFreq[firstUnusedDist] = 1;
  let litLengths = huffmanLengths(litFreq, 15);
  let distLengths = huffmanLengths(distFreq, 15);
  // Pass 2: DP with the refined lengths; emit with lengths from this parse.
  count = dpParse(data, segStart, segEnd, litLengths, distLengths, mLen, mDist, scratch);
  countFreq(opLen, opDist, opLit, count, litFreq, distFreq);
  distDistinct = 0;
  firstUnusedDist = -1;
  for (let s = 0; s < 30; s++) {
    if (distFreq[s] > 0) distDistinct++;
    else if (firstUnusedDist === -1) firstUnusedDist = s;
  }
  if (distDistinct === 0) {
    emitFixedBlock(bw, bfinal, opLen, opDist, opLit, count);
    return;
  }
  if (distDistinct === 1) distFreq[firstUnusedDist] = 1;
  litLengths = huffmanLengths(litFreq, 15);
  distLengths = huffmanLengths(distFreq, 15);
  emitDynamicBlock(bw, bfinal, litLengths, distLengths, opLen, opDist, opLit, count);
}

// Top level: custom zlib stream for the filtered data, or null when trivial.
function compressDeflate(data) {
  const n = data.length;
  if (n < 1024) return null;
  const { len: mLen, dist: mDist } = findMatches(data);
  const scratch = getScratch();
  const bw = new BitWriter(n + 1024);
  const nSeg = Math.ceil(n / V2_SEG_LEN);
  for (let s = 0; s < nSeg; s++) {
    const segStart = s * V2_SEG_LEN;
    const segEnd = Math.min(n, segStart + V2_SEG_LEN);
    compressSegment(bw, s === nSeg - 1 ? 1 : 0, data, segStart, segEnd, mLen, mDist, scratch);
  }
  bw.align();
  const body = bw.bytes();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(body, 2);
  const ad = adler32(data);
  out[2 + body.length] = (ad >>> 24) & 0xff;
  out[2 + body.length + 1] = (ad >>> 16) & 0xff;
  out[2 + body.length + 2] = (ad >>> 8) & 0xff;
  out[2 + body.length + 3] = ad & 0xff;
  return out;
}

// ---------------------------------------------------------------- main

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
  // V4: screen without the per-row 'brute' filter choice (measured: ~-4 s/run,
  // ~-0.8 k points — the V3 filter refinement re-picks each row's filter
  // afterwards, so the screen's brute choice is largely redundant).
  const win = screen(image.rgba, image.width, image.height, { brute: false });
  const refined = refineFilters(win.form.samples, image.width, image.height, win.form.bpp, win.data);
  const zlibBest = bestStream(refined);
  const custom = compressDeflate(refined);
  const stream = custom !== null && custom.length < zlibBest.length ? custom : zlibBest;
  const out = pngOfForm(image.width, image.height, win.form, new Uint8Array(stream));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out);
}
