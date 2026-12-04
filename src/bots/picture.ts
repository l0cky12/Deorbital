/** The marks a person can pick for a bot. The page draws them by name (PICTURE_SHAPES in chat.html) and migration 0030 checks the same lists. */
export const PICTURE_SHAPES = [
  "round", "square", "hexagon", "pentagon", "drop", "flower", "pill",
  "cloud", "star", "triangle", "diamond", "heart", "octagon", "shield",
] as const;
export type PictureShape = (typeof PICTURE_SHAPES)[number];

/** The mark colors, in the order of the `--bot-mark-*` tokens of app.css. They are not the chat colors. */
export const PICTURE_COLORS = ["white", "brown", "red", "orange", "amber", "yellow", "green", "teal", "blue", "violet", "pink", "grey"] as const;
export type PictureColor = (typeof PICTURE_COLORS)[number];

/** A shape and a color: the mark the page draws for a bot that has no picture of its own. */
export type PicturePreset = { shape: PictureShape; color: PictureColor };

/** The picture is stored at this size or smaller. The page crops to a square and scales to it before it uploads. */
export const MAX_PICTURE_PX = 256;
/** A 256 px square is far smaller than this. The limit keeps junk out of a file that is stored as it came. */
export const MAX_PICTURE_BYTES = 1024 * 1024;

export type PictureType = { mime: "image/png" | "image/webp"; ext: "png" | "webp" };

/** The file did not pass the check. The message says what to do and is shown to the person. */
export class InvalidPicture extends Error {}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngSize(bytes: Buffer): { width: number; height: number } {
  let at = PNG_SIGNATURE.length;
  let size: { width: number; height: number } | undefined;
  let data = false;
  let ended = false;
  while (at < bytes.length && !ended) {
    if (at + 12 > bytes.length) throw new InvalidPicture("that PNG is cut short");
    const length = bytes.readUInt32BE(at);
    const kind = bytes.toString("latin1", at + 4, at + 8);
    if (length > bytes.length - at - 12) throw new InvalidPicture("that PNG is cut short");
    if (!size) {
      if (kind !== "IHDR" || length !== 13) throw new InvalidPicture("that is not a PNG picture");
      size = { width: bytes.readUInt32BE(at + 8), height: bytes.readUInt32BE(at + 12) };
    }
    if (kind === "acTL") throw new InvalidPicture("animated pictures are not supported");
    if (kind === "IDAT") data = true;
    if (kind === "IEND") ended = true;
    at += 12 + length;
  }
  if (!size || !data || !ended || at !== bytes.length) throw new InvalidPicture("that is not a whole PNG picture");
  return size;
}

function webpSize(bytes: Buffer): { width: number; height: number } {
  if (bytes.length < 30 || bytes.readUInt32LE(4) + 8 !== bytes.length) throw new InvalidPicture("that is not a whole WebP picture");
  const kind = bytes.toString("latin1", 12, 16);
  if (kind === "VP8 ") {
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) throw new InvalidPicture("that is not a WebP picture");
    return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
  }
  if (kind === "VP8L") {
    if (bytes[20] !== 0x2f) throw new InvalidPicture("that is not a WebP picture");
    return {
      width: 1 + (bytes[21]! | ((bytes[22]! & 0x3f) << 8)),
      height: 1 + ((bytes[22]! >> 6) | (bytes[23]! << 2) | ((bytes[24]! & 0x0f) << 10)),
    };
  }
  if (kind === "VP8X") {
    if (bytes[20]! & 0x02) throw new InvalidPicture("animated pictures are not supported");
    return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) };
  }
  throw new InvalidPicture("that is not a WebP picture");
}

/**
 * Check a picture the page sent: a PNG or a WebP of one frame, square, at most MAX_PICTURE_PX on a side, at most MAX_PICTURE_BYTES.
 * The page turns every other kind of image into one of these first, so JPEG and GIF are refused here. The bytes are not decoded: they
 * are stored as they came and served with their own type and `nosniff`, so a file that passes the header check but fails to draw
 * shows nothing and does no harm.
 */
export function checkPicture(bytes: Buffer): PictureType {
  if (bytes.length === 0) throw new InvalidPicture("send a picture");
  if (bytes.length > MAX_PICTURE_BYTES) throw new InvalidPicture("a picture is at most 1 MB once the page has resized it");
  let type: PictureType;
  let size: { width: number; height: number };
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    type = { mime: "image/png", ext: "png" };
    size = pngSize(bytes);
  } else if (bytes.length >= 12 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") {
    type = { mime: "image/webp", ext: "webp" };
    size = webpSize(bytes);
  } else {
    throw new InvalidPicture("a picture must be a PNG or a WebP image");
  }
  if (size.width < 1 || size.height < 1 || size.width > MAX_PICTURE_PX || size.height > MAX_PICTURE_PX) {
    throw new InvalidPicture(`a picture is at most ${MAX_PICTURE_PX} by ${MAX_PICTURE_PX} pixels`);
  }
  if (size.width !== size.height) throw new InvalidPicture("a picture must be square");
  return type;
}
