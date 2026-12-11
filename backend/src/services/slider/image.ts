/**
 * 纯 TypeScript 图像算子（等价于 sliderkit 里用到的那一小撮 OpenCV 能力）。
 *
 * 只实现滑块识别真正需要的部分：灰度化、积分图、盒式模糊、Sobel 边缘、
 * 3×3 形态学、连通域外接框、以及 `cv2.matchTemplate(TM_CCOEFF_NORMED)` 的等价实现。
 */
import { RgbaImage } from './png';

export interface GrayImage {
  width: number;
  height: number;
  /** 0~255 灰度 */
  data: Uint8Array;
}

/** 透明像素按白底合成（与浏览器里看到的效果一致）。 */
export function rgbaToGray(img: RgbaImage): GrayImage {
  const { width, height, data } = img;
  const out = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < out.length; i++, p += 4) {
    const a = data[p + 3] / 255;
    const r = data[p] * a + 255 * (1 - a);
    const g = data[p + 1] * a + 255 * (1 - a);
    const b = data[p + 2] * a + 255 * (1 - a);
    out[i] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
  }
  return { width, height, data: out };
}

/** 积分图（含一行一列 0 前缀），用于 O(1) 求矩形均值。 */
export class Integral {
  readonly width: number;
  readonly height: number;
  private readonly table: Float64Array;

  constructor(image: { width: number; height: number; data: ArrayLike<number> }) {
    const { width, height, data } = image;
    this.width = width;
    this.height = height;
    const stride = width + 1;
    const table = new Float64Array(stride * (height + 1));
    for (let y = 0; y < height; y++) {
      let rowSum = 0;
      for (let x = 0; x < width; x++) {
        rowSum += data[y * width + x];
        table[(y + 1) * stride + (x + 1)] = table[y * stride + (x + 1)] + rowSum;
      }
    }
    this.table = table;
  }

  /** [x0, x1) × [y0, y1) 的像素和 */
  rect(x0: number, y0: number, x1: number, y1: number): number {
    const stride = this.width + 1;
    return (
      this.table[y1 * stride + x1] -
      this.table[y0 * stride + x1] -
      this.table[y1 * stride + x0] +
      this.table[y0 * stride + x0]
    );
  }

  area(x0: number, y0: number, x1: number, y1: number): number {
    return Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
  }
}

/** 平方图积分：值域与灰度积分保持一致（Σv²，v∈0..255），供 TM_CCOEFF_NORMED 求方差。 */
export function integralOfSquares(image: GrayImage): Integral {
  const squared = new Float32Array(image.data.length);
  for (let i = 0; i < image.data.length; i++) {
    const v = image.data[i];
    squared[i] = v * v;
  }
  return new Integral({ width: image.width, height: image.height, data: squared });
}

/** 盒式模糊（半径 r，积分图实现）。 */
export function boxBlur(image: GrayImage, radius: number): GrayImage {
  const r = Math.max(1, Math.round(radius));
  const { width, height } = image;
  const integral = new Integral(image);
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - r);
    const y1 = Math.min(height, y + r + 1);
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(width, x + r + 1);
      const sum = integral.rect(x0, y0, x1, y1);
      out[y * width + x] = Math.round(sum / ((x1 - x0) * (y1 - y0)));
    }
  }
  return { width, height, data: out };
}

/** 用 3 次盒式模糊近似高斯（sigma 越大半径越大）。 */
export function gaussBlur(image: GrayImage, sigma = 2): GrayImage {
  const r = Math.max(1, Math.round(Math.sqrt(1 + 4 * sigma * sigma) / 2 - 0.5));
  let cur = image;
  for (let i = 0; i < 3; i++) cur = boxBlur(cur, r);
  return cur;
}

/** Sobel 梯度幅值（0~255）。 */
export function sobelMagnitude(image: GrayImage): GrayImage {
  const { width, height, data } = image;
  const out = new Uint8Array(width * height);
  const at = (x: number, y: number) => {
    const cx = Math.min(width - 1, Math.max(0, x));
    const cy = Math.min(height - 1, Math.max(0, y));
    return data[cy * width + cx];
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const gx =
        -at(x - 1, y - 1) - 2 * at(x - 1, y) - at(x - 1, y + 1) +
        at(x + 1, y - 1) + 2 * at(x + 1, y) + at(x + 1, y + 1);
      const gy =
        -at(x - 1, y - 1) - 2 * at(x, y - 1) - at(x + 1, y - 1) +
        at(x - 1, y + 1) + 2 * at(x, y + 1) + at(x + 1, y + 1);
      out[y * width + x] = Math.min(255, Math.round(Math.hypot(gx, gy) / 4));
    }
  }
  return { width, height, data: out };
}

/** 二值化（strict `<`，与原版 `gray < threshold` 一致）。 */
export function thresholdBelow(image: GrayImage, value: number): Uint8Array {
  const out = new Uint8Array(image.data.length);
  for (let i = 0; i < image.data.length; i++) out[i] = image.data[i] < value ? 255 : 0;
  return out;
}

export function thresholdAbove(image: GrayImage, value: number): Uint8Array {
  const out = new Uint8Array(image.data.length);
  for (let i = 0; i < image.data.length; i++) out[i] = image.data[i] >= value ? 255 : 0;
  return out;
}

/** 3×3 十字核膨胀。 */
export function dilate3(bin: Uint8Array, width: number, height: number, iterations = 1): Uint8Array {
  let src = bin;
  for (let it = 0; it < iterations; it++) {
    const out = new Uint8Array(src.length);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        if (src[i]) {
          out[i] = 255;
          continue;
        }
        if (
          (x > 0 && src[i - 1]) ||
          (x + 1 < width && src[i + 1]) ||
          (y > 0 && src[i - width]) ||
          (y + 1 < height && src[i + width])
        ) {
          out[i] = 255;
        }
      }
    }
    src = out;
  }
  return src;
}

export function erode3(bin: Uint8Array, width: number, height: number): Uint8Array {
  const out = new Uint8Array(bin.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (!bin[i]) continue;
      const ok =
        (x === 0 || bin[i - 1]) &&
        (x + 1 === width || bin[i + 1]) &&
        (y === 0 || bin[i - width]) &&
        (y + 1 === height || bin[i + width]);
      out[i] = ok ? 255 : 0;
    }
  }
  return out;
}

/** 开运算（去噪点）再闭运算（补断裂），对应 OpenCV 的 MORPH_OPEN + MORPH_CLOSE。 */
export function openClose(bin: Uint8Array, width: number, height: number): Uint8Array {
  const opened = dilate3(erode3(bin, width, height), width, height);
  return erode3(dilate3(opened, width, height), width, height);
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
  area: number;
}

/** 连通域外接框（4 邻域），面积按像素计数。 */
export function connectedBoxes(bin: Uint8Array, width: number, height: number, minArea = 20): Box[] {
  const seen = new Uint8Array(bin.length);
  const stack = new Int32Array(bin.length);
  const boxes: Box[] = [];
  for (let start = 0; start < bin.length; start++) {
    if (!bin[start] || seen[start]) continue;
    let top = 0;
    stack[top++] = start;
    seen[start] = 1;
    let minX = width;
    let maxX = -1;
    let minY = height;
    let maxY = -1;
    let area = 0;
    while (top > 0) {
      const index = stack[--top];
      const x = index % width;
      const y = (index - x) / width;
      area++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (x > 0 && bin[index - 1] && !seen[index - 1]) {
        seen[index - 1] = 1;
        stack[top++] = index - 1;
      }
      if (x + 1 < width && bin[index + 1] && !seen[index + 1]) {
        seen[index + 1] = 1;
        stack[top++] = index + 1;
      }
      if (y > 0 && bin[index - width] && !seen[index - width]) {
        seen[index - width] = 1;
        stack[top++] = index - width;
      }
      if (y + 1 < height && bin[index + width] && !seen[index + width]) {
        seen[index + width] = 1;
        stack[top++] = index + width;
      }
    }
    if (area >= minArea) {
      boxes.push({
        x: minX,
        y: minY,
        width: maxX - minX + 1,
        height: maxY - minY + 1,
        area,
      });
    }
  }
  return boxes.sort((a, b) => b.area - a.area);
}

export interface NccOptions {
  /** 只在 [bandY0, bandY1] 这几行里找（水平带匹配） */
  bandY0?: number;
  bandY1?: number;
  /** 模板像素抽样步长（>1 提速，大图时用） */
  templateStride?: number;
  /** 窗口内暗像素占比低于该值直接跳过，用于剪枝 */
  minDarkRatio?: number;
  /** 排除某个 x 邻域内的次峰（求区分度用） */
  secondExcludeHalfWidth?: number;
  /**
   * 搜索禁区（图像坐标）：窗口中心落在这里就跳过。
   * 用于排除「拼图块自己画在背景里」造成的自匹配。
   */
  exclude?: { x0: number; y0: number; x1: number; y1: number };
}

export interface NccResult {
  x: number;
  y: number;
  score: number;
  second: number;
  secondX: number;
  secondY: number;
}

/**
 * `cv2.matchTemplate(src, tpl, TM_CCOEFF_NORMED)` 的等价实现。
 *
 * 模板取值 0/255（拼图形状 mask 或边缘图），在 `src`（0/255 二值或灰度的边缘图）上滑动，
 * 用积分图算窗口和 / 平方和，模板侧常量预先算好，逐点只做一次乘加。
 */
export function matchNcc(
  src: Uint8Array,
  srcWidth: number,
  srcHeight: number,
  tpl: Uint8Array,
  tplWidth: number,
  tplHeight: number,
  options: NccOptions = {}
): NccResult | null {
  if (tplWidth > srcWidth || tplHeight > srcHeight) return null;

  const bandY0 = Math.max(0, options.bandY0 ?? 0);
  const bandY1 = Math.min(srcHeight - tplHeight, options.bandY1 ?? srcHeight - tplHeight);
  if (bandY1 < bandY0) return null;

  const stride = Math.max(1, Math.floor(options.templateStride ?? 1));
  const offsets: number[] = [];
  const values: number[] = [];
  let sumT = 0;
  let sumT2 = 0;
  for (let y = 0; y < tplHeight; y += stride) {
    for (let x = 0; x < tplWidth; x += stride) {
      const v = tpl[y * tplWidth + x];
      offsets.push(y * tplWidth + x);
      values.push(v);
      sumT += v;
      sumT2 += v * v;
    }
  }
  const n = offsets.length;
  const varT = sumT2 - (sumT * sumT) / n;
  if (varT <= 1e-6) return null;

  // 把模板偏移拆成「行步长 + 列偏移」，内层循环就只剩加法与乘法
  const offsetDx = new Int32Array(n);
  const offsetRow = new Int32Array(n);
  const offsetVal = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    const off = offsets[k];
    const dy = (off - (off % tplWidth)) / tplWidth;
    offsetRow[k] = dy * srcWidth;
    offsetDx[k] = off % tplWidth;
    offsetVal[k] = values[k];
  }

  const searchIntegral = new Integral({ width: srcWidth, height: srcHeight, data: src });

  const minDarkRatio = options.minDarkRatio ?? 0;
  const half = options.secondExcludeHalfWidth ?? Math.max(8, Math.floor(tplWidth / 2));
  const windowArea = tplWidth * tplHeight;
  const exclude = options.exclude;

  let best = -Infinity;
  let bestX = 0;
  let bestY = 0;
  const scores: Array<{ x: number; y: number; score: number }> = [];

  for (let y = bandY0; y <= bandY1; y++) {
    for (let x = 0; x + tplWidth <= srcWidth; x++) {
      if (exclude) {
        const cx = x + tplWidth / 2;
        const cy = y + tplHeight / 2;
        if (cx >= exclude.x0 && cx <= exclude.x1 && cy >= exclude.y0 && cy <= exclude.y1) continue;
      }
      if (minDarkRatio > 0) {
        const sumI = searchIntegral.rect(x, y, x + tplWidth, y + tplHeight);
        if (sumI / (255 * windowArea) < minDarkRatio) continue;
      }

      // 注意：模板可能被抽稀（templateStride），ΣI / ΣI² 必须在**同一批采样点**上累加，
      // 否则两边均值基准不一致，NCC 会被放大成 -4.x 这种跑飞的值。
      let sumTI = 0;
      let sumI = 0;
      let sumI2 = 0;
      const base = y * srcWidth + x;
      for (let k = 0; k < n; k++) {
        const v = src[base + offsetRow[k] + offsetDx[k]];
        sumTI += offsetVal[k] * v;
        sumI += v;
        sumI2 += v * v;
      }
      const varI = sumI2 - (sumI * sumI) / n;
      if (varI <= 1e-6) continue;
      const num = sumTI - (sumT * sumI) / n;
      const score = num / (Math.sqrt(varT * varI) + 1e-6);

      scores.push({ x, y, score });
      if (score > best) {
        best = score;
        bestX = x;
        bestY = y;
      }
    }
  }

  if (!Number.isFinite(best)) return null;

  let second = -Infinity;
  let secondX = bestX;
  let secondY = bestY;
  for (const item of scores) {
    if (Math.abs(item.x - bestX) < half && Math.abs(item.y - bestY) < Math.max(4, half / 2)) continue;
    if (item.score > second) {
      second = item.score;
      secondX = item.x;
      secondY = item.y;
    }
  }

  return {
    x: bestX,
    y: bestY,
    score: best,
    second: Number.isFinite(second) ? second : -1,
    secondX,
    secondY,
  };
}

/** 只在 mask 覆盖的像素上算零均值归一化相关（用于形状互补的复核）。 */
export function nccOnMask(
  a: Uint8Array,
  aWidth: number,
  b: Uint8Array,
  bWidth: number,
  mask: Uint8Array,
  width: number,
  height: number
): number {
  let count = 0;
  let sumA = 0;
  let sumB = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!mask[y * width + x]) continue;
      sumA += a[y * aWidth + x];
      sumB += b[y * bWidth + x];
      count++;
    }
  }
  if (count < 8) return -1;
  const meanA = sumA / count;
  const meanB = sumB / count;
  let cov = 0;
  let varA = 0;
  let varB = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!mask[y * width + x]) continue;
      const da = a[y * aWidth + x] - meanA;
      const db = b[y * bWidth + x] - meanB;
      cov += da * db;
      varA += da * da;
      varB += db * db;
    }
  }
  const denom = Math.sqrt(varA * varB);
  return denom < 1e-6 ? -1 : cov / denom;
}
