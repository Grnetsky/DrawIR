/**
 * 内容流读取：操作数 + 操作符，处理内联图片（BI … ID 数据 EI）。
 */
import { Cmd, Dict, EOF, Lexer, Name, Parser, indexOf, isWhite } from './primitives';

export interface InlineImage {
  dict: Dict;
  data: Uint8Array;
}

/** 依次回调每个操作符；返回 false 时停止 */
export function readContent(data: Uint8Array, onOp: (op: string, args: any[], inline?: InlineImage) => void | false) {
  const lexer = new Lexer(data);
  const parser = new Parser(lexer, { noRef: true });
  let args: any[] = [];
  let guard = 0;
  while (guard++ < 50_000_000) {
    const t = parser.getObj();
    if (t === null && lexer.pos >= lexer.end) break;
    if (t instanceof Cmd) {
      if (t.cmd === 'BI') {
        const img = readInline(parser, lexer);
        args = [];
        if (img && onOp('BI', [], img) === false) return;
        continue;
      }
      if (onOp(t.cmd, args) === false) return;
      args = [];
      continue;
    }
    args.push(t);
    // 防御：异常内容导致操作数堆积
    args.length > 4096 && args.splice(0, args.length - 64);
  }
}

function readInline(parser: Parser, lexer: Lexer): InlineImage | undefined {
  const dict = new Dict();
  while (true) {
    const k = parser.getObj();
    if (k instanceof Cmd && k.cmd === 'ID') break;
    if (k === null && lexer.pos >= lexer.end) return undefined;
    if (!(k instanceof Name)) continue;
    const v = parser.getObj();
    if (v instanceof Cmd && v.cmd === 'ID') break;
    dict.set(k.name, v);
  }
  const d = lexer.data;
  let start = lexer.pos;
  if (isWhite(d[start])) start++;
  // PDF 2.0：/L 或 /Length 给出数据长度
  const len = dict.get('L', 'Length');
  let end = -1;
  if (typeof len === 'number' && len > 0 && start + len <= d.length) end = start + len;
  else {
    let p = start;
    while (true) {
      const e = indexOf(d, 'EI', p, lexer.end);
      if (e < 0) {
        end = lexer.end;
        break;
      }
      const before = d[e - 1];
      const after = d[e + 2];
      if ((isWhite(before) || e === start) && (after === undefined || isWhite(after) || e + 2 >= lexer.end)) {
        // 后面应是正常的内容流（可打印 ASCII）
        let ok = true;
        for (let q = e + 2; q < Math.min(lexer.end, e + 12); q++) {
          const c = d[q];
          if (c > 127 || (c < 32 && !isWhite(c))) {
            ok = false;
            break;
          }
        }
        if (ok) {
          end = e - 1;
          break;
        }
      }
      p = e + 2;
    }
  }
  const data = d.subarray(start, Math.max(start, end));
  // 跳到 EI 之后
  const ei = indexOf(d, 'EI', Math.max(start, end), lexer.end);
  lexer.pos = ei >= 0 ? ei + 2 : lexer.end;
  return { dict, data };
}

export { EOF };
