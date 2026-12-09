/**
 * PDF 基本对象与词法/语法解析。
 *
 * 对象模型：
 * - null / boolean / number：JS 原生值
 * - 字符串：Uint8Array（原始字节，按需再解码）
 * - 名字：Name（驻留，可用 === 比较）
 * - 数组：JS 数组；字典：Dict；间接引用：Ref；流：Stream
 * - 内容流里的操作符：Cmd（驻留）
 */

export class Name {
  private static cache = new Map<string, Name>();
  private constructor(readonly name: string) {}
  static get(name: string): Name {
    let n = Name.cache.get(name);
    n || Name.cache.set(name, (n = new Name(name)));
    return n;
  }
  toString() {
    return '/' + this.name;
  }
}

export class Cmd {
  private static cache = new Map<string, Cmd>();
  private constructor(readonly cmd: string) {}
  static get(cmd: string): Cmd {
    let c = Cmd.cache.get(cmd);
    c || Cmd.cache.set(cmd, (c = new Cmd(cmd)));
    return c;
  }
}

export class Ref {
  constructor(readonly num: number, readonly gen: number) {}
  toString() {
    return `${this.num}R${this.gen || ''}`;
  }
}

/** 解析间接引用的上下文（XRef 实现） */
export interface Resolver {
  fetch(ref: Ref): any;
}

export class Dict {
  map = new Map<string, any>();
  constructor(public xref?: Resolver) {}

  /** 取值并解析间接引用；多个键名依次尝试（缩写名，如内联图片） */
  get(...keys: string[]): any {
    for (const k of keys) {
      const v = this.map.get(k);
      if (v !== undefined) return v instanceof Ref && this.xref ? this.xref.fetch(v) : v;
    }
    return undefined;
  }
  /** 取原始值（不解析引用） */
  getRaw(key: string): any {
    return this.map.get(key);
  }
  has(key: string) {
    return this.map.has(key);
  }
  set(key: string, v: any) {
    this.map.set(key, v);
  }
  keys() {
    return [...this.map.keys()];
  }
  num(key: string, def = 0): number {
    const v = this.get(key);
    return typeof v === 'number' ? v : def;
  }
  name(key: string): string | undefined {
    const v = this.get(key);
    return v instanceof Name ? v.name : undefined;
  }
  dict(key: string): Dict | undefined {
    const v = this.get(key);
    return v instanceof Dict ? v : v instanceof Stream ? v.dict : undefined;
  }
  arr(key: string): any[] | undefined {
    const v = this.get(key);
    return Array.isArray(v) ? v : undefined;
  }
  /** 数字数组（元素可能是引用） */
  nums(key: string): number[] | undefined {
    const v = this.arr(key);
    return v?.map((x) => {
      const r = x instanceof Ref && this.xref ? this.xref.fetch(x) : x;
      return typeof r === 'number' ? r : 0;
    });
  }
}

export class Stream {
  /** 解码后的数据缓存 */
  private decoded?: Uint8Array;
  constructor(
    public dict: Dict,
    /** 原始（已解密，未解码）数据 */
    public raw: Uint8Array,
    public decode: (s: Stream) => Uint8Array,
  ) {}
  get bytes(): Uint8Array {
    return (this.decoded ||= this.decode(this));
  }
  /** 释放解码缓存（大图片用完即释放） */
  release() {
    this.decoded = undefined;
  }
}

export const isName = (v: any, name?: string): v is Name => v instanceof Name && (name === undefined || v.name === name);
export const isCmd = (v: any, cmd?: string): v is Cmd => v instanceof Cmd && (cmd === undefined || v.cmd === cmd);
export const isDict = (v: any, type?: string): v is Dict => v instanceof Dict && (type === undefined || isName(v.get('Type'), type));
export const isStream = (v: any): v is Stream => v instanceof Stream;
export const isString = (v: any): v is Uint8Array => v instanceof Uint8Array;
export const dictOf = (v: any): Dict | undefined => (v instanceof Dict ? v : v instanceof Stream ? v.dict : undefined);

// ---------------------------------------------------------------- 词法

/** 字符分类：0 普通，1 空白，2 分隔符 */
const CHAR_TYPE = new Uint8Array(256);
for (const c of [0, 9, 10, 12, 13, 32]) CHAR_TYPE[c] = 1;
for (const c of '()<>[]{}/%') CHAR_TYPE[c.charCodeAt(0)] = 2;

export const isWhite = (c: number) => CHAR_TYPE[c] === 1;
export const isRegular = (c: number) => CHAR_TYPE[c] === 0;

const EOF = Symbol('EOF');
export type Token = any;
export { EOF };

function hexVal(c: number) {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 65 && c <= 70) return c - 55;
  if (c >= 97 && c <= 102) return c - 87;
  return -1;
}

export function latin1(bytes: Uint8Array, start = 0, end = bytes.length): string {
  let s = '';
  for (let i = start; i < end; i += 8192) s += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(end, i + 8192)) as any);
  return s;
}

/** 词法分析器：直接在字节数组上扫描 */
export class Lexer {
  pos: number;
  constructor(public data: Uint8Array, start = 0, public end = data.length) {
    this.pos = start;
  }

  skipWhite() {
    const d = this.data;
    while (this.pos < this.end) {
      const c = d[this.pos];
      if (c === 37) {
        // 注释到行尾
        while (this.pos < this.end && d[this.pos] !== 10 && d[this.pos] !== 13) this.pos++;
      } else if (CHAR_TYPE[c] === 1) this.pos++;
      else break;
    }
  }

  /** 读一个记号：数字、字符串、名字、Cmd（含 [ ] << >> { } 与关键字） */
  next(): Token {
    this.skipWhite();
    const d = this.data;
    if (this.pos >= this.end) return EOF;
    const c = d[this.pos];
    // 数字
    if ((c >= 48 && c <= 57) || c === 43 || c === 45 || c === 46) {
      const n = this.number();
      if (n !== undefined) return n;
    }
    switch (c) {
      case 40: // (
        return this.literalString();
      case 47: // /
        return this.name();
      case 91: // [
        this.pos++;
        return Cmd.get('[');
      case 93:
        this.pos++;
        return Cmd.get(']');
      case 123:
        this.pos++;
        return Cmd.get('{');
      case 125:
        this.pos++;
        return Cmd.get('}');
      case 60: // <
        if (d[this.pos + 1] === 60) {
          this.pos += 2;
          return Cmd.get('<<');
        }
        return this.hexString();
      case 62:
        if (d[this.pos + 1] === 62) {
          this.pos += 2;
          return Cmd.get('>>');
        }
        this.pos++;
        return Cmd.get('>');
      case 41: // 孤立的 ) 跳过
        this.pos++;
        return this.next();
    }
    // 关键字
    const start = this.pos;
    while (this.pos < this.end && CHAR_TYPE[d[this.pos]] === 0) this.pos++;
    if (this.pos === start) {
      this.pos++;
      return this.next();
    }
    const word = latin1(d, start, this.pos);
    if (word === 'true') return true;
    if (word === 'false') return false;
    if (word === 'null') return null;
    return Cmd.get(word);
  }

  private number(): number | undefined {
    const d = this.data;
    let p = this.pos;
    let sign = 1;
    if (d[p] === 43 || d[p] === 45) {
      d[p] === 45 && (sign = -1);
      p++;
      // 容错：连续符号 "--5"
      while (d[p] === 45 || d[p] === 43) p++;
    }
    let v = 0;
    let digits = 0;
    while (p < this.end && d[p] >= 48 && d[p] <= 57) {
      v = v * 10 + d[p++] - 48;
      digits++;
    }
    if (d[p] === 46) {
      p++;
      let f = 0.1;
      while (p < this.end && d[p] >= 48 && d[p] <= 57) {
        v += (d[p++] - 48) * f;
        f /= 10;
        digits++;
      }
    }
    if (!digits) {
      // 只有符号/小数点：当作 0（容错）
      if (p > this.pos && (p >= this.end || CHAR_TYPE[d[p]] !== 0)) {
        this.pos = p;
        return 0;
      }
      return undefined;
    }
    // 科学计数（非标准，部分生成器会写）
    if ((d[p] === 101 || d[p] === 69) && ((d[p + 1] >= 48 && d[p + 1] <= 57) || d[p + 1] === 45 || d[p + 1] === 43)) {
      let q = p + 1;
      let es = 1;
      if (d[q] === 45 || d[q] === 43) {
        d[q] === 45 && (es = -1);
        q++;
      }
      let e = 0;
      while (q < this.end && d[q] >= 48 && d[q] <= 57) e = e * 10 + d[q++] - 48;
      v *= Math.pow(10, es * e);
      p = q;
    }
    this.pos = p;
    return sign * v;
  }

  private name(): Name {
    const d = this.data;
    this.pos++;
    const start = this.pos;
    let hasHex = false;
    while (this.pos < this.end && CHAR_TYPE[d[this.pos]] === 0) {
      d[this.pos] === 35 && (hasHex = true);
      this.pos++;
    }
    if (!hasHex) return Name.get(latin1(d, start, this.pos));
    const bytes: number[] = [];
    for (let i = start; i < this.pos; i++) {
      if (d[i] === 35 && hexVal(d[i + 1]) >= 0 && hexVal(d[i + 2]) >= 0) {
        bytes.push(hexVal(d[i + 1]) * 16 + hexVal(d[i + 2]));
        i += 2;
      } else bytes.push(d[i]);
    }
    // 名字里的 UTF-8（图层名等）
    let s: string;
    try {
      s = new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes));
    } catch {
      s = String.fromCharCode(...bytes);
    }
    return Name.get(s);
  }

  private literalString(): Uint8Array {
    const d = this.data;
    this.pos++;
    const out: number[] = [];
    let depth = 1;
    while (this.pos < this.end) {
      let c = d[this.pos++];
      if (c === 40) depth++;
      else if (c === 41) {
        if (--depth === 0) break;
      } else if (c === 92) {
        c = d[this.pos++];
        switch (c) {
          case 110: out.push(10); continue;
          case 114: out.push(13); continue;
          case 116: out.push(9); continue;
          case 98: out.push(8); continue;
          case 102: out.push(12); continue;
          case 13:
            d[this.pos] === 10 && this.pos++;
            continue;
          case 10:
            continue;
        }
        if (c >= 48 && c <= 55) {
          let v = c - 48;
          for (let k = 0; k < 2 && d[this.pos] >= 48 && d[this.pos] <= 55; k++) v = v * 8 + d[this.pos++] - 48;
          out.push(v & 0xff);
          continue;
        }
        out.push(c);
        continue;
      }
      out.push(c);
    }
    return new Uint8Array(out);
  }

  private hexString(): Uint8Array {
    const d = this.data;
    this.pos++;
    const out: number[] = [];
    let hi = -1;
    while (this.pos < this.end) {
      const c = d[this.pos++];
      if (c === 62) break;
      const v = hexVal(c);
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
}

// ---------------------------------------------------------------- 语法

export interface ParserHooks {
  xref?: Resolver;
  /** 解析流对象（读取流数据）；返回 undefined 表示不是流 */
  makeStream?(dict: Dict, lexer: Lexer): Stream | undefined;
  /** 字符串后处理（解密） */
  string?(s: Uint8Array): Uint8Array;
  /** 内容流：不识别 "n g R" 引用 */
  noRef?: boolean;
}

/** 对象解析器：在 Lexer 之上构造数组、字典、引用 */
export class Parser {
  private buf: Token[] = [];
  constructor(public lexer: Lexer, public hooks: ParserHooks = {}) {}

  peek(): Token {
    this.buf.length || this.buf.push(this.lexer.next());
    return this.buf[0];
  }
  shift(): Token {
    return this.buf.length ? this.buf.shift() : this.lexer.next();
  }

  /** 读一个完整对象（数组、字典、引用、流） */
  getObj(depth = 0): any {
    const t = this.shift();
    if (t instanceof Cmd) {
      switch (t.cmd) {
        case '[': {
          const arr: any[] = [];
          while (true) {
            const p = this.peek();
            if (p === EOF) break;
            if (p instanceof Cmd && p.cmd === ']') {
              this.shift();
              break;
            }
            if (p instanceof Cmd && (p.cmd === '>>' || p.cmd === 'endobj')) break;
            arr.push(this.getObj(depth + 1));
          }
          return arr;
        }
        case '<<': {
          const dict = new Dict(this.hooks.xref);
          while (true) {
            const k = this.peek();
            if (k === EOF) break;
            if (k instanceof Cmd && k.cmd === '>>') {
              this.shift();
              break;
            }
            if (k instanceof Cmd && (k.cmd === 'endobj' || k.cmd === 'stream')) break;
            this.shift();
            if (!(k instanceof Name)) continue; // 容错：跳过非名字键
            const nx = this.peek();
            if (nx instanceof Cmd && nx.cmd === '>>') break;
            dict.set(k.name, this.getObj(depth + 1));
          }
          // 流
          const nx = this.peek();
          if (nx instanceof Cmd && nx.cmd === 'stream' && this.hooks.makeStream) {
            // 流数据从 "stream" 关键字后的换行开始：丢弃预读缓冲，直接从 lexer 位置读取
            this.buf = [];
            const s = this.hooks.makeStream(dict, this.lexer);
            if (s) return s;
          }
          return dict;
        }
      }
      return t;
    }
    if (typeof t === 'number' && !this.hooks.noRef && Number.isInteger(t) && t >= 0) {
      // 可能是引用 "n g R"
      const g = this.peek();
      if (typeof g === 'number' && Number.isInteger(g)) {
        this.shift();
        const r = this.peek();
        if (r instanceof Cmd && r.cmd === 'R') {
          this.shift();
          return new Ref(t, g);
        }
        this.buf.unshift(g); // 回退
      }
      return t;
    }
    if (t instanceof Uint8Array && this.hooks.string) return this.hooks.string(t);
    return t === EOF ? null : t;
  }
}

/** 字节数组中从 from 开始查找 ASCII 串 */
export function indexOf(data: Uint8Array, s: string, from = 0, to = data.length): number {
  const n = s.length;
  const c0 = s.charCodeAt(0);
  outer: for (let i = from; i <= to - n; i++) {
    if (data[i] !== c0) continue;
    for (let k = 1; k < n; k++) if (data[i + k] !== s.charCodeAt(k)) continue outer;
    return i;
  }
  return -1;
}

export function lastIndexOf(data: Uint8Array, s: string, from = data.length - s.length): number {
  const n = s.length;
  outer: for (let i = Math.min(from, data.length - n); i >= 0; i--) {
    for (let k = 0; k < n; k++) if (data[i + k] !== s.charCodeAt(k)) continue outer;
    return i;
  }
  return -1;
}

/** PDF 文本字符串（PDFDocEncoding / UTF-16BE BOM / UTF-8 BOM）→ JS 字符串 */
export function textString(v: any): string {
  if (v instanceof Name) return v.name;
  if (!(v instanceof Uint8Array)) return typeof v === 'number' ? String(v) : '';
  if (v[0] === 0xfe && v[1] === 0xff) {
    let s = '';
    for (let i = 2; i + 1 < v.length; i += 2) s += String.fromCharCode((v[i] << 8) | v[i + 1]);
    return s;
  }
  if (v[0] === 0xef && v[1] === 0xbb && v[2] === 0xbf) return new TextDecoder('utf-8').decode(v.subarray(3));
  // PDFDocEncoding 与 Latin-1 在常用范围一致；中文文件常把 GBK 直接写进字符串
  let high = false;
  for (const b of v) if (b >= 0x80) high = true;
  if (high) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(v);
    } catch {}
    try {
      return new TextDecoder('gbk', { fatal: true }).decode(v);
    } catch {}
  }
  return latin1(v);
}
