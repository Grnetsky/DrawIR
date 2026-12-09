// 两个版本都导出的公共 API
export type { PdfDocument, PdfParseOptions, PdfParseStats, PdfPageInfo, PdfPenInfo, PdfVectorDocument } from './types';
export type { PdfPenAdapter, TextSpec, ImageSpec } from './parser';
export type { PdfUnit, PdfLeaf, PdfGroup, PdfTree, PdfTextBox, PenGradient } from './ir';
export { PdfConverter } from './parser';
export { PdfToIR, unitItems } from './ir';
export { parsePdfVector, readPdfPages, readPdfLayers, readPdfImages, toBytes, type PdfInput, type PdfPageMeta, type PdfImage } from './common';
export type { PdfLayerInfo } from './pdf/document';
export { contentBox, penRectOfGeom, MIN_PEN_SIZE, type Meta2dPensDocument } from './util';
