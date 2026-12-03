import type { Rect, Size } from "./backend.ts";

// The pixel work of a Wayland screenshot, in this process. `grim` hands over the monitor as a raw PPM, never-capture
// windows and unknown layers are painted black here, and the result is scaled and written as a baseline JPEG. It is done
// in Node because the only programs the Hyprland client may run are hyprctl, grim, wlrctl, wtype and wl-clipboard, and
// none of them can paint a rectangle. No npm package is used.

/** Packed 8-bit RGB, `width * height * 3` bytes, row by row from the top left. */
export interface Raster {
  width: number;
  height: number;
  rgb: Uint8Array;
}

export class ImageError extends Error {}

/** Reads the binary PPM (`P6`) that `grim -t ppm` writes. */
export function parsePpm(data: Buffer): Raster {
  let at = 0;
  const token = (): string => {
    for (;;) {
      while (at < data.length && /\s/.test(String.fromCharCode(data[at]!))) at++;
      if (data[at] !== 0x23) break; // '#' starts a comment that runs to the end of the line
      while (at < data.length && data[at] !== 0x0a) at++;
    }
    const start = at;
    while (at < data.length && !/\s/.test(String.fromCharCode(data[at]!))) at++;
    return data.toString("latin1", start, at);
  };
  if (token() !== "P6") throw new ImageError("grim did not return a PPM image");
  const width = Number(token());
  const height = Number(token());
  const max = Number(token());
  at++; // the single whitespace byte after the header
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 16_384 || height > 16_384) throw new ImageError("the PPM image has no usable size");
  if (max !== 255) throw new ImageError("the PPM image is not 8 bits per channel");
  const need = width * height * 3;
  if (data.length - at < need) throw new ImageError("the PPM image is cut short");
  return { width, height, rgb: new Uint8Array(data.buffer, data.byteOffset + at, need) };
}

/** Paints each rectangle black, in place. Parts outside the image are ignored. */
export function paintBlack(image: Raster, rects: readonly Rect[]): void {
  for (const r of rects) {
    const x0 = Math.max(0, Math.floor(r.x));
    const y0 = Math.max(0, Math.floor(r.y));
    const x1 = Math.min(image.width, Math.ceil(r.x + r.width));
    const y1 = Math.min(image.height, Math.ceil(r.y + r.height));
    if (x1 <= x0) continue;
    for (let y = y0; y < y1; y++) image.rgb.fill(0, (y * image.width + x0) * 3, (y * image.width + x1) * 3);
  }
}

/** The image scaled to `size` by averaging the source pixels each new pixel covers. */
export function scaleTo(image: Raster, size: Size): Raster {
  const { width: sw, height: sh } = image;
  const { width: dw, height: dh } = size;
  if (sw === dw && sh === dh) return image;
  const out = new Uint8Array(dw * dh * 3);
  const xs = new Int32Array(dw + 1);
  for (let x = 0; x <= dw; x++) xs[x] = Math.min(sw, Math.floor((x * sw) / dw));
  for (let dy = 0; dy < dh; dy++) {
    const y0 = Math.min(sh - 1, Math.floor((dy * sh) / dh));
    const y1 = Math.max(y0 + 1, Math.min(sh, Math.floor(((dy + 1) * sh) / dh)));
    for (let dx = 0; dx < dw; dx++) {
      const x0 = Math.min(sw - 1, xs[dx]!);
      const x1 = Math.max(x0 + 1, xs[dx + 1]!);
      let r = 0;
      let g = 0;
      let b = 0;
      for (let y = y0; y < y1; y++) {
        let i = (y * sw + x0) * 3;
        for (let x = x0; x < x1; x++, i += 3) {
          r += image.rgb[i]!;
          g += image.rgb[i + 1]!;
          b += image.rgb[i + 2]!;
        }
      }
      const n = (y1 - y0) * (x1 - x0);
      const o = (dy * dw + dx) * 3;
      out[o] = Math.round(r / n);
      out[o + 1] = Math.round(g / n);
      out[o + 2] = Math.round(b / n);
    }
  }
  return { width: dw, height: dh, rgb: out };
}

// ---- baseline JPEG, 4:2:0, the standard tables of ITU T.81 Annex K

const ZIGZAG = [0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63];

// The standard tables are in raster order. Each is written to the file in zigzag order.
const LUMA_Q = [16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62, 18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99];
const CHROMA_Q = [17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99];

interface Huffman {
  bits: number[];
  values: number[];
}

const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);

const DC_LUMA: Huffman = { bits: [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0], values: range(0, 11) };
const DC_CHROMA: Huffman = { bits: [0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0], values: range(0, 11) };
const AC_LUMA: Huffman = {
  bits: [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d],
  values: [
    0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0, 0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa,
  ],
};
const AC_CHROMA: Huffman = {
  bits: [0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77],
  values: [
    0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71, 0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91, 0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0, 0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa,
  ],
};

/** The code and its length for each symbol, from a table's counts of codes per length (T.81 Annex C). */
function codes(h: Huffman): { code: Uint16Array; size: Uint8Array } {
  const code = new Uint16Array(256);
  const size = new Uint8Array(256);
  let next = 0;
  let k = 0;
  for (let length = 1; length <= 16; length++) {
    for (let i = 0; i < h.bits[length - 1]!; i++) {
      const symbol = h.values[k++]!;
      code[symbol] = next++;
      size[symbol] = length;
    }
    next <<= 1;
  }
  return { code, size };
}

const DCT = (() => {
  const m = new Float64Array(64);
  for (let u = 0; u < 8; u++) for (let x = 0; x < 8; x++) m[u * 8 + x] = (u === 0 ? Math.SQRT1_2 : 1) * 0.5 * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
  return m;
})();

class Bits {
  private out: number[] = [];
  private acc = 0;
  private n = 0;
  write(code: number, length: number): void {
    if (length === 0) return;
    this.acc = (this.acc << length) | (code & ((1 << length) - 1));
    this.n += length;
    while (this.n >= 8) {
      const byte = (this.acc >> (this.n - 8)) & 0xff;
      this.out.push(byte);
      if (byte === 0xff) this.out.push(0);
      this.n -= 8;
    }
    this.acc &= (1 << this.n) - 1;
  }
  finish(): Buffer {
    if (this.n > 0) this.write(0x7f, 8 - this.n);
    return Buffer.from(this.out);
  }
}

const scaleTable = (base: number[], quality: number): number[] => {
  const q = Math.min(100, Math.max(1, Math.round(quality)));
  const factor = q < 50 ? 5000 / q : 200 - q * 2;
  return base.map((v) => Math.min(255, Math.max(1, Math.floor((v * factor + 50) / 100))));
};

const category = (v: number): number => {
  let a = Math.abs(v);
  let n = 0;
  while (a > 0) {
    n++;
    a >>= 1;
  }
  return n;
};

/** A baseline JPEG of `image`, 4:2:0, with the standard Huffman tables. Quality is 1 to 100 as in libjpeg. */
export function encodeJpeg(image: Raster, quality = 80): Buffer {
  const { width, height, rgb } = image;
  const lumaQ = scaleTable(LUMA_Q, quality);
  const chromaQ = scaleTable(CHROMA_Q, quality);
  const dcL = codes(DC_LUMA);
  const dcC = codes(DC_CHROMA);
  const acL = codes(AC_LUMA);
  const acC = codes(AC_CHROMA);

  // Planes padded to whole 16x16 blocks by repeating the last row and column.
  const pw = Math.ceil(width / 16) * 16;
  const ph = Math.ceil(height / 16) * 16;
  const Y = new Float64Array(pw * ph);
  const Cb = new Float64Array(pw * ph);
  const Cr = new Float64Array(pw * ph);
  for (let y = 0; y < ph; y++) {
    const sy = Math.min(y, height - 1);
    for (let x = 0; x < pw; x++) {
      const i = (sy * width + Math.min(x, width - 1)) * 3;
      const r = rgb[i]!;
      const g = rgb[i + 1]!;
      const b = rgb[i + 2]!;
      const o = y * pw + x;
      Y[o] = 0.299 * r + 0.587 * g + 0.114 * b - 128;
      Cb[o] = -0.168736 * r - 0.331264 * g + 0.5 * b;
      Cr[o] = 0.5 * r - 0.418688 * g - 0.081312 * b;
    }
  }
  const cw = pw / 2;
  const chroma = (plane: Float64Array): Float64Array => {
    const out = new Float64Array(cw * (ph / 2));
    for (let y = 0; y < ph / 2; y++) {
      for (let x = 0; x < cw; x++) {
        const o = 2 * y * pw + 2 * x;
        out[y * cw + x] = (plane[o]! + plane[o + 1]! + plane[o + pw]! + plane[o + pw + 1]!) / 4;
      }
    }
    return out;
  };
  const cb = chroma(Cb);
  const cr = chroma(Cr);

  const bits = new Bits();
  const tmp = new Float64Array(64);
  const coef = new Float64Array(64);
  const quantised = new Int32Array(64);
  const emit = (table: { code: Uint16Array; size: Uint8Array }, symbol: number): void => bits.write(table.code[symbol]!, table.size[symbol]!);

  /** One 8x8 block of `plane` (row stride `stride`) at (bx, by): transform, quantise and write. Returns the block's DC value. */
  const block = (plane: Float64Array, stride: number, bx: number, by: number, q: number[], dc: { code: Uint16Array; size: Uint8Array }, ac: { code: Uint16Array; size: Uint8Array }, previous: number): number => {
    // coef = M * f * M^T
    for (let u = 0; u < 8; u++) {
      for (let x = 0; x < 8; x++) {
        let s = 0;
        for (let y = 0; y < 8; y++) s += DCT[u * 8 + y]! * plane[(by + y) * stride + bx + x]!;
        tmp[u * 8 + x] = s;
      }
    }
    for (let u = 0; u < 8; u++) {
      for (let v = 0; v < 8; v++) {
        let s = 0;
        for (let x = 0; x < 8; x++) s += tmp[u * 8 + x]! * DCT[v * 8 + x]!;
        coef[u * 8 + v] = s;
      }
    }
    for (let k = 0; k < 64; k++) quantised[k] = Math.round(coef[ZIGZAG[k]!]! / q[ZIGZAG[k]!]!);
    const diff = quantised[0]! - previous;
    const size = category(diff);
    emit(dc, size);
    bits.write(diff < 0 ? diff - 1 : diff, size);
    let run = 0;
    for (let k = 1; k < 64; k++) {
      const v = quantised[k]!;
      if (v === 0) {
        run++;
        continue;
      }
      while (run > 15) {
        emit(ac, 0xf0);
        run -= 16;
      }
      const s = category(v);
      emit(ac, (run << 4) | s);
      bits.write(v < 0 ? v - 1 : v, s);
      run = 0;
    }
    if (run > 0) emit(ac, 0x00);
    return quantised[0]!;
  };

  let dcY = 0;
  let dcCb = 0;
  let dcCr = 0;
  for (let my = 0; my < ph; my += 16) {
    for (let mx = 0; mx < pw; mx += 16) {
      dcY = block(Y, pw, mx, my, lumaQ, dcL, acL, dcY);
      dcY = block(Y, pw, mx + 8, my, lumaQ, dcL, acL, dcY);
      dcY = block(Y, pw, mx, my + 8, lumaQ, dcL, acL, dcY);
      dcY = block(Y, pw, mx + 8, my + 8, lumaQ, dcL, acL, dcY);
      dcCb = block(cb, cw, mx / 2, my / 2, chromaQ, dcC, acC, dcCb);
      dcCr = block(cr, cw, mx / 2, my / 2, chromaQ, dcC, acC, dcCr);
    }
  }

  const segment = (marker: number, body: number[]): Buffer => Buffer.from([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff, ...body]);
  const dqt = (id: number, q: number[]): Buffer => segment(0xdb, [id, ...ZIGZAG.map((z) => q[z]!)]);
  const dht = (cls: number, id: number, h: Huffman): Buffer => segment(0xc4, [(cls << 4) | id, ...h.bits, ...h.values]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    segment(0xe0, [0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]),
    dqt(0, lumaQ),
    dqt(1, chromaQ),
    segment(0xc0, [8, height >> 8, height & 0xff, width >> 8, width & 0xff, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]),
    dht(0, 0, DC_LUMA),
    dht(1, 0, AC_LUMA),
    dht(0, 1, DC_CHROMA),
    dht(1, 1, AC_CHROMA),
    segment(0xda, [3, 1, 0x00, 2, 0x11, 3, 0x11, 0, 63, 0]),
    bits.finish(),
    Buffer.from([0xff, 0xd9]),
  ]);
}
