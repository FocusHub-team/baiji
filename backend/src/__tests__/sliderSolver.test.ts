/**
 * 滑块自动求解核心算法的回归测试（纯计算，不依赖数据库 / 浏览器）。
 *
 * 覆盖：PNG 解码、拼图 mask 提取、水平带缺口匹配（含放开整幅的兜底）、
 * 轮廓缺口识别、真人轨迹生成（末点精确落位 / 时长合理）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import zlib from 'node:zlib';

import { decodePng } from '../services/slider/png';
import { rgbaToGray, thresholdAbove } from '../services/slider/image';
import { findGapAuto, findGapBanded, findGapByContour, pieceMaskFromTemplate } from '../services/slider/gapSolver';
import { TrajectorySampler, buildWaypoints, synthesizeWaypoints } from '../services/slider/trajectory';
import { yGainForDpr } from '../services/slider/drag';

// ───────────────────────────── PNG 编码小工具（测试用） ─────────────────────────────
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

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuffer = Buffer.from(type, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function encodePng(width: number, height: number, rgba: Uint8Array): Buffer {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeImage(width: number, height: number): Uint8Array {
  return new Uint8Array(width * height * 4);
}

function setPixel(image: Uint8Array, width: number, x: number, y: number, r: number, g: number, b: number, a = 255): void {
  const offset = (y * width + x) * 4;
  image[offset] = r;
  image[offset + 1] = g;
  image[offset + 2] = b;
  image[offset + 3] = a;
}

/** 确定性伪随机填充（模拟背景纹理）。 */
function fillBackground(image: Uint8Array, width: number, height: number): void {
  let seed = 12345;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      const value = 120 + (seed % 90);
      setPixel(image, width, x, y, value, Math.min(255, value + 10), Math.max(0, value - 20));
    }
  }
}

/** 方形拼图形状（带一点缺口，模拟真实拼图轮廓）。 */
function pieceShape(width: number, height: number): Uint8Array {
  const mask = new Uint8Array(width * height);
  const notch = Math.floor(width / 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const insideBorder = x >= 1 && x < width - 1 && y >= 1 && y < height - 1;
      const inNotch = x >= notch && x < notch + 3 && y <= height / 2;
      if (insideBorder && !inNotch) mask[y * width + x] = 1;
    }
  }
  return mask;
}

test('PNG 解码能还原 RGBA 像素', () => {
  const width = 24;
  const height = 16;
  const rgba = makeImage(width, height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      setPixel(rgba, width, x, y, x * 10, y * 15, (x + y) % 256, x < 5 ? 0 : 255);
    }
  }
  const decoded = decodePng(encodePng(width, height, rgba));
  assert.equal(decoded.width, width);
  assert.equal(decoded.height, height);
  for (let i = 0; i < rgba.length; i++) assert.equal(decoded.data[i], rgba[i]);
});

test('拼图 mask 能从 alpha 通道裁出真实形状', () => {
  const size = 18;
  const rgba = makeImage(size, size);
  const shape = pieceShape(size, size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      setPixel(rgba, size, x, y, 200, 40, 40, shape[y * size + x] ? 255 : 0);
    }
  }
  const pieceRgbaImage = { width: size, height: size, data: rgba };
  const piece = pieceMaskFromTemplate(pieceRgbaImage, rgbaToGray(pieceRgbaImage));
  assert.equal(piece.fromAlpha, true);
  assert.ok(piece.width >= size - 2, `mask 宽度应接近 ${size}，实际 ${piece.width}`);
  assert.ok(piece.height >= size - 2);
});

test('水平带匹配能在背景里定位缺口（与原图水平带不一致时自动放开）', () => {
  const bgW = 260;
  const bgH = 120;
  const pieceSize = 36;
  const gapX = 168;
  const gapY = 44;

  const background = makeImage(bgW, bgH);
  fillBackground(background, bgW, bgH);
  const shape = pieceShape(pieceSize, pieceSize);
  for (let y = 0; y < pieceSize; y++) {
    for (let x = 0; x < pieceSize; x++) {
      if (!shape[y * pieceSize + x]) continue;
      setPixel(background, bgW, gapX + x, gapY + y, 25, 25, 28);
    }
  }

  const pieceRgba = makeImage(pieceSize, pieceSize);
  for (let y = 0; y < pieceSize; y++) {
    for (let x = 0; x < pieceSize; x++) {
      if (!shape[y * pieceSize + x]) continue;
      setPixel(pieceRgba, pieceSize, x, y, 210, 210, 220, 255);
    }
  }

  const bgRgba = { width: bgW, height: bgH, data: background };
  const gray = rgbaToGray(bgRgba);
  const pieceImage = { width: pieceSize, height: pieceSize, data: pieceRgba };
  const piece = pieceMaskFromTemplate(pieceImage, rgbaToGray(pieceImage));

  const banded = findGapBanded(gray, piece);
  assert.ok(banded, '应能在背景里找到缺口');
  assert.ok(Math.abs(banded!.x - gapX) <= 2, `缺口左边缘应≈${gapX}，实际 ${banded!.x}`);
  assert.ok(banded!.score > 0.3, `相似度应足够高，实际 ${banded!.score}`);

  const auto = findGapAuto(gray, piece);
  assert.ok(auto, '自动策略也应命中');
  assert.ok(Math.abs(auto!.x - gapX) <= 2, `自动策略缺口应≈${gapX}，实际 ${auto!.x}`);
});

test('轮廓法能在只有暗色凹槽的背景里找缺口', () => {
  const bgW = 280;
  const bgH = 130;
  const gapX = 96;
  const gapY = 34;
  const gapW = 46;
  const gapH = 46;

  const background = makeImage(bgW, bgH);
  fillBackground(background, bgW, bgH);
  for (let y = gapY; y < gapY + gapH; y++) {
    for (let x = gapX; x < gapX + gapW; x++) {
      setPixel(background, bgW, x, y, 20, 20, 24);
    }
  }

  const gray = rgbaToGray({ width: bgW, height: bgH, data: background });
  const match = findGapByContour(gray);
  assert.ok(match, '应识别出暗色凹槽');
  assert.ok(Math.abs(match!.centerX - (gapX + gapW / 2)) <= 6, `凹槽中心应≈${gapX + gapW / 2}，实际 ${match!.centerX}`);
});

test('真人轨迹库生成航点：末点精确落位、时长贴近真人', () => {
  const sampler = new TrajectorySampler({ seed: 20261210 });
  const distance = 208;
  const waypoints = sampler.generate(distance, { maxPoints: 64 });
  assert.ok(waypoints.length >= 4, `航点数应足够，实际 ${waypoints.length}`);
  assert.equal(Math.round(waypoints[waypoints.length - 1].x), distance);
  const duration = waypoints[waypoints.length - 1].t;
  assert.ok(duration >= 120 && duration <= 2600, `总时长应贴住真人节奏，实际 ${duration}ms`);
  const maxY = Math.max(...waypoints.map((p) => Math.abs(p.y)));
  assert.ok(maxY <= 40, `Y 抖动应克制，实际 ${maxY}`);
});

test('buildWaypoints 与合成轨迹都能精确落位', () => {
  const scaled = buildWaypoints(
    [
      [0, 0, 0],
      [10, 1, 40],
      [20, -1, 45],
      [30, 0, 50],
    ],
    4,
    8,
    108
  );
  assert.equal(Math.round(scaled[scaled.length - 1].x), 108);
  const synth = synthesizeWaypoints(151, 14);
  assert.equal(Math.round(synth[synth.length - 1].x), 151);
  assert.ok(synth.length >= 6);
});

test('dpr 抖动系数与二值化正常', () => {
  assert.equal(yGainForDpr(1), 1);
  assert.ok(yGainForDpr(2) < 1);
  assert.ok(yGainForDpr(3) < yGainForDpr(2));
  const bin = thresholdAbove({ width: 2, height: 1, data: new Uint8Array([10, 200]) }, 100);
  assert.deepEqual(Array.from(bin), [0, 255]);
});
