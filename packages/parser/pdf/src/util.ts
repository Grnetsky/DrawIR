import type { VectorBox, VectorGeom } from '@drawir/core';

export function s8() {
  return (((1 + Math.random()) * 0x100000000) | 0).toString(16).substring(1);
}

/** 图元 id：随机前缀 + 递增序号，大图纸（上万图元）里也不会碰撞 */
let seq = 0;
const prefix = s8().slice(0, 4);
export function uid() {
  return prefix + (++seq).toString(36);
}

/** 与 core 的 MIN_PEN_SIZE 一致：视口筛选跳过宽或高 < 2 的图元 */
export const MIN_PEN_SIZE = 2;

export function penRectOfGeom(bbox: VectorBox) {
  const width = Math.max(bbox.width, MIN_PEN_SIZE);
  const height = Math.max(bbox.height, MIN_PEN_SIZE);
  return { x: bbox.x - (width - bbox.width) / 2, y: bbox.y - (height - bbox.height) / 2, width, height };
}

export interface Meta2dPensDocument {
  pens: any[];
  vectors?: Record<string, VectorGeom>;
  width?: number;
  height?: number;
}

/** 顶层图元外接盒（fit 用） */
export function contentBox(pens: any[]) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of pens) {
    if (p.parentId) continue;
    x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y);
    x1 = Math.max(x1, p.x + p.width); y1 = Math.max(y1, p.y + p.height);
  }
  return x1 > x0 ? { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } : { x: 0, y: 0, width: 0, height: 0 };
}

const hex2 = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0');
/** 0~1 RGBA → CSS */
export function rgbaCss(r: number, g: number, b: number, a = 1) {
  if (a >= 0.999) return `#${hex2(r)}${hex2(g)}${hex2(b)}`;
  const ch = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 255);
  return `rgba(${ch(r)},${ch(g)},${ch(b)},${+Math.max(0, a).toFixed(3)})`;
}

export function now() {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}
