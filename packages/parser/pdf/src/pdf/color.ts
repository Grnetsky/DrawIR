/**
 * 颜色空间与函数（Function 类型 0/2/3/4），统一换算为 sRGB（0~1）。
 */
import { Dict, Name, Ref, Stream, dictOf, isName, isStream, latin1, type Resolver } from './primitives';

export type PdfFunction = (input: number[]) => number[];

const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);

// ---------------------------------------------------------------- 函数

export function parseFunction(xref: Resolver, obj: any, depth = 0): PdfFunction | undefined {
  obj = obj instanceof Ref ? xref.fetch(obj) : obj;
  if (depth > 16 || obj == null) return undefined;
  if (Array.isArray(obj)) {
    // 多个单输出函数并列
    const fs = obj.map((f) => parseFunction(xref, f, depth + 1)).filter(Boolean) as PdfFunction[];
    return fs.length ? (x) => fs.map((f) => f(x)[0]) : undefined;
  }
  if (isName(obj, 'Identity')) return (x) => x.slice();
  const dict = dictOf(obj);
  if (!dict) return undefined;
  const type = dict.num('FunctionType', -1);
  const domain = dict.nums('Domain') || [0, 1];
  const range = dict.nums('Range');
  const clipIn = (x: number[]) => x.map((v, i) => (domain.length > i * 2 + 1 ? clamp(v, domain[i * 2], domain[i * 2 + 1]) : v));
  const clipOut = (y: number[]) => (range ? y.map((v, i) => (range.length > i * 2 + 1 ? clamp(v, range[i * 2], range[i * 2 + 1]) : v)) : y);
  try {
    switch (type) {
      case 0:
        return isStream(obj) ? sampled(obj, domain, range, clipIn) : undefined;
      case 2: {
        const c0 = dict.nums('C0') || [0];
        const c1 = dict.nums('C1') || [1];
        const n = dict.num('N', 1);
        return (x) => {
          const t = clipIn(x)[0];
          const tn = n === 1 ? t : Math.pow(t, n);
          return clipOut(c0.map((a, i) => a + tn * ((c1[i] ?? 1) - a)));
        };
      }
      case 3: {
        const fns = (dict.arr('Functions') || []).map((f) => parseFunction(xref, f, depth + 1));
        const bounds = dict.nums('Bounds') || [];
        const encode = dict.nums('Encode') || [];
        return (x) => {
          const t = clipIn(x)[0];
          let k = 0;
          while (k < bounds.length && t >= bounds[k]) k++;
          const lo = k === 0 ? domain[0] : bounds[k - 1];
          const hi = k === bounds.length ? domain[1] : bounds[k];
          const e0 = encode[k * 2] ?? 0;
          const e1 = encode[k * 2 + 1] ?? 1;
          const u = hi === lo ? e0 : e0 + ((t - lo) / (hi - lo)) * (e1 - e0);
          const f = fns[k];
          return clipOut(f ? f([u]) : [u]);
        };
      }
      case 4:
        return isStream(obj) ? postscript(latin1(obj.bytes), clipIn, clipOut) : undefined;
    }
  } catch {}
  return undefined;
}

function sampled(s: Stream, domain: number[], range: number[] | undefined, clipIn: (x: number[]) => number[]): PdfFunction | undefined {
  const d = s.dict;
  const size = d.nums('Size') || [];
  const bps = d.num('BitsPerSample', 8);
  const m = size.length;
  if (!range || !m) return undefined;
  const n = range.length / 2;
  const encode = d.nums('Encode') || size.flatMap((sz) => [0, sz - 1]);
  const decode = d.nums('Decode') || range;
  const data = s.bytes;
  const max = Math.pow(2, bps) - 1;
  const total = size.reduce((a, b) => a * b, 1) * n;
  const samples = new Float64Array(total);
  // 读取任意位宽的样本
  let bitPos = 0;
  for (let i = 0; i < total; i++) {
    let v = 0;
    if (bps === 8) v = data[i] ?? 0;
    else if (bps === 16) v = ((data[i * 2] ?? 0) << 8) | (data[i * 2 + 1] ?? 0);
    else {
      for (let b = 0; b < bps; b++, bitPos++) v = (v << 1) | (((data[bitPos >> 3] ?? 0) >> (7 - (bitPos & 7))) & 1);
      v >>>= 0;
    }
    samples[i] = v;
  }
  return (x) => {
    const xi = clipIn(x);
    // 每个输入维的样本坐标
    const e: number[] = [];
    for (let i = 0; i < m; i++) {
      const d0 = domain[i * 2], d1 = domain[i * 2 + 1];
      let v = d1 === d0 ? encode[i * 2] : encode[i * 2] + ((xi[i] - d0) / (d1 - d0)) * (encode[i * 2 + 1] - encode[i * 2]);
      e.push(clamp(v, 0, size[i] - 1));
    }
    const out = new Array(n).fill(0);
    // 多线性插值：2^m 个角点
    const corners = 1 << Math.min(m, 8);
    for (let c = 0; c < corners; c++) {
      let w = 1;
      let idx = 0;
      let stride = n;
      for (let i = 0; i < m; i++) {
        const lo = Math.floor(e[i]);
        const f = e[i] - lo;
        const hi = Math.min(lo + 1, size[i] - 1);
        const bit = (c >> i) & 1;
        w *= bit ? f : 1 - f;
        idx += (bit ? hi : lo) * stride;
        stride *= size[i];
      }
      if (w === 0) continue;
      for (let j = 0; j < n; j++) out[j] += w * samples[idx + j];
    }
    return out.map((v, j) => clamp(decode[j * 2] + (v / max) * (decode[j * 2 + 1] - decode[j * 2]), range[j * 2], range[j * 2 + 1]));
  };
}

/** PostScript 计算器函数（类型 4） */
function postscript(src: string, clipIn: (x: number[]) => number[], clipOut: (y: number[]) => number[]): PdfFunction {
  const tokens = src.match(/[{}]|[^\s{}]+/g) || [];
  let p = 0;
  type Proc = (string | number | Proc)[];
  const parse = (): Proc => {
    const out: Proc = [];
    while (p < tokens.length) {
      const t = tokens[p++];
      if (t === '{') out.push(parse());
      else if (t === '}') return out;
      else out.push(isNaN(+t) ? t : +t);
    }
    return out;
  };
  // 跳过最外层 {
  while (p < tokens.length && tokens[p] !== '{') p++;
  p++;
  const prog = parse();
  const run = (proc: Proc, st: any[], depth: number) => {
    if (depth > 64) return;
    for (let i = 0; i < proc.length; i++) {
      const t = proc[i];
      if (typeof t === 'number') {
        st.push(t);
        continue;
      }
      if (Array.isArray(t)) {
        // if / ifelse
        const nx = proc[i + 1];
        if (nx === 'if') {
          const c = st.pop();
          c && run(t, st, depth + 1);
          i++;
        } else if (Array.isArray(nx) && proc[i + 2] === 'ifelse') {
          const c = st.pop();
          run(c ? t : nx, st, depth + 1);
          i += 2;
        }
        continue;
      }
      let a: any, b: any;
      switch (t) {
        case 'true': st.push(true); break;
        case 'false': st.push(false); break;
        case 'abs': st.push(Math.abs(st.pop())); break;
        case 'add': b = st.pop(); a = st.pop(); st.push(a + b); break;
        case 'sub': b = st.pop(); a = st.pop(); st.push(a - b); break;
        case 'mul': b = st.pop(); a = st.pop(); st.push(a * b); break;
        case 'div': b = st.pop(); a = st.pop(); st.push(b === 0 ? 0 : a / b); break;
        case 'idiv': b = st.pop(); a = st.pop(); st.push(b === 0 ? 0 : Math.trunc(a / b)); break;
        case 'mod': b = st.pop(); a = st.pop(); st.push(b === 0 ? 0 : a % b); break;
        case 'neg': st.push(-st.pop()); break;
        case 'atan': {
          b = st.pop(); a = st.pop();
          let deg = (Math.atan2(a, b) * 180) / Math.PI;
          deg < 0 && (deg += 360);
          st.push(deg);
          break;
        }
        case 'ceiling': st.push(Math.ceil(st.pop())); break;
        case 'floor': st.push(Math.floor(st.pop())); break;
        case 'round': st.push(Math.round(st.pop())); break;
        case 'truncate': case 'cvi': st.push(Math.trunc(st.pop())); break;
        case 'cvr': break;
        case 'cos': st.push(Math.cos((st.pop() * Math.PI) / 180)); break;
        case 'sin': st.push(Math.sin((st.pop() * Math.PI) / 180)); break;
        case 'sqrt': st.push(Math.sqrt(Math.max(0, st.pop()))); break;
        case 'exp': b = st.pop(); a = st.pop(); st.push(Math.pow(a, b)); break;
        case 'ln': st.push(Math.log(st.pop())); break;
        case 'log': st.push(Math.log10(st.pop())); break;
        case 'and': b = st.pop(); a = st.pop(); st.push(typeof a === 'boolean' ? a && b : a & b); break;
        case 'or': b = st.pop(); a = st.pop(); st.push(typeof a === 'boolean' ? a || b : a | b); break;
        case 'xor': b = st.pop(); a = st.pop(); st.push(typeof a === 'boolean' ? a !== b : a ^ b); break;
        case 'not': a = st.pop(); st.push(typeof a === 'boolean' ? !a : ~a); break;
        case 'bitshift': b = st.pop(); a = st.pop(); st.push(b > 0 ? a << b : a >> -b); break;
        case 'eq': b = st.pop(); a = st.pop(); st.push(a === b); break;
        case 'ne': b = st.pop(); a = st.pop(); st.push(a !== b); break;
        case 'gt': b = st.pop(); a = st.pop(); st.push(a > b); break;
        case 'ge': b = st.pop(); a = st.pop(); st.push(a >= b); break;
        case 'lt': b = st.pop(); a = st.pop(); st.push(a < b); break;
        case 'le': b = st.pop(); a = st.pop(); st.push(a <= b); break;
        case 'dup': st.push(st[st.length - 1]); break;
        case 'pop': st.pop(); break;
        case 'exch': b = st.pop(); a = st.pop(); st.push(b, a); break;
        case 'copy': {
          const n = st.pop();
          n > 0 && st.push(...st.slice(-n));
          break;
        }
        case 'index': {
          const n = st.pop();
          st.push(st[st.length - 1 - n]);
          break;
        }
        case 'roll': {
          let j = st.pop();
          const n = st.pop();
          if (n > 0) {
            const part = st.splice(st.length - n, n);
            j = ((j % n) + n) % n;
            st.push(...part.slice(n - j), ...part.slice(0, n - j));
          }
          break;
        }
      }
    }
  };
  return (x) => {
    const st: any[] = clipIn(x).slice();
    run(prog, st, 0);
    return clipOut(st.map((v) => (typeof v === 'boolean' ? +v : +v || 0)));
  };
}

// ---------------------------------------------------------------- 颜色空间

export type RGB = [number, number, number];

export interface ColorSpace {
  name: string;
  /** 分量数（Pattern 为下层颜色空间分量数，可能为 0） */
  n: number;
  toRgb(c: number[]): RGB;
  initial(): number[];
  /** 图片缺省 Decode */
  decode(bpc: number): number[];
  /** Pattern 颜色空间的下层颜色空间（无色图案） */
  base?: ColorSpace;
  /** Separation /None：不绘制 */
  none?: boolean;
  /** Indexed：查找表 */
  lookup?: Uint8Array;
  hival?: number;
}

const unitDecode = (n: number) => () => Array.from({ length: n * 2 }, (_, i) => i % 2);

export const DeviceGray: ColorSpace = {
  name: 'DeviceGray', n: 1,
  toRgb: (c) => { const g = clamp(c[0] ?? 0, 0, 1); return [g, g, g]; },
  initial: () => [0], decode: unitDecode(1),
};
export const DeviceRGB: ColorSpace = {
  name: 'DeviceRGB', n: 3,
  toRgb: (c) => [clamp(c[0] ?? 0, 0, 1), clamp(c[1] ?? 0, 0, 1), clamp(c[2] ?? 0, 0, 1)],
  initial: () => [0, 0, 0], decode: unitDecode(3),
};
export const DeviceCMYK: ColorSpace = {
  name: 'DeviceCMYK', n: 4,
  toRgb: (c) => cmykToRgb(c[0] ?? 0, c[1] ?? 0, c[2] ?? 0, c[3] ?? 1),
  initial: () => [0, 0, 0, 1], decode: unitDecode(4),
};

export function cmykToRgb(c: number, m: number, y: number, k: number): RGB {
  c = clamp(c, 0, 1); m = clamp(m, 0, 1); y = clamp(y, 0, 1); k = clamp(k, 0, 1);
  return [(1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k)];
}

const PATTERN: ColorSpace = { name: 'Pattern', n: 0, toRgb: () => [0, 0, 0], initial: () => [], decode: () => [] };

function deviceByN(n: number): ColorSpace {
  return n === 1 ? DeviceGray : n === 4 ? DeviceCMYK : DeviceRGB;
}

/**
 * 解析颜色空间。obj：名字、数组或引用；resources：用于查找 /ColorSpace 资源里的命名颜色空间
 */
export function parseColorSpace(xref: Resolver, obj: any, resources?: Dict, depth = 0): ColorSpace {
  obj = obj instanceof Ref ? xref.fetch(obj) : obj;
  if (depth > 8) return DeviceRGB;
  if (obj instanceof Name) {
    switch (obj.name) {
      case 'DeviceGray': case 'G': case 'CalGray': return DeviceGray;
      case 'DeviceRGB': case 'RGB': case 'CalRGB': return DeviceRGB;
      case 'DeviceCMYK': case 'CMYK': return DeviceCMYK;
      case 'Pattern': return PATTERN;
      case 'Indexed': case 'I': return DeviceRGB;
    }
    const named = resources?.dict('ColorSpace')?.getRaw(obj.name);
    if (named !== undefined) return parseColorSpace(xref, named, undefined, depth + 1);
    return DeviceRGB;
  }
  if (!Array.isArray(obj) || !obj.length) return DeviceRGB;
  const kind = obj[0] instanceof Name ? obj[0].name : '';
  const arg = (i: number) => (obj[i] instanceof Ref ? xref.fetch(obj[i]) : obj[i]);
  switch (kind) {
    case 'DeviceGray': case 'CalGray': case 'G': return DeviceGray;
    case 'DeviceRGB': case 'CalRGB': case 'RGB': return DeviceRGB;
    case 'DeviceCMYK': case 'CMYK': return DeviceCMYK;
    case 'ICCBased': {
      const s = arg(1);
      const d = dictOf(s);
      const n = d?.num('N', 3) || 3;
      const alt = d?.getRaw('Alternate');
      if (alt) {
        const cs = parseColorSpace(xref, alt, resources, depth + 1);
        if (cs.n === n) return cs;
      }
      return deviceByN(n);
    }
    case 'Lab': return lab(dictOf(arg(1)));
    case 'Indexed': case 'I': {
      const base = parseColorSpace(xref, obj[1], resources, depth + 1);
      const hival = Math.max(0, Math.min(255, Math.floor(arg(2) ?? 0)));
      const lk = arg(3);
      let lookup: Uint8Array = lk instanceof Uint8Array ? lk : isStream(lk) ? lk.bytes : new Uint8Array(0);
      const n = base.n;
      // 查找表预先换算为 RGB
      const rgb = new Uint8Array((hival + 1) * 3);
      for (let i = 0; i <= hival; i++) {
        const comps: number[] = [];
        for (let k = 0; k < n; k++) comps.push((lookup[i * n + k] ?? 0) / 255);
        const dec = base.decode(8);
        const c = base.name === 'Lab' ? comps.map((v, k) => dec[k * 2] + v * (dec[k * 2 + 1] - dec[k * 2])) : comps;
        const [r, g, b] = base.toRgb(c);
        rgb[i * 3] = Math.round(r * 255);
        rgb[i * 3 + 1] = Math.round(g * 255);
        rgb[i * 3 + 2] = Math.round(b * 255);
      }
      return {
        name: 'Indexed', n: 1, lookup: rgb, hival,
        toRgb: (c) => {
          const i = clamp(Math.round(c[0] ?? 0), 0, hival) * 3;
          return [rgb[i] / 255, rgb[i + 1] / 255, rgb[i + 2] / 255];
        },
        initial: () => [0],
        decode: (bpc) => [0, Math.pow(2, bpc) - 1],
      };
    }
    case 'Separation': case 'DeviceN': {
      const names = kind === 'Separation' ? [obj[1]] : arg(1) || [];
      const n = Array.isArray(names) ? names.length : 1;
      const none = names.every?.((x: any) => isName(x, 'None'));
      const alt = parseColorSpace(xref, obj[2], resources, depth + 1);
      const fn = parseFunction(xref, obj[3]);
      const cache = new Map<string, RGB>();
      return {
        name: kind, n, none,
        toRgb: (c) => {
          const key = c.map((v) => Math.round(v * 255)).join(',');
          let r = cache.get(key);
          if (!r) {
            if (kind === 'Separation' && isName(obj[1], 'All')) r = [1 - c[0], 1 - c[0], 1 - c[0]];
            else r = alt.toRgb(fn ? fn(c) : alt.initial());
            cache.size < 4096 && cache.set(key, r);
          }
          return r;
        },
        initial: () => new Array(n).fill(1),
        decode: unitDecode(n),
      };
    }
    case 'Pattern': {
      const base = obj.length > 1 ? parseColorSpace(xref, obj[1], resources, depth + 1) : undefined;
      return { ...PATTERN, n: base ? base.n : 0, base };
    }
  }
  return DeviceRGB;
}

function lab(d?: Dict): ColorSpace {
  const wp = d?.nums('WhitePoint') || [0.9505, 1, 1.089];
  const range = d?.nums('Range') || [-100, 100, -100, 100];
  const fn = (t: number) => (t >= 6 / 29 ? t * t * t : (108 / 841) * (t - 4 / 29));
  return {
    name: 'Lab', n: 3,
    toRgb: (c) => {
      const L = clamp(c[0] ?? 0, 0, 100);
      const a = clamp(c[1] ?? 0, range[0], range[1]);
      const b = clamp(c[2] ?? 0, range[2], range[3]);
      const M = (L + 16) / 116;
      // 换到 D65 白点（按比例近似）
      const X = (wp[0] * fn(M + a / 500)) * (0.9505 / wp[0]);
      const Y = wp[1] * fn(M) / wp[1];
      const Z = (wp[2] * fn(M - b / 200)) * (1.089 / wp[2]);
      const r = 3.2406 * X - 1.5372 * Y - 0.4986 * Z;
      const g = -0.9689 * X + 1.8758 * Y + 0.0415 * Z;
      const bl = 0.0557 * X - 0.204 * Y + 1.057 * Z;
      const gam = (v: number) => clamp(v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055, 0, 1);
      return [gam(r), gam(g), gam(bl)];
    },
    initial: () => [0, 0, 0],
    decode: () => [0, 100, range[0], range[1], range[2], range[3]],
  };
}
