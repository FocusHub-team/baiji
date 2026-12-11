/**
 * 逐点拖动（sliderkit `drag.py` 的 TypeScript 移植，改用 CDP 流水线发送）。
 *
 * 关键坑：每次 `Input.dispatchMouseEvent` 都有 50~100ms 往返，43 个航点逐个 await
 * 会被拉成 2 秒以上，节奏假到必然触发风控。所以这里**不等单次回包**：主协程只按
 * 目标时间点 sleep，事件本身按序推给 CDP，最多允许 N 个在途，收尾时统一排空。
 */
import { CDPSession, Page } from 'playwright';
import { TrajectorySampler, Waypoint } from './trajectory';

export type MoveSpeed = 'fast' | 'middle' | 'slow' | number;

const TIME_SCALES: Record<string, number> = { fast: 1.0, middle: 2.0, slow: 4.0 };
const MIN_TIME_SCALE = 0.15;

export interface DragReport {
  dx: number;
  waypoints: number;
  sourceMs: number;
  replayMs: number;
  grab: { x: number; y: number };
  maxInflight: number;
  method: 'trajectory';
}

export interface DragOptions {
  sampler?: TrajectorySampler;
  speed?: MoveSpeed;
  yGain?: number;
  trackId?: number;
  /** 按下后停顿范围（毫秒） */
  pressHoldMs?: [number, number];
  /** 松手前停顿范围（毫秒） */
  settleMs?: [number, number];
  /** 允许的在途事件上限 */
  maxInflight?: number;
  /** 用于修 Y 抖动（dpr 越大抖动越小） */
  dpr?: number;
}

function resolveTimeScale(speed: MoveSpeed | undefined): number {
  if (typeof speed === 'number') return Math.max(MIN_TIME_SCALE, speed);
  const key = String(speed ?? 'fast').trim().toLowerCase();
  if (key in TIME_SCALES) return TIME_SCALES[key];
  const numeric = Number(key);
  return Number.isFinite(numeric) ? Math.max(MIN_TIME_SCALE, numeric) : 1;
}

/** dpr 越大，物理抖动折算到 CSS 像素越少（sliderkit `dpi.y_gain_for_dpr`）。 */
export function yGainForDpr(dpr: number): number {
  if (!Number.isFinite(dpr) || dpr <= 0) return 1;
  if (dpr >= 3) return 0.45;
  if (dpr >= 2.5) return 0.55;
  if (dpr >= 2) return 0.7;
  if (dpr >= 1.5) return 0.85;
  return 1;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)));

async function waitUntil(deadline: number): Promise<void> {
  let remaining = deadline - performance.now();
  while (remaining > 0) {
    await sleep(remaining > 8 ? remaining - 4 : remaining);
    remaining = deadline - performance.now();
  }
}

function randRange(range: [number, number], random: () => number): number {
  return range[0] + random() * (range[1] - range[0]);
}

/**
 * 在 `grabBox`（CSS 像素）上按下，按真人轨迹水平拖动 `targetDx` 像素。
 */
export async function humanDrag(
  page: Page,
  grabBox: { x: number; y: number; width: number; height: number },
  targetDx: number,
  options: DragOptions = {}
): Promise<DragReport> {
  if (!(targetDx > 0)) throw new Error('拖动距离必须为正');
  if (!(grabBox.width > 0) || !(grabBox.height > 0)) throw new Error('滑块按钮尺寸非法');

  const sampler = options.sampler ?? new TrajectorySampler();
  const random = Math.random;
  const scale = resolveTimeScale(options.speed);

  const startX = Math.round(grabBox.x + grabBox.width / 2 + (random() - 0.5) * 0.2 * grabBox.width);
  const startY = Math.round(grabBox.y + grabBox.height / 2 + (random() - 0.5) * 0.16 * grabBox.height);

  const rawPoints: Waypoint[] = sampler.generate(targetDx, {
    maxPoints: 10000,
    probeDx: 0,
    yGain: options.yGain ?? yGainForDpr(options.dpr ?? 1),
    trackId: options.trackId,
    maxScale: 3,
  });
  // 按目标时长重采样：CDP 事件密度不必等同原始采样密度，节奏保持一致即可
  const points = resample(rawPoints);
  const sourceMs = rawPoints.length ? rawPoints[rawPoints.length - 1].t : 0;

  const cdp: CDPSession = await page.context().newCDPSession(page);
  const maxInflight = options.maxInflight ?? 8;
  let inflight: Array<Promise<unknown>> = [];
  let peakInflight = 0;

  const dispatch = (
    type: 'mouseMoved' | 'mousePressed' | 'mouseReleased',
    x: number,
    y: number,
    buttons: number
  ) => {
    const promise = cdp
      .send('Input.dispatchMouseEvent', {
        type,
        x: Math.round(x),
        y: Math.round(y),
        button: 'left',
        buttons,
        clickCount: type === 'mouseMoved' ? 0 : 1,
        pointerType: 'mouse',
      })
      .catch(() => undefined);
    inflight.push(promise);
    if (inflight.length > peakInflight) peakInflight = inflight.length;
    if (inflight.length >= maxInflight) {
      const drained = inflight;
      inflight = [];
      return Promise.all(drained).then(() => undefined);
    }
    return undefined;
  };

  const started = performance.now();
  try {
    await dispatch('mouseMoved', startX, startY, 0);
    await sleep(120 + random() * 80);
    await dispatch('mousePressed', startX, startY, 1);
    await sleep(randRange(options.pressHoldMs ?? [60, 130], random));

    for (const point of points) {
      await waitUntil(started + point.t * scale + 200);
      void dispatch('mouseMoved', startX + point.x, startY + point.y, 1);
    }

    const settle = randRange(options.settleMs ?? [70, 180], random);
    await sleep(settle);
    await Promise.all(inflight);
    inflight = [];
    const finalY = startY + (points.length ? points[points.length - 1].y : 0);
    await cdp
      .send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: Math.round(startX + targetDx),
        y: Math.round(finalY),
        button: 'left',
        buttons: 0,
        clickCount: 1,
        pointerType: 'mouse',
      })
      .catch(() => undefined);
  } finally {
    await Promise.all(inflight).catch(() => undefined);
    await cdp.detach().catch(() => undefined);
  }

  return {
    dx: targetDx,
    waypoints: points.length,
    sourceMs,
    replayMs: Math.round(performance.now() - started),
    grab: { x: startX, y: startY },
    maxInflight: peakInflight,
    method: 'trajectory',
  };
}

/** 按目标时间轴重采样：航点太多时等间隔抽稀，保证总时长贴住真人。 */
function resample(points: Waypoint[]): Waypoint[] {
  if (points.length <= 28) return points;
  const target = 28;
  const out: Waypoint[] = [];
  for (let i = 1; i <= target; i++) {
    const index = Math.min(points.length - 1, Math.ceil((i * points.length) / target) - 1);
    out.push(points[index]);
  }
  out[out.length - 1] = points[points.length - 1];
  return out;
}
