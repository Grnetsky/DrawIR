import { createGeom } from '@drawir/core';
import { PdfToIR, unitItems } from './ir';
import { PdfConverter, type PdfPenAdapter } from './parser';
import { PdfDocument as PdfFile, type PdfLayerInfo } from './pdf/document';
import type { PdfDocument, PdfParseOptions, PdfVectorDocument } from './types';

export type PdfInput = ArrayBuffer | Uint8Array | Blob;

export async function toBytes(input: PdfInput | string): Promise<Uint8Array> {
  if (typeof input === 'string') {
    // 二进制字符串（如 FileReader.readAsBinaryString）
    const out = new Uint8Array(input.length);
    for (let i = 0; i < input.length; i++) out[i] = input.charCodeAt(i) & 0xff;
    return out;
  }
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  return new Uint8Array(await (input as Blob).arrayBuffer());
}

export function createParsers(adapter: PdfPenAdapter) {
  return {
    /** 解析 PDF 为 meta2d 图元 */
    async parsePdf(input: PdfInput, options: PdfParseOptions = {}): Promise<PdfDocument> {
      return new PdfConverter(options, adapter).convert(await toBytes(input));
    },
    parsePdfSync(data: Uint8Array, options: PdfParseOptions = {}): PdfDocument {
      return new PdfConverter(options, adapter).convert(data);
    },
  };
}

/** 纯 IR（与 meta2d 版本无关），可交给 core 的 vectorDocumentToPens */
export async function parsePdfVector(input: PdfInput, options: PdfParseOptions = {}): Promise<PdfVectorDocument> {
  const tree = new PdfToIR(options).build(await toBytes(input));
  const items = tree.pages.flatMap((units) => units.flatMap(unitItems));
  const last = tree.pageList[tree.pageList.length - 1];
  return {
    ...createGeom(items, (id) => tree.vectors[id]),
    vectors: tree.vectors,
    width: last ? last.x + last.width : 0,
    height: Math.max(0, ...tree.pageList.map((p) => p.height)),
    pageList: tree.pageList,
    stats: tree.stats,
  };
}

export interface PdfPageMeta {
  /** 页序号（与解析选项 pages 一致，从 0 开始） */
  index: number;
  /** 页面标签或 "Page n" */
  name: string;
  /** 显示尺寸（点，已含旋转） */
  width: number;
  height: number;
  rotate: number;
}

/** 读取页面列表（不解析内容），供导入界面选页 */
export async function readPdfPages(input: PdfInput, password?: string): Promise<PdfPageMeta[]> {
  const doc = new PdfFile(await toBytes(input), password);
  return doc.pages.map((p) => {
    const w = p.view[2] - p.view[0];
    const h = p.view[3] - p.view[1];
    return { index: p.index, name: p.label || `Page ${p.index + 1}`, width: p.rotate % 180 ? h : w, height: p.rotate % 180 ? w : h, rotate: p.rotate };
  });
}

/** 读取图层（可选内容组 OCG），id 传给 PdfParseOptions.layers 控制显示 */
export async function readPdfLayers(input: PdfInput, password?: string): Promise<PdfLayerInfo[]> {
  const doc = new PdfFile(await toBytes(input), password);
  return [...doc.layers.values()];
}

export interface PdfImage {
  /** 图片键，即 PdfParseOptions.imageUrls 的键 */
  key: string;
  bytes: Uint8Array;
  mime: string;
  /** 建议文件名 */
  name: string;
  width: number;
  height: number;
  /** 引用次数 */
  uses: number;
}

/**
 * 取出页面里用到的图片（已转为 PNG / JPEG），便于先上传到服务器，再把 key → URL 传给 imageUrls，
 * 避免图片以 data URL 内嵌进图纸 JSON。需要执行页面内容，耗时与解析相当
 */
export async function readPdfImages(input: PdfInput, options: PdfParseOptions = {}): Promise<PdfImage[]> {
  // 只收集图片字节，不生成 data URL
  const placeholder = new Proxy({}, { get: () => 'about:blank' }) as Record<string, string>;
  const tree = new PdfToIR({ ...options, imageUrls: placeholder, images: true }).build(await toBytes(input));
  return [...tree.images.values()].map((e) => ({
    key: e.key,
    bytes: e.image.bytes,
    mime: e.image.mime,
    name: `${e.key.replace(/[^\w-]+/g, '_')}.${e.image.mime === 'image/jpeg' ? 'jpg' : e.image.mime === 'image/svg+xml' ? 'svg' : 'png'}`,
    width: e.image.width,
    height: e.image.height,
    uses: e.uses,
  }));
}
