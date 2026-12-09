/**
 * PDF → 单元树（Leaf / Group，Leaf = IR 项 + 旁路信息）。
 *
 * 阶段 0 调研结论：
 * 1. 容器：PDF 对象文件（传统 xref / xref 流 / 对象流 / 增量更新），流过滤器 Flate/LZW/A85/AHx/RL，
 *    加密 RC4 / AES-128 / AES-256（标准安全处理器）。格式不对时抛出可读错误。
 * 2. 页面：页面树（属性继承 Resources/MediaBox/CropBox/Rotate），多页横排（pageGap），pageList 记录位置。
 * 3. 坐标：用户空间单位为点（1/72 英寸），Y 向上，原点在 MediaBox 左下；显示区域取 CropBox ∩ MediaBox，
 *    页面 /Rotate 顺时针旋转。pageM = 平移缩放 × 旋转 × [1,0,0,-1,-x0,y1]，一次换算到画布坐标。
 * 4. 变换：cm 操作符右乘 CTM（新 CTM = M × CTM），Form XObject 的 /Matrix，文字矩阵 Tm，Type3 FontMatrix，
 *    图案矩阵（相对其所在内容流的缺省空间）。全部用 multiplyMatrix 链乘，几何经 VectorPathBuilder 换算。
 * 5. 几何：m/l/c/v/y/h/re，只有直线和三次贝塞尔。
 * 6. 样式：描边/填充颜色（DeviceGray/RGB/CMYK、ICC、Indexed、Separation/DeviceN、Lab，统一转 sRGB）、
 *    线宽（0 = 最细线 → px:1）、端点、连接、虚线、透明度 CA/ca（ExtGState）、填充规则 nonzero/evenodd；
 *    图案：渐变图案（轴向/径向 → IR 渐变）、平铺图案（单元作为共享几何，多次引用并裁剪到路径）。
 * 7. 文字：字符码 → Unicode（ToUnicode / 编码 + 字形名 / 预定义 CMap / TrueType cmap），字宽来自 /Widths、/W；
 *    同一基线上连续字形合并成一行文字项（锚点在基线左端），字号与旋转由文字渲染矩阵求得。
 *    Type3 字体按字形过程绘制成路径。不提取嵌入字体的字形轮廓（用同名系统字体显示）。
 * 8. 复用：Form XObject 每次展开（受调用处图形状态影响），平铺图案单元用共享几何 {t:'r'}。
 * 9. 层级：Form XObject、可选内容（图层）标记内容 → 组合；粒度 'layer' 按 OCG 合并。
 * 10. 连线：PDF 没有连线语义。
 * 11. 图片：图片 XObject / 内联图片 → PNG（软蒙版、颜色键蒙版、模板蒙版）或原样 JPEG；readPdfImages + imageUrls。
 * 12. 不支持：软蒙版（SMask 透明组）、混合模式、文字裁剪模式、函数型与网格渐变（退化为代表色）、
 *     JPX/JBIG2/CCITT 图片、虚线相位、渐变 Extend=false 的截断。计入 stats.unsupported。
 */
import {
  accumulatePathBox, applyMatrix, BoxAccumulator, createGeom, IDENTITY, invertMatrix, isGradient, matrixScale, multiplyMatrix, pathItem, transformBox,
  VectorPathBuilder, type VectorBox, type VectorGeom, type VectorGradient, type VectorItem, type VectorMatrix, type VectorPathItem, type VectorStyle,
  type VectorTextItem,
} from '@drawir/core';
import { DeviceCMYK, DeviceGray, DeviceRGB, parseColorSpace, type ColorSpace } from './pdf/color';
import { readContent, type InlineImage } from './pdf/content';
import { PdfDocument, type PdfPage } from './pdf/document';
import { loadFont, type PdfFont } from './pdf/fonts';
import { dataUrl, decodeImage, ImageError, type DecodedImage } from './pdf/image';
import { Dict, Name, Ref, Stream, dictOf, isName, isStream, isString, textString } from './pdf/primitives';
import { parseShading, type Stop01 } from './pdf/shading';
import type { PdfPageInfo, PdfParseOptions, PdfParseStats, PdfPenInfo } from './types';
import { now, rgbaCss, s8 } from './util';

/** 相对图元框的渐变（Converter 绑定到图元渐变用） */
export interface PenGradient {
  type: 'linear' | 'radial';
  x0: number; y0: number; x1: number; y1: number;
  /** 径向半径（画布像素） */
  r: number;
  stops: { i: number; c: [number, number, number, number] }[];
}

/** 原生文字图元描述（与版本无关） */
export interface PdfTextBox {
  x: number; y: number; width: number; height: number;
  rotate?: number;
  lineHeight: number;
  align: 'left' | 'center' | 'right';
  valign: 'top' | 'middle' | 'bottom';
  wrap: boolean;
}

export interface PdfLeaf {
  kind: 'leaf';
  info: PdfPenInfo;
  name?: string;
  items: VectorItem[];
  grads: (PenGradient | undefined)[];
  boxes: (PdfTextBox | undefined)[];
  box?: { x: number; y: number; w: number; h: number };
  /** 锁定（页面底色） */
  locked?: boolean;
}
export interface PdfGroup { kind: 'group'; info: PdfPenInfo; name?: string; children: PdfUnit[] }
export type PdfUnit = PdfLeaf | PdfGroup;

export interface PdfTree {
  pages: PdfUnit[][];
  pageList: PdfPageInfo[];
  vectors: Record<string, VectorGeom>;
  stats: PdfParseStats;
  /** 图片键 → 解码结果（readPdfImages 用） */
  images: Map<string, PdfImageEntry>;
}

export interface PdfImageEntry {
  key: string;
  image: DecodedImage;
  uses: number;
  name: string;
}

export function resolveOptions(o: PdfParseOptions = {}) {
  return {
    pageGap: 40, scale: 96 / 72, origin: { x: 0, y: 0 }, granularity: 'node' as 'node' | 'layer' | 'page', group: true, editable: true, images: true,
    pageBorder: false, pageBackground: '#ffffff' as string | false, annotations: true, mergePaths: true, type3: 'text' as 'text' | 'path', ...o,
  };
}
export type ResolvedOptions = ReturnType<typeof resolveOptions>;

export function unitItems(u: PdfUnit): VectorItem[] {
  return u.kind === 'leaf' ? u.items : u.children.flatMap(unitItems);
}

// ---------------------------------------------------------------- 内部状态

interface Paint {
  cs: ColorSpace;
  comps: number[];
  /** 图案对象（Dict 或 Stream） */
  pattern?: any;
  patternRef?: string;
  /** 平铺图案单元内的无色绘制：'$fg' */
  fixed?: string;
}

interface Clip {
  id: number;
  d: number[];
  rule?: 'evenodd';
  box: VectorBox;
  rect: boolean;
}

interface GState {
  ctm: VectorMatrix;
  fill: Paint;
  stroke: Paint;
  lw: number;
  cap: number;
  join: number;
  dash: number[];
  ca: number;
  CA: number;
  clips: Clip[];
  font?: PdfFont;
  fontSize: number;
  tc: number;
  tw: number;
  th: number;
  tl: number;
  rise: number;
  mode: number;
}

interface Ctx {
  resources: Dict;
  /** 图案缺省空间 → 画布 */
  base: VectorMatrix;
  depth: number;
  /** d1 字形 / 无色平铺单元：忽略颜色操作 */
  uncolored?: boolean;
}

interface Marker {
  hidden: boolean;
  /** /ActualText 替换文本：首个字形输出替换文本，其余字形不输出文字 */
  actual?: string;
  used?: boolean;
  layer?: string;
  frame: boolean;
}

interface AddOpts {
  clips: Clip[];
  grad?: PenGradient;
  box?: PdfTextBox;
  /** 可合并路径的样式键 */
  merge?: string;
  type: PdfPenInfo['type'];
  name?: string;
  image?: string;
}

interface Sink {
  add(item: VectorItem, opts: AddOpts): void;
}

interface Frame {
  info: PdfPenInfo;
  name?: string;
  units: PdfUnit[];
}

interface TextRun {
  key: string;
  item: VectorTextItem;
  ux: number;
  uy: number;
  /** 下一个字形的预期起点（画布） */
  ex: number;
  ey: number;
  /** 起点 */
  sx: number;
  sy: number;
  h: number;
  clips: Clip[];
  hasText: boolean;
}

const EPS = 0.5;
const MAX_ITEM_D = 200_000;

// ---------------------------------------------------------------- 组装

/** 把绘制结果组织成单元树：'node' 粒度按 Form / 图层成组、同样式路径合并；'layer' / 'page' 合并成大图元 */
class Assembler implements Sink {
  frames: Frame[];
  private open: { leaf: PdfLeaf; key: string; frame: Frame } | null = null;
  private big = new Map<string, PdfLeaf>();
  /** item → 可合并样式键 / 裁剪键 */
  private styleKey = new WeakMap<object, string>();
  private clipKey = new WeakMap<object, string>();

  constructor(private ir: PdfToIR, private page: number, private gran: 'node' | 'layer' | 'page', private mergePaths: boolean) {
    this.frames = [{ info: { page }, units: [] }];
  }

  get layer() {
    return this.ir.currentLayer();
  }

  pushFrame(info: PdfPenInfo, name?: string) {
    this.open = null;
    this.gran === 'node' && this.frames.push({ info, name, units: [] });
  }

  popFrame() {
    this.open = null;
    if (this.gran !== 'node' || this.frames.length <= 1) return;
    const f = this.frames.pop()!;
    const parent = this.frames[this.frames.length - 1];
    if (f.units.length > 1) parent.units.push({ kind: 'group', info: f.info, name: f.name, children: f.units });
    else parent.units.push(...f.units);
  }

  /** 关闭可合并的路径图元（有其它内容插入时） */
  breakMerge() {
    this.open = null;
  }

  units(): PdfUnit[] {
    while (this.frames.length > 1) this.popFrame();
    return this.frames[0].units;
  }

  private newLeaf(opts: AddOpts): PdfLeaf {
    const layer = this.layer;
    const info: PdfPenInfo = { page: this.page, type: opts.type };
    layer && (info.layer = layer);
    opts.image && (info.image = opts.image);
    const leaf: PdfLeaf = { kind: 'leaf', info, items: [], grads: [], boxes: [] };
    opts.name && (leaf.name = opts.name);
    return leaf;
  }

  add(item: VectorItem, opts: AddOpts) {
    let leaf: PdfLeaf;
    if (this.gran !== 'node') {
      const key = this.gran === 'page' ? '' : this.layer || '';
      leaf = this.big.get(key)!;
      if (!leaf) {
        leaf = this.newLeaf({ ...opts, type: this.gran === 'page' ? 'page' : 'layer', name: this.gran === 'layer' ? this.ir.layerName(key) : undefined });
        this.big.set(key, leaf);
        this.frames[0].units.push(leaf);
      }
    } else {
      const frame = this.frames[this.frames.length - 1];
      const key = opts.merge !== undefined && this.mergePaths ? `${opts.merge}|${clipsKey(opts.clips)}|${this.layer || ''}` : undefined;
      if (key && this.open && this.open.key === key && this.open.frame === frame) leaf = this.open.leaf;
      else {
        leaf = this.newLeaf(opts);
        frame.units.push(leaf);
        this.open = key ? { leaf, key, frame } : null;
      }
    }
    this.append(leaf, item, opts);
  }

  private append(leaf: PdfLeaf, item: VectorItem, opts: AddOpts) {
    const sk = opts.merge && this.mergePaths ? opts.merge : undefined;
    sk && this.styleKey.set(item, sk);
    if (!opts.clips.length) {
      if (!this.mergeInto(leaf.items, item, sk)) {
        leaf.items.push(item);
        leaf.grads.push(opts.grad);
        leaf.boxes.push(opts.box);
      }
      return;
    }
    const ck = clipsKey(opts.clips);
    const last = leaf.items[leaf.items.length - 1];
    if (last && last.t === 'c' && this.clipKey.get(last) === ck) {
      let inner = last;
      while (inner.items.length === 1 && inner.items[0].t === 'c' && this.clipKey.get(inner.items[0]) === undefined) inner = inner.items[0] as any;
      this.mergeInto(inner.items, item, sk) || inner.items.push(item);
      return;
    }
    // 由外到内嵌套
    let wrapped: VectorItem = item;
    for (let i = opts.clips.length - 1; i >= 0; i--) {
      const c = opts.clips[i];
      const w: any = { t: 'c', d: c.d, items: [wrapped] };
      c.rule && (w.rule = c.rule);
      wrapped = w;
    }
    this.clipKey.set(wrapped, ck);
    leaf.items.push(wrapped);
    leaf.grads.push(undefined);
    leaf.boxes.push(undefined);
  }

  /** 与上一个同样式路径项合并路径数据 */
  private mergeInto(items: VectorItem[], item: VectorItem, sk?: string): boolean {
    if (!sk || item.t !== 'p') return false;
    const last = items[items.length - 1];
    if (!last || last.t !== 'p' || this.styleKey.get(last) !== sk || last.d.length + item.d.length > MAX_ITEM_D) return false;
    // 复制一份，避免修改共享数组
    if (!Object.prototype.hasOwnProperty.call(last, '__own')) {
      last.d = last.d.slice();
      Object.defineProperty(last, '__own', { value: true, enumerable: false });
    }
    for (let i = 0; i < item.d.length; i++) last.d.push(item.d[i]);
    return true;
  }
}

/** 平铺图案单元：只收集 IR 项（单元内的裁剪忽略） */
class Collector implements Sink {
  items: VectorItem[] = [];
  add(item: VectorItem) {
    this.items.push(item);
  }
}

const clipsKey = (clips: Clip[]) => clips.map((c) => c.id).join(',');

// ---------------------------------------------------------------- 解释器

export class PdfToIR {
  private opts: ResolvedOptions;
  private doc!: PdfDocument;
  private vectors: Record<string, VectorGeom> = {};
  private defIds = new Map<string, string | null>();
  private defPrefix = s8();
  private fonts = new Map<any, PdfFont>();
  private images = new Map<string, PdfImageEntry>();
  private imageNames = new Map<string, string>();
  private page = 0;
  private pageM: VectorMatrix = IDENTITY;
  private pageClip?: Clip;
  stats!: PdfParseStats;

  // 解释器状态
  private gs!: GState;
  private stack: GState[] = [];
  private path: VectorPathBuilder | null = null;
  private cur: [number, number] | null = null;
  private start: [number, number] = [0, 0];
  private pendingClip: 'nonzero' | 'evenodd' | null = null;
  private tm: VectorMatrix = IDENTITY;
  private tlm: VectorMatrix = IDENTITY;
  private markers: Marker[] = [];
  private run: TextRun | null = null;
  private sink!: Sink;
  private asm!: Assembler;
  private clipSeq = 0;
  private visibleLayers?: Set<string>;
  private errorKeys = new Set<string>();
  private inlineSeq = 0;

  constructor(options: PdfParseOptions = {}) {
    this.opts = resolveOptions(options);
  }

  build(data: Uint8Array): PdfTree {
    const t0 = now();
    this.stats = { pages: 0, nodes: 0, pens: 0, unsupported: {}, errors: [], ms: 0 };
    this.doc = new PdfDocument(data, this.opts.password);
    if (this.opts.layers) this.visibleLayers = new Set(this.opts.layers.map(String));
    else this.visibleLayers = new Set([...this.doc.layers.values()].filter((l) => l.visible).map((l) => l.id));
    const k = this.opts.scale > 0 ? this.opts.scale : 96 / 72;
    const pages: PdfUnit[][] = [];
    const pageList: PdfPageInfo[] = [];
    let ox = this.opts.origin.x;
    const oy = this.opts.origin.y;
    for (const page of this.doc.pages) {
      if (this.opts.pages && !this.opts.pages.includes(page.index)) continue;
      this.page = page.index;
      const [x0, y0, x1, y1] = page.view;
      const W = x1 - x0;
      const H = y1 - y0;
      const rot = page.rotate;
      const rm: VectorMatrix = rot === 90 ? [0, 1, -1, 0, H, 0] : rot === 180 ? [-1, 0, 0, -1, W, H] : rot === 270 ? [0, -1, 1, 0, 0, W] : IDENTITY;
      const pw = (rot % 180 ? H : W) * k;
      const ph = (rot % 180 ? W : H) * k;
      this.pageM = multiplyMatrix([k, 0, 0, k, ox, oy], multiplyMatrix(rm, [1, 0, 0, -1, -x0, y1]));
      const units: PdfUnit[] = [];
      const bg = this.backgroundLeaf(ox, oy, pw, ph);
      bg && units.push(bg);
      try {
        units.push(...this.renderPage(page, ox, oy, pw, ph));
      } catch (e: any) {
        this.error(`page#${page.index + 1}: ${e?.message || e}`);
      }
      const info: PdfPageInfo = { index: page.index, name: page.label || `Page ${page.index + 1}`, x: ox, y: oy, width: pw, height: ph, background: '#ffffff' };
      pageList.push(info);
      pages.push(units);
      ox += pw + this.opts.pageGap;
      this.stats.pages++;
    }
    this.stats.ms = Math.round(now() - t0);
    return { pages, pageList, vectors: this.vectors, stats: this.stats, images: this.images };
  }

  /** 页面列表（不解析内容） */
  readPages(data: Uint8Array) {
    this.doc = new PdfDocument(data, this.opts.password);
    return this.doc;
  }

  private backgroundLeaf(x: number, y: number, w: number, h: number): PdfLeaf | undefined {
    const bg = this.opts.pageBackground;
    if (!bg && !this.opts.pageBorder) return undefined;
    const d = [0, x, y, 1, x + w, y, 1, x + w, y + h, 1, x, y + h, 4];
    const s: VectorStyle = { stroke: 'none' };
    bg && (s.fill = bg);
    this.opts.pageBorder && Object.assign(s, { stroke: '#c0c0c0', px: 1 });
    return { kind: 'leaf', info: { page: this.page, type: 'page', part: 'page' }, items: [pathItem(d, s)], grads: [undefined], boxes: [undefined], locked: true };
  }

  private renderPage(page: PdfPage, x: number, y: number, w: number, h: number): PdfUnit[] {
    this.asm = new Assembler(this, this.page, this.opts.granularity, this.opts.mergePaths);
    this.sink = this.asm;
    this.stack = [];
    this.markers = [];
    this.run = null;
    this.path = null;
    this.pageClip = { id: ++this.clipSeq, d: [0, x, y, 1, x + w, y, 1, x + w, y + h, 1, x, y + h, 4], box: { x, y, width: w, height: h }, rect: true };
    this.gs = this.newGState(this.pageM);
    this.gs.clips = [this.pageClip];
    const ctx: Ctx = { resources: page.resources, base: this.pageM, depth: 0 };
    this.execute(contentBytes(page.dict.get('Contents'), this.doc.xref), ctx);
    this.flushText();
    if (this.opts.annotations) this.renderAnnotations(page);
    return this.asm.units();
  }

  private renderAnnotations(page: PdfPage) {
    const annots = page.dict.arr('Annots') || [];
    for (const raw of annots) {
      try {
        const a = dictOf(raw instanceof Ref ? this.doc.xref.fetch(raw) : raw);
        if (!a) continue;
        const sub = a.name('Subtype') || '';
        const flags = a.num('F', 0);
        if (flags & 2 || flags & 32 || sub === 'Popup') continue;
        const ap = a.dict('AP');
        let n = ap?.get('N');
        if (n instanceof Dict && !isStream(n)) {
          const as = a.name('AS');
          n = as ? n.get(as) : n.keys().length === 1 ? n.get(n.keys()[0]) : undefined;
        }
        if (!isStream(n)) continue;
        if (!this.ocVisible(a.getRaw('OC'))) continue;
        const rect = a.nums('Rect');
        if (!rect || rect.length < 4) continue;
        const [rx0, ry0, rx1, ry1] = [Math.min(rect[0], rect[2]), Math.min(rect[1], rect[3]), Math.max(rect[0], rect[2]), Math.max(rect[1], rect[3])];
        const fm = matrix6(n.dict.nums('Matrix'));
        const bb = n.dict.nums('BBox') || [0, 0, rx1 - rx0, ry1 - ry0];
        const tb = transformBox(fm, { x: Math.min(bb[0], bb[2]), y: Math.min(bb[1], bb[3]), width: Math.abs(bb[2] - bb[0]), height: Math.abs(bb[3] - bb[1]) });
        const sx = tb.width ? (rx1 - rx0) / tb.width : 1;
        const sy = tb.height ? (ry1 - ry0) / tb.height : 1;
        const A: VectorMatrix = [sx, 0, 0, sy, rx0 - tb.x * sx, ry0 - tb.y * sy];
        this.gs = this.newGState(multiplyMatrix(this.pageM, A));
        this.gs.clips = [this.pageClip];
        this.stack = [];
        const id = raw instanceof Ref ? String(raw.num) : undefined;
        this.asm.pushFrame({ page: this.page, type: 'annot', id, name: sub }, sub);
        this.doForm(n, { resources: page.resources, base: this.pageM, depth: 1 });
        this.flushText();
        this.asm.popFrame();
      } catch (e: any) {
        this.error(`annot: ${e?.message || e}`);
      }
    }
  }

  private newGState(ctm: VectorMatrix): GState {
    return {
      ctm, fill: { cs: DeviceGray, comps: [0] }, stroke: { cs: DeviceGray, comps: [0] }, lw: 1, cap: 0, join: 0, dash: [], ca: 1, CA: 1, clips: [],
      fontSize: 0, tc: 0, tw: 0, th: 1, tl: 0, rise: 0, mode: 0,
    };
  }

  // ------------------------------------------------------------ 公共辅助

  currentLayer(): string | undefined {
    for (let i = this.markers.length - 1; i >= 0; i--) if (this.markers[i].layer) return this.markers[i].layer;
    return undefined;
  }

  layerName(id: string) {
    return id ? this.doc.layers.get(id)?.name || id : undefined;
  }

  private get hidden() {
    for (const m of this.markers) if (m.hidden) return true;
    return false;
  }

  private count(key: string) {
    this.stats.unsupported[key] = (this.stats.unsupported[key] || 0) + 1;
  }

  private error(msg: string) {
    const key = msg.replace(/\d+/g, '#');
    if (this.errorKeys.has(key) || this.stats.errors.length >= 50) return;
    this.errorKeys.add(key);
    this.stats.errors.push(msg);
  }

  // ------------------------------------------------------------ 执行

  private execute(data: Uint8Array, ctx: Ctx) {
    if (ctx.depth > 24 || !data.length) return;
    const markerBase = this.markers.length;
    const stackBase = this.stack.length;
    readContent(data, (op, args, inline) => {
      try {
        this.op(op, args, ctx, inline);
      } catch (e: any) {
        this.error(`${op}: ${e?.message || e}`);
      }
    });
    // 不平衡的 q / BDC
    while (this.markers.length > markerBase) this.endMarker();
    if (this.stack.length > stackBase) {
      this.gs = this.stack[stackBase];
      this.stack.length = stackBase;
    }
  }

  private op(op: string, a: any[], ctx: Ctx, inline?: InlineImage) {
    const gs = this.gs;
    const n = (i: number) => (typeof a[i] === 'number' ? a[i] : 0);
    switch (op) {
      // 图形状态
      case 'q':
        this.stack.length < 512 && this.stack.push({ ...gs });
        break;
      case 'Q':
        if (this.stack.length) this.gs = this.stack.pop()!;
        break;
      case 'cm':
        if (a.length >= 6) gs.ctm = multiplyMatrix(gs.ctm, [n(0), n(1), n(2), n(3), n(4), n(5)]);
        break;
      case 'w':
        gs.lw = Math.abs(n(0));
        break;
      case 'J':
        gs.cap = n(0);
        break;
      case 'j':
        gs.join = n(0);
        break;
      case 'd':
        gs.dash = Array.isArray(a[0]) ? a[0].filter((v: any) => typeof v === 'number') : [];
        break;
      case 'gs':
        this.extGState(a[0], ctx);
        break;
      // 路径
      case 'm':
        this.path ||= new VectorPathBuilder(gs.ctm);
        this.path.moveTo(n(0), n(1));
        this.cur = [n(0), n(1)];
        this.start = [n(0), n(1)];
        break;
      case 'l':
        this.ensurePath(n(0), n(1));
        this.path.lineTo(n(0), n(1));
        this.cur = [n(0), n(1)];
        break;
      case 'c':
        this.ensurePath(n(0), n(1));
        this.path.cubicTo(n(0), n(1), n(2), n(3), n(4), n(5));
        this.cur = [n(4), n(5)];
        break;
      case 'v': {
        const [cx, cy] = this.cur || [n(0), n(1)];
        this.ensurePath(cx, cy);
        this.path.cubicTo(cx, cy, n(0), n(1), n(2), n(3));
        this.cur = [n(2), n(3)];
        break;
      }
      case 'y':
        this.ensurePath(n(0), n(1));
        this.path.cubicTo(n(0), n(1), n(2), n(3), n(2), n(3));
        this.cur = [n(2), n(3)];
        break;
      case 'h':
        if (this.path && this.cur) {
          this.path.close();
          this.cur = this.start;
        }
        break;
      case 're': {
        this.path ||= new VectorPathBuilder(gs.ctm);
        const [x, y, w, h] = [n(0), n(1), n(2), n(3)];
        this.path.moveTo(x, y).lineTo(x + w, y).lineTo(x + w, y + h).lineTo(x, y + h).close();
        this.cur = this.start = [x, y];
        break;
      }
      case 'S': this.paint(false, true, false, ctx); break;
      case 's': this.closePath(); this.paint(false, true, false, ctx); break;
      case 'f': case 'F': this.paint(true, false, false, ctx); break;
      case 'f*': this.paint(true, false, true, ctx); break;
      case 'B': this.paint(true, true, false, ctx); break;
      case 'B*': this.paint(true, true, true, ctx); break;
      case 'b': this.closePath(); this.paint(true, true, false, ctx); break;
      case 'b*': this.closePath(); this.paint(true, true, true, ctx); break;
      case 'n': this.paint(false, false, false, ctx); break;
      case 'W': this.pendingClip = 'nonzero'; break;
      case 'W*': this.pendingClip = 'evenodd'; break;
      // 颜色
      case 'CS': case 'cs': {
        if (ctx.uncolored) break;
        const cs = parseColorSpace(this.doc.xref, a[0], ctx.resources);
        const p: Paint = { cs, comps: cs.initial() };
        op === 'CS' ? (gs.stroke = p) : (gs.fill = p);
        break;
      }
      case 'SC': case 'SCN': case 'sc': case 'scn': {
        if (ctx.uncolored) break;
        const stroke = op === 'SC' || op === 'SCN';
        const cur = stroke ? gs.stroke : gs.fill;
        const p: Paint = { cs: cur.cs, comps: a.filter((v) => typeof v === 'number') };
        const last = a[a.length - 1];
        if (last instanceof Name) {
          const raw = ctx.resources.dict('Pattern')?.getRaw(last.name);
          p.pattern = raw instanceof Ref ? this.doc.xref.fetch(raw) : raw;
          p.patternRef = raw instanceof Ref ? String(raw) : last.name;
        }
        stroke ? (gs.stroke = p) : (gs.fill = p);
        break;
      }
      case 'G': case 'g':
        if (ctx.uncolored) break;
        op === 'G' ? (gs.stroke = { cs: DeviceGray, comps: [n(0)] }) : (gs.fill = { cs: DeviceGray, comps: [n(0)] });
        break;
      case 'RG': case 'rg':
        if (ctx.uncolored) break;
        op === 'RG' ? (gs.stroke = { cs: DeviceRGB, comps: [n(0), n(1), n(2)] }) : (gs.fill = { cs: DeviceRGB, comps: [n(0), n(1), n(2)] });
        break;
      case 'K': case 'k':
        if (ctx.uncolored) break;
        op === 'K' ? (gs.stroke = { cs: DeviceCMYK, comps: [n(0), n(1), n(2), n(3)] }) : (gs.fill = { cs: DeviceCMYK, comps: [n(0), n(1), n(2), n(3)] });
        break;
      // 文字
      case 'BT':
        this.tm = this.tlm = IDENTITY;
        break;
      case 'ET':
        break;
      case 'Tc': gs.tc = n(0); break;
      case 'Tw': gs.tw = n(0); break;
      case 'Tz': gs.th = n(0) / 100; break;
      case 'TL': gs.tl = n(0); break;
      case 'Ts': gs.rise = n(0); break;
      case 'Tr': gs.mode = n(0); break;
      case 'Tf': {
        const fd = ctx.resources.dict('Font')?.get(a[0] instanceof Name ? a[0].name : '');
        gs.font = this.font(fd);
        gs.fontSize = n(1);
        break;
      }
      case 'Td':
        this.tlm = multiplyMatrix(this.tlm, [1, 0, 0, 1, n(0), n(1)]);
        this.tm = this.tlm;
        break;
      case 'TD':
        gs.tl = -n(1);
        this.tlm = multiplyMatrix(this.tlm, [1, 0, 0, 1, n(0), n(1)]);
        this.tm = this.tlm;
        break;
      case 'Tm':
        this.tlm = this.tm = [n(0), n(1), n(2), n(3), n(4), n(5)];
        break;
      case 'T*':
        this.nextLine();
        break;
      case 'Tj':
        isString(a[0]) && this.showText([a[0]], ctx);
        break;
      case 'TJ':
        Array.isArray(a[0]) && this.showText(a[0], ctx);
        break;
      case "'":
        this.nextLine();
        isString(a[0]) && this.showText([a[0]], ctx);
        break;
      case '"':
        gs.tw = n(0);
        gs.tc = n(1);
        this.nextLine();
        isString(a[2]) && this.showText([a[2]], ctx);
        break;
      case 'd0':
        break;
      case 'd1':
        ctx.uncolored = true;
        break;
      // XObject、渐变、内联图片
      case 'Do':
        a[0] instanceof Name && this.doXObject(a[0].name, ctx);
        break;
      case 'sh':
        a[0] instanceof Name && this.doShading(a[0].name, ctx);
        break;
      case 'BI':
        inline && this.doImage(inline.dict, inline.data, ctx, `inline-${this.page + 1}-${++this.inlineSeq}`);
        break;
      // 标记内容
      case 'BMC':
        this.markers.push({ hidden: false, frame: false });
        break;
      case 'BDC':
        this.beginMarker(a[0], a[1], ctx);
        break;
      case 'EMC':
        this.markers.length && this.endMarker();
        break;
    }
  }

  private ensurePath(x: number, y: number) {
    this.path ||= new VectorPathBuilder(this.gs.ctm);
    if (!this.cur) {
      this.path.moveTo(x, y);
      this.cur = this.start = [x, y];
    }
  }

  private closePath() {
    if (this.path && this.cur) {
      this.path.close();
      this.cur = this.start;
    }
  }

  private extGState(name: any, ctx: Ctx) {
    if (!(name instanceof Name)) return;
    const d = ctx.resources.dict('ExtGState')?.dict(name.name);
    if (!d) return;
    const gs = this.gs;
    for (const k of d.keys()) {
      const v = d.get(k);
      switch (k) {
        case 'LW': typeof v === 'number' && (gs.lw = Math.abs(v)); break;
        case 'LC': typeof v === 'number' && (gs.cap = v); break;
        case 'LJ': typeof v === 'number' && (gs.join = v); break;
        case 'D': Array.isArray(v) && Array.isArray(v[0]) && (gs.dash = v[0].filter((x: any) => typeof x === 'number')); break;
        case 'CA': typeof v === 'number' && (gs.CA = Math.max(0, Math.min(1, v))); break;
        case 'ca': typeof v === 'number' && (gs.ca = Math.max(0, Math.min(1, v))); break;
        case 'Font':
          if (Array.isArray(v) && v.length >= 2) {
            gs.font = this.font(v[0] instanceof Ref ? this.doc.xref.fetch(v[0]) : v[0]);
            gs.fontSize = typeof v[1] === 'number' ? v[1] : gs.fontSize;
          }
          break;
        case 'SMask': !isName(v, 'None') && v && this.count('softmask'); break;
        case 'BM': {
          const bm = Array.isArray(v) ? v[0] : v;
          bm instanceof Name && bm.name !== 'Normal' && bm.name !== 'Compatible' && this.count(`blend:${bm.name}`);
          break;
        }
      }
    }
  }

  private font(fd: any): PdfFont | undefined {
    const d = dictOf(fd);
    if (!d) return undefined;
    let f = this.fonts.get(d);
    if (!f) {
      try {
        f = loadFont(this.doc.xref, d);
      } catch (e: any) {
        this.error(`font: ${e?.message || e}`);
        return undefined;
      }
      this.fonts.set(d, f);
      f.noUnicode && this.count(`font:no-unicode:${f.baseFont}`);
    }
    return f;
  }

  // ------------------------------------------------------------ 标记内容 / 图层

  private beginMarker(tag: any, props: any, ctx: Ctx) {
    const m: Marker = { hidden: false, frame: false };
    const pd = props instanceof Dict ? props : props instanceof Name ? ctx.resources.dict('Properties')?.dict(props.name) : undefined;
    const at = pd?.get('ActualText');
    isString(at) && (m.actual = textString(at));
    if (isName(tag, 'OC')) {
      let raw = props;
      if (props instanceof Name) raw = ctx.resources.dict('Properties')?.getRaw(props.name);
      const { visible, layer } = this.ocInfo(raw);
      m.hidden = !visible;
      if (layer) {
        m.layer = layer;
        if (!m.hidden && this.opts.granularity === 'node') {
          this.flushText();
          m.frame = true;
          this.asm.pushFrame({ page: this.page, type: 'layer', layer, name: this.layerName(layer) }, this.layerName(layer));
        }
      }
    }
    this.markers.push(m);
  }

  private endMarker() {
    const m = this.markers.pop();
    if (m?.frame) {
      this.flushText();
      this.asm.popFrame();
    }
  }

  private ocVisible(raw: any) {
    return raw === undefined || this.ocInfo(raw).visible;
  }

  /** OCG / OCMD → 是否可见、所属图层 */
  private ocInfo(raw: any): { visible: boolean; layer?: string } {
    const vis = this.visibleLayers;
    const d = dictOf(raw instanceof Ref ? this.doc.xref.fetch(raw) : raw);
    if (!d) return { visible: true };
    const type = d.name('Type');
    if (type === 'OCG' || (!type && raw instanceof Ref && this.doc.layers.has(String(raw.num)))) {
      const id = raw instanceof Ref ? String(raw.num) : undefined;
      return { visible: !id || !this.doc.layers.has(id) || vis.has(id), layer: id };
    }
    if (type === 'OCMD') {
      const ocgs = d.getRaw('OCGs');
      const list: any[] = Array.isArray(ocgs) ? ocgs : ocgs ? [ocgs] : [];
      const ids = list.filter((r) => r instanceof Ref).map((r: Ref) => String(r.num));
      if (!ids.length) return { visible: true };
      const states = ids.map((id) => !this.doc.layers.has(id) || vis.has(id));
      const p = d.name('P') || 'AnyOn';
      const visible = p === 'AllOn' ? states.every(Boolean) : p === 'AnyOff' ? states.some((s) => !s) : p === 'AllOff' ? states.every((s) => !s) : states.some(Boolean);
      return { visible, layer: ids.length === 1 ? ids[0] : undefined };
    }
    return { visible: true };
  }

  // ------------------------------------------------------------ 路径绘制

  private paint(fill: boolean, stroke: boolean, evenodd: boolean, ctx: Ctx) {
    const b = this.path;
    this.path = null;
    this.cur = null;
    const clipRule = this.pendingClip;
    this.pendingClip = null;
    if (b && !b.empty && (fill || stroke) && !this.hidden) {
      this.stats.nodes++;
      this.drawPath(b.d, fill, stroke, evenodd, ctx);
    }
    if (clipRule) this.addClip(b && !b.empty ? b.d : [], clipRule);
  }

  private addClip(d: number[], rule: 'nonzero' | 'evenodd') {
    const acc = new BoxAccumulator();
    d.length && accumulatePathBox(d, acc);
    const box = acc.empty ? { x: 0, y: 0, width: 0, height: 0 } : acc.box();
    const clip: Clip = { id: ++this.clipSeq, d, box, rect: isAxisRect(d) };
    rule === 'evenodd' && !clip.rect && (clip.rule = 'evenodd');
    // 已有裁剪完全包含新矩形裁剪时，新裁剪替代不了旧的，但旧的对新内容恒为 in，不影响输出
    this.gs.clips = [...this.gs.clips, clip];
  }

  /** 当前裁剪对某内容框的作用：drop 表示完全不可见；clips 为需要真正裁剪的部分 */
  private clipsFor(box: VectorBox): { drop: boolean; clips: Clip[] } {
    const out: Clip[] = [];
    for (const c of this.gs.clips) {
      const r = relation(box, c);
      if (r === 'out') return { drop: true, clips: [] };
      r === 'cross' && out.push(c);
    }
    return { drop: false, clips: out };
  }

  private drawPath(d: number[], fill: boolean, stroke: boolean, evenodd: boolean, ctx: Ctx) {
    const gs = this.gs;
    this.flushText();
    const k = matrixScale(gs.ctm);
    const acc = new BoxAccumulator();
    accumulatePathBox(d, acc);
    const geo = acc.box();
    const half = stroke ? (gs.lw * k) / 2 : 0;
    const box = { x: geo.x - half, y: geo.y - half, width: geo.width + half * 2, height: geo.height + half * 2 };
    const { drop, clips } = this.clipsFor(box);
    if (drop) return;

    const style: VectorStyle = {};
    let grad: PenGradient | undefined;
    let tile: Paint | undefined;
    if (fill) {
      const p = this.paintOf(gs.fill, gs.ca, ctx, geo);
      if (p.tile) tile = gs.fill;
      else if (p.paint) {
        style.fill = p.paint;
        grad = p.grad;
      }
      evenodd && (style.rule = 'evenodd');
    }
    if (stroke) {
      const p = this.paintOf(gs.stroke, gs.CA, ctx, geo);
      const s = p.tile ? p.fallback : p.paint;
      if (s) {
        style.stroke = s;
        this.lineStyle(style, k);
      }
    }
    if (!style.stroke) style.stroke = 'none';
    if (tile) this.drawTiles(d, evenodd, tile, clips, ctx);
    if (!style.fill && style.stroke === 'none') return;
    const item = pathItem(d, style);
    // 可合并：纯色、不透明、非 evenodd 填充
    const opaque = (c: any) => c === undefined || c === 'none' || (typeof c === 'string' && c[0] === '#') || c === '$fg';
    const mergeable = !isGradient(style.fill) && !isGradient(style.stroke) && opaque(style.fill) && opaque(style.stroke) && !style.rule;
    this.sink.add(item, { clips, grad, merge: mergeable ? styleKey(style) : undefined, type: 'path' });
  }

  private lineStyle(style: VectorStyle, k: number) {
    const gs = this.gs;
    const lw = gs.lw * k;
    if (lw > 0) style.lw = lw;
    else style.px = 1;
    gs.cap === 1 ? (style.cap = 'round') : gs.cap === 2 && (style.cap = 'square');
    gs.join === 1 ? (style.join = 'round') : gs.join === 2 && (style.join = 'bevel');
    if (gs.dash.length && gs.dash.some((v) => v > 0)) {
      let dash = gs.dash.map((v) => Math.max(Math.abs(v) * k, 0.01));
      dash.length % 2 && (dash = dash.concat(dash));
      style.dash = dash;
    }
  }

  /**
   * 颜色/图案 → IR 颜色或渐变。
   * @param geo 内容框（画布），用于生成相对图元框的渐变
   */
  private paintOf(p: Paint, alpha: number, ctx: Ctx, geo: VectorBox): { paint?: string | VectorGradient; grad?: PenGradient; tile?: boolean; fallback?: string } {
    if (p.fixed) return { paint: p.fixed };
    if (p.cs.name === 'Pattern') {
      const pat = p.pattern;
      const pd = dictOf(pat);
      if (!pd) return { paint: rgbaCss(0.5, 0.5, 0.5, alpha) };
      const type = pd.num('PatternType', 0);
      if (type === 1) {
        const fb = p.cs.base && p.comps.length ? this.css(p.cs.base, p.comps, alpha) : rgbaCss(0.5, 0.5, 0.5, alpha * 0.5);
        return { tile: true, fallback: fb };
      }
      if (type === 2) {
        const sh = parseShading(this.doc.xref, pd.get('Shading'), ctx.resources, alpha);
        if (!sh) return {};
        if (sh.grad) {
          const m = multiplyMatrix(ctx.base, matrix6(pd.nums('Matrix')));
          const g: VectorGradient = { ...sh.grad, m };
          return { paint: g, grad: penGradient(g, sh.stops, geo) };
        }
        this.count(`shading:type${sh.type}`);
        return { paint: sh.color };
      }
      return {};
    }
    if (p.cs.none) return {};
    return { paint: this.css(p.cs, p.comps, alpha) };
  }

  private css(cs: ColorSpace, comps: number[], alpha: number) {
    const c = comps.length >= cs.n ? comps : cs.initial();
    const [r, g, b] = cs.toRgb(c);
    return rgbaCss(r, g, b, alpha);
  }

  /** 平铺图案：单元作为共享几何，按 XStep/YStep 引用覆盖路径区域，并裁剪到路径 */
  private drawTiles(d: number[], evenodd: boolean, p: Paint, clips: Clip[], ctx: Ctx) {
    const pat = p.pattern as Stream;
    if (!isStream(pat)) return;
    const pd = pat.dict;
    const xs = Math.abs(pd.num('XStep', 0));
    const ys = Math.abs(pd.num('YStep', 0));
    const bb = pd.nums('BBox') || [0, 0, xs, ys];
    const uncolored = pd.num('PaintType', 1) === 2;
    const toCanvas = multiplyMatrix(ctx.base, matrix6(pd.nums('Matrix')));
    const inv = invertMatrix(toCanvas);
    if (!(xs > 0 && ys > 0) || !inv) return;
    const acc = new BoxAccumulator();
    accumulatePathBox(d, acc);
    const pb = transformBox(inv, acc.box());
    const bx0 = Math.min(bb[0], bb[2]), bx1 = Math.max(bb[0], bb[2]);
    const by0 = Math.min(bb[1], bb[3]), by1 = Math.max(bb[1], bb[3]);
    const i0 = Math.floor((pb.x - bx1) / xs), i1 = Math.ceil((pb.x + pb.width - bx0) / xs);
    const j0 = Math.floor((pb.y - by1) / ys), j1 = Math.ceil((pb.y + pb.height - by0) / ys);
    const count = (i1 - i0 + 1) * (j1 - j0 + 1);
    const color = uncolored && p.cs.base ? this.css(p.cs.base, p.comps, this.gs.ca) : undefined;
    if (count > 5000 || count <= 0) {
      this.count('pattern:tiling-dense');
      const item = pathItem(d, { fill: color || rgbaCss(0.5, 0.5, 0.5, 0.3), stroke: 'none', ...(evenodd ? { rule: 'evenodd' as const } : {}) });
      this.sink.add(item, { clips, type: 'path' });
      return;
    }
    const id = this.sharedDef(`tile:${p.patternRef}:${uncolored ? 'u' : 'c'}`, () => {
      const items = this.collect(pat, uncolored, ctx);
      return items.length ? [{ t: 'c', d: [0, bx0, by0, 1, bx1, by0, 1, bx1, by1, 1, bx0, by1, 4], items } as VectorItem] : [];
    });
    if (!id) return;
    const refs: VectorItem[] = [];
    for (let i = i0; i <= i1; i++) {
      for (let j = j0; j <= j1; j++) {
        const r: any = { t: 'r', id, m: multiplyMatrix(toCanvas, [1, 0, 0, 1, i * xs, j * ys]) };
        color && (r.c = color);
        refs.push(r);
      }
    }
    const item: any = { t: 'c', d, items: refs };
    evenodd && (item.rule = 'evenodd');
    this.sink.add(item, { clips, type: 'path' });
  }

  /** 在图案空间执行内容流，收集 IR 项 */
  private collect(s: Stream, uncolored: boolean, ctx: Ctx): VectorItem[] {
    const saved = { gs: this.gs, stack: this.stack, sink: this.sink, path: this.path, cur: this.cur, run: this.run, tm: this.tm, tlm: this.tlm, markers: this.markers };
    this.flushText();
    const col = new Collector();
    this.sink = col;
    this.stack = [];
    this.markers = [];
    this.path = null;
    this.gs = this.newGState(IDENTITY);
    if (uncolored) this.gs.fill = this.gs.stroke = { cs: DeviceGray, comps: [0], fixed: '$fg' };
    try {
      this.execute(s.bytes, { resources: s.dict.dict('Resources') || ctx.resources, base: IDENTITY, depth: ctx.depth + 1, uncolored });
      this.flushText();
    } finally {
      Object.assign(this, saved);
    }
    return col.items;
  }

  private sharedDef(key: string, build: () => VectorItem[]): string | undefined {
    if (this.defIds.has(key)) return this.defIds.get(key) ?? undefined;
    this.defIds.set(key, null);
    const items = build();
    if (!items.length) return undefined;
    const id = `pdf-${this.defPrefix}-${this.defIds.size}`;
    this.vectors[id] = createGeom(items, (i) => this.vectors[i]);
    this.defIds.set(key, id);
    return id;
  }

  // ------------------------------------------------------------ 渐变、XObject、图片

  private doShading(name: string, ctx: Ctx) {
    if (this.hidden) return;
    const sh = parseShading(this.doc.xref, ctx.resources.dict('Shading')?.get(name), ctx.resources, this.gs.ca);
    if (!sh) return;
    this.flushText();
    this.stats.nodes++;
    // 填满当前裁剪区域：取最内层裁剪路径
    const clips = this.gs.clips;
    const inner = clips[clips.length - 1];
    const d = inner ? inner.d : this.pageClip.d;
    if (!d.length) return;
    const acc = new BoxAccumulator();
    accumulatePathBox(d, acc);
    const box = acc.box();
    const outer = clips.slice(0, -1);
    const save = this.gs.clips;
    this.gs.clips = outer;
    const { drop, clips: use } = this.clipsFor(box);
    this.gs.clips = save;
    if (drop) return;
    let style: VectorStyle;
    let grad: PenGradient | undefined;
    if (sh.grad) {
      const g: VectorGradient = { ...sh.grad, m: this.gs.ctm };
      style = { fill: g, stroke: 'none' };
      grad = penGradient(g, sh.stops, box);
    } else {
      this.count(`shading:type${sh.type}`);
      style = { fill: sh.color, stroke: 'none' };
    }
    inner?.rule && (style.rule = 'evenodd');
    this.sink.add(pathItem(d, style), { clips: use, grad, type: 'shading' });
  }

  private doXObject(name: string, ctx: Ctx) {
    const xo = ctx.resources.dict('XObject');
    const raw = xo?.getRaw(name);
    const s = raw instanceof Ref ? this.doc.xref.fetch(raw) : raw;
    if (!isStream(s)) return;
    const sub = s.dict.name('Subtype');
    if (sub === 'Image') {
      if (this.hidden) return;
      this.doImage(s.dict, s.raw, ctx, raw instanceof Ref ? `img-${raw.num}${raw.gen ? '-' + raw.gen : ''}` : `img-${name}`);
      return;
    }
    if (sub !== 'Form' && sub !== 'PS') {
      sub === 'Form' || this.count(`xobject:${sub}`);
      return;
    }
    if (sub === 'PS') return;
    if (!this.ocVisible(s.dict.getRaw('OC'))) return;
    this.flushText();
    const gran = this.opts.granularity === 'node';
    gran && this.asm && this.sink === this.asm && this.asm.pushFrame({ page: this.page, type: 'form', id: raw instanceof Ref ? String(raw.num) : undefined, name }, name);
    this.doForm(s, ctx);
    this.flushText();
    gran && this.asm && this.sink === this.asm && this.asm.popFrame();
  }

  private doForm(s: Stream, ctx: Ctx) {
    const saved = { ...this.gs };
    const stack = this.stack.length;
    this.stack.push(saved);
    const gs = this.gs;
    gs.ctm = multiplyMatrix(gs.ctm, matrix6(s.dict.nums('Matrix')));
    const bb = s.dict.nums('BBox');
    if (bb && bb.length >= 4) {
      const b = new VectorPathBuilder(gs.ctm);
      b.moveTo(bb[0], bb[1]).lineTo(bb[2], bb[1]).lineTo(bb[2], bb[3]).lineTo(bb[0], bb[3]).close();
      this.addClip(b.d, 'nonzero');
    }
    if (s.dict.dict('Group')?.name('S') === 'Transparency' && s.dict.dict('Group')?.get('K')) this.count('group:knockout');
    const res = s.dict.dict('Resources') || ctx.resources;
    this.execute(s.bytes, { resources: res, base: gs.ctm, depth: ctx.depth + 1, uncolored: ctx.uncolored });
    this.stack.length = stack;
    this.gs = saved;
  }

  private doImage(dict: Dict, raw: Uint8Array, ctx: Ctx, key: string) {
    if (this.hidden) return;
    this.stats.nodes++;
    if (!this.opts.images) return;
    this.flushText();
    const gs = this.gs;
    const m = multiplyMatrix(gs.ctm, [1, 0, 0, -1, 0, 1]);
    const box = transformBox(m, { x: 0, y: 0, width: 1, height: 1 });
    const { drop, clips } = this.clipsFor(box);
    if (drop) return;
    const isMask = dict.get('ImageMask', 'IM') === true;
    let fill: [number, number, number, number] | undefined;
    if (isMask) {
      const p = this.paintOf(gs.fill, 1, ctx, box);
      const c = typeof p.paint === 'string' ? p.paint : p.fallback || '#000000';
      fill = cssToRgba(c);
      key += '@' + c;
    }
    if (this.opts.skipImages?.includes(key)) return;
    let entry = this.images.get(key);
    if (!entry) {
      try {
        const image = decodeImage(this.doc.xref, dict, raw, ctx.resources, fill);
        entry = { key, image, uses: 0, name: key };
        this.images.set(key, entry);
      } catch (e: any) {
        if (e instanceof ImageError) this.count(e.message);
        else this.error(`image ${key}: ${e?.message || e}`);
        return;
      }
    }
    entry.uses++;
    let src = this.opts.imageUrls?.[key];
    if (!src) {
      src = this.imageNames.get(key);
      if (!src) {
        src = dataUrl(entry.image);
        this.imageNames.set(key, src);
      }
    }
    const item: any = { t: 'i', src, m };
    gs.ca < 1 && (item.alpha = gs.ca);
    this.sink.add(item, { clips, type: 'image', name: 'image', image: key });
  }

  // ------------------------------------------------------------ 文字

  private nextLine() {
    this.tlm = multiplyMatrix(this.tlm, [1, 0, 0, 1, 0, -this.gs.tl]);
    this.tm = this.tlm;
  }

  private showText(parts: any[], ctx: Ctx) {
    const gs = this.gs;
    const font = gs.font;
    if (!font) {
      this.count('text:no-font');
      return;
    }
    const fs = gs.fontSize;
    const th = gs.th;
    const visible = gs.mode !== 3 && gs.mode !== 7 && !this.hidden;
    gs.mode >= 4 && gs.mode <= 7 && this.count('text:clip');
    for (const part of parts) {
      if (typeof part === 'number') {
        // TJ 数组里的位移（千分之一文字空间单位）
        const tx = (-part / 1000) * fs * th;
        if (font.vertical) this.tm = multiplyMatrix(this.tm, [1, 0, 0, 1, 0, (-part / 1000) * fs]);
        else this.tm = multiplyMatrix(this.tm, [1, 0, 0, 1, tx, 0]);
        continue;
      }
      if (!isString(part)) continue;
      for (const g of font.decode(part)) {
        // 文字渲染矩阵：字形空间 → 画布
        const trm = multiplyMatrix(gs.ctm, multiplyMatrix(this.tm, [fs * th, 0, 0, fs, 0, gs.rise]));
        if (visible) {
          if (font.type3 && !(this.opts.type3 === 'text' && g.unicode.trim())) this.type3Glyph(font, g.glyphName, trm, ctx);
          else if (font.type3) {
            // Type3 字形按文字输出：1 个文字空间单位视为 1 em，文字空间 +y 为「上」
            // （FontMatrix 的 d < 0 表示字形本身按 Y 向下设计，视觉方向与文字空间一致）
            this.glyph(g.unicode, trm, font, g.width, ctx);
          } else this.glyph(g.unicode, trm, font, g.width, ctx);
        }
        if (font.vertical) {
          const ty = -1 * fs + gs.tc + (g.space ? gs.tw : 0);
          this.tm = multiplyMatrix(this.tm, [1, 0, 0, 1, 0, ty]);
        } else {
          const tx = (g.width * fs + gs.tc + (g.space ? gs.tw : 0)) * th;
          this.tm = multiplyMatrix(this.tm, [1, 0, 0, 1, tx, 0]);
        }
      }
    }
  }

  private type3Glyph(font: PdfFont, name: string | undefined, trm: VectorMatrix, ctx: Ctx) {
    const proc = name ? font.type3.procs.get(name) : undefined;
    if (!isStream(proc)) return;
    this.stats.nodes++;
    const saved = { path: this.path, cur: this.cur, tm: this.tm, tlm: this.tlm, gs: this.gs };
    this.flushText();
    this.gs = { ...this.gs, ctm: multiplyMatrix(trm, matrix6(font.type3.matrix)) };
    this.path = null;
    const stack = this.stack.length;
    try {
      this.execute(proc.bytes, { resources: font.type3.resources || ctx.resources, base: ctx.base, depth: ctx.depth + 1, uncolored: ctx.uncolored });
    } finally {
      this.stack.length = stack;
      Object.assign(this, saved);
    }
  }

  /** 一个字形：并入当前文字行或开始新行 */
  private glyph(ch: string, trm: VectorMatrix, font: PdfFont, width: number, ctx: Ctx) {
    const gs = this.gs;
    // 基线方向与字高
    const vx = trm[0], vy = trm[1];
    const ux0 = trm[2], uy0 = trm[3];
    const hLen = Math.hypot(ux0, uy0);
    const wLen = Math.hypot(vx, vy);
    if (!(hLen > 1e-6) || !(wLen > 1e-6)) return;
    const ux = vx / wLen, uy = vy / wLen;
    // 镜像：字形「上」方向在画布中应为基线方向逆时针 90°（Y 向下即 (uy, -ux)）
    const mirrored = ux0 * uy - uy0 * ux < 0;
    let ox = trm[4], oy = trm[5];
    if (font.vertical) {
      // 竖排：字形原点在位置点左上方（半个字宽，0.88 字高）
      ox -= vx * 0.5 + ux0 * 0.88;
      oy -= vy * 0.5 + uy0 * 0.88;
    }
    const h = hLen;
    const wf = (wLen / hLen) || 1;
    const adv = width * wLen; // 画布中的前进宽度
    for (let i = this.markers.length - 1; i >= 0; i--) {
      const mk = this.markers[i];
      if (mk.actual === undefined) continue;
      ch = mk.used ? '' : mk.actual;
      mk.used = true;
      break;
    }
    ch = normalizeText(ch);
    const color = this.textColor(ctx);
    if (!color) return;
    const key = `${font.family}|${font.bold}|${font.italic}|${color}|${h.toFixed(2)}|${ux.toFixed(3)},${uy.toFixed(3)}|${wf.toFixed(2)}|${mirrored}|${clipsKey(gs.clips)}`;
    const r = this.run;
    if (r && !font.vertical && r.key === key) {
      const dx = ox - r.ex, dy = oy - r.ey;
      const along = dx * ux + dy * uy;
      const perp = -dx * uy + dy * ux;
      if (Math.abs(perp) < h * 0.3 && along > -h * 0.6 && along < h * 1.2) {
        if (along > h * 0.2 && !/\s$/.test(r.item.text) && ch !== ' ' && ch) r.item.text += ' ';
        r.item.text += ch;
        ch.trim() && (r.hasText = true);
        r.ex = ox + ux * adv;
        r.ey = oy + uy * adv;
        return;
      }
    }
    this.flushText();
    // 行首空白不开始新行
    if (!ch.trim()) return;
    this.stats.nodes++;
    const item: VectorTextItem = { t: 't', text: ch, x: ox, y: oy, h, font: font.family };
    const rot = Math.atan2(uy, ux);
    Math.abs(rot) > 1e-4 && (item.r = rot);
    Math.abs(wf - 1) > 0.01 && (item.w = wf);
    mirrored && (item.m = 1);
    font.bold && (item.bold = true);
    font.italic && (item.italic = true);
    item.fill = color;
    this.run = { key, item, ux, uy, ex: ox + ux * adv, ey: oy + uy * adv, sx: ox, sy: oy, h, clips: gs.clips, hasText: !!ch.trim() };
  }

  private textColor(ctx: Ctx): string | undefined {
    const gs = this.gs;
    const strokeOnly = gs.mode === 1 || gs.mode === 5;
    const p = strokeOnly ? gs.stroke : gs.fill;
    const r = this.paintOf(p, strokeOnly ? gs.CA : gs.ca, ctx, { x: 0, y: 0, width: 1, height: 1 });
    if (typeof r.paint === 'string') return r.paint;
    if (r.fallback) return r.fallback;
    if (isGradient(r.paint)) return r.paint.stops[Math.floor(r.paint.stops.length / 2)]?.c;
    return undefined;
  }

  /** 输出当前文字行 */
  private flushText() {
    const r = this.run;
    if (!r) return;
    this.run = null;
    this.asm?.breakMerge();
    const item = r.item;
    item.text = item.text.replace(/[\u0000-\u0008\u000b-\u001f�]/g, '').replace(/\s+$/, '');
    if (!r.hasText || !item.text) return;
    const len = Math.hypot(r.ex - r.sx, r.ey - r.sy);
    const h = r.h;
    // 内容框（画布）：基线上方 0.8h、下方 0.2h
    const nx = r.uy, ny = -r.ux; // 「上」方向
    const pts = [
      [r.sx + nx * h * 0.8, r.sy + ny * h * 0.8],
      [r.sx - nx * h * 0.2, r.sy - ny * h * 0.2],
      [r.sx + r.ux * len + nx * h * 0.8, r.sy + r.uy * len + ny * h * 0.8],
      [r.sx + r.ux * len - nx * h * 0.2, r.sy + r.uy * len - ny * h * 0.2],
    ];
    const acc = new BoxAccumulator();
    for (const [x, y] of pts) acc.add(x, y);
    const save = this.gs.clips;
    this.gs.clips = r.clips;
    const { drop, clips } = this.clipsFor(acc.box());
    this.gs.clips = save;
    if (drop) return;
    const box = item.m ? undefined : textBox(item, len);
    this.sink.add(item, { clips, box, type: 'text', name: item.text.slice(0, 32) });
  }
}

// ---------------------------------------------------------------- 工具

function contentBytes(c: any, xref: { fetch(r: Ref): any }): Uint8Array {
  if (isStream(c)) return c.bytes;
  if (!Array.isArray(c)) return new Uint8Array(0);
  const parts: Uint8Array[] = [];
  for (const s of c) {
    const st = s instanceof Ref ? xref.fetch(s) : s;
    if (isStream(st)) parts.push(st.bytes, new Uint8Array([10]));
  }
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** 康熙部首、CJK 兼容表意字符（macOS Quartz 的 ToUnicode 常用）→ 统一表意字符 */
function normalizeText(s: string) {
  return /[\u2e80-\u2fdf\uf900-\ufaff]/.test(s) ? s.normalize('NFKC') : s;
}

function matrix6(m?: number[]): VectorMatrix {
  return m && m.length >= 6 ? [m[0], m[1], m[2], m[3], m[4], m[5]] : IDENTITY;
}

function relation(box: VectorBox, c: Clip): 'in' | 'out' | 'cross' {
  const b = c.box;
  if (box.x > b.x + b.width + EPS || box.x + box.width < b.x - EPS || box.y > b.y + b.height + EPS || box.y + box.height < b.y - EPS) return 'out';
  if (!(b.width > 0 && b.height > 0)) return 'out';
  if (c.rect && box.x >= b.x - EPS && box.y >= b.y - EPS && box.x + box.width <= b.x + b.width + EPS && box.y + box.height <= b.y + b.height + EPS) return 'in';
  return 'cross';
}

/** 路径是否是一个轴对齐矩形 */
function isAxisRect(d: number[]): boolean {
  const pts: [number, number][] = [];
  let i = 0;
  while (i < d.length) {
    const op = d[i];
    if (op === 0) {
      if (pts.length) return false;
      pts.push([d[i + 1], d[i + 2]]);
      i += 3;
    } else if (op === 1) {
      pts.push([d[i + 1], d[i + 2]]);
      i += 3;
    } else if (op === 4) {
      i += 1;
      // close 之后只允许结束
      if (i < d.length) return false;
    } else return false;
  }
  if (pts.length === 5 && Math.abs(pts[4][0] - pts[0][0]) < 1e-6 && Math.abs(pts[4][1] - pts[0][1]) < 1e-6) pts.pop();
  if (pts.length !== 4) return false;
  for (let k = 0; k < 4; k++) {
    const [x0, y0] = pts[k];
    const [x1, y1] = pts[(k + 1) % 4];
    if (Math.abs(x0 - x1) > 1e-3 && Math.abs(y0 - y1) > 1e-3) return false;
  }
  return true;
}

function styleKey(s: VectorStyle) {
  return `${s.fill || ''}|${s.stroke || ''}|${s.lw ?? ''}|${s.px ?? ''}|${s.dash?.join(',') || ''}|${s.cap || ''}|${s.join || ''}`;
}

function penGradient(g: VectorGradient, stops: Stop01[] | undefined, box: VectorBox): PenGradient | undefined {
  if (!stops || !(box.width > 0 && box.height > 0)) return undefined;
  const m = g.m || IDENTITY;
  const rel = (p: [number, number]) => [(p[0] - box.x) / box.width, (p[1] - box.y) / box.height];
  const st = stops.map((s) => ({ i: s.o, c: s.c }));
  if (g.type === 'linear') {
    const [x0, y0] = rel(applyMatrix(m, g.x0, g.y0));
    const [x1, y1] = rel(applyMatrix(m, g.x1, g.y1));
    return { type: 'linear', x0, y0, x1, y1, r: 0, stops: st };
  }
  const [cx, cy] = rel(applyMatrix(m, g.x1, g.y1));
  return { type: 'radial', x0: cx, y0: cy, x1: cx, y1: cy, r: (g.r1 || 0) * matrixScale(m), stops: st };
}

function textBox(item: VectorTextItem, len: number): PdfTextBox {
  const h = item.h;
  const lh = 1.2;
  const height = h * lh;
  const width = Math.max(len + h * 0.2, h * 0.5);
  const pad = (height - h) / 2;
  const top = -pad - h * 0.8;
  const r = item.r || 0;
  const cx0 = width / 2, cy0 = top + height / 2;
  const cos = Math.cos(r), sin = Math.sin(r);
  const cx = item.x + cx0 * cos - cy0 * sin;
  const cy = item.y + cx0 * sin + cy0 * cos;
  const box: PdfTextBox = { x: cx - width / 2, y: cy - height / 2, width, height, lineHeight: lh, align: 'left', valign: 'top', wrap: false };
  Math.abs(r) > 1e-6 && (box.rotate = (r * 180) / Math.PI);
  return box;
}

function cssToRgba(c: string): [number, number, number, number] {
  if (c[0] === '#') return [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16), 255];
  const m = /rgba?\(([^)]+)\)/.exec(c);
  if (m) {
    const v = m[1].split(',').map(Number);
    return [v[0], v[1], v[2], Math.round((v[3] ?? 1) * 255)];
  }
  return [0, 0, 0, 255];
}

export type { PdfPage };
