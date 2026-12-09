/**
 * 图片 XObject / 内联图片 → PNG 或 JPEG 字节（含软蒙版、颜色键蒙版、模板蒙版）。
 */
import { zlibSync } from 'fflate';
import { parseColorSpace, DeviceGray, type ColorSpace } from './color';
import { applyFilters, filterList, type FilterSpec } from './filters';
import { decodeCCITT } from './ccitt';
import { Dict, Ref, Stream, isName, isStream, type Resolver } from './primitives';

export interface DecodedImage {
  bytes: Uint8Array;
  mime: 'image/png' | 'image/jpeg' | 'image/svg+xml';
  width: number;
  height: number;
}

/** 超过该像素数的图片按最近邻缩小（避免内存爆掉） */
const MAX_PIXELS = 16_000_000;

export class ImageError extends Error {}

/**
 * @param fill 模板蒙版（ImageMask）的填充色 RGBA 0~255
 */
export function decodeImage(xref: Resolver, dict: Dict, raw: Uint8Array, resources: Dict | undefined, fill?: [number, number, number, number]): DecodedImage {
  const width = dict.num('Width', 0) || dict.num('W', 0);
  const height = dict.num('Height', 0) || dict.num('H', 0);
  if (!(width > 0 && height > 0)) throw new ImageError('image:size');
  const imageMask = dict.get('ImageMask', 'IM') === true;
  let { data, image } = applyFilters(raw, filterList(dict));
  if (image && (image.name === 'CCITTFaxDecode' || image.name === 'CCF')) {
    data = ccitt(data, image, width, height);
    image = undefined;
  }
  const smask = dict.get('SMask');
  const mask = dict.get('Mask');
  if (image) {
    if ((image.name === 'DCTDecode' || image.name === 'DCT') && !imageMask) {
      const jpeg: DecodedImage = { bytes: data, mime: 'image/jpeg', width, height };
      // 带软蒙版 / 显式蒙版的 JPEG：不解码 JPEG，用 SVG 亮度蒙版合成（浏览器绘制 SVG 图片时生效）
      const alphaSrc = isStream(smask) ? smask : isStream(mask) ? mask : undefined;
      if (alphaSrc) {
        const a = new Uint8Array(width * height * 4).fill(255);
        applyAlpha(xref, a, width, height, alphaSrc, alphaSrc === mask);
        return maskedSvg(jpeg, a, width, height);
      }
      return jpeg;
    }
    throw new ImageError(`image:${image.name}`);
  }
  const bpc = imageMask ? 1 : dict.num('BitsPerComponent', 0) || dict.num('BPC', 8) || 8;
  let rgba: Uint8Array;
  if (imageMask) {
    const dec = dict.nums('Decode') || dict.nums('D') || [0, 1];
    const inv = dec[0] > dec[1];
    const [r, g, b, a] = fill || [0, 0, 0, 255];
    rgba = new Uint8Array(width * height * 4);
    const rowBytes = (width + 7) >> 3;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const bit = ((data[y * rowBytes + (x >> 3)] ?? 0) >> (7 - (x & 7))) & 1;
        const paint = inv ? bit === 1 : bit === 0;
        if (!paint) continue;
        const o = (y * width + x) * 4;
        rgba[o] = r;
        rgba[o + 1] = g;
        rgba[o + 2] = b;
        rgba[o + 3] = a;
      }
    }
  } else {
    const csRaw = dict.getRaw('ColorSpace') ?? dict.getRaw('CS');
    const space = csRaw !== undefined ? parseColorSpace(xref, csRaw, resources) : DeviceGray;
    const decode = dict.nums('Decode') || dict.nums('D');
    const colorKey = Array.isArray(mask) ? (mask.map((v) => (v instanceof Ref ? xref.fetch(v) : v)) as number[]) : undefined;
    rgba = samplesToRgba(data, width, height, bpc, space, decode, colorKey);
  }
  // 软蒙版 / 显式蒙版
  if (isStream(smask)) applyAlpha(xref, rgba, width, height, smask, false, smask.dict.nums('Matte'));
  else if (isStream(mask)) applyAlpha(xref, rgba, width, height, mask, true);
  // 小图片放大显示时浏览器会插值模糊，PDF 阅读器缺省不插值：按整数倍最近邻放大
  if (dict.get('Interpolate', 'I') !== true && Math.max(width, height) < 256) {
    const k = Math.min(32, Math.ceil(256 / Math.max(width, height)));
    if (k > 1) {
      const w2 = width * k, h2 = height * k;
      const big = new Uint8Array(w2 * h2 * 4);
      const v = new Uint32Array(big.buffer);
      const src = new Uint32Array(rgba.buffer, rgba.byteOffset, width * height);
      for (let y = 0; y < h2; y++) {
        const row = Math.floor(y / k) * width;
        for (let x = 0; x < w2; x++) v[y * w2 + x] = src[row + Math.floor(x / k)];
      }
      const png = encodePng(big, w2, h2);
      return { ...png, width, height };
    }
  }
  return encodePng(rgba, width, height);
}

function samplesToRgba(data: Uint8Array, w: number, h: number, bpc: number, cs: ColorSpace, decode: number[] | undefined, colorKey?: number[]): Uint8Array {
  const n = Math.max(1, cs.n);
  const out = new Uint8Array(w * h * 4);
  const max = Math.pow(2, bpc) - 1;
  const def = cs.decode(bpc);
  const dec = decode && decode.length >= n * 2 ? decode : def;
  const isDefault = dec.every((v, i) => Math.abs(v - def[i]) < 1e-9);
  const rowBits = w * n * bpc;
  const rowBytes = (rowBits + 7) >> 3;
  const comps = new Array(n);
  const rawComps = new Array(n);
  // 颜色缓存（低位深或索引色时命中率高）
  const cache = new Map<number, number>();
  const lookup = cs.lookup;
  for (let y = 0; y < h; y++) {
    let bit = y * rowBytes * 8;
    for (let x = 0; x < w; x++) {
      let key = 0;
      for (let k = 0; k < n; k++) {
        let v: number;
        if (bpc === 8) v = data[(bit >> 3)] ?? 0;
        else if (bpc === 16) v = data[(bit >> 3)] ?? 0; // 取高字节
        else {
          v = 0;
          for (let b = 0; b < bpc; b++) v = (v << 1) | (((data[(bit + b) >> 3] ?? 0) >> (7 - ((bit + b) & 7))) & 1);
        }
        bit += bpc;
        rawComps[k] = bpc === 16 ? v * 257 : v;
        key = key * 256 + (bpc === 16 ? v : bpc < 8 ? Math.round((v * 255) / max) : v);
      }
      const o = (y * w + x) * 4;
      let rgb = n <= 3 ? cache.get(key) : undefined;
      if (rgb === undefined) {
        let r: number, g: number, b: number;
        if (lookup && isDefault) {
          const i = Math.min(rawComps[0], cs.hival) * 3;
          r = lookup[i]; g = lookup[i + 1]; b = lookup[i + 2];
        } else {
          const m = bpc === 16 ? 65535 : max;
          for (let k = 0; k < n; k++) comps[k] = dec[k * 2] + (rawComps[k] * (dec[k * 2 + 1] - dec[k * 2])) / m;
          const c = cs.toRgb(comps);
          r = Math.round(c[0] * 255); g = Math.round(c[1] * 255); b = Math.round(c[2] * 255);
        }
        rgb = (r << 16) | (g << 8) | b;
        n <= 3 && cache.size < 65536 && cache.set(key, rgb);
      }
      out[o] = (rgb >> 16) & 255;
      out[o + 1] = (rgb >> 8) & 255;
      out[o + 2] = rgb & 255;
      let a = 255;
      if (colorKey) {
        let inRange = true;
        for (let k = 0; k < n; k++) {
          const v = bpc === 16 ? rawComps[k] >> 8 : rawComps[k];
          if (v < colorKey[k * 2] || v > colorKey[k * 2 + 1]) inRange = false;
        }
        inRange && (a = 0);
      }
      out[o + 3] = a;
    }
  }
  return out;
}

/** CCITT 传真编码 → 1 位样本（0 = 黑） */
function ccitt(data: Uint8Array, f: FilterSpec, width: number, height: number): Uint8Array {
  const p = f.parms;
  return decodeCCITT(data, {
    K: p?.num('K', 0) ?? 0,
    Columns: p?.num('Columns', width) || width,
    Rows: p?.num('Rows', height) || height,
    BlackIs1: p?.get('BlackIs1') === true,
    EncodedByteAlign: p?.get('EncodedByteAlign') === true,
    EndOfLine: p?.get('EndOfLine') === true,
    EndOfBlock: p?.get('EndOfBlock') !== false,
  });
}

/** 软蒙版（灰度 → alpha）或显式蒙版（1 位，1 = 遮住） */
function applyAlpha(xref: Resolver, rgba: Uint8Array, w: number, h: number, s: Stream, stencil: boolean, matte?: number[]) {
  const d = s.dict;
  const mw = d.num('Width', 0);
  const mh = d.num('Height', 0);
  if (!(mw > 0 && mh > 0)) return;
  let { data, image } = applyFilters(s.raw, filterList(d));
  if (image && (image.name === 'CCITTFaxDecode' || image.name === 'CCF')) {
    data = ccitt(data, image, mw, mh);
    image = undefined;
  }
  if (image) return;
  const bpc = stencil ? 1 : d.num('BitsPerComponent', 8);
  const dec = d.nums('Decode') || [0, 1];
  const max = Math.pow(2, bpc) - 1;
  const rowBytes = (mw * bpc + 7) >> 3;
  const alpha = new Uint8Array(mw * mh);
  // 查表：样本值（16 位取高字节）→ alpha
  const levels = bpc >= 8 ? 256 : max + 1;
  const lut = new Uint8Array(levels);
  for (let v = 0; v < levels; v++) {
    let t = dec[0] + (v / (levels - 1)) * (dec[1] - dec[0]);
    stencil && (t = 1 - t); // 显式蒙版：1 表示遮住
    lut[v] = Math.round(Math.max(0, Math.min(1, t)) * 255);
  }
  for (let y = 0; y < mh; y++) {
    const ro = y * rowBytes;
    const ao = y * mw;
    if (bpc === 8) for (let x = 0; x < mw; x++) alpha[ao + x] = lut[data[ro + x] ?? 0];
    else if (bpc === 16) for (let x = 0; x < mw; x++) alpha[ao + x] = lut[data[ro + x * 2] ?? 0];
    else if (bpc === 1) for (let x = 0; x < mw; x++) alpha[ao + x] = lut[((data[ro + (x >> 3)] ?? 0) >> (7 - (x & 7))) & 1];
    else {
      for (let x = 0; x < mw; x++) {
        const bit = x * bpc;
        let v = 0;
        for (let b = 0; b < bpc; b++) v = (v << 1) | (((data[ro + ((bit + b) >> 3)] ?? 0) >> (7 - ((bit + b) & 7))) & 1);
        alpha[ao + x] = lut[v];
      }
    }
  }
  const cols = new Int32Array(w);
  for (let x = 0; x < w; x++) cols[x] = Math.min(mw - 1, Math.floor(((x + 0.5) * mw) / w));
  for (let y = 0; y < h; y++) {
    const my = Math.min(mh - 1, Math.floor(((y + 0.5) * mh) / h)) * mw;
    for (let x = 0; x < w; x++) {
      const a = alpha[my + cols[x]];
      if (a === 255) continue;
      const o = (y * w + x) * 4;
      if (matte && a > 0) {
        // 预乘 Matte 色还原
        for (let k = 0; k < 3; k++) {
          const m = (matte[k] ?? 0) * 255;
          rgba[o + k] = Math.max(0, Math.min(255, Math.round(((rgba[o + k] - m) * 255) / a + m)));
        }
      }
      rgba[o + 3] = Math.round((rgba[o + 3] * a) / 255);
    }
  }
}

/** JPEG + alpha（rgba 的 A 通道）→ SVG：蒙版图为灰度 PNG（白 = 不透明） */
function maskedSvg(jpeg: DecodedImage, rgba: Uint8Array, w: number, h: number): DecodedImage {
  const gray = new Uint8Array(w * h * 4);
  let opaque = true;
  for (let i = 0; i < w * h; i++) {
    const a = rgba[i * 4 + 3];
    a !== 255 && (opaque = false);
    gray[i * 4] = gray[i * 4 + 1] = gray[i * 4 + 2] = a;
    gray[i * 4 + 3] = 255;
  }
  if (opaque) return jpeg;
  const m = encodePng(gray, w, h);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
    `<mask id="m" maskUnits="userSpaceOnUse" x="0" y="0" width="${w}" height="${h}"><image width="${w}" height="${h}" preserveAspectRatio="none" xlink:href="${dataUrl(m)}"/></mask>` +
    `<image width="${w}" height="${h}" preserveAspectRatio="none" mask="url(#m)" xlink:href="${dataUrl(jpeg)}"/></svg>`;
  return { bytes: new TextEncoder().encode(svg), mime: 'image/svg+xml', width: w, height: h };
}

// ---------------------------------------------------------------- PNG 编码

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(data: Uint8Array, start: number, end: number) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function encodePng(rgba: Uint8Array, w: number, h: number): DecodedImage {
  // 过大的图片缩小
  if (w * h > MAX_PIXELS) {
    const k = Math.sqrt(MAX_PIXELS / (w * h));
    const nw = Math.max(1, Math.floor(w * k));
    const nh = Math.max(1, Math.floor(h * k));
    const small = new Uint8Array(nw * nh * 4);
    for (let y = 0; y < nh; y++) {
      const sy = Math.floor(((y + 0.5) * h) / nh);
      for (let x = 0; x < nw; x++) {
        const sx = Math.floor(((x + 0.5) * w) / nw);
        small.set(rgba.subarray((sy * w + sx) * 4, (sy * w + sx) * 4 + 4), (y * nw + x) * 4);
      }
    }
    rgba = small;
    w = nw;
    h = nh;
  }
  let opaque = true;
  let gray = true;
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3] !== 255) {
      opaque = false;
      break;
    }
    if (gray && (rgba[i] !== rgba[i + 1] || rgba[i] !== rgba[i + 2])) gray = false;
  }
  gray &&= opaque;
  const ch = gray ? 1 : opaque ? 3 : 4;
  const row = w * ch;
  const raw = new Uint8Array((row + 1) * h);
  for (let y = 0; y < h; y++) {
    const o = y * (row + 1);
    raw[o] = y ? 2 : 0; // Up 过滤
    for (let x = 0; x < w; x++) {
      for (let k = 0; k < ch; k++) {
        const v = rgba[(y * w + x) * 4 + k];
        raw[o + 1 + x * ch + k] = y ? (v - rgba[((y - 1) * w + x) * 4 + k]) & 255 : v;
      }
    }
  }
  const idat = zlibSync(raw, { level: 6 });
  const chunks: [string, Uint8Array][] = [
    ['IHDR', new Uint8Array([w >>> 24, (w >>> 16) & 255, (w >>> 8) & 255, w & 255, h >>> 24, (h >>> 16) & 255, (h >>> 8) & 255, h & 255, 8, gray ? 0 : opaque ? 2 : 6, 0, 0, 0])],
    ['IDAT', idat],
    ['IEND', new Uint8Array(0)],
  ];
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  out.set([137, 80, 78, 71, 13, 10, 26, 10]);
  let p = 8;
  for (const [type, d] of chunks) {
    const len = d.length;
    out.set([len >>> 24, (len >>> 16) & 255, (len >>> 8) & 255, len & 255], p);
    for (let i = 0; i < 4; i++) out[p + 4 + i] = type.charCodeAt(i);
    out.set(d, p + 8);
    const crc = crc32(out, p + 4, p + 8 + len);
    out.set([crc >>> 24, (crc >>> 16) & 255, (crc >>> 8) & 255, crc & 255], p + 8 + len);
    p += 12 + len;
  }
  return { bytes: out, mime: 'image/png', width: w, height: h };
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function base64(bytes: Uint8Array): string {
  if (typeof btoa === 'function') {
    // 分块（3 的倍数）转二进制串再 btoa，比逐字节拼接快一个数量级
    const parts: string[] = [];
    for (let i = 0; i < bytes.length; i += 3 * 16384) {
      parts.push(btoa(String.fromCharCode.apply(null, bytes.subarray(i, i + 3 * 16384) as any)));
    }
    return parts.join('');
  }
  let s = '';
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i], b = bytes[i + 1], c = bytes[i + 2];
    s += B64[a >> 2] + B64[((a & 3) << 4) | ((b ?? 0) >> 4)] + (b === undefined ? '=' : B64[((b & 15) << 2) | ((c ?? 0) >> 6)]) + (c === undefined ? '=' : B64[c & 63]);
    if (s.length > 65536) {
      parts.push(s);
      s = '';
    }
  }
  parts.push(s);
  return parts.join('');
}

export function dataUrl(img: DecodedImage) {
  return `data:${img.mime};base64,${base64(img.bytes)}`;
}

export { isName };
