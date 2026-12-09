import type { VectorDocument } from '@drawir/core';
import type { Meta2dPensDocument } from './util';

export interface PdfParseOptions {
  /** 要导入的页（从 0 开始），缺省全部 */
  pages?: number[];
  /** 多页横向排列的间距（画布像素），缺省 40 */
  pageGap?: number;
  /** PDF 点（1/72 英寸）→ 画布像素，缺省 96/72（与浏览器 100% 显示一致） */
  scale?: number;
  /** 第一页左上角在画布中的位置，缺省 (0, 0) */
  origin?: { x: number; y: number };
  /**
   * 拆分粒度：
   * - 'node'（缺省）：每次绘制（路径、文字行、图片）一个图元，连续且样式相同的路径合并；Form XObject、图层标记内容成组
   * - 'layer'：每个图层（OCG）一个图元
   * - 'page'：每页一个图元
   */
  granularity?: 'node' | 'layer' | 'page';
  /** 是否生成组合，缺省 true */
  group?: boolean;
  /** 可编辑：文字拆成原生文字图元、图片拆成原生图片图元、颜色线宽绑定到图元属性，缺省 true */
  editable?: boolean;
  /** 是否导入图片，缺省 true */
  images?: boolean;
  /** 图片键（见 readPdfImages）→ URL，替代内嵌的 data URL */
  imageUrls?: Record<string, string>;
  /** 不导入的图片（图片键） */
  skipImages?: string[];
  /** 页面底色（锁定在最底层的矩形），false 不生成，缺省 '#ffffff' */
  pageBackground?: string | false;
  /** 页面边框，缺省 false */
  pageBorder?: boolean;
  /** 打开加密文件的密码（用户或所有者密码），缺省空 */
  password?: string;
  /** 是否绘制注释外观（表单域、图章、批注），缺省 true */
  annotations?: boolean;
  /** 要显示的图层（OCG id，见 readPdfLayers），缺省按文件默认可见性 */
  layers?: string[];
  /** 'node' 粒度下合并连续、同样式的路径，缺省 true */
  mergePaths?: boolean;
  /**
   * Type3 字体（Chrome/Skia 打印的中文、TeX 位图字体等）：
   * - 'text'（缺省）：能得到 Unicode 的字形输出为可编辑文字，其余绘制字形
   * - 'path'：全部按字形过程绘制成路径（与原文件外观一致，不可编辑）
   */
  type3?: 'text' | 'path';
}

export interface PdfParseStats {
  pages: number;
  /** 绘制操作数（路径、文字、图片、渐变） */
  nodes: number;
  pens: number;
  unsupported: Record<string, number>;
  errors: string[];
  ms: number;
}

export interface PdfPageInfo {
  /** 页序号（从 0 开始） */
  index: number;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  background?: string;
}

/** pen.pdf：PDF 特有信息只放这里 */
export interface PdfPenInfo {
  page: number;
  /** 来源对象（Form / 图片 XObject 对象号，注释对象号） */
  id?: string;
  type?: 'path' | 'text' | 'image' | 'shading' | 'form' | 'annot' | 'layer' | 'page';
  name?: string;
  part?: 'fill' | 'label' | 'image' | 'page';
  /** 所属图层（OCG id） */
  layer?: string;
  /** 图片键（imageUrls 的键） */
  image?: string;
}

export interface PdfDocument extends Meta2dPensDocument {
  stats: PdfParseStats;
  pageList: PdfPageInfo[];
  background?: string;
}

export interface PdfVectorDocument extends VectorDocument {
  stats: PdfParseStats;
  pageList: PdfPageInfo[];
}
