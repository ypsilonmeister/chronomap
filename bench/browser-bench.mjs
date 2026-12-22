// 本番ビルドを headless Chromium で開き、500 ノードのページのフレーム時間を計測する。
// 手順と指標の定義は bench/README.md を参照。
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { preview } from 'vite';
import { createFixture } from './fixture.mjs';
import { summarizeFrames, PROCESSING_THRESHOLD_MS, INTERVAL_THRESHOLD_MS } from './stats.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SEED = 14;
const PORT = 4174;
const URL_ = `http://127.0.0.1:${PORT}/`;
const VIEWPORT = { width: 1920, height: 1080 };
const INITIAL_RUNS = 10;
const PLAYBACK_RUNS = 2;
const OPERATION_FRAMES = 60;
const IDLE_TIMEOUT_MS = 60_000;
const SCENARIO_TIMEOUT_MS = 180_000;
const omitHistory = process.argv.includes('--omit-history');

/** ページの読み込み前に入れる計器。アプリのコールバックの戻り値・例外・取消しは変えない */
function installBench() {
  const nativeRaf = window.requestAnimationFrame.bind(window);
  const bench = (window.__bench = { frames: [], current: null, driver: null, idle: 0, lastRender: null });
  let lastRect = null;

  const newFrame = (ts) => ({ ts, raf: 0, input: 0, acted: false, clear: 0, nodes: 0, placeholders: 0, images: 0, end: 0, playing: false });

  const startFrame = (ts) => {
    const prev = bench.current;
    if (prev) {
      prev.interval = ts - prev.ts;
      bench.frames.push(prev);
      if (prev.clear > 0) {
        bench.idle = 0;
        bench.lastRender = prev;
      } else {
        bench.idle++;
      }
    }
    bench.current = newFrame(ts);
    // 操作はアプリのコールバックより先に送り、「操作 → 更新 → 描画」を同じフレームに入れる
    const driver = bench.driver;
    if (driver) {
      if (driver.next < driver.count) {
        const start = performance.now();
        driver.act(driver.next++);
        bench.current.input = performance.now() - start;
        bench.current.acted = true;
      } else {
        bench.driver = null;
      }
    }
  };

  window.requestAnimationFrame = (callback) =>
    nativeRaf(function (ts) {
      if (!bench.current || bench.current.ts !== ts) startFrame(ts);
      const frame = bench.current;
      const start = performance.now();
      try {
        return callback.call(this, ts);
      } finally {
        frame.end = performance.now();
        frame.raf += frame.end - start;
        const button = document.getElementById('play-btn');
        frame.playing = !!button && button.title === '一時停止';
      }
    });

  bench.reset = () => {
    bench.frames = [];
    bench.current = null;
    bench.idle = 0;
    bench.lastRender = null;
  };

  const proto = CanvasRenderingContext2D.prototype;
  const wrap = (name, count) => {
    const original = proto[name];
    proto[name] = function (...args) {
      if (bench.current) count(bench.current, args);
      return original.apply(this, args);
    };
  };
  wrap('clearRect', (frame) => {
    frame.clear++;
    lastRect = null;
  });
  wrap('drawImage', (frame) => frame.images++);
  wrap('roundRect', (frame, [x, y, w, h, radius]) => {
    if (radius === 6) frame.placeholders++;
    if (radius !== 10) return;
    // 色付きノードは同じ矩形を 2 回描くので、直前と同じ矩形は数えない
    const rect = `${x},${y},${w},${h}`;
    if (rect !== lastRect) frame.nodes++;
    lastRect = rect;
  });
}

function check(condition, message) {
  if (!condition) throw new Error(`有効性の検査に失敗: ${message}`);
}

const idleState = () => ({
  playEnabled: !document.getElementById('play-btn')?.disabled,
  badgeHidden: document.getElementById('timeline-mode-badge')?.hidden === true,
  placeholders: window.__bench.lastRender?.placeholders ?? null,
  idleFrames: window.__bench.idle,
});

async function waitIdle(page) {
  try {
    await page.waitForFunction(
      () => {
        const b = window.__bench;
        return (
          !document.getElementById('play-btn').disabled &&
          document.getElementById('timeline-mode-badge').hidden &&
          b.lastRender !== null &&
          b.lastRender.placeholders === 0 &&
          b.idle >= 30
        );
      },
      null,
      { timeout: IDLE_TIMEOUT_MS }
    );
  } catch (error) {
    throw new Error(`静止しません: ${JSON.stringify(await page.evaluate(idleState))}`, { cause: error });
  }
}

/** 画像は画面に入ってから読み込まれてノードの高さが変わるので、2 回フィットする */
async function fitAndIdle(page) {
  for (let i = 0; i < 2; i++) {
    await page.evaluate(() => {
      window.__bench.reset();
      document.getElementById('zoom-fit-btn').click();
    });
    await waitIdle(page);
  }
  const state = await page.evaluate(() => ({
    render: window.__bench.lastRender,
    zoom: parseInt(document.getElementById('zoom-level').textContent, 10),
  }));
  check(state.render.nodes === 500, `フィット後の描画ノード数が ${state.render.nodes}（期待 500）`);
  check(state.render.images === 50, `実画像の描画数が ${state.render.images}（期待 50）`);
  check(state.render.placeholders === 0, `代替表示が ${state.render.placeholders} 件`);
  check(state.zoom >= 21, `フィット後の倍率が ${state.zoom}%（下限に張り付いている）`);
  return state.zoom;
}

async function seed(page, fixture) {
  await page.goto(URL_);
  // アプリがスキーマとデモページを作り終えるのを待つ
  await page.waitForSelector('.page-item-meta');
  await page.evaluate(async (data) => {
    const blobs = [];
    for (const { id, nodeIndex } of data.images) {
      const canvas = document.createElement('canvas');
      canvas.width = 800;
      canvas.height = 600;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = `hsl(${(nodeIndex * 47) % 360} 60% 40%)`;
      ctx.fillRect(0, 0, 800, 600);
      for (let i = 0; i < 40; i++) {
        ctx.fillStyle = `hsl(${(nodeIndex * 47 + i * 29) % 360} 70% 60%)`;
        ctx.fillRect((nodeIndex * 31 + i * 97) % 740, (nodeIndex * 17 + i * 61) % 540, 60, 60);
      }
      ctx.fillStyle = '#fff';
      ctx.font = '120px sans-serif';
      ctx.fillText(String(nodeIndex), 40, 140);
      blobs.push({ id, blob: await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85)) });
    }
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('chronomap-db');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const names = ['pages', 'nodes', 'edges', 'images', 'history'];
    const records = { pages: [data.page], nodes: data.nodes, edges: data.edges, images: blobs, history: data.history };
    await new Promise((resolve, reject) => {
      const tx = db.transaction(names, 'readwrite');
      for (const name of names) {
        const store = tx.objectStore(name);
        store.clear();
        for (const record of records[name]) store.put(record);
      }
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
    db.close();
  }, fixture);
}

const dbCounts = () =>
  new Promise((resolve, reject) => {
    const request = indexedDB.open('chronomap-db');
    request.onerror = () => reject(request.error);
    request.onsuccess = async () => {
      const db = request.result;
      const counts = {};
      for (const name of ['nodes', 'edges', 'images', 'history']) {
        counts[name] = await new Promise((done) => {
          const count = db.transaction(name).objectStore(name).count();
          count.onsuccess = () => done(count.result);
        });
      }
      db.close();
      resolve(counts);
    };
  });

async function checkLoaded(page) {
  await page.reload();
  let idleError = null;
  await waitIdle(page).catch((error) => (idleError = error));
  const counts = await page.evaluate(dbCounts);
  const meta = await page.locator('.page-item-meta').allTextContents();
  const badgeHidden = await page.evaluate(() => document.getElementById('timeline-mode-badge').hidden);
  const failures = [];
  for (const [name, expected] of Object.entries({ nodes: 500, edges: 499, images: 50, history: 700 })) {
    if (counts[name] !== expected) failures.push(`${name} が ${counts[name]} 件（期待 ${expected}）`);
  }
  if (!meta.some((text) => text.includes('500 ノード'))) failures.push('サイドバーが 500 ノードではない');
  if (!badgeHidden) failures.push('履歴リプレイではない（作成時刻フィルター表示）');
  if (idleError) failures.push(idleError.message);
  check(failures.length === 0, failures.join(' / '));
  return counts;
}

async function measureControl(context) {
  const page = await context.newPage();
  const intervals = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const stamps = [];
        const tick = (ts) => {
          stamps.push(ts);
          if (stamps.length <= 60) requestAnimationFrame(tick);
          else resolve(stamps.slice(1).map((t, i) => t - stamps[i]));
        };
        requestAnimationFrame(tick);
      })
  );
  await page.close();
  return intervals.map((interval) => ({ input: 0, raf: 0, interval }));
}

async function measureInitial(page) {
  const runs = [];
  for (let i = 0; i < INITIAL_RUNS; i++) {
    await page.reload();
    await waitIdle(page);
    const frames = await page.evaluate(() => window.__bench.frames.filter((f) => f.clear > 0));
    const first = frames.find((f) => f.nodes >= 1);
    check(first, '初期描画でノードが描かれていない');
    runs.push({ first, firstDrawMs: first.end, frames });
  }
  return runs;
}

async function measurePlayback(page) {
  await fitAndIdle(page);
  await page.evaluate(() => {
    const speed = document.getElementById('speed-select');
    speed.value = '10';
    speed.dispatchEvent(new Event('change'));
    window.__bench.reset();
    document.getElementById('play-btn').click();
  });
  const started = Date.now();
  await page.waitForFunction(() => document.getElementById('play-btn').title === '自動再生', null, {
    timeout: SCENARIO_TIMEOUT_MS,
    polling: 100,
  });
  const durationMs = Date.now() - started;
  await waitIdle(page);
  const result = await page.evaluate(() => {
    const slider = document.getElementById('timeline-slider');
    return { frames: window.__bench.frames, atEnd: slider.value === slider.max };
  });
  check(result.atEnd, '再生後のスライダーが最大値ではない');
  const first = result.frames.findIndex((f) => f.clear > 0);
  const firstPlaying = result.frames.findIndex((f) => f.playing);
  const stop = result.frames.findIndex((f, i) => i > firstPlaying && !f.playing);
  check(first >= 0 && firstPlaying >= 0 && stop > first, '再生区間を特定できない');
  const frames = result.frames.slice(first, stop);
  check(frames.some((f) => f.nodes === 500), '500 ノード区間の標本がない');
  return { frames, durationMs };
}

/** 1 フレームに操作 1 回。操作 1 回・描画 1 回でないフレームがあればエラー */
async function drive(page, scenario) {
  await page.evaluate(
    ({ scenario, count }) => {
      const canvas = document.getElementById('mindmap-canvas');
      const slider = document.getElementById('timeline-slider');
      const rect = canvas.getBoundingClientRect();
      const mouse = (type, x, y) =>
        canvas.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: rect.left + x, clientY: rect.top + y }));
      const min = Number(slider.min);
      const max = Number(slider.max);
      const acts = {
        pan: (i) => {
          const angle = (2 * Math.PI * (i + 1)) / count;
          mouse('mousemove', 20 + 60 * Math.sin(angle), 540 + 40 * Math.sin(2 * angle));
        },
        zoom: (i) =>
          canvas.dispatchEvent(
            new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: i % 17 < 9 ? -100 : 100, clientX: rect.left + 778, clientY: rect.top + 540 })
          ),
        slider: (i) => {
          const half = count / 2;
          const ratio = i < half ? (i + 1) / half : (count - i - 1) / half;
          slider.value = String(min + (max - 1 - min) * ratio);
          slider.dispatchEvent(new Event('input', { bubbles: true }));
        },
      };
      window.__bench.reset();
      window.__bench.driver = { next: 0, count, act: acts[scenario] };
    },
    { scenario, count: OPERATION_FRAMES }
  );
  // 最後の操作の間隔を得るため、操作のないフレームが確定するまで待つ
  await page.waitForFunction(() => window.__bench.driver === null && window.__bench.frames.filter((f) => f.acted).length > 0, null, {
    timeout: SCENARIO_TIMEOUT_MS,
  });
  const frames = await page.evaluate(() => window.__bench.frames.filter((f) => f.acted));
  check(frames.length === OPERATION_FRAMES, `${scenario}: 標本が ${frames.length} 件（期待 ${OPERATION_FRAMES}）`);
  const bad = frames.filter((f) => f.clear !== 1).length;
  check(bad === 0, `${scenario}: 描画が 1 回でないフレームが ${bad} 件`);
  return frames;
}

async function measurePan(page) {
  await fitAndIdle(page);
  const mouse = (type) =>
    page.evaluate((type) => {
      const canvas = document.getElementById('mindmap-canvas');
      const rect = canvas.getBoundingClientRect();
      canvas.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: rect.left + 20, clientY: rect.top + 540 }));
      window.__bench.reset();
    }, type);
  await mouse('mousedown');
  await page.waitForFunction(() => window.__bench.idle >= 2);
  const frames = await drive(page, 'pan');
  await mouse('mouseup');
  check(frames.every((f) => f.nodes === 500), 'パン中に全ノードが描かれていない');
  return frames;
}

async function measureZoom(page) {
  await fitAndIdle(page);
  return drive(page, 'zoom');
}

async function measureSlider(page) {
  await fitAndIdle(page);
  const move = (end) =>
    page.evaluate((end) => {
      const slider = document.getElementById('timeline-slider');
      window.__bench.reset();
      slider.value = end === 'min' ? slider.min : slider.max;
      slider.dispatchEvent(new Event('input', { bubbles: true }));
    }, end);
  await move('min');
  await waitIdle(page);
  const frames = await drive(page, 'slider');
  await move('max');
  await waitIdle(page);
  return frames;
}

const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
const range = (values) => [Math.min(...values), Math.max(...values)];

function printRow(name, s, extra = '') {
  const f = (v) => v.toFixed(1).padStart(7);
  const rate = (v) => `${(v * 100).toFixed(0)}%`.padStart(5);
  const part = (x) => `${f(x.p50)}${f(x.p95)}${f(x.max)}${rate(x.overRate)}`;
  console.log(
    `${name.padEnd(22)}${String(s.processing.n).padStart(5)} |${part(s.processing)} |${f(s.input.p50)}${f(s.input.p95)} |${f(s.raf.p50)}${f(s.raf.p95)} |${part(s.interval)} ${extra}`
  );
}

async function main() {
  const fixture = createFixture({ seed: SEED, nodes: 500, images: 50 });
  if (omitHistory) fixture.history = [];
  const loadBefore = os.loadavg();
  let server;
  let browser;
  try {
    server = await preview({ root: ROOT, preview: { host: '127.0.0.1', port: PORT, strictPort: true } });
    try {
      browser = await chromium.launch({ headless: true });
    } catch (error) {
      console.error('Chromium を起動できません。次を実行してください: npx playwright-core install chromium-headless-shell');
      throw error;
    }
    const context = await browser.newContext({
      viewport: VIEWPORT,
      deviceScaleFactor: 1,
      locale: 'ja-JP',
      timezoneId: 'Asia/Tokyo',
      serviceWorkers: 'block',
    });
    await context.route('**/*', (route) => (new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort()));

    const control = await measureControl(context);
    const controlP50 = summarizeFrames(control).interval.p50;
    check(controlP50 >= 16 && controlP50 <= 17.5, `空白ページの間隔 p50 が ${controlP50.toFixed(1)}ms（60Hz ではない）`);

    await context.addInitScript(installBench);
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));

    await seed(page, fixture);
    const counts = await checkLoaded(page);
    const renderer = await page.evaluate(() => {
      const gl = document.createElement('canvas').getContext('webgl');
      const info = gl?.getExtension('WEBGL_debug_renderer_info');
      return info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : null;
    });

    const initial = await measureInitial(page);
    const playback = [];
    for (let i = 0; i < PLAYBACK_RUNS; i++) playback.push(await measurePlayback(page));
    const pan = await measurePan(page);
    const zoom = await measureZoom(page);
    const slider = await measureSlider(page);
    const fitZoomPercent = await fitAndIdle(page);
    const screenshot = await page.screenshot();
    check(pageErrors.length === 0, `ページエラー: ${pageErrors.join(' / ')}`);

    const playbackFrames = playback.flatMap((run) => run.frames);
    const scenarios = {
      control: control,
      'initial: first draw': initial.map((r) => r.first),
      'initial: all draws': initial.flatMap((r) => r.frames),
      'playback: all': playbackFrames,
      ...Object.fromEntries(playback.map((run, i) => [`playback: run ${i + 1}`, run.frames])),
      'playback: 500 nodes': playbackFrames.filter((f) => f.nodes === 500),
      pan,
      zoom,
      'slider (supplement)': slider,
    };
    const summary = Object.fromEntries(Object.entries(scenarios).map(([name, frames]) => [name, summarizeFrames(frames)]));
    const environment = {
      date: new Date().toISOString(),
      commit: git('rev-parse', 'HEAD'),
      dirty: git('status', '--porcelain', '--', 'src', 'bench', 'index.html', 'vite.config.ts', 'package.json', 'package-lock.json') !== '',
      chromium: browser.version(),
      node: process.version,
      cpu: `${os.cpus()[0].model} x${os.cpus().length}`,
      loadavgBefore: loadBefore,
      loadavgAfter: os.loadavg(),
      renderer,
      seed: SEED,
      viewport: VIEWPORT,
    };
    const details = {
      counts,
      fitZoomPercent,
      initialFirstDrawMs: initial.map((r) => r.firstDrawMs),
      initialFirstDrawNodes: initial.map((r) => r.first.nodes),
      playbackRuns: playback.map((r) => ({ frames: r.frames.length, durationMs: r.durationMs })),
      zoomDrawnNodes: range(zoom.map((f) => f.nodes)),
      sliderDrawnNodes: range(slider.map((f) => f.nodes)),
    };

    console.log('\n環境:', JSON.stringify(environment, null, 2));
    console.log('詳細:', JSON.stringify(details));
    console.log(
      `\n単位 ms。over は超過率（処理時間 > ${PROCESSING_THRESHOLD_MS}ms、間隔 > ${INTERVAL_THRESHOLD_MS}ms。間隔は 16.7ms 刻みに寄るため）`
    );
    console.log('scenario                  n | processing p50 p95 max over | input p50 p95 | rAF p50 p95 | interval p50 p95 max over');
    for (const [name, s] of Object.entries(summary)) printRow(name, s);

    const dir = `${ROOT}bench/results`;
    mkdirSync(dir, { recursive: true });
    const base = `${dir}/${environment.date.replace(/[:.]/g, '-')}`;
    writeFileSync(`${base}.json`, JSON.stringify({ environment, details, summary, frames: scenarios }));
    writeFileSync(`${base}.png`, screenshot);
    console.log(`\n結果: ${base}.json`);
  } finally {
    await browser?.close();
    await server?.close();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
