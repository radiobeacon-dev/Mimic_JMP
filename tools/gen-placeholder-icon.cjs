/**
 * Generate a minimal, valid placeholder Windows .ico for the Tauri 2 skeleton.
 *
 * Why this exists: on Windows, tauri-build ALWAYS needs src-tauri/icons/icon.ico
 * to generate the Windows resource file, even when bundle.icon is an empty array.
 * A missing icon makes `cargo check` fail with:
 *   "`...\icons/icon.ico` not found; required for generating a Windows Resource
 *    file during tauri-build"
 *
 * This is a build-time placeholder (solid indigo square with a light diagonal),
 * NOT brand art. Replace with `npm run tauri icon path/to/source.png` before release.
 * Output format: classic ICO with one 32x32 32bpp BMP/DIB image.
 */
const fs = require('fs');
const path = require('path');

function makeIco(size, outPath) {
  const w = size;
  const h = size;
  const xorSize = w * h * 4;
  const andRowBytes = Math.ceil(w / 32) * 4; // 1bpp mask, each row padded to 4 bytes
  const andSize = andRowBytes * h;
  const dibSize = 40 + xorSize + andSize;

  const buf = Buffer.alloc(6 + 16 + dibSize);
  let o = 0;

  // ICONDIR
  buf.writeUInt16LE(0, o); o += 2; // reserved
  buf.writeUInt16LE(1, o); o += 2; // type: icon
  buf.writeUInt16LE(1, o); o += 2; // count

  // ICONDIRENTRY
  buf.writeUInt8(w >= 256 ? 0 : w, o++); // width (0 means 256)
  buf.writeUInt8(h >= 256 ? 0 : h, o++); // height
  buf.writeUInt8(0, o++);                // color count
  buf.writeUInt8(0, o++);                // reserved
  buf.writeUInt16LE(1, o); o += 2;       // planes
  buf.writeUInt16LE(32, o); o += 2;      // bit count
  buf.writeUInt32LE(dibSize, o); o += 4;
  buf.writeUInt32LE(22, o); o += 4;      // image data offset

  // BITMAPINFOHEADER
  buf.writeUInt32LE(40, o); o += 4;      // biSize
  buf.writeInt32LE(w, o); o += 4;        // biWidth
  buf.writeInt32LE(h * 2, o); o += 4;   // biHeight = XOR + AND
  buf.writeUInt16LE(1, o); o += 2;      // biPlanes
  buf.writeUInt16LE(32, o); o += 2;     // biBitCount
  buf.writeUInt32LE(0, o); o += 4;      // BI_RGB
  buf.writeUInt32LE(xorSize + andSize, o); o += 4;
  buf.writeInt32LE(0, o); o += 4;
  buf.writeInt32LE(0, o); o += 4;
  buf.writeUInt32LE(0, o); o += 4;
  buf.writeUInt32LE(0, o); o += 4;

  // XOR bitmap: BGRA, bottom-up. Indigo #1E3A8F with a light diagonal motif.
  const B = 0x8f, G = 0x3a, R = 0x1e, A = 0xff;
  const LB = 0xf9, LG = 0xf5, LR = 0xf1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const motif =
        Math.abs((x + y) - w * 0.5) < w * 0.12 ||
        Math.abs(x - y) < w * 0.07;
      buf.writeUInt8(motif ? LB : B, o++);
      buf.writeUInt8(motif ? LG : G, o++);
      buf.writeUInt8(motif ? LR : R, o++);
      buf.writeUInt8(A, o++);
    }
  }
  // AND mask stays all-zero => fully opaque.

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, buf);
  return buf.length;
}

const out = path.resolve(__dirname, '..', 'src-tauri', 'icons', 'icon.ico');
const n = makeIco(32, out);
console.log('wrote ' + out + ' (' + n + ' bytes)');
