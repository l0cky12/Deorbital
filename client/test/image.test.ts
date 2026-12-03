import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { imageSize } from "../hyprland.ts";
import { encodeJpeg, ImageError, paintBlack, parsePpm, scaleTo, type Raster } from "../image.ts";

const ppm = (w: number, h: number, fill: (x: number, y: number) => [number, number, number], header = ""): Buffer => {
  const body = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) body.set(fill(x, y), (y * w + x) * 3);
  return Buffer.concat([Buffer.from(`P6\n${header}${w} ${h}\n255\n`), body]);
};
const pixel = (r: Raster, x: number, y: number): number[] => [...r.rgb.slice((y * r.width + x) * 3, (y * r.width + x) * 3 + 3)];

test("a PPM from grim is read, with a comment in its header, and a cut-short or odd one is refused", () => {
  const r = parsePpm(ppm(3, 2, (x, y) => [x * 10, y * 10, 5], "# made by grim\n"));
  assert.equal(r.width, 3);
  assert.equal(r.height, 2);
  assert.deepEqual(pixel(r, 2, 1), [20, 10, 5]);
  assert.throws(() => parsePpm(ppm(3, 2, () => [0, 0, 0]).subarray(0, 20)), ImageError);
  assert.throws(() => parsePpm(Buffer.from("P5\n1 1\n255\n\0")), /not return a PPM/);
  assert.throws(() => parsePpm(Buffer.from("P6\n1 1\n65535\n\0\0\0\0\0\0")), /8 bits/);
  assert.throws(() => parsePpm(Buffer.from("P6\n0 5\n255\n")), ImageError);
});

test("painting black stays inside the image and covers exactly the rectangle", () => {
  const r = parsePpm(ppm(10, 10, () => [200, 100, 50]));
  paintBlack(r, [{ x: 2, y: 3, width: 4, height: 2 }, { x: -5, y: -5, width: 7, height: 7 }, { x: 8, y: 8, width: 50, height: 50 }, { x: 50, y: 50, width: 5, height: 5 }]);
  assert.deepEqual(pixel(r, 2, 3), [0, 0, 0]);
  assert.deepEqual(pixel(r, 5, 4), [0, 0, 0]);
  assert.deepEqual(pixel(r, 6, 4), [200, 100, 50]);
  assert.deepEqual(pixel(r, 2, 5), [200, 100, 50]);
  assert.deepEqual(pixel(r, 0, 0), [0, 0, 0], "clipped at the top left");
  assert.deepEqual(pixel(r, 1, 1), [0, 0, 0]);
  assert.deepEqual(pixel(r, 2, 2), [200, 100, 50]);
  assert.deepEqual(pixel(r, 9, 9), [0, 0, 0], "clipped at the bottom right");
  assert.deepEqual(pixel(r, 7, 7), [200, 100, 50]);
});

test("scaling averages the pixels each new pixel covers, and the same size is returned as is", () => {
  const r = parsePpm(ppm(4, 2, (x) => (x < 2 ? [100, 0, 0] : [0, 200, 0])));
  assert.deepEqual(pixel(scaleTo(r, { width: 2, height: 1 }), 0, 0), [100, 0, 0]);
  assert.deepEqual(pixel(scaleTo(r, { width: 2, height: 1 }), 1, 0), [0, 200, 0]);
  assert.deepEqual(pixel(scaleTo(r, { width: 1, height: 1 }), 0, 0), [50, 100, 0]);
  assert.equal(scaleTo(r, { width: 4, height: 2 }), r);
  const odd = scaleTo(parsePpm(ppm(5, 5, () => [90, 90, 90])), { width: 2, height: 3 });
  assert.equal(odd.width, 2);
  assert.ok(odd.rgb.every((v) => v === 90), "an even picture stays even at any ratio");
});

test("a black rectangle stays black after scaling down", () => {
  const r = parsePpm(ppm(200, 100, () => [250, 250, 250]));
  paintBlack(r, [{ x: 40, y: 20, width: 80, height: 40 }]);
  const small = scaleTo(r, { width: 100, height: 50 });
  assert.deepEqual(pixel(small, 40, 20), [0, 0, 0]);
  assert.deepEqual(pixel(small, 5, 5), [250, 250, 250]);
});

test("the JPEG has the markers, the size, and a size that imageSize reads, at sizes that are not multiples of 16", () => {
  for (const [w, h] of [[1, 1], [16, 16], [37, 21], [100, 75], [255, 3]] as const) {
    const out = encodeJpeg(parsePpm(ppm(w, h, (x, y) => [x % 256, y % 256, 128])), 70);
    assert.deepEqual([...out.subarray(0, 2)], [0xff, 0xd8]);
    assert.deepEqual([...out.subarray(out.length - 2)], [0xff, 0xd9]);
    assert.deepEqual(imageSize(out), { width: w, height: h }, `${w}x${h}`);
  }
});

/** A real JPEG decoder if the machine has ImageMagick, which the X11 tests need anyway. */
function decode(jpeg: Buffer): Raster | undefined {
  const dir = mkdtempSync(join(tmpdir(), "deorbital-jpeg-"));
  try {
    writeFileSync(join(dir, "in.jpg"), jpeg);
    for (const [cmd, pre] of [["magick", []], ["convert", []]] as const) {
      const run = spawnSync(cmd, [...pre, join(dir, "in.jpg"), "ppm:-"], { maxBuffer: 1 << 26 });
      if (!run.error && run.status === 0) return parsePpm(run.stdout);
    }
    return undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a real decoder reads the JPEG back to nearly the same picture, which checks the Huffman and quantisation tables", (t) => {
  const src = parsePpm(ppm(37, 21, (x, y) => [Math.round((255 * x) / 36), Math.round((255 * y) / 20), 120]));
  const back = decode(encodeJpeg(src, 90));
  if (!back) return t.skip("ImageMagick is not installed");
  assert.equal(back.width, 37);
  assert.equal(back.height, 21);
  let total = 0;
  for (let i = 0; i < src.rgb.length; i++) total += Math.abs(src.rgb[i]! - back.rgb[i]!);
  assert.ok(total / src.rgb.length < 3, `mean error ${total / src.rgb.length}`);
});

test("black stays black and a flat colour stays flat through a real decoder", (t) => {
  const src = parsePpm(ppm(64, 64, () => [200, 40, 40]));
  paintBlack(src, [{ x: 0, y: 0, width: 32, height: 64 }]);
  const back = decode(encodeJpeg(src, 70));
  if (!back) return t.skip("ImageMagick is not installed");
  assert.ok(pixel(back, 10, 30).every((v) => v <= 2), "the painted half is black");
  assert.ok(Math.abs(pixel(back, 50, 30)[0]! - 200) <= 4 && Math.abs(pixel(back, 50, 30)[1]! - 40) <= 4);
});
