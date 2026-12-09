/**
 * PDF Standard Security Handler（仅解密）
 *
 * 支持：
 *  - V1/V2 RC4（R2、R3，40–128 bit）
 *  - V4 Crypt Filter：V2(RC4)、AESV2(AES-128-CBC)、Identity/None
 *  - V5 R5 / R6（AES-256，AESV3；R6 使用 ISO 32000-2 Algorithm 2.B 强化哈希）
 * 先尝试用户密码，再尝试所有者密码。
 *
 * 纯 TS、同步、无依赖（不使用 Node API / WebCrypto），可运行于浏览器、Web Worker、Node。
 * 内置 MD5、SHA-256/384/512、RC4、AES（128/256 解密 + 128 加密）。
 */

export interface EncryptInfo {
  Filter: string; // 必须为 'Standard'
  V: number;
  R: number;
  Length?: number; // 位（40..256）
  O: Uint8Array;
  U: Uint8Array;
  OE?: Uint8Array;
  UE?: Uint8Array;
  Perms?: Uint8Array;
  P: number; // 有符号 32 位
  EncryptMetadata?: boolean; // 默认 true
  StmF?: string;
  StrF?: string;
  EFF?: string;
  CF?: Record<string, { CFM?: string; Length?: number }>; // CFM: 'None' | 'V2' | 'AESV2' | 'AESV3'
}

export interface PdfDecryptor {
  encryptMetadata: boolean;
  decryptString(data: Uint8Array, num: number, gen: number): Uint8Array;
  decryptStream(data: Uint8Array, num: number, gen: number): Uint8Array;
}

// ───────────────────────────── 工具 ─────────────────────────────

function concat(...parts: ArrayLike<number>[]): Uint8Array {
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

function bytesEqual(a: Uint8Array, b: Uint8Array, n: number): boolean {
  if (a.length < n || b.length < n) return false;
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return false;
  return true;
}

function utf8(s: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i);
    if (c >= 0xd800 && c < 0xdc00 && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d < 0xe000) {
        c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
        i++;
      }
    }
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return new Uint8Array(out);
}

// PDFDocEncoding 中与 Latin-1 不同的码位（Unicode -> 字节）
const PDFDOC_EXTRA: Record<number, number> = (() => {
  const m: Record<number, number> = {};
  const hi = [
    0x2022, 0x2020, 0x2021, 0x2026, 0x2014, 0x2013, 0x0192, 0x2044, 0x2039, 0x203a, 0x2212, 0x2030, 0x201e, 0x201c,
    0x201d, 0x2018, 0x2019, 0x201a, 0x2122, 0xfb01, 0xfb02, 0x0141, 0x0152, 0x0160, 0x0178, 0x017d, 0x0131, 0x0142,
    0x0153, 0x0161, 0x017e,
  ];
  hi.forEach((u, i) => (m[u] = 0x80 + i));
  m[0x20ac] = 0xa0;
  return m;
})();

/** R<=4：Latin-1 / PDFDocEncoding；无法编码时返回 null */
function pdfDocBytes(s: string): Uint8Array | null {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80 || (c >= 0xa1 && c <= 0xff)) out[i] = c;
    else if (PDFDOC_EXTRA[c] !== undefined) out[i] = PDFDOC_EXTRA[c];
    else if (c >= 0x80 && c <= 0xa0) out[i] = c; // 保留原始 Latin-1
    else return null;
  }
  return out;
}

// ───────────────────────────── MD5 ─────────────────────────────

const MD5_S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
let MD5_K: Int32Array;

function md5(data: Uint8Array): Uint8Array {
  if (!MD5_K) {
    MD5_K = new Int32Array(64);
    for (let i = 0; i < 64; i++) MD5_K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) | 0;
  }
  const len = data.length;
  const total = (((len + 8) >> 6) + 1) << 6;
  const buf = new Uint8Array(total);
  buf.set(data);
  buf[len] = 0x80;
  const bits = len * 8;
  const lo = bits >>> 0;
  const hi = Math.floor(bits / 4294967296) >>> 0;
  for (let i = 0; i < 4; i++) {
    buf[total - 8 + i] = (lo >>> (8 * i)) & 255;
    buf[total - 4 + i] = (hi >>> (8 * i)) & 255;
  }
  let a0 = 0x67452301,
    b0 = 0xefcdab89 | 0,
    c0 = 0x98badcfe | 0,
    d0 = 0x10325476;
  const M = new Int32Array(16);
  for (let off = 0; off < total; off += 64) {
    for (let j = 0; j < 16; j++) {
      const p = off + j * 4;
      M[j] = buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16) | (buf[p + 3] << 24);
    }
    let A = a0,
      B = b0,
      C = c0,
      D = d0;
    for (let i = 0; i < 64; i++) {
      let F: number, g: number;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) & 15;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) & 15;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) & 15;
      }
      F = (F + A + MD5_K[i] + M[g]) | 0;
      A = D;
      D = C;
      C = B;
      const s = MD5_S[((i >> 4) << 2) | (i & 3)];
      B = (B + ((F << s) | (F >>> (32 - s)))) | 0;
    }
    a0 = (a0 + A) | 0;
    b0 = (b0 + B) | 0;
    c0 = (c0 + C) | 0;
    d0 = (d0 + D) | 0;
  }
  const out = new Uint8Array(16);
  [a0, b0, c0, d0].forEach((v, k) => {
    for (let i = 0; i < 4; i++) out[k * 4 + i] = (v >>> (8 * i)) & 255;
  });
  return out;
}

// ───────────────────────────── SHA-2 ─────────────────────────────
// 常量由素数的平方根/立方根小数部分计算得出（BigInt 仅在首次使用时计算一次）

let SHA_K: Int32Array; // 80 个 64 位常量（hi,lo 交错）；SHA-256 取前 64 个的 hi
let SHA512_IV: Int32Array, SHA384_IV: Int32Array, SHA256_IV: Int32Array, SHA256_K: Int32Array;

function shaConsts() {
  if (SHA_K) return;
  const primes: number[] = [];
  for (let n = 2; primes.length < 80; n++) {
    let ok = true;
    for (const p of primes) {
      if (p * p > n) break;
      if (n % p === 0) {
        ok = false;
        break;
      }
    }
    if (ok) primes.push(n);
  }
  const iroot = (x: bigint, k: bigint): bigint => {
    // Newton 法整数 k 次方根（向下取整）
    let r = BigInt(1) << BigInt(Math.ceil(x.toString(2).length / Number(k)) + 1);
    for (;;) {
      const y = ((k - BigInt(1)) * r + x / r ** (k - BigInt(1))) / k;
      if (y >= r) return r;
      r = y;
    }
  };
  const M64 = (BigInt(1) << BigInt(64)) - BigInt(1);
  const frac = (p: number, k: number): [number, number] => {
    const v = iroot(BigInt(p) << BigInt(64 * k), BigInt(k)) & M64;
    return [Number(v >> BigInt(32)) | 0, Number(v & BigInt(0xffffffff)) | 0];
  };
  SHA_K = new Int32Array(160);
  for (let i = 0; i < 80; i++) {
    const [h, l] = frac(primes[i], 3);
    SHA_K[2 * i] = h;
    SHA_K[2 * i + 1] = l;
  }
  SHA512_IV = new Int32Array(16);
  SHA384_IV = new Int32Array(16);
  for (let i = 0; i < 8; i++) {
    const [h, l] = frac(primes[i], 2);
    SHA512_IV[2 * i] = h;
    SHA512_IV[2 * i + 1] = l;
    const [h2, l2] = frac(primes[i + 8], 2);
    SHA384_IV[2 * i] = h2;
    SHA384_IV[2 * i + 1] = l2;
  }
  SHA256_IV = new Int32Array(8);
  for (let i = 0; i < 8; i++) SHA256_IV[i] = SHA512_IV[2 * i];
  SHA256_K = new Int32Array(64);
  for (let i = 0; i < 64; i++) SHA256_K[i] = SHA_K[2 * i];
}

/** Merkle–Damgård 填充（大端长度） */
function shaPad(data: Uint8Array, block: number, lenBytes: number): Uint8Array {
  const len = data.length;
  const total = Math.ceil((len + 1 + lenBytes) / block) * block;
  const buf = new Uint8Array(total);
  buf.set(data);
  buf[len] = 0x80;
  const bits = len * 8;
  const lo = bits >>> 0,
    hi = Math.floor(bits / 4294967296) >>> 0;
  for (let i = 0; i < 4; i++) {
    buf[total - 1 - i] = (lo >>> (8 * i)) & 255;
    buf[total - 5 - i] = (hi >>> (8 * i)) & 255;
  }
  return buf;
}

function sha256(data: Uint8Array): Uint8Array {
  shaConsts();
  const buf = shaPad(data, 64, 8);
  const H = Int32Array.from(SHA256_IV);
  const W = new Int32Array(64);
  const K = SHA256_K;
  for (let off = 0; off < buf.length; off += 64) {
    for (let i = 0; i < 16; i++) {
      const p = off + 4 * i;
      W[i] = (buf[p] << 24) | (buf[p + 1] << 16) | (buf[p + 2] << 8) | buf[p + 3];
    }
    for (let i = 16; i < 64; i++) {
      const x = W[i - 15],
        y = W[i - 2];
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) | 0;
    }
    let a = H[0],
      b = H[1],
      c = H[2],
      d = H[3],
      e = H[4],
      f = H[5],
      g = H[6],
      h = H[7];
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i] + W[i]) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    H[0] = (H[0] + a) | 0;
    H[1] = (H[1] + b) | 0;
    H[2] = (H[2] + c) | 0;
    H[3] = (H[3] + d) | 0;
    H[4] = (H[4] + e) | 0;
    H[5] = (H[5] + f) | 0;
    H[6] = (H[6] + g) | 0;
    H[7] = (H[7] + h) | 0;
  }
  return wordsToBytes(H, 32);
}

function wordsToBytes(H: Int32Array, n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (H[i >> 2] >>> (24 - 8 * (i & 3))) & 255;
  return out;
}

const TWO32 = 4294967296;

/** SHA-512 / SHA-384（64 位运算以 32 位 hi/lo 对实现） */
function sha512core(data: Uint8Array, is384: boolean): Uint8Array {
  shaConsts();
  const buf = shaPad(data, 128, 16);
  const H = Int32Array.from(is384 ? SHA384_IV : SHA512_IV);
  const W = new Int32Array(160);
  const K = SHA_K;
  for (let off = 0; off < buf.length; off += 128) {
    for (let i = 0; i < 32; i++) {
      const p = off + 4 * i;
      W[i] = (buf[p] << 24) | (buf[p + 1] << 16) | (buf[p + 2] << 8) | buf[p + 3];
    }
    for (let i = 16; i < 80; i++) {
      let xh = W[2 * (i - 15)],
        xl = W[2 * (i - 15) + 1];
      // σ0 = ROTR1 ^ ROTR8 ^ SHR7
      const s0h = ((xh >>> 1) | (xl << 31)) ^ ((xh >>> 8) | (xl << 24)) ^ (xh >>> 7);
      const s0l = ((xl >>> 1) | (xh << 31)) ^ ((xl >>> 8) | (xh << 24)) ^ ((xl >>> 7) | (xh << 25));
      xh = W[2 * (i - 2)];
      xl = W[2 * (i - 2) + 1];
      // σ1 = ROTR19 ^ ROTR61 ^ SHR6
      const s1h = ((xh >>> 19) | (xl << 13)) ^ ((xl >>> 29) | (xh << 3)) ^ (xh >>> 6);
      const s1l = ((xl >>> 19) | (xh << 13)) ^ ((xh >>> 29) | (xl << 3)) ^ ((xl >>> 6) | (xh << 26));
      const lo = (s0l >>> 0) + (s1l >>> 0) + (W[2 * (i - 7) + 1] >>> 0) + (W[2 * (i - 16) + 1] >>> 0);
      const hi = s0h + s1h + W[2 * (i - 7)] + W[2 * (i - 16)] + Math.floor(lo / TWO32);
      W[2 * i] = hi | 0;
      W[2 * i + 1] = lo | 0;
    }
    let ah = H[0], al = H[1], bh = H[2], bl = H[3], ch = H[4], cl = H[5], dh = H[6], dl = H[7];
    let eh = H[8], el = H[9], fh = H[10], fl = H[11], gh = H[12], gl = H[13], hh = H[14], hl = H[15];
    for (let i = 0; i < 80; i++) {
      // Σ1(e) = ROTR14 ^ ROTR18 ^ ROTR41
      const S1h = ((eh >>> 14) | (el << 18)) ^ ((eh >>> 18) | (el << 14)) ^ ((el >>> 9) | (eh << 23));
      const S1l = ((el >>> 14) | (eh << 18)) ^ ((el >>> 18) | (eh << 14)) ^ ((eh >>> 9) | (el << 23));
      const chh = (eh & fh) ^ (~eh & gh);
      const chl = (el & fl) ^ (~el & gl);
      let t1l = (hl >>> 0) + (S1l >>> 0) + (chl >>> 0) + (K[2 * i + 1] >>> 0) + (W[2 * i + 1] >>> 0);
      const t1h = (hh + S1h + chh + K[2 * i] + W[2 * i] + Math.floor(t1l / TWO32)) | 0;
      t1l = t1l >>> 0;
      // Σ0(a) = ROTR28 ^ ROTR34 ^ ROTR39
      const S0h = ((ah >>> 28) | (al << 4)) ^ ((al >>> 2) | (ah << 30)) ^ ((al >>> 7) | (ah << 25));
      const S0l = ((al >>> 28) | (ah << 4)) ^ ((ah >>> 2) | (al << 30)) ^ ((ah >>> 7) | (al << 25));
      const mjh = (ah & bh) ^ (ah & ch) ^ (bh & ch);
      const mjl = (al & bl) ^ (al & cl) ^ (bl & cl);
      const t2l = (S0l >>> 0) + (mjl >>> 0);
      const t2h = S0h + mjh + Math.floor(t2l / TWO32);
      hh = gh; hl = gl;
      gh = fh; gl = fl;
      fh = eh; fl = el;
      const el2 = (dl >>> 0) + t1l;
      eh = (dh + t1h + Math.floor(el2 / TWO32)) | 0;
      el = el2 | 0;
      dh = ch; dl = cl;
      ch = bh; cl = bl;
      bh = ah; bl = al;
      const al2 = t1l + (t2l >>> 0);
      ah = (t1h + t2h + Math.floor(al2 / TWO32)) | 0;
      al = al2 | 0;
    }
    const v = [ah, al, bh, bl, ch, cl, dh, dl, eh, el, fh, fl, gh, gl, hh, hl];
    for (let i = 0; i < 16; i += 2) {
      const lo = (H[i + 1] >>> 0) + (v[i + 1] >>> 0);
      H[i] = (H[i] + v[i] + Math.floor(lo / TWO32)) | 0;
      H[i + 1] = lo | 0;
    }
  }
  return wordsToBytes(H, is384 ? 48 : 64);
}

function sha384(data: Uint8Array): Uint8Array {
  return sha512core(data, true);
}
function sha512(data: Uint8Array): Uint8Array {
  return sha512core(data, false);
}

// ───────────────────────────── RC4 ─────────────────────────────

function rc4(key: Uint8Array, data: Uint8Array): Uint8Array {
  const S = new Uint8Array(256);
  for (let i = 0; i < 256; i++) S[i] = i;
  const kl = key.length;
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + S[i] + key[i % kl]) & 255;
    const t = S[i];
    S[i] = S[j];
    S[j] = t;
  }
  const out = new Uint8Array(data.length);
  for (let k = 0, i = 0, j = 0; k < data.length; k++) {
    i = (i + 1) & 255;
    j = (j + S[i]) & 255;
    const t = S[i];
    S[i] = S[j];
    S[j] = t;
    out[k] = data[k] ^ S[(S[i] + S[j]) & 255];
  }
  return out;
}

// ───────────────────────────── AES ─────────────────────────────
// T-table 实现；解密使用等价逆密码（Equivalent Inverse Cipher）

let SBOX: Uint8Array, INV_SBOX: Uint8Array;
let TE0: Int32Array, TE1: Int32Array, TE2: Int32Array, TE3: Int32Array;
let TD0: Int32Array, TD1: Int32Array, TD2: Int32Array, TD3: Int32Array;

function aesInit() {
  if (SBOX) return;
  SBOX = new Uint8Array(256);
  INV_SBOX = new Uint8Array(256);
  const rotl8 = (x: number, s: number) => ((x << s) | (x >>> (8 - s))) & 255;
  let p = 1,
    q = 1;
  do {
    p = (p ^ (p << 1) ^ (p & 0x80 ? 0x1b : 0)) & 255; // p *= 3
    q ^= q << 1; // q /= 3
    q ^= q << 2;
    q ^= q << 4;
    q &= 255;
    if (q & 0x80) q ^= 0x09;
    SBOX[p] = q ^ rotl8(q, 1) ^ rotl8(q, 2) ^ rotl8(q, 3) ^ rotl8(q, 4) ^ 0x63;
  } while (p !== 1);
  SBOX[0] = 0x63;
  for (let i = 0; i < 256; i++) INV_SBOX[SBOX[i]] = i;

  const xt = (x: number) => ((x << 1) ^ (x & 0x80 ? 0x1b : 0)) & 255;
  const mul = (a: number, b: number) => {
    let r = 0;
    while (b) {
      if (b & 1) r ^= a;
      a = xt(a);
      b >>= 1;
    }
    return r;
  };
  const rot = (t: Int32Array) => t.map((v) => (v >>> 8) | (v << 24));
  TE0 = new Int32Array(256);
  TD0 = new Int32Array(256);
  for (let x = 0; x < 256; x++) {
    const s = SBOX[x];
    TE0[x] = (xt(s) << 24) | (s << 16) | (s << 8) | (xt(s) ^ s);
    const si = INV_SBOX[x];
    TD0[x] = (mul(si, 14) << 24) | (mul(si, 9) << 16) | (mul(si, 13) << 8) | mul(si, 11);
  }
  TE1 = rot(TE0);
  TE2 = rot(TE1);
  TE3 = rot(TE2);
  TD1 = rot(TD0);
  TD2 = rot(TD1);
  TD3 = rot(TD2);
}

interface AesKey {
  nr: number;
  ek: Int32Array; // 加密轮密钥
  dk: Int32Array; // 解密轮密钥（等价逆密码）
}

function aesExpand(key: Uint8Array): AesKey {
  aesInit();
  const nk = key.length >> 2,
    nr = nk + 6,
    n = 4 * (nr + 1);
  const w = new Int32Array(n);
  for (let i = 0; i < nk; i++)
    w[i] = (key[4 * i] << 24) | (key[4 * i + 1] << 16) | (key[4 * i + 2] << 8) | key[4 * i + 3];
  const sub = (t: number) =>
    (SBOX[t >>> 24] << 24) | (SBOX[(t >>> 16) & 255] << 16) | (SBOX[(t >>> 8) & 255] << 8) | SBOX[t & 255];
  let rcon = 1;
  for (let i = nk; i < n; i++) {
    let t = w[i - 1];
    if (i % nk === 0) {
      t = sub((t << 8) | (t >>> 24)) ^ (rcon << 24);
      rcon = ((rcon << 1) ^ (rcon & 0x80 ? 0x1b : 0)) & 255;
    } else if (nk > 6 && i % nk === 4) t = sub(t);
    w[i] = w[i - nk] ^ t;
  }
  const dk = new Int32Array(n);
  for (let r = 0; r <= nr; r++) {
    for (let j = 0; j < 4; j++) {
      let v = w[4 * (nr - r) + j];
      if (r > 0 && r < nr)
        v = TD0[SBOX[v >>> 24]] ^ TD1[SBOX[(v >>> 16) & 255]] ^ TD2[SBOX[(v >>> 8) & 255]] ^ TD3[SBOX[v & 255]];
      dk[4 * r + j] = v;
    }
  }
  return { nr, ek: w, dk };
}

/** 单块加密/解密，就地处理 4 个字（大端） */
function aesBlock(k: AesKey, s: Int32Array, decrypt: boolean) {
  const nr = k.nr;
  const rk = decrypt ? k.dk : k.ek;
  const T0 = decrypt ? TD0 : TE0,
    T1 = decrypt ? TD1 : TE1,
    T2 = decrypt ? TD2 : TE2,
    T3 = decrypt ? TD3 : TE3;
  const SB = decrypt ? INV_SBOX : SBOX;
  // 加密: word j 取 s[j], s[j+1], s[j+2], s[j+3]; 解密: s[j], s[j-1], s[j-2], s[j-3]
  const d1 = decrypt ? 3 : 1,
    d3 = decrypt ? 1 : 3;
  let s0 = s[0] ^ rk[0],
    s1 = s[1] ^ rk[1],
    s2 = s[2] ^ rk[2],
    s3 = s[3] ^ rk[3];
  const st = [0, 0, 0, 0];
  for (let r = 1; r < nr; r++) {
    st[0] = s0; st[1] = s1; st[2] = s2; st[3] = s3;
    const o = 4 * r;
    s0 = T0[st[0] >>> 24] ^ T1[(st[(0 + d1) & 3] >>> 16) & 255] ^ T2[(st[2] >>> 8) & 255] ^ T3[st[(0 + d3) & 3] & 255] ^ rk[o];
    s1 = T0[st[1] >>> 24] ^ T1[(st[(1 + d1) & 3] >>> 16) & 255] ^ T2[(st[3] >>> 8) & 255] ^ T3[st[(1 + d3) & 3] & 255] ^ rk[o + 1];
    s2 = T0[st[2] >>> 24] ^ T1[(st[(2 + d1) & 3] >>> 16) & 255] ^ T2[(st[0] >>> 8) & 255] ^ T3[st[(2 + d3) & 3] & 255] ^ rk[o + 2];
    s3 = T0[st[3] >>> 24] ^ T1[(st[(3 + d1) & 3] >>> 16) & 255] ^ T2[(st[1] >>> 8) & 255] ^ T3[st[(3 + d3) & 3] & 255] ^ rk[o + 3];
  }
  st[0] = s0; st[1] = s1; st[2] = s2; st[3] = s3;
  const o = 4 * nr;
  for (let j = 0; j < 4; j++) {
    s[j] =
      ((SB[st[j] >>> 24] << 24) |
        (SB[(st[(j + d1) & 3] >>> 16) & 255] << 16) |
        (SB[(st[(j + 2) & 3] >>> 8) & 255] << 8) |
        SB[st[(j + d3) & 3] & 255]) ^
      rk[o + j];
  }
}

function readWords(src: Uint8Array, p: number, dst: Int32Array) {
  for (let j = 0; j < 4; j++, p += 4) dst[j] = (src[p] << 24) | (src[p + 1] << 16) | (src[p + 2] << 8) | src[p + 3];
}
function writeWords(src: Int32Array, dst: Uint8Array, p: number) {
  for (let j = 0; j < 4; j++, p += 4) {
    const v = src[j];
    dst[p] = v >>> 24;
    dst[p + 1] = v >>> 16;
    dst[p + 2] = v >>> 8;
    dst[p + 3] = v;
  }
}

/** AES-CBC 解密（无填充处理）；data 长度应为 16 的倍数，多余尾部忽略 */
function aesCbcDecrypt(key: Uint8Array, iv: Uint8Array, data: Uint8Array, start = 0): Uint8Array {
  const k = aesExpand(key);
  const n = ((data.length - start) >> 4) << 4;
  const out = new Uint8Array(Math.max(0, n));
  const s = new Int32Array(4);
  const prev = new Int32Array(4);
  const cur = new Int32Array(4);
  readWords(iv, 0, prev);
  for (let i = 0; i < n; i += 16) {
    readWords(data, start + i, cur);
    s.set(cur);
    aesBlock(k, s, true);
    for (let j = 0; j < 4; j++) s[j] ^= prev[j];
    writeWords(s, out, i);
    prev.set(cur);
  }
  return out;
}

/** AES-CBC 加密（无填充）；R6 哈希中用到 */
function aesCbcEncrypt(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Uint8Array {
  const k = aesExpand(key);
  const n = (data.length >> 4) << 4;
  const out = new Uint8Array(n);
  const s = new Int32Array(4);
  const cur = new Int32Array(4);
  readWords(iv, 0, s);
  for (let i = 0; i < n; i += 16) {
    readWords(data, i, cur);
    for (let j = 0; j < 4; j++) s[j] ^= cur[j];
    aesBlock(k, s, false);
    writeWords(s, out, i);
  }
  return out;
}

/** PDF 中的 AES 数据：前 16 字节为 IV，之后为 CBC 密文 + PKCS#5 填充（宽松去除） */
function pdfAesDecrypt(key: Uint8Array, data: Uint8Array): Uint8Array {
  if (data.length < 32) return new Uint8Array(0); // 至少 IV + 1 块；畸形数据返回空
  const out = aesCbcDecrypt(key, data.subarray(0, 16), data, 16);
  const pad = out[out.length - 1];
  if (pad >= 1 && pad <= 16 && pad <= out.length) {
    let ok = true;
    for (let i = out.length - pad; i < out.length; i++)
      if (out[i] !== pad) {
        ok = false;
        break;
      }
    if (ok) return out.subarray(0, out.length - pad);
  }
  return out;
}

// ───────────────────────────── Standard Security Handler ─────────────────────────────

const PAD = new Uint8Array([
  0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08, 0x2e, 0x2e, 0x00, 0xb6,
  0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
]);

function padPassword(pw: Uint8Array): Uint8Array {
  const out = new Uint8Array(32);
  const n = Math.min(32, pw.length);
  out.set(pw.subarray(0, n));
  out.set(PAD.subarray(0, 32 - n), n);
  return out;
}

type Method = 'None' | 'V2' | 'AESV2' | 'AESV3';

/** Algorithm 2：由（已填充的）用户密码计算文件密钥 */
function computeKeyR4(
  padded: Uint8Array,
  info: EncryptInfo,
  id: Uint8Array,
  n: number,
  encryptMetadata: boolean
): Uint8Array {
  const P = info.P | 0;
  const parts: ArrayLike<number>[] = [
    padded,
    info.O.subarray(0, 32),
    [P & 255, (P >>> 8) & 255, (P >>> 16) & 255, (P >>> 24) & 255],
    id,
  ];
  if (info.R >= 4 && !encryptMetadata) parts.push([255, 255, 255, 255]);
  let key = md5(concat(...parts));
  if (info.R >= 3) for (let i = 0; i < 50; i++) key = md5(key.subarray(0, n));
  return key.slice(0, n);
}

function xorKey(key: Uint8Array, v: number): Uint8Array {
  const k = new Uint8Array(key.length);
  for (let i = 0; i < key.length; i++) k[i] = key[i] ^ v;
  return k;
}

/** Algorithm 4/5/6：校验用户密码，成功返回文件密钥 */
function authUserR4(padded: Uint8Array, info: EncryptInfo, id: Uint8Array, n: number, em: boolean): Uint8Array | null {
  const key = computeKeyR4(padded, info, id, n, em);
  if (info.R === 2) {
    return bytesEqual(rc4(key, PAD), info.U, 32) ? key : null;
  }
  let x = rc4(key, md5(concat(PAD, id)));
  for (let i = 1; i <= 19; i++) x = rc4(xorKey(key, i), x);
  return bytesEqual(x, info.U, 16) ? key : null;
}

/** Algorithm 7：由所有者密码还原（填充后的）用户密码 */
function ownerToUserR4(ownerPadded: Uint8Array, info: EncryptInfo, n: number): Uint8Array {
  let h = md5(ownerPadded);
  if (info.R >= 3) for (let i = 0; i < 50; i++) h = md5(h);
  const key = h.subarray(0, n);
  let data: Uint8Array = info.O.slice(0, 32);
  if (info.R === 2) return rc4(key, data);
  for (let i = 19; i >= 0; i--) data = rc4(xorKey(key, i), data);
  return data;
}

/** R5 / R6 哈希（R6 为 ISO 32000-2 Algorithm 2.B） */
function hashR6(R: number, pw: Uint8Array, salt: Uint8Array, udata: Uint8Array): Uint8Array {
  let K = sha256(concat(pw, salt, udata));
  if (R === 5) return K;
  let i = 0;
  let E: Uint8Array;
  for (;;) {
    const unit = concat(pw, K, udata);
    const K1 = new Uint8Array(unit.length * 64);
    for (let j = 0; j < 64; j++) K1.set(unit, j * unit.length);
    E = aesCbcEncrypt(K.subarray(0, 16), K.subarray(16, 32), K1);
    let sum = 0;
    for (let j = 0; j < 16; j++) sum += E[j];
    const m = sum % 3;
    K = m === 0 ? sha256(E) : m === 1 ? sha384(E) : sha512(E);
    i++;
    if (i >= 64 && E[E.length - 1] <= i - 32) break;
  }
  return K.subarray(0, 32);
}

function authR6(info: EncryptInfo, pw: Uint8Array): Uint8Array | null {
  const R = info.R;
  const U = info.U,
    O = info.O;
  if (U.length < 48 || O.length < 48) return null;
  const zeroIv = new Uint8Array(16);
  // 用户密码
  if (bytesEqual(hashR6(R, pw, U.subarray(32, 40), new Uint8Array(0)), U, 32)) {
    if (!info.UE || info.UE.length < 32) return null;
    const k = hashR6(R, pw, U.subarray(40, 48), new Uint8Array(0));
    return aesCbcDecrypt(k, zeroIv, info.UE.subarray(0, 32));
  }
  // 所有者密码
  const u48 = U.subarray(0, 48);
  if (bytesEqual(hashR6(R, pw, O.subarray(32, 40), u48), O, 32)) {
    if (!info.OE || info.OE.length < 32) return null;
    const k = hashR6(R, pw, O.subarray(40, 48), u48);
    return aesCbcDecrypt(k, zeroIv, info.OE.subarray(0, 32));
  }
  return null;
}

function unsupported(msg: string): never {
  throw new Error('PDF 加密方式不支持：' + msg);
}

export function createDecryptor(info: EncryptInfo, fileId0: Uint8Array, password = ''): PdfDecryptor {
  if (!info || info.Filter !== 'Standard') unsupported(`Filter=${info && info.Filter}（仅支持 Standard 安全处理器）`);
  const V = info.V | 0,
    R = info.R | 0;
  const id = fileId0 || new Uint8Array(0);
  const encryptMetadata = V >= 4 ? info.EncryptMetadata !== false : true;
  if (!info.O || !info.U) unsupported('缺少 /O 或 /U');
  password = password || '';

  // 解析加密方法
  const cfMethod = (name: string | undefined): Method => {
    if (!name || name === 'Identity') return 'None';
    const cf = info.CF && info.CF[name];
    const m = cf ? cf.CFM || 'None' : 'None';
    if (m === 'None' || m === 'V2' || m === 'AESV2' || m === 'AESV3') return m;
    return unsupported(`CFM=${m}`);
  };
  let stmM: Method, strM: Method;
  let n = 5; // 文件密钥字节数（R<=4）
  if (V === 0 || V === 1 || V === 2) {
    stmM = strM = 'V2';
    if (V === 2) n = (info.Length || 40) >> 3;
  } else if (V === 4 || V === 5) {
    stmM = cfMethod(info.StmF);
    strM = cfMethod(info.StrF);
    if (V === 4) {
      let len = info.Length;
      if (!len) {
        const cf = info.CF && info.StmF && info.CF[info.StmF];
        len = (cf && cf.Length) || 128;
      }
      if (len < 40) len <<= 3; // 部分文件 CF.Length 以字节计
      n = len >> 3;
    }
  } else {
    return unsupported(`V=${V}`);
  }
  n = Math.max(5, Math.min(16, n | 0));

  let fileKey: Uint8Array | null = null;
  if (R >= 2 && R <= 4) {
    if (V >= 5) unsupported(`V=${V} R=${R}`);
    // 候选密码字节：PDFDocEncoding 优先；含非 ASCII 字符时再尝试 UTF-8（部分生成器直接写 UTF-8 字节）
    const cands: Uint8Array[] = [];
    const doc = pdfDocBytes(password);
    if (doc) cands.push(doc);
    if (/[^\x00-\x7f]/.test(password)) cands.push(utf8(password));
    for (const c of cands) {
      fileKey = authUserR4(padPassword(c), info, id, n, encryptMetadata);
      if (fileKey) break;
      const user = ownerToUserR4(padPassword(c), info, n);
      fileKey = authUserR4(user, info, id, n, encryptMetadata);
      if (fileKey) break;
    }
  } else if (R === 5 || R === 6) {
    if (V !== 5) unsupported(`V=${V} R=${R}`);
    fileKey = authR6(info, utf8(password).subarray(0, 127));
  } else {
    unsupported(`R=${R}`);
  }
  if (!fileKey) throw new Error(password ? 'PDF 密码错误' : 'PDF 已加密，需要密码');

  const key = fileKey;
  const objKey = (num: number, gen: number, aes: boolean): Uint8Array => {
    const extra = [num & 255, (num >>> 8) & 255, (num >>> 16) & 255, gen & 255, (gen >>> 8) & 255];
    const h = md5(aes ? concat(key, extra, [0x73, 0x41, 0x6c, 0x54]) : concat(key, extra));
    return h.subarray(0, Math.min(key.length + 5, 16));
  };
  const run = (m: Method, data: Uint8Array, num: number, gen: number): Uint8Array => {
    if (!data || !data.length) return data;
    switch (m) {
      case 'V2':
        return rc4(objKey(num, gen, false), data);
      case 'AESV2':
        return pdfAesDecrypt(objKey(num, gen, true), data);
      case 'AESV3':
        return pdfAesDecrypt(key.length === 32 ? key : objKey(num, gen, true), data);
      default:
        return data;
    }
  };
  return {
    encryptMetadata,
    decryptString: (data, num, gen) => run(strM, data, num, gen),
    decryptStream: (data, num, gen) => run(stmM, data, num, gen),
  };
}
