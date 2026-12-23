// Regenerates all desktop icon assets from assets/desktop/icon.svg:
//   - assets/desktop/icon-{16,32,48,64,128,256,512,1024}.png  (full-bleed)
//   - assets/desktop/icon.icns                                (macOS squircle + margins)
//   - assets/desktop/icon.ico                                 (Windows 16–256 px PNG layers)
//   - assets/desktop/hicolor/<size>x<size>/apps/agav.png      (Linux freedesktop tree)
//
// Pure Node.js binary encoders for .ico and .icns keep generation identical across
// Windows, macOS, and Linux without requiring iconutil or ImageMagick.
//
// Usage: node scripts/gen-desktop-icons.mjs

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const desktopDir = join(root, "assets", "desktop");
const masterSvgPath = join(desktopDir, "icon.svg");

const PNG_SIZES = [16, 32, 48, 64, 128, 256, 512, 1024];
const ICO_SIZES = [16, 32, 48, 64, 128, 256];
const HICOLOR_SIZES = PNG_SIZES;

// Apple ICNS PNG-backed chunk types (supported since macOS 10.7; v1 floor is macOS 13).
const ICNS_ENTRIES = [
  { type: "icp4", size: 16 },
  { type: "ic11", size: 32 },   // 16×16 @2x
  { type: "icp5", size: 32 },
  { type: "ic12", size: 64 },   // 32×32 @2x
  { type: "icp6", size: 64 },
  { type: "ic07", size: 128 },
  { type: "ic13", size: 256 },  // 128×128 @2x
  { type: "ic08", size: 256 },
  { type: "ic14", size: 512 },  // 256×256 @2x
  { type: "ic09", size: 512 },
  { type: "ic10", size: 1024 }, // 512×512 @2x
];

const MACOS_CANVAS = 1024;
const MACOS_BODY = 824; // 100 px transparent margin on each side per Apple HIG grid
const MACOS_MARGIN = (MACOS_CANVAS - MACOS_BODY) / 2;
const MACOS_SUPERELLIPSE_EXPONENT = 5.0;

async function loadSharp() {
  try {
    const mod = await import("sharp");
    return mod.default ?? mod;
  } catch {
    // sharp is declared in docs/package.json; check there as a fallback.
    try {
      const require = createRequire(join(root, "docs", "package.json"));
      return require("sharp");
    } catch {
      console.error("gen-desktop-icons — FATAL: 'sharp' is required to rasterize assets/desktop/icon.svg.");
      console.error("Install it with `pnpm --dir docs install` (or `pnpm add -D sharp`) and re-run.");
      process.exit(1);
    }
  }
}

/**
 * Generates an SVG path approximating Apple's continuous rounded-square (squircle)
 * using a superellipse: |x/r|^n + |y/r|^n = 1.
 */
function buildSquirclePath(cx, cy, size, n = MACOS_SUPERELLIPSE_EXPONENT, segments = 160) {
  const r = size / 2;
  const pts = [];
  for (let i = 0; i < segments; i++) {
    const theta = (i / segments) * Math.PI * 2;
    const cos = Math.cos(theta);
    const sin = Math.sin(theta);
    const x = cx + Math.sign(cos) * Math.pow(Math.abs(cos), 2 / n) * r;
    const y = cy + Math.sign(sin) * Math.pow(Math.abs(sin), 2 / n) * r;
    pts.push(`${i === 0 ? "M" : "L"} ${x.toFixed(2)} ${y.toFixed(2)}`);
  }
  return `${pts.join(" ")} Z`;
}

/**
 * Creates a small-size optical variant of the master SVG for crispness at 16–32 px
 * when the fine radial ticks would otherwise crowd the inner spiral.
 * All geometry still comes directly from assets/desktop/icon.svg.
 */
function prepareSvgBuffer(masterSvg, size) {
  if (size <= 20) {
    // At 16 px, thicken the primary shell slightly and drop the 7 fine radial ticks
    // so the spiral silhouette and central "A" peak stay unmistakably sharp.
    const simplified = masterSvg
      .replace(/<g id="agav-ticks"[\s\S]*?<\/g>/, "")
      .replace(/(<g id="agav-shell" stroke-width=")[^"]+(")/, '$117.0$2')
      .replace(/scale\([\d.]+\)/, "scale(3.80)");
    return Buffer.from(simplified, "utf-8");
  }
  if (size <= 32) {
    const bold = masterSvg
      .replace(/(<g id="agav-shell" stroke-width=")[^"]+(")/, '$116.0$2')
      .replace(/(<g id="agav-ticks" stroke-width=")[^"]+(")/, '$110.5$2');
    return Buffer.from(bold, "utf-8");
  }
  return Buffer.from(masterSvg, "utf-8");
}

async function renderFullBleedPng(sharp, masterSvg, size) {
  const svgBuf = prepareSvgBuffer(masterSvg, size);
  return sharp(svgBuf, { density: Math.max(72, Math.ceil((size / 1024) * 72 * 2)) })
    .resize(size, size, { fit: "fill" })
    .png({ compressionLevel: 9, palette: false })
    .toBuffer();
}

/**
 * Composites the full-bleed artwork inside a macOS squircle with Apple HIG
 * transparent margins and a soft downward drop shadow.
 */
async function renderMacosCanvas(sharp, masterSvg) {
  const squircle = buildSquirclePath(MACOS_CANVAS / 2, MACOS_CANVAS / 2, MACOS_BODY);

  // Subtle shadow layer + crisp inner top rim highlight
  const shadowSvg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${MACOS_CANVAS}" height="${MACOS_CANVAS}" viewBox="0 0 ${MACOS_CANVAS} ${MACOS_CANVAS}">
  <defs>
    <filter id="drop" x="-20%" y="-20%" width="140%" height="140%">
      <feGaussianBlur in="SourceAlpha" stdDeviation="14"/>
      <feOffset dx="0" dy="12" result="offset"/>
      <feComponentTransfer>
        <feFuncA type="linear" slope="0.28"/>
      </feComponentTransfer>
    </filter>
  </defs>
  <path d="${squircle}" fill="#000000" filter="url(#drop)"/>
</svg>`;

  const maskSvg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${MACOS_BODY}" height="${MACOS_BODY}" viewBox="${MACOS_MARGIN} ${MACOS_MARGIN} ${MACOS_BODY} ${MACOS_BODY}">
  <path d="${squircle}" fill="#ffffff"/>
</svg>`;

  const rimSvg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${MACOS_CANVAS}" height="${MACOS_CANVAS}" viewBox="0 0 ${MACOS_CANVAS} ${MACOS_CANVAS}">
  <defs>
    <linearGradient id="rim" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#000000" stop-opacity="0.06"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="0.14"/>
    </linearGradient>
  </defs>
  <path d="${squircle}" fill="none" stroke="url(#rim)" stroke-width="2.5"/>
</svg>`;

  const artBuf = await renderFullBleedPng(sharp, masterSvg, MACOS_BODY);
  const maskBuf = await sharp(Buffer.from(maskSvg, "utf-8")).png().toBuffer();
  const maskedArt = await sharp(artBuf)
    .composite([{ input: maskBuf, blend: "dest-in" }])
    .png({ compressionLevel: 9 })
    .toBuffer();

  return sharp(Buffer.from(shadowSvg, "utf-8"))
    .composite([
      { input: maskedArt, left: MACOS_MARGIN, top: MACOS_MARGIN },
      { input: Buffer.from(rimSvg, "utf-8"), left: 0, top: 0 },
    ])
    .png({ compressionLevel: 9, palette: false })
    .toBuffer();
}

async function renderMacosPng(sharp, masterSvg, macosMasterBuf, size) {
  if (size <= 32) {
    // Re-render small macOS sizes from the optical SVG variant with tighter margins
    // so the squircle and internal spiral remain legible at 16×16 and 32×32.
    const body = size <= 20 ? 960 : 896;
    const margin = (MACOS_CANVAS - body) / 2;
    const squircle = buildSquirclePath(MACOS_CANVAS / 2, MACOS_CANVAS / 2, body);
    const maskSvg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${MACOS_CANVAS}" height="${MACOS_CANVAS}" viewBox="0 0 ${MACOS_CANVAS} ${MACOS_CANVAS}">
  <path d="${squircle}" fill="#ffffff"/>
</svg>`;
    const artBuf = await renderFullBleedPng(sharp, masterSvg, body);
    const framedArt = await sharp({
      create: { width: MACOS_CANVAS, height: MACOS_CANVAS, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    })
      .composite([{ input: artBuf, left: margin, top: margin }])
      .png()
      .toBuffer();
    const maskBuf = await sharp(Buffer.from(maskSvg, "utf-8")).png().toBuffer();
    const squircled = await sharp(framedArt)
      .composite([{ input: maskBuf, blend: "dest-in" }])
      .png({ compressionLevel: 9 })
      .toBuffer();
    return sharp(squircled)
      .resize(size, size, { fit: "fill", kernel: sharp.kernel.lanczos3 })
      .png({ compressionLevel: 9, palette: false })
      .toBuffer();
  }
  return sharp(macosMasterBuf)
    .resize(size, size, { fit: "fill", kernel: sharp.kernel.lanczos3 })
    .png({ compressionLevel: 9, palette: false })
    .toBuffer();
}

/**
 * Encodes PNG buffers into a Windows ICO file (ICONDIR + ICONDIRENTRY[] + PNG payloads).
 * All Windows versions since Vista (floor is Windows 10) natively support PNG-encoded layers.
 */
function encodeIco(layers) {
  const headerSize = 6;
  const entrySize = 16;
  let offset = headerSize + entrySize * layers.length;

  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: 1 = icon
  header.writeUInt16LE(layers.length, 4);

  const entries = [];
  const payloads = [];
  for (const { size, data } of layers) {
    const entry = Buffer.alloc(entrySize);
    entry.writeUInt8(size >= 256 ? 0 : size, 0); // width (0 represents 256)
    entry.writeUInt8(size >= 256 ? 0 : size, 1); // height (0 represents 256)
    entry.writeUInt8(0, 2);                      // color palette count
    entry.writeUInt8(0, 3);                      // reserved
    entry.writeUInt16LE(1, 4);                   // color planes
    entry.writeUInt16LE(32, 6);                  // bits per pixel
    entry.writeUInt32LE(data.length, 8);         // payload length
    entry.writeUInt32LE(offset, 12);             // payload offset
    entries.push(entry);
    payloads.push(data);
    offset += data.length;
  }

  return Buffer.concat([header, ...entries, ...payloads]);
}

/**
 * Encodes PNG buffers into a macOS ICNS file ('icns' magic + total length + OSType chunks).
 */
function encodeIcns(chunks) {
  const formatted = chunks.map(({ type, data }) => {
    const chunkHeader = Buffer.alloc(8);
    chunkHeader.write(type, 0, 4, "ascii");
    chunkHeader.writeUInt32BE(8 + data.length, 4);
    return Buffer.concat([chunkHeader, data]);
  });

  const body = Buffer.concat(formatted);
  const header = Buffer.alloc(8);
  header.write("icns", 0, 4, "ascii");
  header.writeUInt32BE(8 + body.length, 4);
  return Buffer.concat([header, body]);
}

async function main() {
  const sharp = await loadSharp();
  const masterSvg = readFileSync(masterSvgPath, "utf-8");

  mkdirSync(desktopDir, { recursive: true });

  // 1. Full-bleed square PNGs at all required sizes
  const pngBySize = new Map();
  for (const size of PNG_SIZES) {
    const buf = await renderFullBleedPng(sharp, masterSvg, size);
    pngBySize.set(size, buf);
    writeFileSync(join(desktopDir, `icon-${size}.png`), buf);
  }

  // 2. Windows icon.ico (16–256 px PNG layers)
  const icoLayers = ICO_SIZES.map((size) => ({ size, data: pngBySize.get(size) }));
  const icoBuf = encodeIco(icoLayers);
  writeFileSync(join(desktopDir, "icon.ico"), icoBuf);

  // 3. macOS icon.icns (squircle layout with 100/1024 transparent margins + drop shadow)
  const macosMasterBuf = await renderMacosCanvas(sharp, masterSvg);
  const macosPngBySize = new Map();
  for (const { size } of ICNS_ENTRIES) {
    if (!macosPngBySize.has(size)) {
      macosPngBySize.set(size, await renderMacosPng(sharp, masterSvg, macosMasterBuf, size));
    }
  }
  const icnsChunks = ICNS_ENTRIES.map(({ type, size }) => ({
    type,
    data: macosPngBySize.get(size),
  }));
  const icnsBuf = encodeIcns(icnsChunks);
  writeFileSync(join(desktopDir, "icon.icns"), icnsBuf);

  // 4. Linux freedesktop hicolor/<size>x<size>/apps/agav.png tree
  for (const size of HICOLOR_SIZES) {
    const dir = join(desktopDir, "hicolor", `${size}x${size}`, "apps");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "agav.png"), pngBySize.get(size));
  }

  console.log(
    `gen-desktop-icons — generated ${PNG_SIZES.length} PNGs, icon.ico (${ICO_SIZES.length} layers, ${icoBuf.length} B), ` +
    `icon.icns (${ICNS_ENTRIES.length} chunks, ${icnsBuf.length} B), and hicolor tree under assets/desktop/`
  );
}

main().catch((err) => {
  console.error("gen-desktop-icons — FATAL:", err);
  process.exit(1);
});
