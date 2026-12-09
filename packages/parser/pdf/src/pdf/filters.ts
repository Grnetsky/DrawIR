/**
 * 流过滤器：FlateDecode、LZWDecode（含预测器）、ASCII85、ASCIIHex、RunLength。
 * DCTDecode / JPXDecode / JBIG2Decode / CCITTFaxDecode 是图片编码，原样返回由图片模块处理。
 */
import { Inflate, unzlibSync, inflateSync } from 'fflate';
import { Dict, Name, dictOf } from './primitives';

/** 不在这里解码的图片过滤器 */
export const IMAGE_FILTERS = new Set(['DCTDecode', 'DCT', 'JPXDecode', 'JBIG2Decode', 'CCITTFaxDecode', 'CCF']);

export interface FilterSpec {
  name: string;
  parms?: Dict;
}

export function filterList(dict: Dict): FilterSpec[] {
  const f = dict.get('Filter', 'F');
  const p = dict.get('DecodeParms', 'DP');
  if (!f) return [];
  const names = Array.isArray(f) ? f : [f];
  const parms = Array.isArray(p) ? p : [p];
  return names
    .map((n, i) => {
      const r = n && dict.xref && typeof n === 'object' && !(n instanceof Name) ? dict.xref.fetch(n) : n;
      const pm = parms[i] && dict.xref && !(parms[i] instanceof Dict) ? dictOf(dict.xref.fetch(parms[i])) : parms[i];
      return { name: r instanceof Name ? r.name : '', parms: pm instanceof Dict ? pm : undefined };
    })
    .filter((x) => x.name);
}

/**
 * 依次应用过滤器，遇到图片编码过滤器停止。
 * @returns data 解码结果；image 未处理的图片过滤器（如 DCTDecode）
 */
export function applyFilters(data: Uint8Array, filters: FilterSpec[]): { data: Uint8Array; image?: FilterSpec } {
  for (const f of filters) {
    if (IMAGE_FILTERS.has(f.name)) return { data, image: f };
    switch (f.name) {
      case 'FlateDecode':
      case 'Fl':
        data = predictor(flate(data), f.parms);
        break;
      case 'LZWDecode':
      case 'LZW':
        data = predictor(lzw(data, f.parms ? f.parms.num('EarlyChange', 1) : 1), f.parms);
        break;
      case 'ASCII85Decode':
      case 'A85':
        data = ascii85(data);
        break;
      case 'ASCIIHexDecode':
      case 'AHx':
        data = asciiHex(data);
        break;
      case 'RunLengthDecode':
      case 'RL':
        data = runLength(data);
        break;
      case 'Crypt':
        break; // Identity 加密过滤器
      default:
        throw new Error(`不支持的流过滤器 ${f.name}`);
    }
  }
  return { data };
}

/** zlib/deflate 解压，数据损坏时尽量返回已解出的部分 */
export function flate(data: Uint8Array): Uint8Array {
  if (!data.length) return data;
  try {
    return unzlibSync(data);
  } catch {}
  // 缺 zlib 头或校验和错误
  const hasHeader = (data[0] & 0x0f) === 8 && ((data[0] << 8) | data[1]) % 31 === 0;
  const raw = hasHeader ? data.subarray(2) : data;
  try {
    return inflateSync(raw);
  } catch {}
  // 流式解压，保留出错前的输出
  const chunks: Uint8Array[] = [];
  const inf = new Inflate((chunk) => chunks.push(chunk));
  try {
    for (let i = 0; i < raw.length; i += 4096) inf.push(raw.subarray(i, i + 4096), i + 4096 >= raw.length);
  } catch {}
  return concat(chunks);
}

export function concat(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  let n = 0;
  for (const c of chunks) n += c.length;
  const out = new Uint8Array(n);
  let p = 0;
  for (const c of chunks) {
    out.set(c, p);
    p += c.length;
  }
  return out;
}

/** PNG / TIFF 预测器 */
function predictor(data: Uint8Array, parms?: Dict): Uint8Array {
  const pred = parms ? parms.num('Predictor', 1) : 1;
  if (pred <= 1) return data;
  const colors = parms.num('Colors', 1);
  const bpc = parms.num('BitsPerComponent', 8);
  const columns = parms.num('Columns', 1);
  const bpp = Math.max(1, Math.ceil((colors * bpc) / 8));
  const rowLen = Math.ceil((colors * bpc * columns) / 8);
  if (pred === 2) {
    // TIFF 预测器（只处理 8 位）
    const out = new Uint8Array(data);
    if (bpc !== 8) return out;
    for (let r = 0; r + rowLen <= out.length; r += rowLen) for (let i = bpp; i < rowLen; i++) out[r + i] = (out[r + i] + out[r + i - bpp]) & 0xff;
    return out;
  }
  // PNG：每行首字节为过滤类型
  const rows = Math.floor(data.length / (rowLen + 1));
  const out = new Uint8Array(rows * rowLen);
  let prev = new Uint8Array(rowLen);
  for (let r = 0; r < rows; r++) {
    const src = r * (rowLen + 1);
    const type = data[src];
    const row = out.subarray(r * rowLen, (r + 1) * rowLen);
    for (let i = 0; i < rowLen; i++) {
      const x = data[src + 1 + i];
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      switch (type) {
        case 0: row[i] = x; break;
        case 1: row[i] = x + a; break;
        case 2: row[i] = x + b; break;
        case 3: row[i] = x + ((a + b) >> 1); break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          row[i] = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default: row[i] = x;
      }
    }
    prev = row;
  }
  return out;
}

function lzw(data: Uint8Array, early: number): Uint8Array {
  const out: number[] = [];
  const dict: number[][] = [];
  const reset = () => {
    dict.length = 0;
    for (let i = 0; i < 256; i++) dict.push([i]);
    dict.push([], []);
  };
  reset();
  let bits = 9;
  let buf = 0;
  let nbits = 0;
  let prev: number[] | null = null;
  for (let i = 0; i < data.length; i++) {
    buf = (buf << 8) | data[i];
    nbits += 8;
    while (nbits >= bits) {
      const code = (buf >> (nbits - bits)) & ((1 << bits) - 1);
      nbits -= bits;
      buf &= (1 << nbits) - 1;
      if (code === 256) {
        reset();
        bits = 9;
        prev = null;
        continue;
      }
      if (code === 257) return new Uint8Array(out);
      let entry: number[];
      if (code < dict.length) entry = dict[code];
      else if (prev) entry = [...prev, prev[0]];
      else return new Uint8Array(out);
      for (const b of entry) out.push(b);
      if (prev) dict.push([...prev, entry[0]]);
      prev = entry;
      const n = dict.length + early;
      if (n >= 512 && bits === 9) bits = 10;
      else if (n >= 1024 && bits === 10) bits = 11;
      else if (n >= 2048 && bits === 11) bits = 12;
    }
  }
  return new Uint8Array(out);
}

function ascii85(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  let tuple = 0;
  let n = 0;
  let i = 0;
  // 跳过 "<~"
  while (i < data.length && (data[i] <= 32)) i++;
  if (data[i] === 60 && data[i + 1] === 126) i += 2;
  for (; i < data.length; i++) {
    const c = data[i];
    if (c === 126) break; // ~>
    if (c <= 32) continue;
    if (c === 122 && n === 0) {
      out.push(0, 0, 0, 0);
      continue;
    }
    if (c < 33 || c > 117) continue;
    tuple = tuple * 85 + (c - 33);
    if (++n === 5) {
      out.push((tuple >>> 24) & 0xff, (tuple >>> 16) & 0xff, (tuple >>> 8) & 0xff, tuple & 0xff);
      tuple = 0;
      n = 0;
    }
  }
  if (n > 1) {
    for (let k = n; k < 5; k++) tuple = tuple * 85 + 84;
    const bytes = [(tuple >>> 24) & 0xff, (tuple >>> 16) & 0xff, (tuple >>> 8) & 0xff, tuple & 0xff];
    out.push(...bytes.slice(0, n - 1));
  }
  return new Uint8Array(out);
}

function asciiHex(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  let hi = -1;
  for (const c of data) {
    if (c === 62) break;
    const v = c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1;
    if (v < 0) continue;
    if (hi < 0) hi = v;
    else {
      out.push(hi * 16 + v);
      hi = -1;
    }
  }
  hi >= 0 && out.push(hi * 16);
  return new Uint8Array(out);
}

function runLength(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < data.length; ) {
    const len = data[i++];
    if (len === 128) break;
    if (len < 128) {
      for (let k = 0; k <= len && i < data.length; k++) out.push(data[i++]);
    } else {
      const b = data[i++];
      for (let k = 0; k < 257 - len; k++) out.push(b);
    }
  }
  return new Uint8Array(out);
}
