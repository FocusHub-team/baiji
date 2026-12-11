/**
 * 滑块自动化端到端自测（本地仿真验证码页，不碰任何线上站点）。
 *
 * 用法：
 *   cd backend
 *   pnpm.cmd exec tsx scripts/slider-selftest.ts            # 默认跑拼图 + 滑条两组用例
 *   pnpm.cmd exec tsx scripts/slider-selftest.ts --headed    # 想肉眼看一眼就加参数
 *
 * 它会起一个本地 HTTP 服务，用真实 Chromium 打开仿真验证码页，
 * 然后调用 rpaFetcherService 使用的同一个求解器，验证「识别 → 拖动 → 通过」全链路。
 */
import http from 'http';
import { chromium, Page } from 'playwright';
import { autoSolveSliderChallenge } from '../src/services/slider/sliderAuto';

const GAP_X = 186;
const PIECE = 34;
const START = 8;
const TOLERANCE = 3;

function puzzleFixtureHtml(): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>拼图滑块自测</title>
<style>
  body { margin:0; background:#f5f6f8; font-family: sans-serif; }
  #stage { width: 360px; margin: 40px auto; }
  .slide-verify { position: relative; width: 300px; height: 190px; background:#fff; box-shadow:0 2px 8px rgba(0,0,0,.12); border-radius:6px; }
  .slide-verify-bg { position:absolute; left:0; top:0; width:300px; height:150px; }
  .puzzle-piece { position:absolute; left:${START}px; top:40px; width:${PIECE}px; height:${PIECE}px; z-index:3; }
  .slide-verify-track { position:absolute; left:0; top:158px; width:300px; height:32px; background:#eef1f5; border-radius:16px; }
  .slide-handle { position:absolute; left:${START}px; top:0; width:${PIECE}px; height:32px; background:#4b8bf5; border-radius:6px; cursor:grab; }
  .slide-verify-tip { position:absolute; left:52px; top:166px; font-size:12px; color:#8a94a6; }
</style></head>
<body>
<div id="stage">
  <div class="slide-verify" id="widget">
    <canvas class="slide-verify-bg" id="bg" width="300" height="150"></canvas>
    <canvas class="puzzle-piece" id="piece" width="${PIECE}" height="${PIECE}"></canvas>
    <div class="slide-verify-track"></div>
    <div class="slide-handle" id="handle"></div>
    <div class="slide-verify-tip" id="tip">拖动下方滑块完成拼图</div>
  </div>
  <p id="status">等待验证</p>
</div>
<script>
(function () {
  const GAP_X = ${GAP_X}, PIECE = ${PIECE}, START = ${START}, TOL = ${TOLERANCE};
  const bg = document.getElementById('bg').getContext('2d');
  const piece = document.getElementById('piece').getContext('2d');
  const handle = document.getElementById('handle');
  const tip = document.getElementById('tip');
  const widget = document.getElementById('widget');
  const status = document.getElementById('status');

  let seed = 987654321;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (let i = 0; i < 900; i++) {
    bg.fillStyle = 'rgb(' + Math.floor(110 + rnd() * 110) + ',' + Math.floor(120 + rnd() * 100) + ',' + Math.floor(130 + rnd() * 90) + ')';
    bg.fillRect(Math.floor(rnd() * 300), Math.floor(rnd() * 150), 12 + rnd() * 26, 10 + rnd() * 22);
  }

  // 拼图形状：方块 + 顶部圆形凸起（真实拼图不会是纯矩形，mask 必须有方差）
  const inShape = (x, y) => {
    const square = x >= 0 && x < PIECE && y >= 0 && y < PIECE;
    const tab = (x - PIECE / 2) * (x - PIECE / 2) + (y - 2) * (y - 2) <= 64;
    const notch = (x - PIECE / 2) * (x - PIECE / 2) + (y - PIECE + 1) * (y - PIECE + 1) <= 36;
    return (square || tab) && !notch && x >= 0 && y >= 0 && x < PIECE && y < PIECE;
  };

  // 拼图块的内容 = 一小块"照片"纹理（真实验证码里缺口就是它的压暗版）
  const texture = (x, y) => {
    const r = Math.floor(120 + 90 * Math.abs(Math.sin((x + 3) * 0.31 + y * 0.11)));
    const g = Math.floor(90 + 80 * Math.abs(Math.cos(x * 0.17 - y * 0.23)));
    const b = Math.floor(70 + 70 * Math.abs(Math.sin((x - y) * 0.19)));
    return [r, g, b];
  };

  for (let y = 0; y < PIECE; y++) {
    for (let x = 0; x < PIECE; x++) {
      if (!inShape(x, y)) continue;
      // 缺口：同内容压暗（模拟真实版式的半透明暗块）
      const [r, g, b] = texture(x, y);
      bg.fillStyle = 'rgb(' + r + ',' + g + ',' + b + ')';
      bg.fillRect(GAP_X + x, 40 + y, 1, 1);
      bg.fillStyle = 'rgba(12,14,20,0.55)';
      bg.fillRect(GAP_X + x, 40 + y, 1, 1);
    }
  }
  // 干扰块：形状不同（纯方块），用来验证判据不会瞎认
  bg.fillStyle = 'rgba(12,14,20,0.55)';
  bg.fillRect(72, 108, 26, 26);

  // 拼图块本身：带 alpha 的纹理
  for (let y = 0; y < PIECE; y++) {
    for (let x = 0; x < PIECE; x++) {
      if (!inShape(x, y)) continue;
      const [r, g, b] = texture(x, y);
      piece.fillStyle = 'rgba(' + r + ',' + g + ',' + b + ',0.96)';
      piece.fillRect(x, y, 1, 1);
    }
  }

  let dragging = false, originX = 0, currentDx = 0;
  const onDown = (e) => { dragging = true; originX = e.clientX; currentDx = 0; handle.style.cursor = 'grabbing'; e.preventDefault(); };
  const onMove = (e) => {
    if (!dragging) return;
    currentDx = Math.max(0, Math.min(300 - START - PIECE, e.clientX - originX));
    handle.style.left = (START + currentDx) + 'px';
    document.getElementById('piece').style.left = (START + currentDx) + 'px';
  };
  const onUp = () => {
    if (!dragging) return;
    dragging = false;
    handle.style.cursor = 'grab';
    const landed = START + currentDx + PIECE / 2;
    const target = GAP_X + PIECE / 2;
    if (Math.abs(landed - target) <= TOL) {
      tip.textContent = '验证通过';
      status.textContent = '验证通过';
      setTimeout(() => { widget.style.display = 'none'; window.__sliderPassed = true; }, 260);
    } else {
      tip.textContent = '验证失败，请重试';
      status.textContent = '验证失败';
    }
  };
  handle.addEventListener('mousedown', onDown);
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onUp);
})();
</script>
</body></html>`;
}

function barFixtureHtml(): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>滑条验证自测</title>
<style>
  body { margin:0; background:#f5f6f8; font-family: sans-serif; }
  #stage { width: 360px; margin: 40px auto; }
  .nc_scale { position:relative; width:300px; height:40px; background:#eef1f5; border-radius:4px; border:1px solid #dcdfe6; }
  .nc_1_n1z { position:absolute; left:0; top:0; width:44px; height:40px; background:#409eff; border-radius:4px; cursor:grab; }
  .nc-lang-cnt { position:absolute; left:56px; top:12px; font-size:13px; color:#909399; }
</style></head>
<body>
<div id="stage">
  <div class="nc_scale" id="scale">
    <div class="nc_1_n1z" id="nc_1_n1z"></div>
    <div class="nc-lang-cnt" id="nc_1__bg">向右拖动滑块填充拼图</div>
  </div>
  <p id="status">等待验证</p>
</div>
<script>
(function () {
  const handle = document.getElementById('nc_1_n1z');
  const scale = document.getElementById('scale');
  const status = document.getElementById('status');
  let dragging = false, originX = 0, dx = 0;
  const width = 300, handleW = 44;
  handle.addEventListener('mousedown', (e) => { dragging = true; originX = e.clientX; e.preventDefault(); });
  document.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    dx = Math.max(0, Math.min(width - handleW, e.clientX - originX));
    handle.style.left = dx + 'px';
  });
  document.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    if (dx >= width - handleW - 6) {
      status.textContent = '验证通过';
      setTimeout(() => { scale.style.display = 'none'; window.__sliderPassed = true; }, 220);
    } else {
      status.textContent = '验证失败';
    }
  });
})();
</script>
</body></html>`;
}

async function runCase(
  name: string,
  html: string,
  headless: boolean,
  viewport = { width: 900, height: 620 }
): Promise<boolean> {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const base = `http://127.0.0.1:${port}/`;

  const browser = await chromium.launch({ headless });
  const context = await browser.newContext({ viewport });
  const page: Page = await context.newPage();
  let ok = false;
  try {
    await page.goto(base, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(400);
    const report = await autoSolveSliderChallenge(page, {
      attempts: 3,
      rounds: 2,
      onLog: (message) => console.log(`   [${name}] ${message}`),
    });
    const passedInPage = await page.evaluate(() => Boolean((window as any).__sliderPassed));
    const status = await page.evaluate(() => (document.getElementById('status')?.textContent || '').trim());
    ok = Boolean(report?.solved) && passedInPage;
    console.log(
      `${ok ? '✔' : '✖'} ${name}：求解器=${report?.solved ? '通过' : '未通过'}｜页面=${status || '未知'}｜尝试次数=${
        report?.attempts.length ?? 0
      }`
    );
    for (const attempt of report?.attempts ?? []) {
      console.log(
        `     第 ${attempt.attempt} 次：位移 ${attempt.distance?.toFixed(1)}px 方法=${attempt.method ?? '-'} 结果=${
          attempt.passed ? '通过' : attempt.note
        }`
      );
    }
  } finally {
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
    server.close();
  }
  return ok;
}

async function main(): Promise<void> {
  const headless = !process.argv.includes('--headed');
  console.log(`滑块自动化端到端自测（headless=${headless}）`);
  const results = [
    await runCase('拼图滑块', puzzleFixtureHtml(), headless),
    await runCase('滑条验证', barFixtureHtml(), headless),
  ];
  const passed = results.filter(Boolean).length;
  console.log(`\n结果：${passed}/${results.length} 组通过`);
  if (passed !== results.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error('自测异常：', error);
  process.exitCode = 1;
});
