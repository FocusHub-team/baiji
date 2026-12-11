/**
 * 极简 PNG 解码器（纯 Node，无第三方依赖）。
 *
 * 滑块识别需要读像素，而 Playwright 的元素截图固定给 PNG，所以这里只实现
 * 「PNG 编码 → RGBA 像素」这一条路：支持灰度 / RGB / 调色板 / 灰度+Alpha / RGBA，
 * 位深 8 与 16（16 位取高字节），不支持的隔行扫描直接抛错交给上层兜底。
 */
import zlib from 'zlib';

export interface RgbaImage {
  width: number;
  height: number;
  /** RGBA8888，长度 = width * height * 4 */
  data: Uint8Array;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function unfilter(
  raw: Buffer,
  width: number,
  height: number,
  bpp: number,
  bytesPerRow: number
): Buffer {
  const out = Buffer.alloc(bytesPerRow * height);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    const rowStart = y * bytesPerRow;
    const prevStart = (y - 1) * bytesPerRow;
    for (let i = 0; i < bytesPerRow; i++) {
      const x = raw[pos + i];
      const a = i >= bpp ? out[rowStart + i - bpp] : 0;
      const b = y > 0 ? out[prevStart + i] : 0;
      const c = y > 0 && i >= bpp ? out[prevStart + i - bpp] : 0;
      let value: number;
      switch (filter) {
        case 0:
          value = x;
          break;
        case 1:
          value = x + a;
          break;
        case 2:
          value = x + b;
          break;
        case 3:
          value = x + ((a + b) >> 1);
          break;
        case 4:
          value = x + paeth(a, b, c);
          break;
        default:
          throw new Error(`PNG 行过滤类型非法：${filter}`);
      }
      out[rowStart + i] = value & 0xff;
    }
    pos += bytesPerRow;
  }
  return out;
}

export function decodePng(input: Buffer | Uint8Array): RgbaImage {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('不是有效的 PNG 数据');
  }

  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  let interlace = 0;
  let palette: Buffer | null = null;
  let trns: Buffer | null = null;
  const idat: Buffer[] = [];

  while (pos + 8 <= buf.length) {
    const length = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const dataStart = pos + 8;
    const chunk = buf.subarray(dataStart, dataStart + length);
    if (type === 'IHDR') {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      bitDepth = chunk[8];
      colorType = chunk[9];
      if (chunk[10] !== 0) throw new Error('PNG 压缩方式非 deflate');
      interlace = chunk[12];
    } else if (type === 'PLTE') {
      palette = Buffer.from(chunk);
    } else if (type === 'tRNS') {
      trns = Buffer.from(chunk);
    } else if (type === 'IDAT') {
      idat.push(Buffer.from(chunk));
    } else if (type === 'IEND') {
      break;
    }
    pos = dataStart + length + 4;
  }

  if (!width || !height) throw new Error('PNG 缺少 IHDR');
  if (interlace !== 0) throw new Error('暂不支持隔行扫描（Adam7）PNG');
  const channels = CHANNELS[colorType];
  if (!channels) throw new Error(`不支持的 PNG 颜色类型：${colorType}`);
  if (bitDepth !== 8 && bitDepth !== 16) throw new Error(`不支持的 PNG 位深：${bitDepth}`);
  if (!idat.length) throw new Error('PNG 缺少 IDAT 数据');

  const bytesPerSample = bitDepth === 16 ? 2 : 1;
  const bpp = channels * bytesPerSample;
  const bytesPerRow = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const pixels = unfilter(raw, width, height, bpp, bytesPerRow);

  const rgba = new Uint8Array(width * height * 4);
  const sample = (offset: number) => (bytesPerSample === 2 ? pixels[offset] : pixels[offset]);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const src = y * bytesPerRow + x * bpp;
      const dst = (y * width + x) * 4;
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 255;
      if (colorType === 0) {
        r = g = b = sample(src);
      } else if (colorType === 2) {
        r = sample(src);
        g = sample(src + bytesPerSample);
        b = sample(src + 2 * bytesPerSample);
      } else if (colorType === 3) {
        const index = pixels[src];
        if (!palette) throw new Error('调色板 PNG 缺少 PLTE');
        r = palette[index * 3] ?? 0;
        g = palette[index * 3 + 1] ?? 0;
        b = palette[index * 3 + 2] ?? 0;
        if (trns && index < trns.length) a = trns[index];
      } else if (colorType === 4) {
        r = g = b = sample(src);
        a = sample(src + bytesPerSample);
      } else {
        r = sample(src);
        g = sample(src + bytesPerSample);
        b = sample(src + 2 * bytesPerSample);
        a = sample(src + 3 * bytesPerSample);
      }
      rgba[dst] = r;
      rgba[dst + 1] = g;
      rgba[dst + 2] = b;
      rgba[dst + 3] = a;
    }
  }

  return { width, height, data: rgba };
}

/** 把 `data:image/png;base64,...` 或裸 base64 解成像素。 */
export function decodeDataUrl(dataUrl: string): RgbaImage {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) throw new Error('dataURL 格式非法');
  const meta = dataUrl.slice(0, comma);
  const payload = dataUrl.slice(comma + 1);
  const isBase64 = /;base64/i.test(meta);
  const buffer = isBase64 ? Buffer.from(payload, 'base64') : Buffer.from(decodeURIComponent(payload), 'binary');
  if (!/png/i.test(meta)) {
    throw new Error(`暂不支持该图片格式：${meta.slice(5, 40)}`);
  }
  return decodePng(buffer);
}

// ───────────────────────────── 编码（调试图 / 测试用） ─────────────────────────────

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuffer = Buffer.from(type, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

/** RGBA 像素 → PNG（8 位 RGBA，不压缩优化，够画调试图用）。 */
export function encodePng(image: RgbaImage): Buffer {
  const { width, height, data } = image;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(data.buffer, data.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 在像素图上画一个空心矩形（调试标注用）。 */
export function drawRect(
  image: RgbaImage,
  box: { x: number; y: number; width: number; height: number },
  color: [number, number, number] = [255, 0, 0],
  thickness = 2
): void {
  const { width, height, data } = image;
  const put = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const offset = (y * width + x) * 4;
    data[offset] = color[0];
    data[offset + 1] = color[1];
    data[offset + 2] = color[2];
    data[offset + 3] = 255;
  };
  const x0 = Math.round(box.x);
  const y0 = Math.round(box.y);
  const x1 = Math.round(box.x + box.width);
  const y1 = Math.round(box.y + box.height);
  for (let t = 0; t < thickness; t++) {
    for (let x = x0; x <= x1; x++) {
      put(x, y0 + t);
      put(x, y1 - t);
    }
    for (let y = y0; y <= y1; y++) {
      put(x0 + t, y);
      put(x1 - t, y);
    }
  }
}
