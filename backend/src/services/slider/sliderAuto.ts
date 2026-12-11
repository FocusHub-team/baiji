/**
 * 滑块验证码全自动求解（后端 Node + Playwright 版，不再依赖人工拖小窗）。
 *
 * 流程：全帧扫描定位验证码 → 取背景图/拼图 → 纯 TS 算缺口 → 真人轨迹 CDP 流水线拖动
 * → 校验是否通过 → 失败按「重试 / 刷新验证码」自愈，最多 N 轮。
 *
 * 设计原则（与线上 sliderkit 一致）：
 * 1. 绝不关闭别人的浏览器，只读 DOM + 派发鼠标事件；
 * 2. iframe 坐标一律用 Playwright 的 `bounding_box()`（本身就是页面坐标），
 *    元素截图用 `locator.screenshot()`，不受跨域 canvas 污染限制；
 * 3. 错误态（`验证失败(error:xxxx)`）时手柄已被卸载，先点「重试」再滑，仍不行刷新验证码。
 */
import { Frame, Locator, Page } from 'playwright';
import { humanDrag, DragOptions, MoveSpeed } from './drag';
import { diagnoseGap, findGapAuto, GapMatch, pieceMaskFromTemplate, PieceTemplate } from './gapSolver';
import { GrayImage, rgbaToGray } from './image';
import { decodePng, drawRect, encodePng, RgbaImage } from './png';
import { TrajectorySampler } from './trajectory';

export type ChallengeKind = 'puzzle' | 'bar';

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SliderChallenge {
  kind: ChallengeKind;
  frameIndex: number;
  frame: Frame;
  /** 拖动手柄（滑块按钮） */
  handle: Locator;
  handleBox: Box;
  /** 容器（验证码整体框） */
  container?: Locator;
  containerBox?: Box;
  /** 轨道 / 背景条 */
  track?: Locator;
  trackBox?: Box;
  /** 背景图元素（含缺口的那张） */
  background?: Locator;
  backgroundBox?: Box;
  backgroundIsCanvas: boolean;
  /** 拼图块元素（可无） */
  piece?: Locator;
  pieceBox?: Box;
  pieceIsCanvas: boolean;
  /** 命中依据，仅用于日志 */
  evidence: string;
}

export interface AutoSliderOptions {
  /** 单次出现最多拖几把 */
  attempts?: number;
  /** 连续出现多个验证码时最多处理几轮 */
  rounds?: number;
  speed?: MoveSpeed;
  trackId?: number;
  onLog?: (message: string) => void | Promise<void>;
  /** 每次拖动后等待界面响应的毫秒数 */
  settleMs?: number;
  /** 失败后是否允许点「重试 / 刷新验证码」 */
  allowRecovery?: boolean;
}

export interface AutoSliderAttempt {
  attempt: number;
  kind: ChallengeKind;
  distance?: number;
  method?: string;
  score?: number;
  waypoints?: number;
  replayMs?: number;
  passed: boolean;
  note: string;
}

export interface AutoSliderReport {
  solved: boolean;
  kind?: ChallengeKind;
  attempts: AutoSliderAttempt[];
  note: string;
}

const HANDLE_SELECTORS = [
  // 有赞 behavior_captcha（真站实测）
  '#slideBlockRef',
  '.slide-captcha .slide-block',
  '.slide-box .slide-block',
  '[class*="slide-block"]',
  // 阿里 nc 系列
  '#nc_1_n1z',
  '.nc_iconfont.btn_slide',
  '.btn_slide',
  '[class*="nc_1_n1z"]',
  // 通用
  '[class*="verify-move-block"]',
  '[class*="slide-verify"] [class*="block"]',
  '[class*="slideVerify"] [class*="block"]',
  '[class*="slide-btn"]',
  '[class*="slideBtn"]',
  '[class*="slider-btn"]',
  '[class*="slide-handle"]',
  '[class*="slideHandle"]',
  '[class*="drag-btn"]',
  '[class*="dragBtn"]',
  '[class*="drag-handle"]',
  '.geetest_slider_button',
  '[class*="yidun"] [class*="btn"]',
  '[class*="captcha"] [class*="handle"]',
  '[role="button"][class*="drag"]',
];

const TRACK_SELECTORS = [
  '.slide-captcha .bar',
  '.slide-box .bar',
  '.bar.slide',
  '[class*="slide-captcha"] [class*="bar"]',
  '#nc_1__bg',
  '.nc_scale',
  '.nc-lang-cnt',
  '[class*="slide-track"]',
  '[class*="slider-track"]',
  '[class*="verify-bar-area"]',
  '[class*="sliderContainer"]',
  '.geetest_slider_track',
  '[class*="yidun_slider_track"]',
];

const TEXT_ANCHORS = [
  '向右拖动滑块',
  '拖动下方滑块',
  '拖动滑块完成拼图',
  '请按住滑块',
  '向右滑动',
  '请拖动滑块',
  '滑动验证',
  '请完成安全验证',
];

const FAIL_TEXT = ['验证失败', 'error:', '非法的请求', '操作过于频繁', '请重试', '重新验证'];
const PASS_TEXT = ['验证通过', '验证成功', '通过验证'];

const RETRY_SELECTORS = [
  '[class*="btn_retry"]',
  '[class*="retry"]',
  'text=重试',
  'text=点击重试',
  'text=重新验证',
  '[class*="refresh"]',
  '[class*="btn_refresh"]',
];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)));

function cfgNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

export function sliderAutoEnabled(): boolean {
  const raw = (process.env.SLIDER_AUTO ?? '1').trim().toLowerCase();
  return !['0', 'false', 'off', 'no', 'disable', 'disabled'].includes(raw);
}

async function safe<T>(task: () => Promise<T>, fallback: T, timeoutMs = 4000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      task(),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), timeoutMs);
      }),
    ]);
  } catch (error: any) {
    if (process.env.SLIDER_DEBUG === '1') {
      console.warn('[slider-auto] 忽略异常：', error?.message || error);
    }
    return fallback;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface ScanCandidate {
  index: number;
  tag: string;
  cls: string;
  id: string;
  rect: Box;
  text: string;
}

interface ScanImage {
  index: number;
  isCanvas: boolean;
  src: string;
  rect: Box;
  parentClass: string;
  /** img / canvas / 用 background-image 画图的 div —— 验证码常用后两种 */
  kind: 'img' | 'canvas' | 'bg';
}

interface ScanAnchor {
  text: string;
  rect: Box;
  /** 文本所在元素向上找 4 层的 outerHTML（排查验证码结构用，已截断） */
  html: string;
}

interface FrameScan {
  frameIndex: number;
  frame: Frame;
  candidates: ScanCandidate[];
  images: ScanImage[];
  anchors: ScanAnchor[];
  bodyText: string;
}

/**
 * 在页面里跑的扫描脚本：给可疑元素打标记（`data-sliderkit-cand/img`），
 * 这样 Node 侧就能用选择器直接取它们真实的布局盒（iframe 内也自动是页面坐标）。
 *
 * 之所以写成「源码字符串 + 自执行表达式」而不是传函数：tsx/esbuild 的 keepNames 会给
 * 序列化出去的函数注入 `__name(...)` 辅助调用，注入到页面里会直接 ReferenceError。
 */
const SCAN_SCRIPT_SOURCE = `function (arg) {
  var KEYWORD = new RegExp(arg.keyword, 'i');
  var ANCHORS = arg.anchors;

  var isVisible = function (el) {
    var rect = el.getBoundingClientRect();
    if (rect.width < 8 || rect.height < 8) return false;
    var style = window.getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') return false;
    if (Number(style.opacity || '1') < 0.05) return false;
    if (rect.bottom < -20 || rect.right < -20) return false;
    if (rect.top > window.innerHeight + 40 || rect.left > window.innerWidth + 40) return false;
    return true;
  };
  var toRect = function (el) {
    var r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  };

  document.querySelectorAll('[data-sliderkit-cand]').forEach(function (el) { el.removeAttribute('data-sliderkit-cand'); });
  document.querySelectorAll('[data-sliderkit-img]').forEach(function (el) { el.removeAttribute('data-sliderkit-img'); });

  var candidates = [];
  var nodes = Array.prototype.slice.call(document.querySelectorAll('div,span,a,button,section,li,i,em,b,img,canvas'));
  var index = 0;
  for (var i = 0; i < nodes.length; i++) {
    if (candidates.length >= 80) break;
    var el = nodes[i];
    var cls = (el.className && String(el.className)) || '';
    var id = el.id || '';
    if (!KEYWORD.test(cls + ' ' + id)) continue;
    if (!isVisible(el)) continue;
    var rect = toRect(el);
    if (rect.width < 16 || rect.height < 8) continue;
    el.setAttribute('data-sliderkit-cand', String(index));
    candidates.push({
      index: index,
      tag: el.tagName.toLowerCase(),
      cls: cls.slice(0, 140),
      id: id.slice(0, 80),
      rect: rect,
      text: ((el.innerText || el.getAttribute('alt') || '') + '').trim().slice(0, 40)
    });
    index += 1;
  }

  var images = [];
  var imgs = Array.prototype.slice.call(document.querySelectorAll('img,canvas'));
  for (var k = 0; k < document.querySelectorAll('div,section,span,a,li').length; k++) {
    var div = document.querySelectorAll('div,section,span,a,li')[k];
    var bgStyle = window.getComputedStyle(div).backgroundImage || '';
    if (bgStyle.indexOf('url(') < 0) continue;
    if (!isVisible(div)) continue;
    var bgRect = toRect(div);
    if (bgRect.width < 120 || bgRect.height < 80) continue;
    imgs.push(div);
  }
  var imgIndex = 0;
  for (var j = 0; j < imgs.length; j++) {
    if (images.length >= 16) break;
    var node = imgs[j];
    if (!isVisible(node)) continue;
    var nodeRect = toRect(node);
    if (nodeRect.width < 24 || nodeRect.height < 24) continue;
    node.setAttribute('data-sliderkit-img', String(imgIndex));
    var tag = node.tagName.toLowerCase();
    var kind = tag === 'canvas' ? 'canvas' : tag === 'img' ? 'img' : 'bg';
    images.push({
      index: imgIndex,
      isCanvas: tag === 'canvas',
      kind: kind,
      src: tag === 'img' ? String(node.currentSrc || node.src || '') : kind === 'bg' ? 'background-image' : 'canvas',
      rect: nodeRect,
      parentClass: String((node.parentElement && node.parentElement.className) || '').slice(0, 120)
    });
    imgIndex += 1;
  }

  var anchors = [];
  var seen = [];
  var walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT, null);
  var current = walker.nextNode();
  while (current) {
    var text = (current.nodeValue || '').trim();
    if (text && ANCHORS.some(function (item) { return text.indexOf(item) >= 0; })) {
      var parent = current.parentElement;
      if (parent && seen.indexOf(parent) < 0 && isVisible(parent)) {
        seen.push(parent);
        var dialog = parent;
        for (var level = 0; level < 4; level++) {
          if (!dialog.parentElement) break;
          dialog = dialog.parentElement;
          if (dialog.getBoundingClientRect().width > 260) break;
        }
        anchors.push({ text: text.slice(0, 40), rect: toRect(parent), html: (dialog.outerHTML || '').slice(0, 7000) });
        if (anchors.length >= 6) break;
      }
    }
    current = walker.nextNode();
  }

  return {
    candidates: candidates,
    images: images,
    anchors: anchors,
    bodyText: ((document.body && document.body.innerText) || '').slice(0, 4000)
  };
}`;

async function scanFrame(frame: Frame, frameIndex: number): Promise<FrameScan | null> {
  const expression = `(${SCAN_SCRIPT_SOURCE})(${JSON.stringify({
    keyword: 'slide|drag|handle|verify|captcha|nc_|geetest|yidun|tcaptcha|puzzle|jigsaw|scale|btn_slide',
    anchors: TEXT_ANCHORS,
  })})`;
  const result = await safe(
    () =>
      frame.evaluate(expression) as Promise<{
        candidates: ScanCandidate[];
        images: ScanImage[];
        anchors: ScanAnchor[];
        bodyText: string;
      }>,
    null,
    5000
  );
  if (!result) return null;
  return { frameIndex, frame, ...result };
}

function overlapRatio(a: Box, b: Box): number {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.width, b.x + b.width);
  const y1 = Math.min(a.y + a.height, b.y + b.height);
  if (x1 <= x0 || y1 <= y0) return 0;
  const inter = (x1 - x0) * (y1 - y0);
  return inter / Math.min(a.width * a.height, b.width * b.height);
}

function area(box: Box): number {
  return box.width * box.height;
}

/** 全帧扫描，挑出当前页面上的一个滑块验证码。 */
export async function detectSliderChallenge(page: Page): Promise<SliderChallenge | null> {
  const frames = page.frames();
  const scans: FrameScan[] = [];
  for (let i = 0; i < frames.length; i++) {
    const scan = await scanFrame(frames[i], i);
    if (scan) scans.push(scan);
  }
  if (!scans.length) return null;

  for (const scan of scans) {
    const challenge = await buildChallengeFromScan(scan);
    if (challenge) return challenge;
  }
  return null;
}

async function buildChallengeFromScan(scan: FrameScan): Promise<SliderChallenge | null> {
  const frame = scan.frame;

  const handleLocator = await safe(async () => {
    for (const selector of HANDLE_SELECTORS) {
      const locator = frame.locator(selector).first();
      if (await locator.isVisible({ timeout: 250 }).catch(() => false)) {
        const box = await locator.boundingBox();
        if (box && box.width > 10 && box.height > 10) return { locator, box, selector };
      }
    }
    return null;
  }, null, 6000);

  const textMatched = scan.anchors.length
    ? scan.anchors.some((a) => TEXT_ANCHORS.some((t) => a.text.includes(t)))
    : false;

  if (!handleLocator && !textMatched && !scan.candidates.some((c) => /slide|drag|nc_|geetest|yidun/i.test(c.cls + c.id))) {
    return null;
  }

  const anchorRect: Box | undefined = scan.anchors.length
    ? scan.anchors.reduce((best, item) => {
        const box = item.rect;
        return !best || area(box) > area(best) ? box : best;
      }, undefined as Box | undefined)
    : undefined;

  // 容器：候选里面积最大、且明显比手柄大的那个
  const handleRect = handleLocator?.box;
  const sizeable = scan.candidates
    .map((c) => c.rect)
    .filter((r) => r.width >= 160 && r.height >= 90)
    .sort((a, b) => area(b) - area(a));
  let containerBox: Box | undefined = sizeable[0] ?? anchorRect;
  if (containerBox && handleRect && area(containerBox) <= area(handleRect) * 1.5) containerBox = undefined;

  if (!containerBox) {
    const imageRect = scan.images
      .map((i) => i.rect)
      .filter((r) => r.width >= 160 && r.height >= 90)
      .sort((a, b) => area(b) - area(a))[0];
    containerBox = imageRect;
  }

  // 背景图 / 拼图：先按 src 特征认（有赞、nc 这些 src 里都带 captcha/slide 关键字）
  const BG_SRC_RE = /(captcha|verify|slide)[^/]*(bg|background)|(_bg|\/bg)\.(png|jpe?g|webp)/i;
  const PIECE_SRC_RE = /(captcha|verify)[^/]*\/(slide|piece|puzzle)|(slide|piece|puzzle)\.(png|jpe?g|webp)$/i;

  const imageCandidates = scan.images
    .filter((img) => (containerBox ? overlapRatio(img.rect, containerBox) > 0.4 : true))
    .sort((a, b) => area(b.rect) - area(a.rect));

  let backgroundImage: ScanImage | undefined = imageCandidates[0];
  if (backgroundImage && handleRect && area(backgroundImage.rect) <= area(handleRect) * 1.5) {
    backgroundImage = undefined;
  }

  let pieceImage: ScanImage | undefined;
  // 1) src 命中「拼图块」特征，且面积比背景小
  for (const img of imageCandidates) {
    if (!img.src || img.src === 'canvas' || img.src === 'background-image') continue;
    if (PIECE_SRC_RE.test(img.src) && (!backgroundImage || img.index !== backgroundImage.index)) {
      const r = img.rect;
      if (r.width <= 160 && r.height <= 160 && area(r) > 400) {
        pieceImage = img;
        const bgBySrc = imageCandidates.find(
          (item) => item.index !== img.index && BG_SRC_RE.test(item.src || '')
        );
        if (bgBySrc) backgroundImage = bgBySrc;
        break;
      }
    }
  }
  // 2) 老规则兜底：容器内偏小的、比背景小的图
  if (!pieceImage) {
    pieceImage = imageCandidates.find((img) => {
      if (!backgroundImage) return false;
      if (img.index === backgroundImage.index) return false;
      const r = img.rect;
      const isSmall = r.width <= 140 && r.height <= 140;
      const inside = containerBox ? overlapRatio(r, containerBox) > 0.5 : true;
      return isSmall && inside && area(r) > 400;
    });
  }

  // 容器：装得下「背景图 + 手柄」的最小候选（排除整页遮罩）
  const containsBox = (outer: Box, inner: Box) =>
    inner.x >= outer.x - 6 &&
    inner.y >= outer.y - 6 &&
    inner.x + inner.width <= outer.x + outer.width + 6 &&
    inner.y + inner.height <= outer.y + outer.height + 6;

  let bestContainer: Box | undefined;
  if (backgroundImage && handleRect) {
    const enclosing = scan.candidates
      .map((c) => c.rect)
      .filter(
        (r) =>
          r.width >= 200 &&
          r.height >= 120 &&
          containsBox(r, backgroundImage!.rect) &&
          containsBox(r, handleRect)
      )
      .sort((a, b) => area(a) - area(b));
    bestContainer = enclosing[0];
  }
  if (!bestContainer && containerBox && backgroundImage && !containsBox(containerBox, backgroundImage.rect)) {
    bestContainer = containerBox;
  }
  const finalContainerBox = bestContainer ?? containerBox ?? anchorRect;

  const containerLocator = finalContainerBox
    ? await safe(async () => {
        const index = scan.candidates.findIndex((c) => c.rect === finalContainerBox);
        if (index >= 0) {
          const locator = frame.locator(`[data-sliderkit-cand="${scan.candidates[index].index}"]`).first();
          if (await locator.count()) return locator;
        }
        return null;
      }, null, 2000)
    : null;

  // 手柄兜底：候选里最小的、像按钮的那个（排除「获取验证码」这类文字按钮）
  let handle = handleLocator;
  if (!handle) {
    const small = scan.candidates
      .map((c) => ({ c, r: c.rect }))
      .filter(({ r, c }) => {
        const keyword = /(btn|handle|block|slide|drag|icon)/i.test(c.cls + c.id + c.tag);
        const sized =
          r.width >= 20 && r.width <= 120 && r.height >= 24 && r.height <= 90 && r.width / r.height <= 3;
        const inside = finalContainerBox ? overlapRatio(r, finalContainerBox) > 0.3 : true;
        const textLike = c.text.replace(/\s/g, '').length > 3;
        return keyword && sized && inside && !textLike;
      })
      .sort((a, b) => area(a.r) - area(b.r));
    if (small.length) {
      const target = small[0].c;
      const locator = frame.locator(`[data-sliderkit-cand="${target.index}"]`).first();
      const box = await safe(() => locator.boundingBox(), null, 2000);
      if (box) handle = { locator, box, selector: `[data-sliderkit-cand="${target.index}"]` };
    }
  }

  // 轨道：把已知选择器和扫描候选都收进来，取「最宽且明显比手柄长」的那条
  const trackPool: Array<{ locator: Locator; box: Box }> = [];
  await safe(async () => {
    for (const selector of TRACK_SELECTORS) {
      const locator = frame.locator(selector).first();
      if (!(await locator.isVisible({ timeout: 150 }).catch(() => false))) continue;
      const box = await locator.boundingBox().catch(() => null);
      if (box && box.width >= 100 && box.height <= 120) trackPool.push({ locator, box });
    }
    return true;
  }, false, 5000);
  for (const candidate of scan.candidates) {
    if (candidate.rect.width < 100 || candidate.rect.height > 120) continue;
    const locator = frame.locator(`[data-sliderkit-cand="${candidate.index}"]`).first();
    trackPool.push({ locator, box: candidate.rect });
  }
  const handleWidth = handleLocator?.box.width ?? 0;
  const trackPick = trackPool
    .filter((item) => (handleWidth ? item.box.width >= handleWidth * 2.5 : item.box.width >= 150))
    .sort((a, b) => b.box.width - a.box.width)[0];

  const trackLocator = trackPick?.locator ?? null;
  const trackBox = trackPick?.box;

  const kind: ChallengeKind =
    backgroundImage && pieceImage && handle ? 'puzzle' : handle ? 'bar' : 'bar';

  const resolvedHandle = handle;
  if (!resolvedHandle) {
    // 只有文字没有手柄：交给上层点击重试/等待，不做拖动
    return null;
  }

  const evidenceParts: string[] = [];
  if (handle) evidenceParts.push(`handle=${handle.selector}`);
  if (containerBox) evidenceParts.push('container');
  if (backgroundImage) evidenceParts.push(`bg=${backgroundImage.isCanvas ? 'canvas' : 'img'}`);
  if (pieceImage) evidenceParts.push('piece');
  if (trackBox) evidenceParts.push('track');
  if (textMatched) evidenceParts.push('text-anchor');

  return {
    kind,
    frameIndex: scan.frameIndex,
    frame,
    handle: resolvedHandle.locator,
    handleBox: resolvedHandle.box,
    container: containerLocator ?? undefined,
    containerBox,
    track: trackLocator ?? undefined,
    trackBox,
    background: backgroundImage
      ? frame.locator(`[data-sliderkit-img="${backgroundImage.index}"]`).first()
      : undefined,
    backgroundBox: backgroundImage?.rect,
    backgroundIsCanvas: Boolean(backgroundImage?.isCanvas),
    piece: pieceImage ? frame.locator(`[data-sliderkit-img="${pieceImage.index}"]`).first() : undefined,
    pieceBox: pieceImage?.rect,
    pieceIsCanvas: Boolean(pieceImage?.isCanvas),
    evidence: evidenceParts.join(' | ') || 'unknown',
  };
}

export interface CapturedImage {
  image: RgbaImage;
  /** 原始 PNG 字节（便于落盘排查） */
  buffer: Buffer;
  source: 'page' | 'screenshot' | 'fetch';
}

/** 直连下载图片（Node 端 fetch，不受页面跨域限制）：能拿到带 alpha 的原图与原始分辨率。 */
async function fetchImageBuffer(url: string): Promise<Buffer | null> {
  if (!/^https?:\/\//i.test(url)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) return null;
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length < 64 || buffer.readUInt32BE(0) !== 0x89504e47) return null;
    return buffer;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 取背景/拼图像素：直连原图 > 页面内导出 > 元素截图。 */
async function captureElement(locator: Locator, preferInPage: boolean): Promise<CapturedImage | null> {
  // 1) <img src="https://..."> 直接下载（保留 alpha 与原始分辨率，最理想）
  const remoteSrc = await safe(
    () =>
      locator.evaluate((el: Element) =>
        el.tagName.toLowerCase() === 'img'
          ? String((el as HTMLImageElement).currentSrc || (el as HTMLImageElement).src || '')
          : ''
      ),
    '',
    1500
  );
  if (/^https?:\/\//i.test(remoteSrc)) {
    const buffer = await fetchImageBuffer(remoteSrc);
    if (buffer) {
      try {
        return { image: decodePng(buffer), buffer, source: 'fetch' };
      } catch {
        // 继续往下走
      }
    }
  }

  if (preferInPage) {
    const dataUrl = await safe(
      async () =>
        locator.evaluate((el: Element) => {
          const node = el as HTMLCanvasElement & HTMLImageElement;
          if (el.tagName.toLowerCase() === 'canvas') {
            try {
              return (node as HTMLCanvasElement).toDataURL('image/png');
            } catch {
              return '';
            }
          }
          if (el.tagName.toLowerCase() === 'img') {
            const src = (node as HTMLImageElement).currentSrc || (node as HTMLImageElement).src || '';
            return src.startsWith('data:image/png') ? src : '';
          }
          // div + background-image 的情况
          const style = window.getComputedStyle(el).backgroundImage || '';
          const match = /url\(["']?(data:image\/png;base64,[^"')]+)["']?\)/.exec(style);
          return match ? match[1] : '';
        }),
      '',
      2500
    );
    if (dataUrl.startsWith('data:image/png')) {
      try {
        const buffer = Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
        return { image: decodePng(buffer), buffer, source: 'page' };
      } catch {
        // 继续走元素截图
      }
    }
  }
  const buffer = await safe(() => locator.screenshot({ type: 'png', timeout: 4000 }), null, 6000);
  if (!buffer || !buffer.length) return null;
  try {
    return { image: decodePng(buffer), buffer, source: 'screenshot' };
  } catch {
    return null;
  }
}

async function captureElementPixels(locator: Locator, preferInPage: boolean): Promise<RgbaImage | null> {
  const captured = await captureElement(locator, preferInPage);
  return captured ? captured.image : null;
}

function grayOf(image: RgbaImage): GrayImage {
  return rgbaToGray(image);
}

/** 拼图块自身在背景图坐标里的位置：搜索缺口时必须排除这块，否则会自匹配。 */
function pieceZoneInBackground(
  challenge: SliderChallenge,
  imageScale: number,
  padding = 6
): { x0: number; y0: number; x1: number; y1: number } | undefined {
  if (!challenge.pieceBox || !challenge.backgroundBox) return undefined;
  const x0 = (challenge.pieceBox.x - challenge.backgroundBox.x) * imageScale - padding;
  const y0 = (challenge.pieceBox.y - challenge.backgroundBox.y) * imageScale - padding;
  const x1 = x0 + challenge.pieceBox.width * imageScale + padding * 2;
  const y1 = y0 + challenge.pieceBox.height * imageScale + padding * 2;
  return { x0, y0, x1, y1 };
}

/** 计算这一次应该把鼠标移动多少 CSS 像素。 */
function computeDragDistance(
  challenge: SliderChallenge,
  gap: GapMatch | null,
  imageScale: number,
  piece?: { scale: number; offsetX: number }
): { dx: number; note: string } {
  const handleCenter = challenge.handleBox.x + challenge.handleBox.width / 2;

  if (gap && challenge.backgroundBox) {
    // 拼图版式：把「拼图块左边缘」对齐到「缺口左边缘」（比对手柄中心稳，
    // 因为手柄宽 50、拼图宽 65，中心本来就是错开的）
    if (challenge.pieceBox) {
      const gapLeftCss = challenge.backgroundBox.x + gap.x / (imageScale || 1);
      const pieceOffsetCss = piece ? piece.offsetX / (piece.scale || 1) : 0;
      const dx = gapLeftCss - pieceOffsetCss - challenge.pieceBox.x;
      return { dx, note: `缺口左边缘 ${gapLeftCss.toFixed(1)}px - 拼图左边缘 ${challenge.pieceBox.x.toFixed(1)}px` };
    }
    const gapCenterCss = challenge.backgroundBox.x + gap.centerX / (imageScale || 1);
    return { dx: gapCenterCss - handleCenter, note: `缺口中心 ${gapCenterCss.toFixed(1)}px` };
  }

  const trackBox = challenge.trackBox ?? challenge.backgroundBox ?? challenge.containerBox;
  if (trackBox) {
    const margin = Math.max(2, challenge.handleBox.width * 0.2);
    const right = trackBox.x + trackBox.width - margin;
    return { dx: right - handleCenter, note: `拖到轨道右端 ${right.toFixed(1)}px` };
  }

  const fallback = Math.max(60, challenge.handleBox.x + 260 - handleCenter);
  return { dx: fallback, note: '无轨道信息，按固定幅长兜底' };
}

async function readChallengeVisible(page: Page): Promise<boolean> {
  const challenge = await safe(() => detectSliderChallenge(page), null, 8000);
  return Boolean(challenge);
}

async function pageContainsAny(frame: Frame, needles: string[]): Promise<boolean> {
  const text = await safe(() => frame.evaluate(() => (document.body?.innerText || '').slice(0, 6000)), '', 2500);
  return needles.some((needle) => text.includes(needle));
}

/** 点验证码上的「刷新」小图标（换一张图 / 重置手柄位置）。 */
async function clickRefresh(frame: Frame): Promise<boolean> {
  const selectors = [
    '[class*="icon-refresh"]',
    '[class*="btn-refresh"]',
    '[class*="refresh"]',
    '[class*="reload"]',
    '[class*="reset"]',
  ];
  for (const selector of selectors) {
    const locator = frame.locator(selector).first();
    const visible = await safe(() => locator.isVisible({ timeout: 200 }), false, 1500);
    if (!visible) continue;
    const clicked = await safe(
      async () => {
        await locator.click({ timeout: 1500, force: true });
        return true;
      },
      false,
      2500
    );
    if (clicked) {
      await sleep(400);
      return true;
    }
  }
  return false;
}

async function clickRecovery(frame: Frame): Promise<boolean> {
  for (const selector of RETRY_SELECTORS) {
    const locator = frame.locator(selector).first();
    const visible = await safe(() => locator.isVisible({ timeout: 200 }), false, 1500);
    if (!visible) continue;
    await safe(async () => {
      await locator.click({ timeout: 1500 });
      return true;
    }, false, 3000);
    await sleep(500);
    return true;
  }
  return false;
}

/**
 * 主入口：自动过掉当前页面上的滑块（可连续处理多轮）。
 * 调用方可以在「等待下载 / 等待登录」的轮询里反复调用；没有滑块时立刻返回 null。
 */
export async function autoSolveSliderChallenge(
  page: Page,
  options: AutoSliderOptions = {}
): Promise<AutoSliderReport | null> {
  const attemptsPerRound = Math.max(1, options.attempts ?? cfgNumber('SLIDER_MAX_ATTEMPTS', 3));
  const rounds = Math.max(1, options.rounds ?? 3);
  const settleMs = options.settleMs ?? cfgNumber('SLIDER_SETTLE_MS', 1200);
  const log = async (message: string) => {
    await options.onLog?.(message);
  };

  const attempts: AutoSliderAttempt[] = [];
  let handledAnyRound = false;
  let lastKind: ChallengeKind | undefined;

  for (let round = 0; round < rounds; round++) {
    const challenge = await detectSliderChallenge(page);
    if (!challenge) {
      if (!handledAnyRound) return null;
      break;
    }
    handledAnyRound = true;
    lastKind = challenge.kind;
    await log(`检测到${challenge.kind === 'puzzle' ? '拼图' : '滑动'}验证码（${challenge.evidence}），开始全自动识别与拖动...`);

    let roundPassed = false;
    for (let attempt = 1; attempt <= attemptsPerRound; attempt++) {
      const live = await detectSliderChallenge(page);
      if (!live) {
        roundPassed = true;
        break;
      }

      let gap: GapMatch | null = null;
      let imageScale = 1;
      let pieceTemplate: PieceTemplate | null = null;
      let pieceInfo: { scale: number; offsetX: number } | undefined;
      let note = '';

      if (live.background) {
        const bgPixels = await captureElementPixels(live.background, live.backgroundIsCanvas);
        if (bgPixels && bgPixels.width >= 60) {
          imageScale = live.backgroundBox ? bgPixels.width / live.backgroundBox.width : 1;
          let piecePixels: RgbaImage | null = null;
          if (live.piece) piecePixels = await captureElementPixels(live.piece, live.pieceIsCanvas);
          if (piecePixels && piecePixels.width >= 12 && piecePixels.height >= 12) {
            pieceTemplate = pieceMaskFromTemplate(piecePixels, grayOf(piecePixels));
            if (live.pieceBox && live.pieceBox.width > 0) {
              pieceInfo = {
                scale: piecePixels.width / live.pieceBox.width,
                offsetX: pieceTemplate.offsetX,
              };
            }
          }
          if (process.env.SLIDER_DEBUG === '1') {
            console.log(
              `[slider-auto] 图像：bg=${bgPixels.width}x${bgPixels.height} piece=${
                piecePixels ? `${piecePixels.width}x${piecePixels.height}` : 'null'
              } template=${pieceTemplate ? `${pieceTemplate.width}x${pieceTemplate.height}/alpha=${pieceTemplate.fromAlpha}` : 'null'}`
            );
          }
          // 缺口纵向位置 ≈ 拼图在背景里的位置（比模板内部偏移更可靠）
          const expectedGapY =
            live.pieceBox && live.backgroundBox
              ? (live.pieceBox.y - live.backgroundBox.y) * imageScale +
                (pieceTemplate ? pieceTemplate.offsetY + pieceTemplate.height / 2 : 0)
              : pieceTemplate
              ? pieceTemplate.offsetY + pieceTemplate.height / 2
              : undefined;
          // 拼图块自己就画在这张背景图上，必须排除，否则必然自匹配
          const exclude = pieceZoneInBackground(live, imageScale);
          gap = findGapAuto(grayOf(bgPixels), pieceTemplate, { expectedY: expectedGapY, exclude });
          if (gap) {
            note = `缺口 x=${gap.x.toFixed(0)} 方法=${gap.method} 分数=${gap.score.toFixed(2)}`;
            await log(`第 ${attempt}/${attemptsPerRound} 次识别：${note}`);
          } else {
            await log(`第 ${attempt}/${attemptsPerRound} 次识别：未定位到缺口，改用「拖到轨道右端」策略`);
          }
        }
      }

      const { dx, note: distanceNote } = computeDragDistance(live, gap, imageScale, pieceInfo);
      if (!(dx > 4)) {
        // 拼图已经被拖到缺口位置附近却还没通过，说明这个缺口识别不可信：点重试/刷新重置再滑
        await log(`算出的位移过小（${dx.toFixed(1)}px），重置验证码后再试`);
        attempts.push({
          attempt,
          kind: live.kind,
          distance: dx,
          passed: false,
          note: '位移非正，已重置',
        });
        const reset = (await clickRecovery(live.frame)) || (await clickRefresh(live.frame));
        if (!reset) await log('未找到重试/刷新按钮，直接进入下一轮识别');
        await sleep(800);
        continue;
      }

      const dragOptions: DragOptions = {
        speed: options.speed ?? ((process.env.SLIDER_SPEED as MoveSpeed) || 'fast'),
        trackId: options.trackId ?? (process.env.SLIDER_TRACK_ID ? Number(process.env.SLIDER_TRACK_ID) : undefined),
        sampler: new TrajectorySampler({ preferSource: 'manual' }),
        dpr: await safe(() => page.evaluate(() => window.devicePixelRatio), 1, 2000),
      };

      let dragReport;
      try {
        dragReport = await humanDrag(page, live.handleBox, dx, dragOptions);
      } catch (error: any) {
        await log(`拖动失败：${error.message}`);
        attempts.push({ attempt, kind: live.kind, distance: dx, passed: false, note: error.message });
        continue;
      }

      await log(
        `已拖动 ${dx.toFixed(1)}px（${dragReport.waypoints} 航点 / 实际 ${dragReport.replayMs}ms，${distanceNote}），等待验证结果...`
      );
      await sleep(settleMs);

      const stillVisible = await safe(() => readChallengeVisible(page), true, 9000);
      const failed = await pageContainsAny(live.frame, FAIL_TEXT);
      const passed = await pageContainsAny(live.frame, PASS_TEXT);
      const solvedNow = passed || !stillVisible;

      attempts.push({
        attempt,
        kind: live.kind,
        distance: dx,
        method: gap?.method ?? 'end',
        score: gap?.score,
        waypoints: dragReport.waypoints,
        replayMs: dragReport.replayMs,
        passed: Boolean(solvedNow),
        note: stillVisible ? (failed ? '页面提示验证失败' : '验证码仍可见') : '验证码已消失',
      });

      if (solvedNow) {
        await log('滑块验证已通过，继续执行后续自动化步骤。');
        roundPassed = true;
        break;
      }

      if (options.allowRecovery !== false) {
        const clicked = await clickRecovery(live.frame);
        if (clicked) await log('已点击「重试 / 刷新验证码」，准备再滑一次');
        else await log('未找到重试按钮，直接再试一次');
        await sleep(700);
      }
    }

    if (!roundPassed) {
      break;
    }
  }

  const solved = attempts.some((a) => a.passed) || (handledAnyRound && !(await readChallengeVisible(page)));
  return {
    solved,
    kind: lastKind,
    attempts,
    note: solved ? '自动过滑块成功' : '自动过滑块未通过，需要人工介入',
  };
}

/** 轮询用：页面上没有滑块就返回 null，有则尝试自动过。 */
export async function autoSolveSliderIfPresent(
  page: Page,
  options: AutoSliderOptions = {}
): Promise<AutoSliderReport | null> {
  if (!sliderAutoEnabled()) return null;
  return autoSolveSliderChallenge(page, {
    attempts: 2,
    rounds: 1,
    onLog: options.onLog,
    allowRecovery: true,
    ...options,
  });
}

/** 判定当前页面是否仍有滑块（供业务流程判断是否继续等待）。 */
export async function sliderChallengePresent(page: Page): Promise<boolean> {
  return readChallengeVisible(page);
}

/** 轨迹库概况，写进任务日志方便确认「用的是不是真人轨迹」。 */
export function trajectorySummary(): string {
  const summary = TrajectorySampler.summary();
  return `${summary.count} 条真人轨迹（净位移 ${summary.minNet.toFixed(0)}~${summary.maxNet.toFixed(0)}px，中位时长 ${summary.medianMs}ms）`;
}

export interface SliderDebugReport {
  url: string;
  frames: number;
  challenge: {
    kind: ChallengeKind;
    evidence: string;
    handleBox: Box;
    containerBox?: Box;
    backgroundBox?: Box;
    pieceBox?: Box;
    trackBox?: Box;
    backgroundIsCanvas: boolean;
    pieceIsCanvas: boolean;
  } | null;
  captures?: {
    background: { width: number; height: number; source: string; path: string };
    piece?: { width: number; height: number; source: string; path: string };
    annotated?: string;
  };
  pieceTemplate?: { width: number; height: number; offsetX: number; offsetY: number; fromAlpha: boolean; fillRatio: number };
  excludeZone?: { x0: number; y0: number; x1: number; y1: number };
  expectedGapY?: number;
  imageScale?: number;
  methods: Array<{ name: string; x?: number; y?: number; score?: number; margin?: number }>;
  chosen: { method: string; x: number; y: number; score: number } | null;
  drag: { dx: number; note: string };
  /** 逐帧扫描明细（排查定位错误用） */
  frameScans?: Array<{
    index: number;
    url: string;
    anchors: Array<{ text: string; rect: Box }>;
    candidates: Array<{ tag: string; cls: string; id: string; rect: Box; text: string }>;
    images: Array<{ kind: string; rect: Box; src: string }>;
    dialogHtml?: string;
  }>;
}

/**
 * 现场诊断：把当前页面上的滑块「看清楚」，并落盘背景图 / 拼图 / 标注图。
 * 只在排查时用，不拖动、不改变页面状态（除了给元素打 data-sliderkit-* 标记）。
 */
export async function debugSliderChallenge(page: Page, outDir: string): Promise<SliderDebugReport> {
  const fs = await import('fs');
  const path = await import('path');
  fs.mkdirSync(outDir, { recursive: true });

  // 逐帧扫描明细：定位错了的时候，一眼能看出是哪个 frame 的哪些元素被选中
  const frameScans: NonNullable<SliderDebugReport['frameScans']> = [];
  const frames = page.frames();
  for (let i = 0; i < frames.length; i++) {
    const scan = await scanFrame(frames[i], i);
    if (!scan) continue;
    frameScans.push({
      index: i,
      url: frames[i].url(),
      anchors: scan.anchors.map((a) => ({ text: a.text, rect: a.rect })),
      candidates: scan.candidates
        .slice(0, 25)
        .map((c) => ({ tag: c.tag, cls: c.cls, id: c.id, rect: c.rect, text: c.text })),
      images: scan.images.map((img) => ({ kind: img.kind, rect: img.rect, src: img.src.slice(0, 120) })),
      dialogHtml: scan.anchors[0]?.html,
    });
  }

  const challenge = await detectSliderChallenge(page);
  const report: SliderDebugReport = {
    url: page.url(),
    frames: frames.length,
    frameScans,
    challenge: challenge
      ? {
          kind: challenge.kind,
          evidence: challenge.evidence,
          handleBox: challenge.handleBox,
          containerBox: challenge.containerBox,
          backgroundBox: challenge.backgroundBox,
          pieceBox: challenge.pieceBox,
          trackBox: challenge.trackBox,
          backgroundIsCanvas: challenge.backgroundIsCanvas,
          pieceIsCanvas: challenge.pieceIsCanvas,
        }
      : null,
    methods: [],
    chosen: null,
    drag: { dx: 0, note: '未检测到滑块' },
  };
  if (!challenge) return report;

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let bgCaptured: CapturedImage | null = null;
  let pieceCaptured: CapturedImage | null = null;
  if (challenge.background) {
    bgCaptured = await captureElement(challenge.background, challenge.backgroundIsCanvas);
  }
  if (challenge.piece) {
    pieceCaptured = await captureElement(challenge.piece, challenge.pieceIsCanvas);
  }

  const imageScale =
    bgCaptured && challenge.backgroundBox ? bgCaptured.image.width / challenge.backgroundBox.width : 1;
  report.imageScale = imageScale;

  if (bgCaptured) {
    const bgPath = path.join(outDir, `${stamp}-bg.png`);
    fs.writeFileSync(bgPath, bgCaptured.buffer);
    report.captures = {
      background: {
        width: bgCaptured.image.width,
        height: bgCaptured.image.height,
        source: bgCaptured.source,
        path: bgPath,
      },
    };
  }

  let pieceTemplate: PieceTemplate | null = null;
  if (pieceCaptured) {
    const piecePath = path.join(outDir, `${stamp}-piece.png`);
    fs.writeFileSync(piecePath, pieceCaptured.buffer);
    report.captures = {
      ...(report.captures as any),
      piece: {
        width: pieceCaptured.image.width,
        height: pieceCaptured.image.height,
        source: pieceCaptured.source,
        path: piecePath,
      },
    };
    pieceTemplate = pieceMaskFromTemplate(pieceCaptured.image, grayOf(pieceCaptured.image));
    let filled = 0;
    for (let i = 0; i < pieceTemplate.mask.length; i++) if (pieceTemplate.mask[i]) filled++;
    report.pieceTemplate = {
      width: pieceTemplate.width,
      height: pieceTemplate.height,
      offsetX: pieceTemplate.offsetX,
      offsetY: pieceTemplate.offsetY,
      fromAlpha: pieceTemplate.fromAlpha,
      fillRatio: filled / pieceTemplate.mask.length,
    };
  }

  if (!bgCaptured || !report.captures) {
    report.drag = { dx: 0, note: '背景图取不到（元素不可见或截图失败）' };
    return report;
  }

  const exclude = pieceZoneInBackground(challenge, imageScale);
  report.excludeZone = exclude;
  const expectedGapY =
    challenge.pieceBox && challenge.backgroundBox
      ? (challenge.pieceBox.y - challenge.backgroundBox.y) * imageScale +
        (pieceTemplate ? pieceTemplate.offsetY + pieceTemplate.height / 2 : 0)
      : undefined;
  report.expectedGapY = expectedGapY;

  const background = grayOf(bgCaptured.image);
  const results = diagnoseGap(background, pieceTemplate, { expectedY: expectedGapY, exclude });
  report.methods = results.map((item) => ({
    name: item.name,
    x: item.match?.x,
    y: item.match?.y,
    score: item.match?.score,
    margin: item.match?.margin,
  }));

  const chosen = findGapAuto(background, pieceTemplate, { expectedY: expectedGapY, exclude });
  report.chosen = chosen
    ? { method: chosen.method, x: chosen.x, y: chosen.y, score: chosen.score }
    : null;
  const pieceScale =
    pieceCaptured && challenge.pieceBox ? pieceCaptured.image.width / challenge.pieceBox.width : 1;
  report.drag = computeDragDistance(challenge, chosen, imageScale, {
    scale: pieceScale,
    offsetX: pieceTemplate?.offsetX ?? 0,
  });

  // 标注图：红框=选中的缺口，蓝框=排除区（拼图自身位置）
  const annotated = {
    width: bgCaptured.image.width,
    height: bgCaptured.image.height,
    data: new Uint8Array(bgCaptured.image.data),
  };
  if (chosen) {
    drawRect(annotated, { x: chosen.x, y: chosen.y, width: chosen.width, height: chosen.height }, [255, 32, 32], 2);
  }
  if (exclude) {
    drawRect(
      annotated,
      { x: exclude.x0, y: exclude.y0, width: exclude.x1 - exclude.x0, height: exclude.y1 - exclude.y0 },
      [32, 96, 255],
      2
    );
  }
  const annotatedPath = path.join(outDir, `${stamp}-annotated.png`);
  fs.writeFileSync(annotatedPath, encodePng(annotated));
  report.captures.annotated = annotatedPath;

  return report;
}
