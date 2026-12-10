import { describe, it, expect } from "vitest";
import { readImageDimensions } from "../utils/image-dimensions.js";

const u16be = (n: number) => [(n >> 8) & 0xff, n & 0xff];
const u16le = (n: number) => [n & 0xff, (n >> 8) & 0xff];
const u24le = (n: number) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff];
const u32le = (n: number) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff];
const ascii = (s: string) => [...Buffer.from(s, "latin1")];

function png(width: number, height: number): Buffer {
  const be32 = (n: number) => [(n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
  return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, ...ascii("IHDR"), ...be32(width), ...be32(height), 8, 6, 0, 0, 0]);
}

/** A JPEG whose JFIF segment states a 72x72 pixel density before the real frame size. */
function jpeg(width: number, height: number): Buffer {
  const jfif = [0xff, 0xe0, ...u16be(16), ...ascii("JFIF"), 0, 1, 1, 1, ...u16be(72), ...u16be(72), 0, 0];
  const frame = [0xff, 0xc0, ...u16be(17), 8, ...u16be(height), ...u16be(width), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1];
  return Buffer.from([0xff, 0xd8, ...jfif, ...frame, 0xff, 0xd9]);
}

function webp(chunk: "VP8 " | "VP8L" | "VP8X", width: number, height: number): Buffer {
  const header = [...ascii("RIFF"), ...u32le(0), ...ascii("WEBP"), ...ascii(chunk), ...u32le(0)];
  if (chunk === "VP8 ") return Buffer.from([...header, 0, 0, 0, 0x9d, 0x01, 0x2a, ...u16le(width), ...u16le(height)]);
  if (chunk === "VP8L") return Buffer.from([...header, 0x2f, ...u32le((width - 1) | ((height - 1) << 14)), 0, 0, 0, 0, 0]);
  return Buffer.from([...header, 0, 0, 0, 0, ...u24le(width - 1), ...u24le(height - 1)]);
}

function bmp(width: number, height: number, headerSize = 40): Buffer {
  const i32 = (n: number) => u32le(n >>> 0);
  const core = headerSize === 12 ? [...u16le(width), ...u16le(height), 1, 0, 24, 0] : [...i32(width), ...i32(height), 1, 0, 24, 0];
  return Buffer.from([...ascii("BM"), ...u32le(0), 0, 0, 0, 0, ...u32le(54), ...u32le(headerSize), ...core, ...new Array(16).fill(0)]);
}

describe("readImageDimensions", () => {
  it("reads PNG, GIF and BMP sizes from their headers", () => {
    expect(readImageDimensions(png(1920, 1080))).toEqual({ width: 1920, height: 1080 });
    expect(readImageDimensions(Buffer.from([...ascii("GIF89a"), ...u16le(320), ...u16le(240), 0, 0, 0]))).toEqual({ width: 320, height: 240 });
    expect(readImageDimensions(bmp(800, 600))).toEqual({ width: 800, height: 600 });
    // A top-down bitmap stores a negative height.
    expect(readImageDimensions(bmp(800, -600))).toEqual({ width: 800, height: 600 });
    expect(readImageDimensions(bmp(64, 32, 12))).toEqual({ width: 64, height: 32 });
  });

  it("reads a JPEG's frame size, not the pixel density that comes before it", () => {
    expect(readImageDimensions(jpeg(1920, 1080))).toEqual({ width: 1920, height: 1080 });
  });

  it("reads lossy, lossless and extended WebP sizes", () => {
    expect(readImageDimensions(webp("VP8 ", 1921, 1081))).toEqual({ width: 1921, height: 1081 });
    expect(readImageDimensions(webp("VP8L", 333, 777))).toEqual({ width: 333, height: 777 });
    expect(readImageDimensions(webp("VP8X", 640, 360))).toEqual({ width: 640, height: 360 });
  });

  it("returns undefined for other data and truncated headers", () => {
    expect(readImageDimensions(Buffer.from("not an image: icon-64x64.png"))).toBeUndefined();
    expect(readImageDimensions(png(10, 10).subarray(0, 20))).toBeUndefined();
    expect(readImageDimensions(jpeg(10, 10).subarray(0, 24))).toBeUndefined();
    expect(readImageDimensions(Buffer.alloc(0))).toBeUndefined();
  });
});
