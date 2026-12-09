/**
 * 字形名 → Unicode、基础编码表、标准 14 字体字宽。
 * 只收录常用字形名（Adobe Glyph List 的拉丁、标点、符号、希腊字母部分），重音字母按「基字母 + 重音名」组合生成。
 */

const NAMES: Record<string, string> = {
  space: ' ', exclam: '!', quotedbl: '"', numbersign: '#', dollar: '$', percent: '%', ampersand: '&', quotesingle: "'",
  quoteright: '’', parenleft: '(', parenright: ')', asterisk: '*', plus: '+', comma: ',', hyphen: '-', period: '.',
  slash: '/', zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
  colon: ':', semicolon: ';', less: '<', equal: '=', greater: '>', question: '?', at: '@', bracketleft: '[', backslash: '\\',
  bracketright: ']', asciicircum: '^', underscore: '_', grave: '`', quoteleft: '‘', braceleft: '{', bar: '|',
  braceright: '}', asciitilde: '~', exclamdown: '¡', cent: '¢', sterling: '£', fraction: '⁄', yen: '¥', florin: 'ƒ',
  section: '§', currency: '¤', quotedblleft: '“', guillemotleft: '«', guilsinglleft: '‹', guilsinglright: '›',
  fi: 'ﬁ', fl: 'ﬂ', ff: 'ﬀ', ffi: 'ﬃ', ffl: 'ﬄ', endash: '–', dagger: '†', daggerdbl: '‡',
  periodcentered: '·', middot: '·', paragraph: '¶', bullet: '•', quotesinglbase: '‚', quotedblbase: '„',
  quotedblright: '”', guillemotright: '»', ellipsis: '…', perthousand: '‰', questiondown: '¿', acute: '´',
  circumflex: 'ˆ', tilde: '˜', macron: '¯', breve: '˘', dotaccent: '˙', dieresis: '¨', ring: '˚', cedilla: '¸',
  hungarumlaut: '˝', ogonek: '˛', caron: 'ˇ', emdash: '—', AE: 'Æ', ordfeminine: 'ª', Lslash: 'Ł', Oslash: 'Ø', OE: 'Œ',
  ordmasculine: 'º', ae: 'æ', dotlessi: 'ı', lslash: 'ł', oslash: 'ø', oe: 'œ', germandbls: 'ß', Eth: 'Ð', eth: 'ð',
  Thorn: 'Þ', thorn: 'þ', brokenbar: '¦', copyright: '©', registered: '®', trademark: '™', degree: '°', plusminus: '±',
  multiply: '×', divide: '÷', mu: 'µ', logicalnot: '¬', minus: '−', onehalf: '½', onequarter: '¼', threequarters: '¾',
  onesuperior: '¹', twosuperior: '²', threesuperior: '³', nbspace: ' ', nonbreakingspace: ' ', sfthyphen: '­',
  softhyphen: '­', Euro: '€', euro: '€', Dcroat: 'Đ', dcroat: 'đ', Hbar: 'Ħ', hbar: 'ħ', IJ: 'Ĳ', ij: 'ĳ', Eng: 'Ŋ',
  eng: 'ŋ', kgreenlandic: 'ĸ', napostrophe: 'ŉ', Ldot: 'Ŀ', ldot: 'ŀ', dotlessj: 'ȷ', commaaccent: '̦', mu1: 'µ',
  lozenge: '◊', notequal: '≠', lessequal: '≤', greaterequal: '≥', infinity: '∞', partialdiff: '∂', summation: '∑',
  product: '∏', pi: 'π', integral: '∫', Omega: 'Ω', radical: '√', approxequal: '≈', increment: '∆', Delta: 'Δ',
  universal: '∀', existential: '∃', suchthat: '∋', emptyset: '∅', gradient: '∇', element: '∈', notelement: '∉',
  intersection: '∩', union: '∪', arrowleft: '←', arrowright: '→', arrowup: '↑', arrowdown: '↓', arrowboth: '↔',
  arrowdblleft: '⇐', arrowdblright: '⇒', arrowdblboth: '⇔', therefore: '∴', perpendicular: '⊥', congruent: '≅',
  equivalence: '≡', proportional: '∝', angle: '∠', logicaland: '∧', logicalor: '∨', dotmath: '⋅', similar: '∼',
  minute: '′', second: '″', propersubset: '⊂', propersuperset: '⊃', reflexsubset: '⊆', reflexsuperset: '⊇',
  circleplus: '⊕', circlemultiply: '⊗', club: '♣', diamond: '♦', heart: '♥', spade: '♠', aleph: 'ℵ', weierstrass: '℘',
  Ifraktur: 'ℑ', Rfraktur: 'ℜ', carriagereturn: '↵', angleleft: '〈', angleright: '〉', registerserif: '®',
  copyrightserif: '©', trademarkserif: '™', registersans: '®', copyrightsans: '©', trademarksans: '™', filledbox: '■',
  H22073: '□', H18543: '▪', H18551: '▫', H18533: '●', triagup: '▲', triagdn: '▼', triagrt: '►', triaglf: '◄',
  circle: '○', openbullet: '◦', blackcircle: '●', check: '✓', uni2713: '✓',
  Alpha: 'Α', Beta: 'Β', Gamma: 'Γ', Epsilon: 'Ε', Zeta: 'Ζ', Eta: 'Η', Theta: 'Θ', Iota: 'Ι', Kappa: 'Κ', Lambda: 'Λ',
  Mu: 'Μ', Nu: 'Ν', Xi: 'Ξ', Omicron: 'Ο', Pi: 'Π', Rho: 'Ρ', Sigma: 'Σ', Tau: 'Τ', Upsilon: 'Υ', Phi: 'Φ', Chi: 'Χ',
  Psi: 'Ψ', alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', zeta: 'ζ', eta: 'η', theta: 'θ', iota: 'ι',
  kappa: 'κ', lambda: 'λ', nu: 'ν', xi: 'ξ', omicron: 'ο', rho: 'ρ', sigma: 'σ', sigma1: 'ς', tau: 'τ', upsilon: 'υ',
  phi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω', theta1: 'ϑ', phi1: 'ϕ', omega1: 'ϖ', Upsilon1: 'ϒ', mugreek: 'μ',
};

const ACCENTS: Record<string, string> = {
  acute: '́', grave: '̀', circumflex: '̂', dieresis: '̈', tilde: '̃', ring: '̊',
  cedilla: '̧', caron: '̌', macron: '̄', breve: '̆', ogonek: '̨', dotaccent: '̇',
  hungarumlaut: '̋', commaaccent: '̦',
};

const cache = new Map<string, string | undefined>();

/** 字形名 → Unicode 字符串；无法识别时返回 undefined */
export function glyphToUnicode(name: string): string | undefined {
  if (cache.has(name)) return cache.get(name);
  const r = resolveGlyph(name);
  cache.set(name, r);
  return r;
}

function resolveGlyph(name: string): string | undefined {
  if (!name || name === '.notdef') return undefined;
  if (NAMES[name] !== undefined) return NAMES[name];
  if (name.length === 1) return name;
  // 后缀：a.sc、one.oldstyle
  const dot = name.indexOf('.');
  if (dot > 0) return glyphToUnicode(name.slice(0, dot));
  // 连字：f_f_i
  if (name.includes('_')) {
    const parts = name.split('_').map(glyphToUnicode);
    return parts.every((p) => p !== undefined) ? parts.join('') : undefined;
  }
  let m = /^uni((?:[0-9A-Fa-f]{4})+)$/.exec(name);
  if (m) {
    let s = '';
    for (let i = 0; i < m[1].length; i += 4) s += String.fromCharCode(parseInt(m[1].slice(i, i + 4), 16));
    return s;
  }
  m = /^u([0-9A-Fa-f]{4,6})$/.exec(name);
  if (m) {
    const cp = parseInt(m[1], 16);
    return cp <= 0x10ffff ? String.fromCodePoint(cp) : undefined;
  }
  // 重音字母：Aacute、ccedilla、Scommaaccent
  for (const acc in ACCENTS) {
    if (name.length > acc.length && name.endsWith(acc)) {
      const base = name.slice(0, -acc.length);
      const b = base === 'dotless' ? undefined : base.length === 1 ? base : NAMES[base];
      if (b) return (b + ACCENTS[acc]).normalize('NFC');
    }
  }
  // 小型大写 Asmall
  if (/^[A-Z]small$/.test(name)) return name[0].toLowerCase();
  return undefined;
}

// ---------------------------------------------------------------- 基础编码 → Unicode

function decoder(label: string): ((code: number) => string) | undefined {
  try {
    const td = new TextDecoder(label);
    const table: string[] = [];
    for (let i = 0; i < 256; i++) table.push(td.decode(new Uint8Array([i])));
    return (c) => table[c];
  } catch {
    return undefined;
  }
}

const STANDARD_HIGH: Record<number, string> = {
  0x27: '’', 0x60: '‘', 0xa1: '¡', 0xa2: '¢', 0xa3: '£', 0xa4: '⁄', 0xa5: '¥', 0xa6: 'ƒ', 0xa7: '§', 0xa8: '¤',
  0xa9: "'", 0xaa: '“', 0xab: '«', 0xac: '‹', 0xad: '›', 0xae: 'ﬁ', 0xaf: 'ﬂ', 0xb1: '–',
  0xb2: '†', 0xb3: '‡', 0xb4: '·', 0xb6: '¶', 0xb7: '•', 0xb8: '‚', 0xb9: '„', 0xba: '”',
  0xbb: '»', 0xbc: '…', 0xbd: '‰', 0xbf: '¿', 0xc1: '`', 0xc2: '´', 0xc3: 'ˆ', 0xc4: '˜', 0xc5: '¯', 0xc6: '˘',
  0xc7: '˙', 0xc8: '¨', 0xca: '˚', 0xcb: '¸', 0xcd: '˝', 0xce: '˛', 0xcf: 'ˇ', 0xd0: '—', 0xe1: 'Æ', 0xe3: 'ª',
  0xe8: 'Ł', 0xe9: 'Ø', 0xea: 'Œ', 0xeb: 'º', 0xf1: 'æ', 0xf5: 'ı', 0xf8: 'ł', 0xf9: 'ø', 0xfa: 'œ', 0xfb: 'ß',
};

const SYMBOL: Record<number, string> = {
  0x22: '∀', 0x24: '∃', 0x27: '∋', 0x2a: '∗', 0x2d: '−', 0x40: '≅', 0x5c: '∴', 0x5e: '⊥', 0x60: '', 0x7e: '∼',
  0xa1: 'ϒ', 0xa2: '′', 0xa3: '≤', 0xa4: '⁄', 0xa5: '∞', 0xa6: 'ƒ', 0xa7: '♣', 0xa8: '♦', 0xa9: '♥', 0xaa: '♠', 0xab: '↔',
  0xac: '←', 0xad: '↑', 0xae: '→', 0xaf: '↓', 0xb0: '°', 0xb1: '±', 0xb2: '″', 0xb3: '≥', 0xb4: '×', 0xb5: '∝', 0xb6: '∂',
  0xb7: '•', 0xb8: '÷', 0xb9: '≠', 0xba: '≡', 0xbb: '≈', 0xbc: '…', 0xc0: 'ℵ', 0xc1: 'ℑ', 0xc2: 'ℜ', 0xc3: '℘', 0xc4: '⊗',
  0xc5: '⊕', 0xc6: '∅', 0xc7: '∩', 0xc8: '∪', 0xc9: '⊃', 0xca: '⊇', 0xcb: '⊄', 0xcc: '⊂', 0xcd: '⊆', 0xce: '∈', 0xcf: '∉',
  0xd0: '∠', 0xd1: '∇', 0xd2: '®', 0xd3: '©', 0xd4: '™', 0xd5: '∏', 0xd6: '√', 0xd7: '⋅', 0xd8: '¬', 0xd9: '∧', 0xda: '∨',
  0xdb: '⇔', 0xdc: '⇐', 0xdd: '⇑', 0xde: '⇒', 0xdf: '⇓', 0xe0: '◊', 0xe1: '〈', 0xe5: '∑', 0xf1: '〉', 0xf2: '∫',
};
const GREEK_UP = 'ΑΒΧΔΕΦΓΗΙϑΚΛΜΝΟΠΘΡΣΤΥςΩΞΨΖ';
const GREEK_LO = 'αβχδεφγηιϕκλμνοπθρστυϖωξψζ';

export type BaseEncoding = 'StandardEncoding' | 'WinAnsiEncoding' | 'MacRomanEncoding' | 'MacExpertEncoding' | 'Symbol' | 'ZapfDingbats' | 'PDFDoc';

let winAnsi: ((c: number) => string) | undefined;
let macRoman: ((c: number) => string) | undefined;

export function baseEncodingUnicode(enc: BaseEncoding, code: number): string | undefined {
  switch (enc) {
    case 'WinAnsiEncoding':
    case 'PDFDoc': {
      winAnsi ||= decoder('windows-1252') || ((c) => String.fromCharCode(c));
      if (code < 32) return undefined;
      return winAnsi(code);
    }
    case 'MacRomanEncoding': {
      macRoman ||= decoder('macintosh') || decoder('windows-1252') || ((c) => String.fromCharCode(c));
      if (code < 32) return undefined;
      return macRoman(code);
    }
    case 'Symbol': {
      if (SYMBOL[code]) return SYMBOL[code];
      if (code >= 0x41 && code <= 0x5a) return GREEK_UP[code - 0x41];
      if (code >= 0x61 && code <= 0x7a) return GREEK_LO[code - 0x61];
      return code >= 32 && code < 127 ? String.fromCharCode(code) : undefined;
    }
    case 'ZapfDingbats':
      return code >= 32 ? String.fromCharCode(0x2700 + code - 0x20) : undefined;
    default:
      if (STANDARD_HIGH[code]) return STANDARD_HIGH[code];
      return code >= 32 && code < 127 ? String.fromCharCode(code) : undefined;
  }
}

// ---------------------------------------------------------------- 标准字体字宽（ASCII 32~126，千分之一 em）

const HELVETICA = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const HELVETICA_BOLD = [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584];
const TIMES = [250, 333, 408, 500, 500, 833, 778, 180, 333, 333, 500, 564, 250, 333, 250, 278, 500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 278, 278, 564, 564, 564, 444, 921, 722, 667, 667, 722, 611, 556, 722, 722, 333, 389, 722, 611, 889, 722, 722, 556, 722, 667, 556, 611, 722, 722, 944, 722, 722, 611, 333, 278, 333, 469, 500, 333, 444, 500, 444, 500, 444, 333, 500, 500, 278, 278, 500, 278, 778, 500, 500, 500, 500, 333, 389, 278, 500, 500, 722, 500, 500, 444, 480, 200, 480, 541];
const TIMES_BOLD = [250, 333, 555, 500, 500, 1000, 833, 278, 333, 333, 500, 570, 250, 333, 250, 278, 500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 333, 333, 570, 570, 570, 500, 930, 722, 667, 722, 722, 667, 611, 778, 778, 389, 500, 778, 667, 944, 722, 778, 611, 778, 722, 556, 667, 722, 722, 1000, 722, 722, 667, 333, 278, 333, 581, 500, 333, 500, 556, 444, 556, 444, 333, 500, 556, 278, 333, 556, 278, 833, 556, 500, 556, 556, 444, 389, 333, 556, 500, 722, 500, 500, 444, 394, 220, 394, 520];

/**
 * 标准 14 字体（及常见别名）在无 /Widths 时的字宽（千分之一 em），按 Unicode 字符取。
 * 返回 undefined 表示不是标准字体
 */
export function standardWidths(baseFont: string): ((ch: string) => number) | undefined {
  const n = baseFont.replace(/^[A-Z]{6}\+/, '').replace(/[\s,-]/g, '').toLowerCase();
  let table: number[] | undefined;
  let avg = 556;
  if (/courier|mono/.test(n)) return () => 600;
  if (/symbol|dingbat/.test(n)) return () => 600;
  const bold = /bold|black|heavy/.test(n);
  if (/times|roman|serif|georgia/.test(n)) {
    table = bold ? TIMES_BOLD : TIMES;
    avg = 500;
  } else if (/helvetica|arial|sans/.test(n)) table = bold ? HELVETICA_BOLD : HELVETICA;
  else return undefined;
  return (ch) => {
    const c = ch.charCodeAt(0);
    if (c >= 32 && c <= 126) {
      // 标准编码的弯引号
      return table[c - 32];
    }
    if (ch === '’' || ch === '‘') return table[7];
    if (c >= 0x2e80) return 1000;
    return avg;
  };
}
