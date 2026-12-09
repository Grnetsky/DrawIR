/**
 * DrawIR 入口（只此文件为 DrawIR 独有）。src 下其余文件与 ../../../meta2d-pdf/src 逐字同步（仅 @meta2d/drawir → @drawir/core），
 * 同一套解析逻辑：meta2d-pdf 输出 meta2d 图元（v1 / v2 适配层），这里输出 DrawIR 的 VectorDocument。
 */
export type { PdfParseOptions, PdfParseStats, PdfPageInfo, PdfVectorDocument, PdfVectorDocument as PdfIRDocument } from './types';
export type { PdfUnit, PdfLeaf, PdfGroup, PdfTree, PdfTextBox } from './ir';
export type { PdfLayerInfo } from './pdf/document';
export { PdfToIR } from './ir';
export {
  parsePdfVector as parsePdf,
  readPdfPages,
  readPdfLayers,
  readPdfImages,
  type PdfInput,
  type PdfPageMeta,
  type PdfImage,
} from './common';
