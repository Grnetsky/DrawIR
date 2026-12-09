/**
 * 渐变（Shading）→ IR 渐变。轴向（类型 2）、径向（类型 3）精确转换，其它类型退化为代表色。
 */
import type { VectorGradient } from '@drawir/core';
import { parseColorSpace, parseFunction } from './color';
import { Dict, dictOf, type Resolver } from './primitives';
import { rgbaCss } from '../util';

export interface Stop01 {
  o: number;
  c: [number, number, number, number];
}

export interface ShadingResult {
  /** 渐变（坐标在 Shading 空间，m 由调用方设置） */
  grad?: VectorGradient;
  stops?: Stop01[];
  /** 不支持的类型：代表色 */
  color?: string;
  type: number;
}

export function parseShading(xref: Resolver, obj: any, resources: Dict | undefined, alpha: number): ShadingResult | undefined {
  const d = dictOf(obj);
  if (!d) return undefined;
  const type = d.num('ShadingType', 0);
  const cs = parseColorSpace(xref, d.getRaw('ColorSpace'), resources);
  const fn = parseFunction(xref, d.getRaw('Function'));
  const colorAt = (t: number): [number, number, number] => {
    const comps = fn ? fn([t]) : cs.initial();
    return cs.toRgb(comps);
  };
  if (type === 2 || type === 3) {
    const coords = d.nums('Coords') || [];
    const domain = d.nums('Domain') || [0, 1];
    if (coords.length < (type === 2 ? 4 : 6)) return undefined;
    const stops = sampleStops((u) => colorAt(domain[0] + u * (domain[1] - domain[0])), alpha);
    const grad: VectorGradient =
      type === 2
        ? { type: 'linear', x0: coords[0], y0: coords[1], x1: coords[2], y1: coords[3], stops: stops.map(css) }
        : { type: 'radial', x0: coords[0], y0: coords[1], r0: Math.max(0, coords[2]), x1: coords[3], y1: coords[4], r1: Math.max(0, coords[5]), stops: stops.map(css) };
    return { grad, stops, type };
  }
  // 函数型 / 网格：取代表色
  let rgb: [number, number, number];
  if (type === 1) {
    const dom = d.nums('Domain') || [0, 1, 0, 1];
    const comps = fn ? fn([(dom[0] + dom[1]) / 2, (dom[2] + dom[3]) / 2]) : cs.initial();
    rgb = cs.toRgb(comps);
  } else {
    const bg = d.nums('Background');
    rgb = bg ? cs.toRgb(bg) : fn ? colorAt(0.5) : cs.toRgb(cs.initial().map(() => 0.5));
  }
  return { color: rgbaCss(rgb[0], rgb[1], rgb[2], alpha), type };
}

const css = (s: Stop01) => ({ o: s.o, c: rgbaCss(s.c[0], s.c[1], s.c[2], s.c[3]) });

/** 均匀采样后去掉可由相邻色标线性插值得到的中间色标 */
function sampleStops(at: (u: number) => [number, number, number], alpha: number): Stop01[] {
  const N = 32;
  const all: Stop01[] = [];
  for (let i = 0; i <= N; i++) {
    const [r, g, b] = at(i / N);
    all.push({ o: i / N, c: [r, g, b, alpha] });
  }
  const out: Stop01[] = [all[0]];
  for (let i = 1; i < all.length - 1; i++) {
    const a = out[out.length - 1];
    const c = all[i + 1];
    const b = all[i];
    const t = (b.o - a.o) / (c.o - a.o);
    let linear = true;
    for (let k = 0; k < 3; k++) if (Math.abs(a.c[k] + (c.c[k] - a.c[k]) * t - b.c[k]) > 1.5 / 255) linear = false;
    linear || out.push(b);
  }
  out.push(all[all.length - 1]);
  return out;
}
