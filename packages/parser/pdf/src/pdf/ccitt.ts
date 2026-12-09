/**
 * CCITT Group 3 / Group 4 fax decoder (PDF CCITTFaxDecode filter).
 *
 * Self-contained, synchronous, dependency-free. Algorithm structure follows the
 * classic changing-element decoder (as in pdf.js / xpdf): each row is decoded into
 * a list of colour transitions which also serves as the reference line for 2-D rows.
 */

export interface CCITTParams {
  K?: number;
  Columns?: number;
  Rows?: number;
  BlackIs1?: boolean;
  EncodedByteAlign?: boolean;
  EndOfLine?: boolean;
  EndOfBlock?: boolean;
  DamagedRowsBeforeError?: number;
}

// ---------------------------------------------------------------------------
// Code tables (ITU-T T.4). Terminating codes for runs 0..63, make-up codes for
// 64..1728 (step 64) and the shared extended make-up codes 1792..2560.
// ---------------------------------------------------------------------------

const WHITE_TERM = (
  '00110101 000111 0111 1000 1011 1100 1110 1111 10011 10100 00111 01000 001000 000011 110100 110101 ' +
  '101010 101011 0100111 0001100 0001000 0010111 0000011 0000100 0101000 0101011 0010011 0100100 0011000 ' +
  '00000010 00000011 00011010 00011011 00010010 00010011 00010100 00010101 00010110 00010111 00101000 ' +
  '00101001 00101010 00101011 00101100 00101101 00000100 00000101 00001010 00001011 01010010 01010011 ' +
  '01010100 01010101 00100100 00100101 01011000 01011001 01011010 01011011 01001010 01001011 00110010 ' +
  '00110011 00110100'
).split(' ');

const WHITE_MAKEUP = (
  '11011 10010 010111 0110111 00110110 00110111 01100100 01100101 01101000 01100111 011001100 011001101 ' +
  '011010010 011010011 011010100 011010101 011010110 011010111 011011000 011011001 011011010 011011011 ' +
  '010011000 010011001 010011010 011000 010011011'
).split(' ');

const BLACK_TERM = (
  '0000110111 010 11 10 011 0011 0010 00011 000101 000100 0000100 0000101 0000111 00000100 00000111 ' +
  '000011000 0000010111 0000011000 0000001000 00001100111 00001101000 00001101100 00000110111 00000101000 ' +
  '00000010111 00000011000 000011001010 000011001011 000011001100 000011001101 000001101000 000001101001 ' +
  '000001101010 000001101011 000011010010 000011010011 000011010100 000011010101 000011010110 000011010111 ' +
  '000001101100 000001101101 000011011010 000011011011 000001010100 000001010101 000001010110 000001010111 ' +
  '000001100100 000001100101 000001010010 000001010011 000000100100 000000110111 000000111000 000000100111 ' +
  '000000101000 000001011000 000001011001 000000101011 000000101100 000001011010 000001100110 000001100111'
).split(' ');

const BLACK_MAKEUP = (
  '0000001111 000011001000 000011001001 000001011011 000000110011 000000110100 000000110101 0000001101100 ' +
  '0000001101101 0000001001010 0000001001011 0000001001100 0000001001101 0000001110010 0000001110011 ' +
  '0000001110100 0000001110101 0000001110110 0000001110111 0000001010010 0000001010011 0000001010100 ' +
  '0000001010101 0000001011010 0000001011011 0000001100100 0000001100101'
).split(' ');

const EXT_MAKEUP = (
  '00000001000 00000001100 00000001101 000000010010 000000010011 000000010100 000000010101 000000010110 ' +
  '000000010111 000000011100 000000011101 000000011110 000000011111'
).split(' ');

const RUN_BITS = 13; // longest run code (black make-up) is 13 bits
const MODE_BITS = 7; // longest 2-D mode code (VR3/VL3) is 7 bits

// 2-D modes
const M_PASS = 1;
const M_HORIZ = 2;
const M_V0 = 3; // vertical modes: M_V0 + offset (offset -3..3) => 0..6

/** Build a direct lookup table indexed by the next `bits` bits: entry = (codeLength << 16) | value, 0 = invalid. */
function buildTable(bits: number, entries: Array<[string, number]>): Int32Array {
  const table = new Int32Array(1 << bits);
  for (const [code, value] of entries) {
    const len = code.length;
    const shift = bits - len;
    const base = parseInt(code, 2) << shift;
    const entry = (len << 16) | value;
    for (let i = 0; i < 1 << shift; i++) table[base | i] = entry;
  }
  return table;
}

function runEntries(term: string[], makeup: string[]): Array<[string, number]> {
  const e: Array<[string, number]> = [];
  term.forEach((c, i) => e.push([c, i]));
  makeup.forEach((c, i) => e.push([c, (i + 1) * 64]));
  EXT_MAKEUP.forEach((c, i) => e.push([c, 1792 + i * 64]));
  return e;
}

let WHITE_TABLE: Int32Array = null;
let BLACK_TABLE: Int32Array = null;
let MODE_TABLE: Int32Array = null;

function initTables(): void {
  if (WHITE_TABLE) return;
  WHITE_TABLE = buildTable(RUN_BITS, runEntries(WHITE_TERM, WHITE_MAKEUP));
  BLACK_TABLE = buildTable(RUN_BITS, runEntries(BLACK_TERM, BLACK_MAKEUP));
  MODE_TABLE = buildTable(MODE_BITS, [
    ['0001', M_PASS],
    ['001', M_HORIZ],
    ['1', M_V0 + 3],
    ['011', M_V0 + 4],
    ['000011', M_V0 + 5],
    ['0000011', M_V0 + 6],
    ['010', M_V0 + 2],
    ['000010', M_V0 + 1],
    ['0000010', M_V0 + 0],
  ]);
}

// Row decode results
const ROW_OK = 0;
const ROW_EOL = 1; // EOL code met inside the row
const ROW_ERR = 2; // invalid code or end of data inside the row

/**
 * Decode CCITTFaxDecode data (PDF semantics, defaults per PDF spec: K=0, Columns=1728,
 * BlackIs1=false, EndOfBlock=true). Returns packed 1-bit rows, each row padded to a byte
 * boundary, MSB first, using PDF output convention: bit 0 = black, 1 = white when BlackIs1
 * is false (inverted when BlackIs1 true). Never throws on corrupt data: return what was
 * decoded, padding missing rows with white.
 */
export function decodeCCITT(data: Uint8Array, params?: CCITTParams): Uint8Array {
  initTables();
  const p = params || {};
  const K = typeof p.K === 'number' && isFinite(p.K) ? Math.trunc(p.K) : 0;
  const columns = p.Columns > 0 ? Math.floor(p.Columns) : 1728;
  const rowsWanted = p.Rows > 0 ? Math.floor(p.Rows) : 0;
  const blackIs1 = !!p.BlackIs1;
  const byteAlign = !!p.EncodedByteAlign;
  const rowBytes = (columns + 7) >> 3;
  const src = data || new Uint8Array(0);
  const nbits = src.length * 8;
  let pos = 0;

  // Peek n (<= 17) bits at the current position; bits past the end read as 0.
  const peek = (n: number): number => {
    const i = pos >> 3;
    const w = ((src[i] | 0) << 16) | ((src[i + 1] | 0) << 8) | (src[i + 2] | 0);
    return (w >>> (24 - (pos & 7) - n)) & ((1 << n) - 1);
  };

  // Output buffer, built with black = 1 (zero-filled == white); inverted at the end if needed.
  let out = new Uint8Array(rowBytes * (rowsWanted || Math.max(16, Math.min(4096, src.length >> 2))));
  let rowCount = 0;

  // Transition lists: cur[0..n) for the row being decoded, ref for the reference line.
  let cur = new Int32Array(columns + 8);
  let ref = new Int32Array(columns + 8);
  let n = 0;
  let a0 = 0; // current coding position within the row
  ref[0] = ref[1] = ref[2] = ref[3] = columns; // imaginary all-white line

  const push = (x: number): void => {
    const last = n > 0 ? cur[n - 1] : 0;
    if (x > columns) x = columns;
    if (x < last) x = last;
    if (n > 0 && x === last) n--; // zero-length run: the two changes cancel
    else cur[n++] = x;
  };

  const readRun = (table: Int32Array): number => {
    let total = 0;
    for (;;) {
      const e = table[peek(RUN_BITS)];
      if (!e || pos + (e >>> 16) > nbits) return -1;
      pos += e >>> 16;
      const r = e & 0xffff;
      total += r;
      if (r < 64) return total;
    }
  };

  const failStatus = (): number => (pos < nbits && peek(12) === 1 ? ROW_EOL : ROW_ERR);

  const decode1D = (): number => {
    a0 = 0;
    while (a0 < columns) {
      const r = readRun(n & 1 ? BLACK_TABLE : WHITE_TABLE);
      if (r < 0) return failStatus();
      a0 += r;
      push(a0);
    }
    return ROW_OK;
  };

  const decode2D = (): number => {
    a0 = -1;
    let ri = 0;
    while (a0 < columns) {
      const color = n & 1;
      while (ri > 0 && ref[ri - 1] > a0) ri--;
      while (ref[ri] <= a0 || (ri & 1) !== color) ri++;
      const b1 = ref[ri];
      const e = MODE_TABLE[peek(MODE_BITS)];
      if (!e || pos + (e >>> 16) > nbits) return failStatus();
      pos += e >>> 16;
      const mode = e & 0xffff;
      if (mode === M_PASS) {
        a0 = ref[ri + 1];
      } else if (mode === M_HORIZ) {
        const start = a0 < 0 ? 0 : a0;
        const r1 = readRun(color ? BLACK_TABLE : WHITE_TABLE);
        const r2 = r1 < 0 ? -1 : readRun(color ? WHITE_TABLE : BLACK_TABLE);
        if (r2 < 0) return failStatus();
        push(start + r1);
        push(start + r1 + r2);
        a0 = start + r1 + r2;
      } else {
        let a1 = b1 + mode - M_V0 - 3;
        if (a1 < 0) a1 = 0;
        if (a1 > columns) a1 = columns;
        push(a1);
        if (a1 > a0) a0 = a1;
      }
    }
    return ROW_OK;
  };

  const emitRow = (): void => {
    if (rowsWanted && rowCount >= rowsWanted) return;
    if ((rowCount + 1) * rowBytes > out.length) {
      const grown = new Uint8Array(Math.max(out.length * 2, (rowCount + 1) * rowBytes));
      grown.set(out);
      out = grown;
    }
    const base = rowCount * rowBytes;
    for (let i = 0; i < n; i += 2) {
      const x0 = cur[i];
      const x1 = i + 1 < n ? cur[i + 1] : columns;
      for (let x = x0; x < x1; ) {
        if ((x & 7) === 0 && x + 8 <= x1) {
          out[base + (x >> 3)] = 0xff;
          x += 8;
        } else {
          out[base + (x >> 3)] |= 0x80 >> (x & 7);
          x++;
        }
      }
    }
    rowCount++;
  };

  /**
   * Skip fill bits and EOL codes before a row; read the 1-D/2-D tag bit for K > 0.
   * Returns -1 at end of data / EOFB / RTC, otherwise 1 for a 2-D row and 0 for a 1-D row.
   */
  const syncLine = (): number => {
    if (byteAlign) {
      // Lines start on a byte boundary unless they are introduced by an EOL (Adobe/xpdf behaviour:
      // with EOLs, the fill bits come before the EOL and the line follows it unaligned).
      const save = pos;
      while (pos < nbits && peek(12) === 0) pos++;
      if (pos >= nbits || peek(12) !== 1) pos = (save + 7) & ~7;
    }
    let gotEOL = false;
    for (;;) {
      while (pos < nbits && peek(12) === 0) pos++;
      if (pos >= nbits) return -1;
      if (peek(12) !== 1) break;
      pos += 12;
      if (gotEOL) return -1; // two consecutive EOLs: RTC (G3) or EOFB (G4)
      gotEOL = true;
      if (K > 0 && (peek(13) & 0xfff) === 1) pos++; // "EOL+tag" followed by another EOL
    }
    if (K > 0) {
      const tag = peek(1);
      pos++;
      return tag ? 0 : 1;
    }
    return K < 0 ? 1 : 0;
  };

  for (;;) {
    if (rowsWanted && rowCount >= rowsWanted) break;
    const twoD = syncLine();
    if (twoD < 0 || pos >= nbits) break;
    n = 0;
    const startPos = pos;
    const status = twoD ? decode2D() : decode1D();
    if (status !== ROW_OK) {
      if (n === 0 && pos === startPos && status === ROW_EOL) continue; // stray EOL, nothing decoded
      if (n & 1) push(Math.max(a0, cur[n - 1])); // don't let a broken row smear black to the right
      if (n === 0 && pos === startPos && status === ROW_ERR && K < 0) break;
    }
    emitRow();
    if (status === ROW_ERR) {
      if (K < 0) break; // Group 4 cannot resynchronise
      while (pos < nbits && peek(12) !== 1) pos++; // G3: resync at the next EOL
    }
    // Current row becomes the reference line.
    while (n > 0 && cur[n - 1] >= columns) n--;
    const t = ref;
    ref = cur;
    cur = t;
    ref[n] = ref[n + 1] = ref[n + 2] = ref[n + 3] = columns;
  }

  const total = (rowsWanted || rowCount) * rowBytes;
  const result = out.length === total ? out : out.slice(0, total);
  if (result.length < total) {
    const padded = new Uint8Array(total);
    padded.set(result);
    return blackIs1 ? padded : invert(padded);
  }
  return blackIs1 ? result : invert(result);
}

function invert(buf: Uint8Array): Uint8Array {
  for (let i = 0; i < buf.length; i++) buf[i] ^= 0xff;
  return buf;
}
