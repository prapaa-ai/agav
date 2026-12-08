/**
 * Read an image's pixel dimensions from its header bytes, without decoding it or
 * running an external tool. The format is identified by its magic bytes, not by
 * the file name, so a name such as `icon-64x64.png` cannot affect the result.
 * Returns undefined for an unrecognised format or a truncated header.
 */
export function readImageDimensions(data: Uint8Array): { width: number; height: number } | undefined {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const size = png(buf) ?? gif(buf) ?? jpeg(buf) ?? webp(buf) ?? bmp(buf);
  return size && size.width > 0 && size.height > 0 ? size : undefined;
}

type Size = { width: number; height: number } | undefined;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function png(buf: Buffer): Size {
  // The IHDR chunk always comes first: width and height are big-endian at 16 and 20.
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIGNATURE) || buf.toString("latin1", 12, 16) !== "IHDR") return undefined;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function gif(buf: Buffer): Size {
  if (buf.length < 10) return undefined;
  const signature = buf.toString("latin1", 0, 6);
  if (signature !== "GIF87a" && signature !== "GIF89a") return undefined;
  return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
}

// Start-of-frame markers carry the dimensions. C4 (DHT), C8 (JPG) and CC (DAC) share the range but are not frames.
const JPEG_FRAME_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function jpeg(buf: Buffer): Size {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return undefined;
  // Walk the segments to the frame header. JFIF and EXIF segments come first and
  // contain other "NxN" numbers (pixel density, thumbnails) that are not the size.
  let i = 2;
  while (i + 3 < buf.length) {
    if (buf[i] !== 0xff) return undefined;
    const marker = buf[i + 1]!;
    if (marker === 0xff) { i++; continue; } // fill byte
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; } // no length
    if (marker === 0xd9 || marker === 0xda) return undefined; // end of image, or scan data before any frame
    const length = buf.readUInt16BE(i + 2);
    if (JPEG_FRAME_MARKERS.has(marker)) {
      if (i + 9 > buf.length) return undefined;
      return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
    }
    if (length < 2) return undefined;
    i += 2 + length;
  }
  return undefined;
}

function webp(buf: Buffer): Size {
  if (buf.length < 30 || buf.toString("latin1", 0, 4) !== "RIFF" || buf.toString("latin1", 8, 12) !== "WEBP") return undefined;
  const chunk = buf.toString("latin1", 12, 16);
  if (chunk === "VP8 ") {
    // Lossy: 14-bit width and height after the 3-byte frame tag and the start code.
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === "VP8L") {
    // Lossless: after the 0x2f signature, 14 bits each of width - 1 and height - 1.
    if (buf[20] !== 0x2f) return undefined;
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === "VP8X") {
    // Extended: 24-bit canvas width - 1 and height - 1.
    return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
  }
  return undefined;
}

function bmp(buf: Buffer): Size {
  if (buf.length < 26 || buf.toString("latin1", 0, 2) !== "BM") return undefined;
  const headerSize = buf.readUInt32LE(14);
  // OS/2 BITMAPCOREHEADER uses 16-bit sizes; every later header uses signed 32-bit ones.
  if (headerSize === 12) return { width: buf.readUInt16LE(18), height: buf.readUInt16LE(20) };
  // A negative height marks a top-down bitmap; the size is its absolute value.
  return { width: buf.readInt32LE(18), height: Math.abs(buf.readInt32LE(22)) };
}
