/**
 * 字体：字符码切分、字符码 → Unicode、字宽、CSS 字体族。
 * 不解析字形轮廓（文字输出为文字项，由浏览器字体渲染），Type3 字体的字形过程交给内容解释器绘制。
 */
import { baseEncodingUnicode, glyphToUnicode, standardWidths, type BaseEncoding } from './encodings';
import { Dict, Lexer, Name, Ref, Stream, isName, isStream, latin1, type Resolver, Cmd, EOF } from './primitives';

export interface Glyph {
  code: number;
  /** 字节数 */
  bytes: number;
  /** Unicode 文本，未知时为 '' */
  unicode: string;
  /** 前进宽度（文字空间单位，已除以 1000 或乘 Type3 FontMatrix） */
  width: number;
  /** 单字节 32（参与字间距 Tw） */
  space: boolean;
  /** Type3 字形过程名 */
  glyphName?: string;
}

export interface PdfFont {
  type: string;
  baseFont: string;
  /** CSS 字体族列表 */
  family: string;
  bold: boolean;
  italic: boolean;
  vertical: boolean;
  /** Type3 */
  type3?: { procs: Dict; matrix: number[]; resources?: Dict };
  /** 是否无法得到 Unicode（无 ToUnicode 的 Identity 编码等） */
  noUnicode: boolean;
  decode(s: Uint8Array): Glyph[];
}

interface CodeRange {
  bytes: number;
  low: number;
  high: number;
}

/** CMap（编码 CMap 或 ToUnicode）解析结果 */
interface CMap {
  ranges: CodeRange[];
  /** code → CID */
  cid: Map<number, number>;
  cidRanges: [number, number, number][];
  /** code → Unicode */
  uni: Map<number, string>;
  /** 预定义父 CMap（usecmap） */
  use?: string;
  vertical?: boolean;
}

function parseCMap(data: Uint8Array): CMap {
  const cm: CMap = { ranges: [], cid: new Map(), cidRanges: [], uni: new Map() };
  const lx = new Lexer(data);
  const toks: any[] = [];
  const codeOf = (s: Uint8Array) => {
    let v = 0;
    for (const b of s) v = v * 256 + b;
    return v;
  };
  const uniOf = (s: Uint8Array) => {
    let r = '';
    for (let i = 0; i + 1 < s.length; i += 2) r += String.fromCharCode((s[i] << 8) | s[i + 1]);
    if (s.length % 2) r += String.fromCharCode(s[s.length - 1]);
    return r;
  };
  let t: any;
  let guard = 0;
  while ((t = lx.next()) !== EOF && guard++ < 5e6) {
    if (!(t instanceof Cmd)) {
      toks.push(t);
      continue;
    }
    switch (t.cmd) {
      case 'usecmap': {
        const n = toks.pop();
        n instanceof Name && (cm.use = n.name);
        break;
      }
      case 'begincodespacerange':
      case 'begincidrange':
      case 'begincidchar':
      case 'beginbfchar':
      case 'beginbfrange': {
        const end = 'end' + t.cmd.slice(5);
        const args: any[] = [];
        let x: any;
        while ((x = lx.next()) !== EOF && !(x instanceof Cmd && x.cmd === end)) {
          if (x instanceof Cmd && x.cmd === '[') {
            const arr: any[] = [];
            while ((x = lx.next()) !== EOF && !(x instanceof Cmd && x.cmd === ']')) arr.push(x);
            args.push(arr);
          } else args.push(x);
        }
        if (t.cmd === 'begincodespacerange') {
          for (let i = 0; i + 1 < args.length; i += 2) {
            const a = args[i], b = args[i + 1];
            a instanceof Uint8Array && b instanceof Uint8Array && cm.ranges.push({ bytes: a.length, low: codeOf(a), high: codeOf(b) });
          }
        } else if (t.cmd === 'begincidrange') {
          for (let i = 0; i + 2 < args.length; i += 3) {
            const a = args[i], b = args[i + 1], c = args[i + 2];
            a instanceof Uint8Array && b instanceof Uint8Array && typeof c === 'number' && cm.cidRanges.push([codeOf(a), codeOf(b), c]);
          }
        } else if (t.cmd === 'begincidchar') {
          for (let i = 0; i + 1 < args.length; i += 2) args[i] instanceof Uint8Array && typeof args[i + 1] === 'number' && cm.cid.set(codeOf(args[i]), args[i + 1]);
        } else if (t.cmd === 'beginbfchar') {
          for (let i = 0; i + 1 < args.length; i += 2) {
            const a = args[i], b = args[i + 1];
            if (!(a instanceof Uint8Array)) continue;
            if (b instanceof Uint8Array) cm.uni.set(codeOf(a), uniOf(b));
            else if (b instanceof Name) {
              const u = glyphToUnicode(b.name);
              u && cm.uni.set(codeOf(a), u);
            }
          }
        } else {
          for (let i = 0; i + 2 < args.length; i += 3) {
            const a = args[i], b = args[i + 1], c = args[i + 2];
            if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array)) continue;
            const lo = codeOf(a), hi = codeOf(b);
            if (hi - lo > 65535 || hi < lo) continue;
            if (Array.isArray(c)) {
              for (let k = 0; k <= hi - lo && k < c.length; k++) c[k] instanceof Uint8Array && cm.uni.set(lo + k, uniOf(c[k]));
            } else if (c instanceof Uint8Array && c.length) {
              // 末字节递增（允许进位到 UTF-16 低位）
              const base = uniOf(c);
              const last = base.charCodeAt(base.length - 1);
              const head = base.slice(0, -1);
              for (let k = 0; k <= hi - lo; k++) cm.uni.set(lo + k, head + String.fromCharCode(last + k));
            }
          }
        }
        break;
      }
      default:
        if (t.cmd === 'WMode') {
          // /WMode 1 def → 前面的 1
        }
        if (t.cmd === 'def' && toks.length >= 2 && isName(toks[toks.length - 2], 'WMode')) cm.vertical = toks[toks.length - 1] === 1;
        toks.length = 0;
    }
  }
  return cm;
}

const TD_CACHE = new Map<string, TextDecoder | null>();
function textDecoder(label: string): TextDecoder | undefined {
  if (!TD_CACHE.has(label)) {
    try {
      TD_CACHE.set(label, new TextDecoder(label));
    } catch {
      TD_CACHE.set(label, null);
    }
  }
  return TD_CACHE.get(label) || undefined;
}

/** 预定义 CMap 名 → 码长规则与 Unicode 解码 */
function predefinedCMap(name: string): { split: (s: Uint8Array, i: number) => number; uni?: (bytes: Uint8Array) => string; ucs2?: boolean; utf16?: boolean } {
  const two = () => 2;
  if (/^Identity-[HV]$/.test(name)) return { split: two };
  if (/UCS2/.test(name)) return { split: two, ucs2: true };
  if (/UTF16/.test(name)) return { split: (s, i) => (s[i] >= 0xd8 && s[i] <= 0xdb ? 4 : 2), utf16: true };
  if (/UTF8/.test(name)) {
    const td = textDecoder('utf-8');
    return { split: (s, i) => (s[i] < 0x80 ? 1 : s[i] < 0xe0 ? 2 : s[i] < 0xf0 ? 3 : 4), uni: (b) => td.decode(b) };
  }
  if (/UTF32/.test(name)) return { split: () => 4, uni: (b) => String.fromCodePoint(((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0) };
  const dbcs = (label: string, single: (c: number) => boolean) => {
    const td = textDecoder(label);
    return { split: (s: Uint8Array, i: number) => (single(s[i]) ? 1 : 2), uni: td ? (b: Uint8Array) => td.decode(b) : undefined };
  };
  if (/^(GBK|GBK2K|GBKp|GB|GBpc|GBT|GBTpc)-EUC|^GBK/.test(name)) return dbcs('gb18030', (c) => c < 0x81);
  if (/B5|ETen|HKscs|HKdla|HKdlb|HKgccs|HKm|CNS/.test(name)) return dbcs('big5', (c) => c < 0x81);
  if (/RKSJ/.test(name)) return dbcs('shift_jis', (c) => c < 0x81 || (c >= 0xa0 && c <= 0xdf));
  if (/KSC|UHC|Hangul/.test(name)) return dbcs('euc-kr', (c) => c < 0x81);
  if (/^(EUC|Ext-EUC)-[HV]$/.test(name)) return dbcs('euc-jp', (c) => c < 0x81);
  return { split: two };
}

/** TrueType cmap：GID → Unicode（无 ToUnicode 的 Identity 编码 CID 字体兜底） */
function trueTypeGidToUnicode(data: Uint8Array): Map<number, string> | undefined {
  const u16 = (p: number) => (data[p] << 8) | data[p + 1];
  const u32 = (p: number) => ((data[p] << 24) | (data[p + 1] << 16) | (data[p + 2] << 8) | data[p + 3]) >>> 0;
  if (data.length < 12) return undefined;
  const numTables = u16(4);
  let cmap = -1;
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + i * 16;
    if (rec + 16 > data.length) break;
    if (latin1(data, rec, rec + 4) === 'cmap') cmap = u32(rec + 8);
  }
  if (cmap < 0 || cmap + 4 > data.length) return undefined;
  const n = u16(cmap + 2);
  let best = -1;
  let bestScore = -1;
  for (let i = 0; i < n; i++) {
    const p = cmap + 4 + i * 8;
    const pid = u16(p), eid = u16(p + 2);
    const off = cmap + u32(p + 4);
    const score = pid === 3 && eid === 10 ? 4 : pid === 3 && eid === 1 ? 3 : pid === 0 ? 2 : 0;
    if (score > bestScore && off < data.length) {
      best = off;
      bestScore = score;
    }
  }
  if (best < 0 || bestScore <= 0) return undefined;
  const map = new Map<number, string>();
  const fmt = u16(best);
  if (fmt === 4) {
    const segX2 = u16(best + 6);
    const ends = best + 14;
    const starts = ends + segX2 + 2;
    const deltas = starts + segX2;
    const offsets = deltas + segX2;
    for (let s = 0; s < segX2; s += 2) {
      const end = u16(ends + s), start = u16(starts + s), delta = u16(deltas + s), ro = u16(offsets + s);
      if (start === 0xffff) continue;
      for (let c = start; c <= end && c - start < 65536; c++) {
        let gid: number;
        if (!ro) gid = (c + delta) & 0xffff;
        else {
          const gp = offsets + s + ro + (c - start) * 2;
          gid = gp + 1 < data.length ? u16(gp) : 0;
          gid && (gid = (gid + delta) & 0xffff);
        }
        gid && !map.has(gid) && map.set(gid, String.fromCharCode(c));
      }
    }
  } else if (fmt === 12) {
    const groups = u32(best + 12);
    for (let g = 0; g < groups && g < 100000; g++) {
      const p = best + 16 + g * 12;
      const sc = u32(p), ec = u32(p + 4), sg = u32(p + 8);
      for (let c = sc; c <= ec && c - sc < 65536; c++) map.has(sg + c - sc) || map.set(sg + c - sc, String.fromCodePoint(c));
    }
  } else return undefined;
  return map;
}

/** Type1 字体程序明文部分的内置编码（"dup 32 /space put"） */
function type1Encoding(data: Uint8Array): Map<number, string> | undefined {
  const head = latin1(data, 0, Math.min(data.length, 65536));
  if (/\/Encoding\s+StandardEncoding/.test(head)) return undefined;
  const map = new Map<number, string>();
  const re = /dup\s+(\d+)\s*\/([^\s\/\[\]{}()<>]+)\s+put/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(head))) map.set(+m[1], m[2]);
  return map.size ? map : undefined;
}

// ---------------------------------------------------------------- CSS 字体族

const FAMILY_MAP: [RegExp, string, boolean][] = [
  // [匹配, CSS 族, 是否衬线]
  [/^(Arial|ArialMT|Arial-?Unicode)/i, 'Arial', false],
  [/^Helvetica/i, 'Helvetica, Arial', false],
  [/^(TimesNewRoman|Times-?New|TimesNewRomanPS)/i, '"Times New Roman"', true],
  [/^Times/i, '"Times New Roman", Times', true],
  [/^CourierNew/i, '"Courier New"', false],
  [/^Courier/i, '"Courier New", Courier', false],
  [/^Calibri/i, 'Calibri', false],
  [/^Cambria/i, 'Cambria', true],
  [/^Verdana/i, 'Verdana', false],
  [/^Tahoma/i, 'Tahoma', false],
  [/^Georgia/i, 'Georgia', true],
  [/^Consolas/i, 'Consolas', false],
  [/^SegoeUI/i, '"Segoe UI"', false],
  [/^(MicrosoftYaHei|微软雅黑|MSYH)/i, '"Microsoft YaHei"', false],
  [/^(SimSun|宋体|NSimSun|新宋体|STSong|Song|AdobeSong|MSung|ZhongSong|FZSongS|FZShuSong)/i, 'SimSun, "Songti SC", STSong', true],
  [/^(SimHei|黑体|STHeiti|Heiti|AdobeHeiti|MHei|FZHei)/i, 'SimHei, "Heiti SC", STHeiti', false],
  [/^(KaiTi|楷体|STKaiti|Kaiti|AdobeKaiti|FZKai)/i, 'KaiTi, "Kaiti SC", STKaiti', true],
  [/^(FangSong|仿宋|STFangsong|AdobeFangsong|FZFangSong)/i, 'FangSong, STFangsong', true],
  [/^DengXian|等线/i, 'DengXian', false],
  [/^(SourceHanSans|NotoSansCJK|NotoSansSC|SourceHanSansCN)/i, '"Source Han Sans SC", "Noto Sans CJK SC"', false],
  [/^(SourceHanSerif|NotoSerifCJK|NotoSerifSC)/i, '"Source Han Serif SC", "Noto Serif CJK SC"', true],
  [/^PingFang/i, '"PingFang SC"', false],
  [/^(MS-?Mincho|HeiseiMin|Ryumin|Mincho)/i, '"MS Mincho"', true],
  [/^(MS-?Gothic|HeiseiKakuGo|Gothic)/i, '"MS Gothic"', false],
  [/^Symbol/i, 'serif', true],
  [/^ZapfDingbats/i, 'sans-serif', false],
];

/** GBK 等写进名字里的中文字体名 */
function fixName(s: string) {
  if (!/[\x80-\xff]/.test(s)) return s;
  try {
    const bytes = new Uint8Array([...s].map((c) => c.charCodeAt(0) & 0xff));
    return new TextDecoder('gbk', { fatal: true }).decode(bytes);
  } catch {
    return s;
  }
}

export function cssFamily(baseFont: string, desc?: Dict): { family: string; bold: boolean; italic: boolean } {
  let name = fixName(baseFont).replace(/^[A-Z]{6}\+/, '');
  const familyName = desc?.get('FontFamily');
  const flags = desc?.num('Flags') || 0;
  const weight = desc?.num('FontWeight') || 0;
  const style = name.split(/[-,]/).slice(1).join('');
  const bold = /bold|black|heavy|semibold|demi|w[6-9]\b|medium/i.test(style || name.replace(/^[^A-Z]*[A-Z][a-z]+/, '')) || weight >= 600 || !!(flags & 0x40000);
  const italic = /italic|oblique|slant/i.test(name) || !!(flags & 0x40);
  const base = name.split(/[-,+]/)[0].replace(/(PSMT|MT|PS|Std|Pro)$/i, '');
  for (const [re, fam, serif] of FAMILY_MAP) if (re.test(base) || re.test(name)) return { family: `${fam}, ${serif ? 'serif' : 'sans-serif'}`, bold, italic };
  const serif = (flags & 2) !== 0 || /serif|roman|song|ming|mincho|book|garamond|times/i.test(name);
  const mono = (flags & 1) !== 0 || /mono|courier|consol/i.test(name);
  let fam = familyName instanceof Uint8Array ? latin1(familyName) : base.replace(/([a-z])([A-Z])/g, '$1 $2');
  fam = fam.replace(/["\\]/g, '').trim();
  const generic = mono ? 'monospace' : serif ? 'serif' : 'sans-serif';
  return { family: fam ? `"${fam}", ${generic}` : generic, bold, italic };
}

// ---------------------------------------------------------------- 字体加载

export function loadFont(xref: Resolver, dict: Dict): PdfFont {
  const type = dict.name('Subtype') || 'Type1';
  if (type === 'Type0') return compositeFont(xref, dict);
  return simpleFont(xref, dict, type);
}

function toUnicodeOf(xref: Resolver, dict: Dict): CMap | undefined {
  const tu = dict.get('ToUnicode');
  if (!isStream(tu)) return undefined;
  try {
    const cm = parseCMap(tu.bytes);
    return cm.uni.size ? cm : undefined;
  } catch {
    return undefined;
  }
}

function simpleFont(xref: Resolver, dict: Dict, type: string): PdfFont {
  const baseFont = dict.name('BaseFont') || (type === 'Type3' ? 'Type3' : 'Helvetica');
  const desc = dict.dict('FontDescriptor');
  const flags = desc?.num('Flags') || 0;
  const symbolic = (flags & 4) !== 0 && (flags & 32) === 0;
  const css = cssFamily(baseFont, desc);
  const toUni = toUnicodeOf(xref, dict);
  // 编码：code → 字形名
  const names = new Map<number, string>();
  let base: BaseEncoding = 'StandardEncoding';
  const n = baseFont.replace(/^[A-Z]{6}\+/, '');
  if (/^Symbol/i.test(n)) base = 'Symbol';
  else if (/^ZapfDingbats|Dingbats/i.test(n)) base = 'ZapfDingbats';
  else if (type === 'TrueType' && !symbolic) base = 'WinAnsiEncoding';
  const enc = dict.get('Encoding');
  let hasEncoding = false;
  const applyBase = (nm?: string) => {
    if (nm === 'WinAnsiEncoding' || nm === 'MacRomanEncoding' || nm === 'StandardEncoding' || nm === 'MacExpertEncoding') {
      base = nm;
      hasEncoding = true;
    }
  };
  if (enc instanceof Name) applyBase(enc.name);
  else if (enc instanceof Dict) {
    applyBase(enc.name('BaseEncoding'));
    const diffs = enc.arr('Differences') || [];
    let code = 0;
    for (const d of diffs) {
      const v = d instanceof Ref ? xref.fetch(d) : d;
      if (typeof v === 'number') code = v;
      else if (v instanceof Name) {
        names.set(code++, v.name);
        hasEncoding = true;
      }
    }
  }
  // 嵌入 Type1 的内置编码
  if (!hasEncoding && desc) {
    const ff = desc.get('FontFile');
    if (isStream(ff)) {
      const builtin = type1Encoding(ff.bytes);
      builtin?.forEach((v, k) => names.has(k) || names.set(k, v));
    }
  }
  // 字宽
  const first = dict.num('FirstChar', 0);
  const widthsArr = dict.nums('Widths');
  const missing = desc?.num('MissingWidth', 0) || 0;
  const std = !widthsArr?.length ? standardWidths(baseFont) : undefined;
  const t3 = type === 'Type3';
  const fm = t3 ? dict.nums('FontMatrix') || [0.001, 0, 0, 0.001, 0, 0] : undefined;
  const scale = t3 ? fm[0] : 0.001;
  const procs = t3 ? dict.dict('CharProcs') : undefined;

  const uniCache = new Map<number, string>();
  let noUnicode = !toUni;
  const unicodeOf = (code: number): string => {
    let u = uniCache.get(code);
    if (u !== undefined) return u;
    u = toUni?.uni.get(code);
    if (u === undefined) {
      const nm = names.get(code);
      if (nm) u = glyphToUnicode(nm);
      if (u === undefined && !nm) {
        if (symbolic && base !== 'Symbol' && base !== 'ZapfDingbats' && !hasEncoding) {
          // 符号字体：字符码常直接是 ASCII 或 0xF0xx
          u = code >= 32 && code < 127 ? String.fromCharCode(code) : code >= 0xa0 ? String.fromCharCode(code) : undefined;
        } else u = baseEncodingUnicode(base, code);
      }
    }
    u = u ?? '';
    uniCache.set(code, u);
    return u;
  };
  noUnicode = false;

  return {
    type, baseFont, ...css, vertical: false, noUnicode,
    type3: t3 && procs ? { procs, matrix: fm, resources: dict.dict('Resources') } : undefined,
    decode(s: Uint8Array): Glyph[] {
      const out: Glyph[] = new Array(s.length);
      for (let i = 0; i < s.length; i++) {
        const code = s[i];
        const unicode = unicodeOf(code);
        let w: number;
        if (widthsArr && code >= first && code - first < widthsArr.length) w = widthsArr[code - first];
        else if (std) w = std(unicode || String.fromCharCode(code));
        else w = widthsArr?.length ? missing : missing || (t3 ? 0 : 500);
        out[i] = { code, bytes: 1, unicode, width: w * scale, space: code === 32, glyphName: t3 ? names.get(code) ?? baseGlyphName(code) : undefined };
      }
      return out;
    },
  };
}

/** Type3 无 Differences 时的字形名（按标准编码） */
function baseGlyphName(code: number) {
  return code >= 48 && code <= 57 ? ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'][code - 48] : String.fromCharCode(code);
}

function compositeFont(xref: Resolver, dict: Dict): PdfFont {
  const baseFont = dict.name('BaseFont') || 'Unknown';
  const descendants = dict.arr('DescendantFonts');
  const cidFontRaw = descendants?.[0];
  const cidFont = (cidFontRaw instanceof Ref ? xref.fetch(cidFontRaw) : cidFontRaw) as Dict | undefined;
  const desc = cidFont instanceof Dict ? cidFont.dict('FontDescriptor') : undefined;
  const css = cssFamily(cidFont instanceof Dict ? cidFont.name('BaseFont') || baseFont : baseFont, desc);
  const toUni = toUnicodeOf(xref, dict);

  // 编码 CMap
  const enc = dict.get('Encoding');
  let embedded: CMap | undefined;
  let predefName = 'Identity-H';
  if (enc instanceof Name) predefName = enc.name;
  else if (isStream(enc)) {
    try {
      embedded = parseCMap(enc.bytes);
      embedded.use && (predefName = embedded.use);
      const nm = enc.dict.name('CMapName');
      !embedded.ranges.length && nm && (predefName = nm);
    } catch {}
  }
  const predef = predefinedCMap(predefName);
  const vertical = /-V$/.test(predefName) || !!embedded?.vertical;
  const ranges = embedded?.ranges.length ? embedded.ranges.slice().sort((a, b) => a.bytes - b.bytes) : undefined;
  const split = (s: Uint8Array, i: number): number => {
    if (ranges) {
      for (let n = 1; n <= 4; n++) {
        if (i + n > s.length) break;
        let v = 0;
        for (let k = 0; k < n; k++) v = v * 256 + s[i + k];
        for (const r of ranges) if (r.bytes === n && v >= r.low && v <= r.high) return n;
      }
      return Math.min(ranges[0].bytes, s.length - i) || 1;
    }
    return Math.min(predef.split(s, i), s.length - i) || 1;
  };
  const cidOf = (code: number, bytes: number): number => {
    if (embedded) {
      const c = embedded.cid.get(code);
      if (c !== undefined) return c;
      for (const [lo, hi, start] of embedded.cidRanges) if (code >= lo && code <= hi) return start + code - lo;
    }
    if (/^Identity/.test(predefName) || (!embedded && !predef.uni && !predef.ucs2 && !predef.utf16)) return code;
    // 其它预定义 CMap 没有内置 CID 表：单字节按半角宽度处理
    return bytes === 1 ? -1 : -2;
  };

  // 字宽
  const dw = cidFont instanceof Dict ? cidFont.num('DW', 1000) : 1000;
  const widths = new Map<number, number>();
  const W = cidFont instanceof Dict ? cidFont.arr('W') || [] : [];
  for (let i = 0; i < W.length; ) {
    const a = W[i] instanceof Ref ? xref.fetch(W[i]) : W[i];
    const b = W[i + 1] instanceof Ref ? xref.fetch(W[i + 1]) : W[i + 1];
    if (typeof a !== 'number') break;
    if (Array.isArray(b)) {
      b.forEach((w, k) => typeof w === 'number' && widths.set(a + k, w));
      i += 2;
    } else {
      const w = W[i + 2] instanceof Ref ? xref.fetch(W[i + 2]) : W[i + 2];
      if (typeof b === 'number' && typeof w === 'number' && b - a < 65536) for (let c = a; c <= b; c++) widths.set(c, w);
      i += 3;
    }
  }

  // GID → Unicode 兜底（Identity + 嵌入 TrueType + 无 ToUnicode）
  let gidUni: Map<number, string> | undefined;
  let cidToGid: Uint8Array | undefined;
  const needFallback = !toUni && /^Identity/.test(predefName) && !embedded;
  if (needFallback && desc) {
    const ff2 = desc.get('FontFile2');
    if (isStream(ff2)) {
      try {
        gidUni = trueTypeGidToUnicode(ff2.bytes);
      } catch {}
      const map = cidFont instanceof Dict ? cidFont.get('CIDToGIDMap') : undefined;
      isStream(map) && (cidToGid = map.bytes);
    }
  }
  const noUnicode = needFallback && !gidUni;

  const td16 = (b: Uint8Array) => {
    let r = '';
    for (let i = 0; i + 1 < b.length; i += 2) r += String.fromCharCode((b[i] << 8) | b[i + 1]);
    return r;
  };

  return {
    type: 'Type0', baseFont, ...css, vertical, noUnicode,
    decode(s: Uint8Array): Glyph[] {
      const out: Glyph[] = [];
      for (let i = 0; i < s.length; ) {
        const n = split(s, i);
        let code = 0;
        for (let k = 0; k < n; k++) code = code * 256 + s[i + k];
        const bytes = s.subarray(i, i + n);
        i += n;
        const cid = cidOf(code, n);
        let unicode = toUni?.uni.get(code);
        if (unicode === undefined) {
          if (predef.ucs2 || predef.utf16) unicode = td16(bytes);
          else if (predef.uni) unicode = predef.uni(bytes);
          else if (gidUni && cid >= 0) {
            const gid = cidToGid && cid * 2 + 1 < cidToGid.length ? (cidToGid[cid * 2] << 8) | cidToGid[cid * 2 + 1] : cid;
            unicode = gidUni.get(gid);
          }
        }
        unicode = (unicode ?? '').replace(/\0/g, '');
        let w: number;
        if (cid >= 0) w = widths.get(cid) ?? dw;
        else w = cid === -1 ? 500 : dw;
        out.push({ code, bytes: n, unicode, width: w / 1000, space: n === 1 && code === 32 });
      }
      return out;
    },
  };
}

export type { Stream };
