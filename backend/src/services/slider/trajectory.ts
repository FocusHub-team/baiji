/**
 * 真人滑动轨迹库 + 轨迹生成（sliderkit `trajectory.py` 的 TypeScript 移植）。
 *
 * 轨迹库来自线上导出的 `dy-database.db`（492 条 `source in ('human_ui','human_manual')`
 * 且 `quality='ok'` 的真实滑动增量序列，见 `tracks.json`）。挑选规则与原版一致：
 * 净位移匹配 → 时长带优选（≤1250ms）→ 人味特征 softmax 加权随机。
 */
import tracksJson from './tracks.json';

export interface Waypoint {
  /** 累计水平位移（像素） */
  x: number;
  /** 累计垂直抖动（像素） */
  y: number;
  /** 累计耗时（毫秒） */
  t: number;
}

interface TrackRecord {
  id: number;
  net: number;
  ms: number;
  src: string;
  pts: number[][];
}

const FAST_TRACK_MAX_MS = 1250;
const DEFAULT_WEIGHTS = [-0.21, 0.21, -0.23, 0.35, 0.26];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shapeFeatures(points: number[][]): number[] | null {
  const totalT = points.reduce((sum, p) => sum + p[2], 0);
  const net = points.reduce((sum, p) => sum + p[0], 0);
  if (totalT <= 0 || net <= 0) return null;
  let y = 0;
  let ySum = 0;
  let micro = 0;
  let zeros = 0;
  for (const p of points) {
    y += p[1];
    ySum += y;
    const abs = Math.abs(p[0]);
    if (abs > 0 && abs <= 1.5) micro++;
    if (abs < 1e-9) zeros++;
  }
  const count = points.length;
  const meanY = ySum / count;
  let varY = 0;
  y = 0;
  for (const p of points) {
    y += p[1];
    varY += (y - meanY) ** 2;
  }
  varY /= count;
  return [totalT, (net / totalT) * 1000, micro / count, Math.sqrt(varY), zeros / count];
}

function poolStats(tracks: TrackRecord[]): Array<{ mean: number; std: number }> | null {
  const features: number[][] = [];
  for (const track of tracks) {
    const feature = shapeFeatures(track.pts);
    if (feature) features.push(feature);
  }
  if (features.length < 2) return null;
  const stats: Array<{ mean: number; std: number }> = [];
  for (let column = 0; column < features[0].length; column++) {
    const values = features.map((f) => f[column]);
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length;
    stats.push({ mean, std: Math.sqrt(variance) || 1 });
  }
  return stats;
}

/** 源轨迹远长于目标时截取前缀，而不是整体压扁（会丢掉真人节奏）。 */
export function clipPrefix(points: number[][], travel: number): number[][] {
  const out: number[][] = [[0, 0, 0]];
  let x = 0;
  for (let i = 1; i < points.length; i++) {
    const [dx, dy, dt] = points[i];
    if (x >= travel) break;
    if (x + dx >= travel) {
      const remain = travel - x;
      if (remain > 0 && dx > 0) {
        const fraction = remain / dx;
        out.push([remain, dy * fraction, dt * fraction]);
      }
      break;
    }
    out.push([dx, dy, dt]);
    x += dx;
  }
  const total = out.reduce((sum, p) => sum + p[0], 0);
  if (total < travel - 1e-9) throw new Error('源轨迹无法覆盖目标位移');
  return out;
}

/** 增量流 `[dx, dy, dt]` → 累计航点；整体缩放到 targetDistance，末点精确落位。 */
export function buildWaypoints(
  points: number[][],
  maxPoints = 14,
  probeDx = 8,
  targetDistance?: number
): Waypoint[] {
  if (points.length < 2) throw new Error('轨迹至少需要起点 + 一个增量');
  const totalX = points.slice(1).reduce((sum, p) => sum + p[0], 0);
  const target = targetDistance ?? totalX;
  const probe = probeDx;
  if (Math.abs(totalX) < 1e-9) throw new Error('轨迹净位移为 0');
  if (target <= probe || probe < 0) throw new Error('目标距离必须大于非负探步距离');

  const scale = (target - probe) / totalX;
  const cumulative: Waypoint[] = [];
  let x = 0;
  let y = 0;
  let elapsed = 0;
  for (let i = 1; i < points.length; i++) {
    const [dx, dy, dt] = points[i];
    x += dx;
    y += dy;
    elapsed += dt;
    cumulative.push({ x: probe + x * scale, y, t: elapsed });
  }

  const count = cumulative.length;
  const n = Math.min(maxPoints, count);
  const result: Waypoint[] = [];
  for (let i = 0; i < n; i++) {
    const index = Math.ceil(((i + 1) * count) / n) - 1;
    result.push({ ...cumulative[index] });
  }
  result[result.length - 1] = { x: target, y: result[result.length - 1].y, t: result[result.length - 1].t };
  return result;
}

/** 没有轨迹库时的兜底：缓入缓出 + 微抖 + 轻微过冲，14 个航点。 */
export function synthesizeWaypoints(distance: number, maxPoints = 14): Waypoint[] {
  const duration = Math.min(900, Math.max(320, 240 + distance * 1.1));
  const n = Math.max(6, Math.min(maxPoints, Math.round(4 + distance / 30)));
  const points: Waypoint[] = [];
  for (let i = 1; i <= n; i++) {
    const p = i / n;
    const eased = p < 0.5 ? 4 * p * p * p : 1 - (-2 * p + 2) ** 3 / 2;
    const jitterY = Math.sin(p * Math.PI * 2.3) * 1.4 + (i % 3 === 0 ? 0.8 : -0.6);
    points.push({
      x: distance * Math.min(1, eased),
      y: jitterY,
      t: duration * p,
    });
  }
  points[points.length - 1] = { x: distance, y: points[points.length - 1].y, t: duration };
  return points;
}

const TRACKS: TrackRecord[] = (tracksJson as { tracks: TrackRecord[] }).tracks.filter(
  (t) => Array.isArray(t.pts) && t.pts.length >= 8 && t.net > 0
);

export class TrajectorySampler {
  private readonly random: () => number;
  private readonly used = new Set<number>();
  private readonly preferTracks: TrackRecord[] | null;

  constructor(options: { seed?: number; preferSource?: 'manual' | 'ui' } = {}) {
    this.random = mulberry32(options.seed ?? Math.floor(Math.random() * 2 ** 31));
    const preferred = options.preferSource
      ? TRACKS.filter((t) => t.src === options.preferSource)
      : [];
    this.preferTracks = preferred.length ? preferred : null;
  }

  static summary(): { count: number; minNet: number; maxNet: number; medianMs: number } {
    const nets = TRACKS.map((t) => t.net);
    const durations = TRACKS.map((t) => t.ms).sort((a, b) => a - b);
    return {
      count: TRACKS.length,
      minNet: Math.min(...nets),
      maxNet: Math.max(...nets),
      medianMs: durations[Math.floor(durations.length / 2)] ?? 0,
    };
  }

  reset(): void {
    this.used.clear();
  }

  /** 指定 id 精确回放（调试 / 复现线上的那条手滑轨迹）。 */
  replayTrack(trackId: number, distance: number, yGain = 1): Waypoint[] {
    const track = TRACKS.find((t) => t.id === trackId);
    if (!track) throw new Error(`轨迹库里没有 id=${trackId} 的轨迹`);
    const k = distance / track.net;
    const scaled = track.pts.map(([dx, dy, dt]) => [Math.round(dx * k * 100) / 100, dy * yGain, dt]);
    scaled[0] = [0, 0, 0];
    return buildWaypoints(scaled, 10000, 0, distance);
  }

  generate(
    distance: number,
    options: { maxPoints?: number; probeDx?: number; yGain?: number; maxScale?: number; trackId?: number } = {}
  ): Waypoint[] {
    if (distance <= 0) throw new Error('滑动距离必须为正');
    if (options.trackId !== undefined) {
      try {
        return this.replayTrack(options.trackId, distance, options.yGain ?? 1);
      } catch {
        // 指定的轨迹不可用时回退到加权采样
      }
    }
    if (!TRACKS.length) return synthesizeWaypoints(distance, options.maxPoints ?? 14);

    const maxScale = options.maxScale ?? 1.6;
    const wanted = Math.round(distance);
    const pool = (this.preferTracks ?? TRACKS).filter((t) => wanted / t.net <= maxScale);
    if (!pool.length) return synthesizeWaypoints(distance, options.maxPoints ?? 14);

    const available = pool.filter((t) => !this.used.has(t.id));
    const working = available.length ? available : (this.used.clear(), pool);

    const fast = working.filter((t) => {
      const feature = shapeFeatures(t.pts);
      return !feature || feature[0] <= FAST_TRACK_MAX_MS;
    });
    const timed = fast.length ? fast : working;

    let near = timed.filter((t) => Math.abs(t.net - wanted) <= 3);
    if (!near.length) {
      const closest = Math.min(...timed.map((t) => Math.abs(t.net - wanted)));
      near = timed.filter((t) => Math.abs(t.net - wanted) === closest);
    }

    const stats = poolStats(timed);
    let chosen: TrackRecord;
    if (stats) {
      const scored = near.map((track) => {
        const feature = shapeFeatures(track.pts);
        const z = feature
          ? feature.reduce(
              (sum, value, index) =>
                sum + DEFAULT_WEIGHTS[index] * ((value - stats[index].mean) / stats[index].std),
              0
            )
          : 0;
        return { z, track };
      });
      const maxZ = Math.max(...scored.map((s) => s.z));
      const weights = scored.map((s) => Math.exp(s.z - maxZ));
      const totalWeight = weights.reduce((a, b) => a + b, 0);
      let pick = this.random() * totalWeight;
      chosen = scored[scored.length - 1].track;
      for (let i = 0; i < scored.length; i++) {
        pick -= weights[i];
        if (pick <= 0) {
          chosen = scored[i].track;
          break;
        }
      }
    } else {
      chosen = near[Math.floor(this.random() * near.length)];
    }

    const k = wanted / chosen.net;
    const scaled =
      k < 1 / maxScale
        ? clipPrefix(chosen.pts, wanted)
        : chosen.pts.map(([dx, dy, dt]) => [Math.round(dx * k * 100) / 100, dy, dt]);
    scaled[0] = [0, 0, 0];

    const yGain = options.yGain ?? 1;
    const withGain =
      yGain === 1 ? scaled : scaled.map(([dx, dy, dt]) => [dx, Math.round(dy * yGain * 100) / 100, dt]);

    const waypoints = buildWaypoints(withGain, options.maxPoints ?? 10000, options.probeDx ?? 0, distance);
    this.used.add(chosen.id);
    return waypoints;
  }
}
