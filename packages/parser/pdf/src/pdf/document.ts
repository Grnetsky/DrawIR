/**
 * PDF 文档结构：交叉引用表（传统 xref / xref 流 / 对象流 / 增量更新 / 损坏重建）、加密、页面树、可选内容（图层）。
 */
import { createDecryptor, type EncryptInfo, type PdfDecryptor } from './crypt';
import { applyFilters, filterList } from './filters';
import {
  Cmd, Dict, EOF, Lexer, Name, Parser, Ref, Stream, dictOf, indexOf, isCmd, isDict, isName, isStream, lastIndexOf, latin1, textString,
  type Resolver,
} from './primitives';

interface XRefEntry {
  /** 1：文件偏移；2：在对象流里 */
  type: 1 | 2;
  offset: number; // type 1：偏移；type 2：对象流编号
  gen: number; // type 2：流内序号
}

export class XRef implements Resolver {
  private entries = new Map<number, XRefEntry>();
  private cache = new Map<number, any>();
  private objStms = new Map<number, any[]>();
  private fetching = new Set<number>();
  trailer: Dict;
  decryptor?: PdfDecryptor;
  /** 是否经过损坏重建 */
  rebuilt = false;

  constructor(public data: Uint8Array) {}

  init(password?: string) {
    try {
      this.readXRef();
    } catch {
      this.entries.clear();
    }
    if (!this.trailer?.get('Root')) this.rebuild();
    // 加密
    const encRef = this.trailer.getRaw('Encrypt');
    if (encRef) {
      const enc = encRef instanceof Ref ? this.fetch(encRef) : encRef;
      if (enc instanceof Dict) {
        this.cache.clear();
        const id = this.trailer.get('ID');
        const id0 = Array.isArray(id) && id[0] instanceof Uint8Array ? id[0] : new Uint8Array(0);
        this.decryptor = createDecryptor(encryptInfo(enc), id0, password);
        // Encrypt 字典本身不解密
        encRef instanceof Ref && this.cache.set(encRef.num, enc);
      }
    }
  }

  // ------------------------------------------------------------ xref 读取

  private readXRef() {
    const d = this.data;
    const p = lastIndexOf(d, 'startxref', d.length - 9);
    if (p < 0) throw new Error('no startxref');
    const lx = new Lexer(d, p + 9);
    let offset = lx.next();
    if (typeof offset !== 'number') throw new Error('bad startxref');
    const seen = new Set<number>();
    let first = true;
    while (typeof offset === 'number' && !seen.has(offset)) {
      seen.add(offset);
      const trailer = this.readSection(offset);
      if (!trailer) {
        if (first) throw new Error('bad xref');
        break;
      }
      if (first) this.trailer = trailer;
      first = false;
      // 混合文件：XRefStm
      const stm = trailer.getRaw('XRefStm');
      if (typeof stm === 'number' && !seen.has(stm)) {
        seen.add(stm);
        try {
          this.readSection(stm);
        } catch {}
      }
      offset = trailer.getRaw('Prev');
    }
  }

  /** 读取一节 xref（传统表或 xref 流），返回其 trailer */
  private readSection(offset: number): Dict | undefined {
    const d = this.data;
    let pos = offset;
    // 偏移容错：附近搜索 "xref" 或 "obj"
    const lx = new Lexer(d, pos);
    lx.skipWhite();
    pos = lx.pos;
    if (indexOf(d, 'xref', pos, pos + 4) === pos) return this.readTable(pos + 4);
    const parser = new Parser(new Lexer(d, pos), { xref: this, makeStream: (dict, l) => this.makeStream(dict, l, 0, 0, false) });
    const num = parser.getObj();
    const gen = parser.getObj();
    const obj = parser.shift();
    if (typeof num !== 'number' || typeof gen !== 'number' || !isCmd(obj, 'obj')) {
      // 偏移不准：向前后搜索 xref 关键字
      const near = indexOf(d, 'xref', Math.max(0, offset - 64), Math.min(d.length, offset + 64));
      if (near >= 0 && near !== pos) return this.readTable(near + 4);
      return undefined;
    }
    const s = parser.getObj();
    if (!isStream(s) || !isName(s.dict.get('Type'), 'XRef')) return undefined;
    this.readStream(s);
    return s.dict;
  }

  private readTable(pos: number): Dict | undefined {
    const lx = new Lexer(this.data, pos);
    const parser = new Parser(lx, { xref: this });
    while (true) {
      const t = parser.getObj();
      if (isCmd(t, 'trailer')) break;
      if (typeof t !== 'number') {
        if (t === null || t === EOF) return undefined;
        continue;
      }
      const start = t;
      const count = parser.getObj();
      if (typeof count !== 'number') return undefined;
      for (let i = 0; i < count; i++) {
        const off = parser.getObj();
        const gen = parser.getObj();
        const kind = parser.getObj();
        if (typeof off !== 'number' || typeof gen !== 'number' || !(kind instanceof Cmd)) break;
        let num = start + i;
        // 常见错误：首节从 1 开始但写成 0 0
        if (start === 1 && i === 0 && off === 0 && gen === 65535) num = 0;
        if (kind.cmd === 'n' && !this.entries.has(num) && off > 0) this.entries.set(num, { type: 1, offset: off, gen });
        else if (kind.cmd === 'f' && !this.entries.has(num)) this.entries.set(num, null as any);
      }
    }
    const trailer = parser.getObj();
    return trailer instanceof Dict ? trailer : undefined;
  }

  private readStream(s: Stream) {
    const dict = s.dict;
    const w = dict.nums('W') || [1, 2, 1];
    const size = dict.num('Size');
    const index = dict.nums('Index') || [0, size];
    const data = s.bytes;
    const rowLen = w[0] + w[1] + w[2];
    let p = 0;
    const field = (n: number, def: number) => {
      if (!n) return def;
      let v = 0;
      for (let k = 0; k < n; k++) v = v * 256 + data[p++];
      return v;
    };
    for (let i = 0; i + 1 < index.length; i += 2) {
      const start = index[i];
      for (let k = 0; k < index[i + 1] && p + rowLen <= data.length; k++) {
        const type = field(w[0], 1);
        const f2 = field(w[1], 0);
        const f3 = field(w[2], 0);
        const num = start + k;
        if (this.entries.has(num)) continue;
        if (type === 1) this.entries.set(num, { type: 1, offset: f2, gen: f3 });
        else if (type === 2) this.entries.set(num, { type: 2, offset: f2, gen: f3 });
        else this.entries.set(num, null as any);
      }
    }
  }

  /** 扫描整个文件重建 xref（文件损坏或 xref 缺失） */
  private rebuild() {
    this.rebuilt = true;
    this.entries.clear();
    this.cache.clear();
    const d = this.data;
    let trailer: Dict | undefined;
    const roots: Dict[] = [];
    for (let i = indexOf(d, 'obj'); i >= 0; i = indexOf(d, 'obj', i + 3)) {
      // 回溯 "num gen obj"
      let j = i - 1;
      while (j >= 0 && (d[j] === 32 || d[j] === 13 || d[j] === 10 || d[j] === 9)) j--;
      let ge = j;
      while (j >= 0 && d[j] >= 48 && d[j] <= 57) j--;
      if (j === ge) continue;
      const gen = +latin1(d, j + 1, ge + 1);
      while (j >= 0 && (d[j] === 32 || d[j] === 13 || d[j] === 10 || d[j] === 9)) j--;
      ge = j;
      while (j >= 0 && d[j] >= 48 && d[j] <= 57) j--;
      if (j === ge) continue;
      const num = +latin1(d, j + 1, ge + 1);
      if (j >= 0 && d[j] !== 10 && d[j] !== 13 && d[j] !== 32 && d[j] !== 9 && d[j] !== 62 && d[j] !== 0x6a /* endobj */) continue;
      this.entries.set(num, { type: 1, offset: j + 1, gen });
    }
    for (let i = indexOf(d, 'trailer'); i >= 0; i = indexOf(d, 'trailer', i + 7)) {
      try {
        const t = new Parser(new Lexer(d, i + 7), { xref: this }).getObj();
        if (t instanceof Dict && t.has('Root')) trailer = t;
      } catch {}
    }
    // 对象流里的对象与 xref 流
    for (const [num, e] of [...this.entries]) {
      if (!e) continue;
      try {
        const obj = this.fetch(new Ref(num, e.gen));
        if (isStream(obj)) {
          const type = obj.dict.name('Type');
          if (type === 'ObjStm') {
            const n = obj.dict.num('N');
            const first = obj.dict.num('First');
            const lx = new Lexer(obj.bytes, 0, first);
            for (let k = 0; k < n; k++) {
              const on = lx.next();
              lx.next();
              typeof on === 'number' && !this.entries.has(on) && this.entries.set(on, { type: 2, offset: num, gen: k });
            }
          } else if (type === 'XRef' && obj.dict.has('Root')) trailer ||= obj.dict;
        } else if (isDict(obj, 'Catalog')) roots.push(obj);
      } catch {}
    }
    if (!trailer || !trailer.get('Root')) {
      trailer = new Dict(this);
      const root = roots[roots.length - 1];
      if (!root) throw new Error('不是有效的 PDF 文件（找不到文档目录 Catalog）');
      for (const [num, e] of this.entries) if (e && this.cache.get(num) === root) trailer.set('Root', new Ref(num, e.gen));
    }
    this.trailer = trailer;
  }

  // ------------------------------------------------------------ 对象读取

  fetch(ref: Ref): any {
    if (!(ref instanceof Ref)) return ref;
    const num = ref.num;
    if (this.cache.has(num)) return this.cache.get(num);
    const e = this.entries.get(num);
    if (!e) return null;
    if (this.fetching.has(num)) return null; // 循环引用（如 Length 指向自身所在对象）
    this.fetching.add(num);
    let obj: any = null;
    try {
      obj = e.type === 1 ? this.fetchOffset(num, e.offset) : this.fetchCompressed(num, e.offset, e.gen);
    } catch {
      obj = null;
    } finally {
      this.fetching.delete(num);
    }
    // 大流不缓存解码数据，但对象本身缓存
    this.cache.set(num, obj);
    return obj;
  }

  private fetchOffset(num: number, offset: number): any {
    const d = this.data;
    const read = (pos: number) => {
      const lexer = new Lexer(d, pos);
      let gen = 0;
      const parser = new Parser(lexer, {
        xref: this,
        makeStream: (dict, l) => this.makeStream(dict, l, num, gen, true),
        string: this.decryptor ? (s) => this.decryptor.decryptString(s, num, gen) : undefined,
      });
      const n = parser.getObj();
      const g = parser.getObj();
      const kw = parser.shift();
      if (n !== num || typeof g !== 'number' || !isCmd(kw, 'obj')) return undefined;
      gen = g;
      return { obj: parser.getObj() };
    };
    let r = read(offset);
    if (!r && !this.rebuilt) {
      // 偏移错误：在附近找 "num gen obj"
      const key = `${num} `;
      for (let i = Math.max(0, offset - 1024); i < Math.min(d.length, offset + 1024); i++) {
        if (d[i] === key.charCodeAt(0) && indexOf(d, key, i, i + key.length) === i && (i === 0 || !(d[i - 1] >= 48 && d[i - 1] <= 57))) {
          r = read(i);
          if (r) break;
        }
      }
    }
    return r ? r.obj : null;
  }

  private fetchCompressed(num: number, stmNum: number, index: number): any {
    let objs = this.objStms.get(stmNum);
    if (!objs) {
      const stm = this.fetch(new Ref(stmNum, 0));
      if (!isStream(stm)) return null;
      const n = stm.dict.num('N');
      const first = stm.dict.num('First');
      const bytes = stm.bytes;
      const lx = new Lexer(bytes, 0, first);
      const heads: [number, number][] = [];
      for (let k = 0; k < n; k++) {
        const on = lx.next();
        const off = lx.next();
        if (typeof on !== 'number' || typeof off !== 'number') break;
        heads.push([on, off]);
      }
      objs = heads.map(([on, off]) => {
        try {
          return { num: on, obj: new Parser(new Lexer(bytes, first + off), { xref: this }).getObj() };
        } catch {
          return { num: on, obj: null };
        }
      });
      this.objStms.set(stmNum, objs);
      stm.release();
    }
    const hit = objs[index]?.num === num ? objs[index] : objs.find((o) => o.num === num);
    return hit ? hit.obj : null;
  }

  makeStream(dict: Dict, lexer: Lexer, num: number, gen: number, decrypt: boolean): Stream {
    const d = lexer.data;
    let pos = lexer.pos;
    if (d[pos] === 13) pos++;
    if (d[pos] === 10) pos++;
    let length = dict.get('Length');
    let end = typeof length === 'number' && length >= 0 ? pos + length : -1;
    const okEnd = (e: number) => {
      if (e < pos || e > d.length) return false;
      let q = e;
      while (q < d.length && (d[q] === 10 || d[q] === 13 || d[q] === 32 || d[q] === 9)) q++;
      return indexOf(d, 'endstream', q, q + 9) === q;
    };
    if (!okEnd(end)) {
      const e = indexOf(d, 'endstream', pos);
      if (e < 0) end = d.length;
      else {
        end = e;
        if (d[end - 1] === 10) end--;
        if (d[end - 1] === 13) end--;
      }
    }
    lexer.pos = Math.min(d.length, end);
    const after = indexOf(d, 'endstream', lexer.pos, lexer.pos + 20);
    after >= 0 && (lexer.pos = after + 9);
    let raw = d.subarray(pos, end);
    if (decrypt && this.decryptor && !isName(dict.get('Type'), 'XRef')) {
      const identity = filterList(dict).some((f) => f.name === 'Crypt' && (!f.parms || f.parms.name('Name') === 'Identity' || !f.parms.name('Name')));
      const meta = isName(dict.get('Type'), 'Metadata') && !this.decryptor.encryptMetadata;
      identity || meta || (raw = this.decryptor.decryptStream(raw, num, gen));
    }
    return new Stream(dict, raw, decodeStream);
  }
}

function decodeStream(s: Stream): Uint8Array {
  try {
    return applyFilters(s.raw, filterList(s.dict)).data;
  } catch {
    return new Uint8Array(0);
  }
}

function encryptInfo(enc: Dict): EncryptInfo {
  const bytes = (k: string) => {
    const v = enc.get(k);
    return v instanceof Uint8Array ? v : undefined;
  };
  const cf: EncryptInfo['CF'] = {};
  const cfd = enc.dict('CF');
  if (cfd) for (const k of cfd.keys()) {
    const f = cfd.dict(k);
    f && (cf[k] = { CFM: f.name('CFM'), Length: f.get('Length') });
  }
  const em = enc.get('EncryptMetadata');
  return {
    Filter: enc.name('Filter') || '',
    V: enc.num('V'),
    R: enc.num('R'),
    Length: enc.get('Length'),
    O: bytes('O') || new Uint8Array(32),
    U: bytes('U') || new Uint8Array(32),
    OE: bytes('OE'),
    UE: bytes('UE'),
    Perms: bytes('Perms'),
    P: enc.num('P'),
    EncryptMetadata: em !== false,
    StmF: enc.name('StmF'),
    StrF: enc.name('StrF'),
    EFF: enc.name('EFF'),
    CF: cf,
  };
}

// ---------------------------------------------------------------- 页面与文档

export interface PdfPage {
  index: number;
  dict: Dict;
  ref?: Ref;
  resources: Dict;
  /** 用户空间的显示区域 [x0, y0, x1, y1]（CropBox ∩ MediaBox） */
  view: [number, number, number, number];
  /** 顺时针旋转角（0/90/180/270） */
  rotate: number;
  /** 页面标签（PageLabels），没有时为 undefined */
  label?: string;
}

export interface PdfLayerInfo {
  /** OCG 对象编号，即 pen.pdf.layer 与 PdfParseOptions.layers 的键 */
  id: string;
  name: string;
  /** 默认是否显示 */
  visible: boolean;
}

export class PdfDocument {
  xref: XRef;
  catalog: Dict;
  pages: PdfPage[] = [];
  /** OCG 编号 → 信息 */
  layers = new Map<string, PdfLayerInfo>();

  constructor(data: Uint8Array, password?: string) {
    const head = indexOf(data, '%PDF-', 0, Math.min(data.length, 1024));
    if (head < 0 && indexOf(data, ' obj', 0, Math.min(data.length, 4096)) < 0) {
      throw new Error('不是有效的 PDF 文件（缺少 %PDF- 文件头）');
    }
    this.xref = new XRef(data);
    this.xref.init(password);
    const root = this.xref.trailer.get('Root');
    if (!(root instanceof Dict)) throw new Error('不是有效的 PDF 文件（找不到文档目录 Catalog）');
    this.catalog = root;
    this.readPages();
    this.readLayers();
  }

  private readPages() {
    const visited = new Set<any>();
    const walk = (node: any, ref: Ref | undefined, inherit: { res?: Dict; media?: number[]; crop?: number[]; rotate?: number }, depth: number) => {
      if (!(node instanceof Dict) || depth > 64 || visited.has(node)) return;
      visited.add(node);
      const res = node.dict('Resources') || inherit.res;
      const media = node.nums('MediaBox') || inherit.media;
      const crop = node.nums('CropBox') || inherit.crop;
      const rot = node.get('Rotate');
      const rotate = typeof rot === 'number' ? rot : inherit.rotate;
      const kids = node.arr('Kids');
      const type = node.name('Type');
      if (kids && type !== 'Page') {
        for (const k of kids) walk(k instanceof Ref ? this.xref.fetch(k) : k, k instanceof Ref ? k : undefined, { res, media, crop, rotate }, depth + 1);
        return;
      }
      if (type === 'Pages' && !kids) return;
      this.pages.push(this.makePage(node, ref, res, media, crop, rotate));
    };
    walk(this.catalog.get('Pages'), this.catalog.getRaw('Pages'), {}, 0);
    this.readLabels();
  }

  private makePage(dict: Dict, ref: Ref | undefined, res: Dict | undefined, media: number[] | undefined, crop: number[] | undefined, rotate: number | undefined): PdfPage {
    const norm = (b?: number[]) => (b && b.length >= 4 ? ([Math.min(b[0], b[2]), Math.min(b[1], b[3]), Math.max(b[0], b[2]), Math.max(b[1], b[3])] as [number, number, number, number]) : undefined);
    const m = norm(media) || [0, 0, 612, 792];
    const c = norm(crop);
    let view: [number, number, number, number] = m;
    if (c) {
      const v: [number, number, number, number] = [Math.max(m[0], c[0]), Math.max(m[1], c[1]), Math.min(m[2], c[2]), Math.min(m[3], c[3])];
      v[2] > v[0] && v[3] > v[1] && (view = v);
    }
    let r = Math.round((rotate || 0) / 90) * 90;
    r = ((r % 360) + 360) % 360;
    return { index: this.pages.length, dict, ref, resources: res || new Dict(this.xref), view, rotate: r };
  }

  /** 页面标签（如 i, ii, 1, 2, A-1） */
  private readLabels() {
    const tree = this.catalog.dict('PageLabels');
    if (!tree) return;
    const ranges: [number, Dict][] = [];
    const walk = (node: Dict, depth: number) => {
      if (depth > 32) return;
      const nums = node.arr('Nums');
      if (nums) for (let i = 0; i + 1 < nums.length; i += 2) {
        const d = dictOf(this.xref.fetch(nums[i + 1]));
        typeof nums[i] === 'number' && d && ranges.push([nums[i], d]);
      }
      for (const k of node.arr('Kids') || []) {
        const kd = dictOf(this.xref.fetch(k));
        kd && walk(kd, depth + 1);
      }
    };
    walk(tree, 0);
    ranges.sort((a, b) => a[0] - b[0]);
    if (!ranges.length) return;
    for (const p of this.pages) {
      let r: [number, Dict] | undefined;
      for (const x of ranges) if (x[0] <= p.index) r = x;
      if (!r) continue;
      const [start, d] = r;
      const n = d.num('St', 1) + p.index - start;
      const prefix = textString(d.get('P'));
      const style = d.name('S');
      let s = '';
      if (style === 'D') s = String(n);
      else if (style === 'R' || style === 'r') s = roman(n, style === 'r');
      else if (style === 'A' || style === 'a') {
        const ch = String.fromCharCode((style === 'A' ? 65 : 97) + ((n - 1) % 26));
        s = ch.repeat(Math.floor((n - 1) / 26) + 1);
      }
      p.label = prefix + s;
    }
  }

  private readLayers() {
    const oc = this.catalog.dict('OCProperties');
    if (!oc) return;
    const d = oc.dict('D');
    const base = d?.name('BaseState') || 'ON';
    const off = new Set<string>();
    const on = new Set<string>();
    for (const r of d?.arr('OFF') || []) r instanceof Ref && off.add(String(r.num));
    for (const r of d?.arr('ON') || []) r instanceof Ref && on.add(String(r.num));
    for (const r of oc.arr('OCGs') || []) {
      if (!(r instanceof Ref)) continue;
      const g = this.xref.fetch(r);
      if (!(g instanceof Dict)) continue;
      const id = String(r.num);
      const visible = base === 'OFF' ? on.has(id) : !off.has(id);
      this.layers.set(id, { id, name: textString(g.get('Name')) || `Layer ${id}`, visible });
    }
  }
}

function roman(n: number, lower: boolean) {
  const t: [number, string][] = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
  let s = '';
  for (const [v, c] of t) while (n >= v) (s += c), (n -= v);
  return lower ? s.toLowerCase() : s;
}

export { decodeStream };
