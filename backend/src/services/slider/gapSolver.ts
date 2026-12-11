/**
 * 缺口识别（sliderkit `puzzle.py` / `vision.py` 的 TypeScript 移植）。
 *
 * 四种互补的判据，按可靠性依次回退：
 * 1. `band`       —— 拼图 mask 在「拼图所在水平带」内做暗色二值模板匹配（影刀同款）；
 * 2. `edge`       —— 拼图边缘图在背景边缘图里做归一化互相关（绿色描边 / 独立拼图位图）；
 * 3. `complement` —— 真缺口是拼图形状的补集，取 IoU 最低的暗块再用 NCC 复核（天爱那类干扰洞）；
 * 4. `contour`    —— 背景里只有一块暗色凹槽、没有独立拼图时（阿里 nc 阴影型）。
 */
import { GrayImage, Integral, boxBlur, connectedBoxes, dilate3, gaussBlur, matchNcc, nccOnMask, openClose, sobelMagnitude, thresholdAbove, thresholdBelow } from './image';
import { RgbaImage } from './png';

export type GapMethod = 'band' | 'edge' | 'complement' | 'contour' | 'silhouette' | 'content';

export interface ExcludeRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface GapMatch {
  method: GapMethod;
  /** 缺口左边缘（背景截图像素） */
  x: number;
  y: number;
  width: number;
  height: number;
  centerX: number;
  centerY: number;
  /** 相似度（0~1 量级）/ 对比度，仅用于日志与阈值判断 */
  score: number;
  /** 次峰与主峰的差距，越大越可信 */
  margin: number;
  imageWidth: number;
  imageHeight: number;
}

export interface PieceTemplate {
  /** 1 = 属于拼图形状 */
  mask: Uint8Array;
  width: number;
  height: number;
  /** mask 在原始模板图里的外接框偏移 */
  offsetX: number;
  offsetY: number;
  /** 形状是否来自 alpha 通道（true 表示是真拼图贴图，可做形状互补） */
  fromAlpha: boolean;
  gray: GrayImage;
  source: RgbaImage;
}

function alphaBounds(image: RgbaImage): { x0: number; y0: number; x1: number; y1: number; count: number } | null {
  const { width, height, data } = image;
  let x0 = width;
  let y0 = height;
  let x1 = -1;
  let y1 = -1;
  let count = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] === 0) continue;
      count++;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  if (!count) return null;
  return { x0, y0, x1, y1, count };
}

/** 从拼图模板里取出形状 mask（有 alpha 用 alpha，没有 alpha 就把整块当形状）。 */
export function pieceMaskFromTemplate(image: RgbaImage, gray: GrayImage): PieceTemplate {
  const bounds = alphaBounds(image);
  const total = image.width * image.height;
  const fromAlpha = Boolean(bounds && bounds.count < total - 1);

  if (fromAlpha && bounds) {
    const w = bounds.x1 - bounds.x0 + 1;
    const h = bounds.y1 - bounds.y0 + 1;
    const mask = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const alpha = image.data[((y + bounds.y0) * image.width + (x + bounds.x0)) * 4 + 3];
        if (alpha > 0) mask[y * w + x] = 1;
      }
    }
    return {
      mask,
      width: w,
      height: h,
      offsetX: bounds.x0,
      offsetY: bounds.y0,
      fromAlpha,
      gray,
      source: image,
    };
  }

  const mask = new Uint8Array(image.width * image.height).fill(1);
  return {
    mask,
    width: image.width,
    height: image.height,
    offsetX: 0,
    offsetY: 0,
    fromAlpha: false,
    gray,
    source: image,
  };
}

/** mask → 0/255 的模板值图（供 NCC 使用）。 */
function maskToValues(mask: Uint8Array): Uint8Array {
  const out = new Uint8Array(mask.length);
  for (let i = 0; i < mask.length; i++) out[i] = mask[i] ? 255 : 0;
  return out;
}

export function findGapBanded(
  background: GrayImage,
  piece: PieceTemplate,
  options: {
    yRadius?: number;
    thresholds?: number[];
    minScore?: number;
    bandCenterY?: number;
    exclude?: ExcludeRect;
  } = {}
): GapMatch | null {
  const { width: bgW, height: bgH } = background;
  const { width: pw, height: ph } = piece;
  if (pw > bgW || ph > bgH) return null;

  const yRadius = options.yRadius ?? Math.max(6, Math.min(10, Math.floor(ph / 4)));
  const thresholds = options.thresholds ?? [50, 65, 80, 95, 110, 125];
  const minScore = options.minScore ?? 0.3;
  const values = maskToValues(piece.mask);
  const stride = pw * ph > 9000 ? 2 : 1;

  // 缺口的纵向位置：优先用「拼图相对背景的位置」（最准），否则用模板内部偏移
  const centerY = options.bandCenterY ?? piece.offsetY + ph / 2;

  // 先只匹配「拼图所在水平带」，分数不够再放开到整幅背景
  const bands = [
    {
      y0: Math.max(0, Math.round(centerY - ph / 2 - yRadius)),
      y1: Math.min(bgH - ph, Math.round(centerY - ph / 2 + yRadius)),
    },
    { y0: 0, y1: bgH - ph },
  ];

  let best: { score: number; x: number; y: number; margin: number; threshold: number } | null = null;
  for (const band of bands) {
    if (band.y1 < band.y0) continue;
    for (const threshold of thresholds) {
      const dark = openClose(thresholdBelow(background, threshold), bgW, bgH);
      const match = matchNcc(dark, bgW, bgH, values, pw, ph, {
        bandY0: band.y0,
        bandY1: band.y1,
        templateStride: stride,
        minDarkRatio: 0.06,
        secondExcludeHalfWidth: Math.max(8, Math.floor(pw / 2)),
        exclude: options.exclude,
      });
      if (!match) continue;
      const margin = match.score - match.second;
      if (!best || match.score > best.score) {
        best = { score: match.score, x: match.x, y: match.y, margin, threshold };
      }
    }
    if (best && best.score >= minScore) break;
  }

  if (!best || best.score < minScore) return null;
  return {
    method: 'band',
    x: best.x,
    y: best.y,
    width: pw,
    height: ph,
    centerX: best.x + pw / 2,
    centerY: best.y + ph / 2,
    score: best.score,
    margin: best.margin,
    imageWidth: bgW,
    imageHeight: bgH,
  };
}

export function findGapByEdges(
  background: GrayImage,
  piece: PieceTemplate,
  options: { edgeThreshold?: number; bandRadius?: number; exclude?: ExcludeRect } = {}
): GapMatch | null {
  const bgEdges = thresholdAbove(sobelMagnitude(gaussBlur(background, 1)), options.edgeThreshold ?? 42);
  const pieceEdges = thresholdAbove(sobelMagnitude(gaussBlur(piece.gray, 1)), options.edgeThreshold ?? 42);
  const bw = background.width;
  const bh = background.height;
  const pw = piece.gray.width;
  const ph = piece.gray.height;
  if (pw > bw || ph > bh) return null;

  const bandRadius = options.bandRadius ?? 24;
  const result = matchNcc(bgEdges, bw, bh, pieceEdges, pw, ph, {
    bandY0: Math.max(0, piece.offsetY - bandRadius),
    bandY1: Math.min(bh - ph, piece.offsetY + bandRadius),
    minDarkRatio: 0.002,
    secondExcludeHalfWidth: Math.max(8, Math.floor(pw / 2)),
    exclude: options.exclude,
  });
  if (!result || result.score < 0.25) return null;

  return {
    method: 'edge',
    x: result.x,
    y: result.y,
    width: pw,
    height: ph,
    centerX: result.x + pw / 2,
    centerY: result.y + ph / 2,
    score: result.score,
    margin: result.score - result.second,
    imageWidth: bw,
    imageHeight: bh,
  };
}

export function findGapByComplement(
  background: GrayImage,
  piece: PieceTemplate,
  options: { minDelta?: number; topK?: number; exclude?: ExcludeRect } = {}
): GapMatch | null {
  const bw = background.width;
  const bh = background.height;
  const pw = piece.width;
  const ph = piece.height;
  if (pw > bw || ph > bh) return null;

  const minDelta = options.minDelta ?? 10;
  const topK = options.topK ?? 6;

  const local = gaussBlur(background, 9);
  const diffGray = new Uint8Array(background.data.length);
  const diffRaw = new Float32Array(background.data.length);
  for (let i = 0; i < background.data.length; i++) {
    const delta = local.data[i] - background.data[i];
    diffRaw[i] = delta;
    diffGray[i] = Math.max(0, Math.min(255, 128 + delta));
  }
  const smoothed = boxBlur(
    { width: bw, height: bh, data: diffGray },
    Math.max(1, Math.round(Math.min(pw, ph) / 4))
  );

  // 峰值候选：按 box 平滑后的「局部更暗」强度排序，带抑制半径
  const candidateIndices: number[] = [];
  for (let i = 0; i < smoothed.data.length; i++) {
    if (smoothed.data[i] > 128) candidateIndices.push(i);
  }
  candidateIndices.sort((a, b) => smoothed.data[b] - smoothed.data[a]);

  const peaks: Array<{ x: number; y: number; strength: number }> = [];
  for (const index of candidateIndices) {
    const x = index % bw;
    const y = (index - x) / bw;
    if (x + pw > bw || y + ph > bh) continue;
    if (
      options.exclude &&
      x + pw / 2 >= options.exclude.x0 &&
      x + pw / 2 <= options.exclude.x1 &&
      y + ph / 2 >= options.exclude.y0 &&
      y + ph / 2 <= options.exclude.y1
    ) {
      continue;
    }
    if (peaks.some((p) => Math.abs(x - p.x) < pw * 0.6 && Math.abs(y - p.y) < ph * 0.6)) continue;
    peaks.push({ x, y, strength: smoothed.data[index] - 128 });
    if (peaks.length >= topK) break;
  }
  if (!peaks.length) return null;

  const strongest = peaks[0].strength || 1;
  const pool = peaks.filter((p) => p.strength >= 0.6 * strongest);

  const scored: Array<{ iou: number; x: number; y: number }> = [];
  for (const peak of pool) {
    let inter = 0;
    let union = 0;
    for (let y = 0; y < ph; y++) {
      for (let x = 0; x < pw; x++) {
        const inMask = piece.mask[y * pw + x] === 1;
        const isDark = diffRaw[(peak.y + y) * bw + (peak.x + x)] > minDelta;
        if (inMask && isDark) inter++;
        if (inMask || isDark) union++;
      }
    }
    scored.push({ iou: inter / (union || 1), x: peak.x, y: peak.y });
  }
  scored.sort((a, b) => a.iou - b.iou);

  let best: { score: number; x: number; y: number; iou: number } | null = null;
  for (const candidate of scored.slice(0, Math.max(3, topK))) {
    const window = new Uint8Array(pw * ph);
    for (let y = 0; y < ph; y++) {
      for (let x = 0; x < pw; x++) {
        window[y * pw + x] = background.data[(candidate.y + y) * bw + (candidate.x + x)];
      }
    }
    const pieceGray = new Uint8Array(pw * ph);
    for (let y = 0; y < ph; y++) {
      for (let x = 0; x < pw; x++) {
        pieceGray[y * pw + x] = piece.gray.data[(piece.offsetY + y) * piece.gray.width + (piece.offsetX + x)];
      }
    }
    const ncc = nccOnMask(pieceGray, pw, window, pw, piece.mask, pw, ph);
    if (!best || ncc > best.score) best = { score: ncc, x: candidate.x, y: candidate.y, iou: candidate.iou };
  }

  if (!best) return null;
  return {
    method: 'complement',
    x: best.x,
    y: best.y,
    width: pw,
    height: ph,
    centerX: best.x + pw / 2,
    centerY: best.y + ph / 2,
    score: best.score,
    margin: 0,
    imageWidth: bw,
    imageHeight: bh,
  };
}

/** 背景里只有一块暗色凹槽（阿里 nc 阴影型 / 无独立拼图）时找缺口。 */
export function findGapByContour(
  background: GrayImage,
  options: {
    minSize?: number;
    maxSize?: number;
    expectedY?: number;
    minContrast?: number;
    edgeThreshold?: number;
    exclude?: ExcludeRect;
  } = {}
): GapMatch | null {
  const bw = background.width;
  const bh = background.height;
  const minSize = options.minSize ?? 20;
  const maxSize = options.maxSize ?? Math.max(60, Math.round(Math.min(bw, bh) * 0.9));
  const minContrast = options.minContrast ?? 0.02;

  const blurred = gaussBlur(background, 1);
  const edges = dilate3(thresholdAbove(sobelMagnitude(blurred), options.edgeThreshold ?? 34), bw, bh, 2);
  const boxes = connectedBoxes(edges, bw, bh, Math.max(30, minSize * minSize * 0.6));
  if (!boxes.length) return null;

  const integral = new Integral(background);
  const meanOf = (x0: number, y0: number, x1: number, y1: number) => {
    const area = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
    if (!area) return null;
    return integral.rect(
      Math.max(0, Math.min(bw, x0)),
      Math.max(0, Math.min(bh, y0)),
      Math.max(0, Math.min(bw, x1)),
      Math.max(0, Math.min(bh, y1))
    ) / area;
  };

  let best: { x: number; y: number; w: number; h: number; contrast: number } | null = null;
  for (const box of boxes) {
    const w = box.width;
    const h = box.height;
    if (w < minSize || h < minSize) continue;
    if (w > maxSize || h > maxSize) continue;
    const ratio = w / h;
    if (ratio < 0.6 || ratio > 1.6) continue;
    if (box.x <= 2 || box.y <= 2) continue;
    if (options.expectedY !== undefined && Math.abs(box.y + h / 2 - options.expectedY) > maxSize) continue;
    if (
      options.exclude &&
      box.x + w / 2 >= options.exclude.x0 &&
      box.x + w / 2 <= options.exclude.x1 &&
      box.y + h / 2 >= options.exclude.y0 &&
      box.y + h / 2 <= options.exclude.y1
    ) {
      continue;
    }

    const innerMean = meanOf(box.x, box.y, box.x + w, box.y + h);
    if (innerMean === null) continue;
    const pad = 6;
    const x0 = Math.max(0, box.x - pad);
    const y0 = Math.max(0, box.y - pad);
    const x1 = Math.min(bw, box.x + w + pad);
    const y1 = Math.min(bh, box.y + h + pad);
    const strips = [
      meanOf(x0, y0, x1, Math.min(y0 + pad, y1)),
      meanOf(x0, Math.max(y1 - pad, y0), x1, y1),
      meanOf(x0, y0, Math.min(x0 + pad, x1), y1),
      meanOf(x1 - pad > x0 ? x1 - pad : x0, y0, x1, y1),
    ].filter((v): v is number => v !== null);
    if (!strips.length) continue;
    const contrast = (strips.reduce((a, b) => a + b, 0) / strips.length - innerMean) / 255;
    if (contrast < minContrast) continue;
    if (!best || contrast > best.contrast) {
      best = { x: box.x, y: box.y, w, h, contrast };
    }
  }

  if (!best) return null;
  return {
    method: 'contour',
    x: best.x,
    y: best.y,
    width: best.w,
    height: best.h,
    centerX: best.x + best.w / 2,
    centerY: best.y + best.h / 2,
    score: best.contrast,
    margin: 0,
    imageWidth: bw,
    imageHeight: bh,
  };
}

/**
 * 内容相关：缺口往往就是「拼图块画面被压暗的那一块」。
 *
 * 归一化互相关对 `a*x+b` 这种线性明暗变化不敏感，所以直接拿拼图的像素内容去背景里找，
 * 会在真缺口处出现明显峰值（实测有赞：score 0.54 / 次峰 0.24）。
 * mask 之外的像素用 mask 内均值填充，避免透明区噪声污染相关性。
 */
export function findGapByContent(
  background: GrayImage,
  piece: PieceTemplate,
  options: { exclude?: ExcludeRect; minScore?: number; blurRadius?: number } = {}
): GapMatch | null {
  const w = piece.width;
  const h = piece.height;
  const bw = background.width;
  const bh = background.height;
  if (w > bw || h > bh || w < 8 || h < 8) return null;

  const sample = (x: number, y: number) =>
    piece.gray.data[(piece.offsetY + y) * piece.gray.width + (piece.offsetX + x)];

  let sum = 0;
  let count = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!piece.mask[y * w + x]) continue;
      sum += sample(x, y);
      count++;
    }
  }
  if (count < 40) return null;
  const mean = sum / count;

  const tpl = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      tpl[y * w + x] = piece.mask[y * w + x] ? sample(x, y) : mean;
    }
  }

  const search = (options.blurRadius ?? 1) > 0 ? gaussBlur(background, options.blurRadius ?? 1) : background;
  const result = matchNcc(search.data, bw, bh, tpl, w, h, {
    templateStride: w * h > 20000 ? 2 : 1,
    secondExcludeHalfWidth: Math.max(10, Math.floor(w / 2)),
    exclude: options.exclude,
  });
  if (!result) return null;

  const minScore = options.minScore ?? 0.4;
  if (result.score < minScore) return null;

  return {
    method: 'content',
    x: result.x,
    y: result.y,
    width: w,
    height: h,
    centerX: result.x + w / 2,
    centerY: result.y + h / 2,
    score: result.score,
    margin: result.score - result.second,
    imageWidth: bw,
    imageHeight: bh,
  };
}

/**
 * 用「拼图形状轮廓」在背景的局部明暗差异图里找缺口。
 *
 * 这是阿里 nc / 有赞这类版式的主力判据：缺口只是一块**半透明亮/暗的形状**，
 * 并不比背景整体更暗，所以不能靠固定阈值二值化，只能比「相对周围亮/暗多少」。
 */
export function findGapBySilhouette(
  background: GrayImage,
  piece: PieceTemplate,
  options: {
    polarity?: 'dark' | 'bright';
    exclude?: ExcludeRect;
    minScore?: number;
    blurRadius?: number;
  } = {}
): GapMatch | null {
  const pw = piece.width;
  const ph = piece.height;
  const bw = background.width;
  const bh = background.height;
  if (pw > bw || ph > bh) return null;

  const polarity = options.polarity ?? 'dark';
  const radius = options.blurRadius ?? Math.max(6, Math.round(Math.min(pw, ph) / 2));
  const local = gaussBlur(background, radius);
  const map = new Uint8Array(background.data.length);
  for (let i = 0; i < map.length; i++) {
    const diff =
      polarity === 'dark' ? local.data[i] - background.data[i] : background.data[i] - local.data[i];
    map[i] = Math.max(0, Math.min(255, Math.round(128 + diff * 2)));
  }

  const result = matchNcc(map, bw, bh, maskToValues(piece.mask), pw, ph, {
    templateStride: pw * ph > 12000 ? 2 : 1,
    secondExcludeHalfWidth: Math.max(8, Math.floor(pw / 2)),
    exclude: options.exclude,
  });
  if (!result) return null;

  const minScore = options.minScore ?? 0.45;
  if (result.score < minScore) return null;

  return {
    method: 'silhouette',
    x: result.x,
    y: result.y,
    width: pw,
    height: ph,
    centerX: result.x + pw / 2,
    centerY: result.y + ph / 2,
    score: result.score,
    margin: result.score - result.second,
    imageWidth: bw,
    imageHeight: bh,
  };
}

/** 把每个判据都跑一遍并全部返回（调参 / 排查用，不做短路）。 */
export function diagnoseGap(
  background: GrayImage,
  piece: PieceTemplate | null,
  options: { expectedY?: number; exclude?: ExcludeRect } = {}
): Array<{ name: string; match: GapMatch | null }> {
  const results: Array<{ name: string; match: GapMatch | null }> = [];
  if (piece && piece.fromAlpha && piece.width >= 12 && piece.height >= 12) {
    results.push({
      name: 'content',
      match: findGapByContent(background, piece, { exclude: options.exclude }),
    });
    results.push({
      name: 'silhouette-dark',
      match: findGapBySilhouette(background, piece, { polarity: 'dark', exclude: options.exclude }),
    });
    results.push({
      name: 'silhouette-bright',
      match: findGapBySilhouette(background, piece, { polarity: 'bright', exclude: options.exclude }),
    });
    results.push({
      name: 'band',
      match: findGapBanded(background, piece, {
        bandCenterY: options.expectedY,
        exclude: options.exclude,
      }),
    });
    results.push({
      name: 'complement',
      match: findGapByComplement(background, piece, { exclude: options.exclude }),
    });
    results.push({
      name: 'edge',
      match: findGapByEdges(background, piece, { exclude: options.exclude }),
    });
  }
  results.push({
    name: 'contour',
    match: findGapByContour(background, { expectedY: options.expectedY, exclude: options.exclude }),
  });
  return results;
}

/** 依次尝试各判据，返回第一个可信结果。 */
export function findGapAuto(
  background: GrayImage,
  piece: PieceTemplate | null,
  options: {
    minBandScore?: number;
    minBandMargin?: number;
    expectedY?: number;
    exclude?: ExcludeRect;
  } = {}
): GapMatch | null {
  const debug = process.env.SLIDER_DEBUG === '1';
  const results: Array<{ name: string; match: GapMatch | null }> = [];
  const report = (name: string, match: GapMatch | null) => {
    results.push({ name, match });
    if (debug) {
      console.log(
        `[gap] ${name}: ${match ? `${match.method} x=${match.x} y=${match.y} score=${match.score.toFixed(3)} margin=${match.margin.toFixed(3)}` : 'null'}`
      );
    }
    return match;
  };

  if (piece && piece.fromAlpha && piece.width >= 12 && piece.height >= 12) {
    let filled = 0;
    for (let i = 0; i < piece.mask.length; i++) if (piece.mask[i]) filled++;
    const fillRatio = filled / piece.mask.length;

    // 0) 内容相关：缺口 = 拼图画面压暗版，最强也最稳的判据
    const content = report(
      'content',
      findGapByContent(background, piece, { exclude: options.exclude })
    );
    if (content && content.score >= 0.4 && content.margin >= 0.05) return content;

    // 1) 形状轮廓 × 局部明暗差异（nc / 有赞 这类「半透明缺口」）
    const dark = report(
      'silhouette-dark',
      findGapBySilhouette(background, piece, { polarity: 'dark', exclude: options.exclude })
    );
    if (dark && dark.score >= 0.45) return dark;

    const bright = report(
      'silhouette-bright',
      findGapBySilhouette(background, piece, { polarity: 'bright', exclude: options.exclude })
    );
    if (bright && bright.score >= 0.45 && (!dark || bright.score > dark.score)) return bright;

    // 2) 纯实心 mask 方差为 0，TM_CCOEFF_NORMED 无解，先走边缘匹配
    if (fillRatio > 0.92) {
      const edges = report(
        'edge(solid)',
        findGapByEdges(background, piece, { exclude: options.exclude })
      );
      if (edges && edges.score >= 0.3) return edges;
    }

    // 3) 水平带暗色二值匹配
    const banded = report(
      'band',
      findGapBanded(background, piece, {
        minScore: options.minBandScore ?? 0.3,
        bandCenterY: options.expectedY,
        exclude: options.exclude,
      })
    );
    if (banded && banded.margin >= (options.minBandMargin ?? 0.02)) return banded;

    // 4) 形状互补
    const complemented = report(
      'complement',
      findGapByComplement(background, piece, { exclude: options.exclude })
    );
    if (complemented && complemented.score > 0.2) return complemented;

    if (fillRatio <= 0.92) {
      const edges = report('edge', findGapByEdges(background, piece, { exclude: options.exclude }));
      if (edges && edges.score >= 0.3) return edges;
    }
  }

  const contour = report(
    'contour',
    findGapByContour(background, { expectedY: options.expectedY, exclude: options.exclude })
  );
  if (contour) return contour;

  // 都不够可信时，退回分数最高的那个（总比不滑好，外层还有重试与校验）
  const best = results
    .filter((item): item is { name: string; match: GapMatch } => Boolean(item.match))
    .sort((a, b) => b.match.score - a.match.score)[0];
  return best ? best.match : null;
}
