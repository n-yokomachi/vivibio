// 焚き火の描画。炎の計算は campfire-sim.ts で行い、ここでは明るさを文字に置き換えて canvas に描く。
import { createFire, behindLogs } from './campfire-sim';
import { ART_PX, clamp01, createCanvas, createGlyphLayer, createLoop, isCoarse, isLight, seededRandom, smooth, type GateArt } from './gate-art';

const CELL_W = 6;
const CELL_H = 10;
const COLS = Math.ceil(ART_PX / CELL_W);
const ROWS = ART_PX / CELL_H;
const CELLS = COLS * ROWS;
const GLYPHS = " .`'~-+*xos%#@";

// 描き始める前に進めておく秒数。火が付いた後から見せる。静止画は炎が高く上がった時刻にする
const WARM_UP = 1.4;
const STILL_AT = 6;
const STEP = 1 / 30;

type RGB = readonly [number, number, number];
/** 明るさ（0〜1）ごとの色。間は補間する */
type Ramp = readonly (readonly [number, RGB])[];

const FLAME_DARK: Ramp = [[0, [70, 34, 10]], [0.2, [150, 84, 26]], [0.42, [214, 146, 48]], [0.62, [240, 200, 72]], [0.8, [255, 238, 112]], [0.93, [255, 252, 226]], [1, [255, 255, 250]]];
const EMBER_DARK: Ramp = [[0, [70, 20, 6]], [0.2, [150, 58, 16]], [0.42, [204, 100, 28]], [0.65, [232, 146, 46]], [1, [255, 200, 90]]];
// 明るい背景では、炎の明るい所ほど濃い色にする
const FLAME_LIGHT: Ramp = [[0, [226, 176, 84]], [0.3, [214, 146, 22]], [0.6, [190, 104, 0]], [0.85, [160, 58, 0]], [1, [122, 30, 0]]];
const EMBER_LIGHT: Ramp = [[0, [206, 140, 100]], [0.4, [178, 82, 30]], [1, [140, 44, 0]]];

/** 色の表を256段にして引けるようにする */
function table(ramp: Ramp) {
  const out = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    const v = i / 255;
    const k = Math.max(1, ramp.findIndex(([at]) => at >= v));
    const [a, from] = ramp[k - 1];
    const [b, to] = ramp[k];
    for (let c = 0; c < 3; c++) out[i * 3 + c] = from[c] + (to[c] - from[c]) * ((v - a) / (b - a));
  }
  return out;
}

const COLORS = {
  dark: { flame: table(FLAME_DARK), ember: table(EMBER_DARK) },
  light: { flame: table(FLAME_LIGHT), ember: table(EMBER_LIGHT) },
};

// 半径2マスのぼかしの重み（標準偏差1.7マス）
const BLUR = [-2, -1, 0, 1, 2].map((d) => Math.exp(-(d * d) / 5.78)).map((w, _, all) => w / all.reduce((a, b) => a + b));

/** 端へ向かって消す割合。上は炎の先、左右は薪の先、下は薪の下でページの背景に溶け込ませる */
const edge = (x: number, y: number) =>
  smooth(y / 90) * smooth((x - 4) / 130) * smooth((ART_PX - 4 - x) / 130) * smooth((ART_PX - 6 - y) / 50);

/** 照らされた薪。場所ごとの明るさ（0〜1）と、ゆっくり明滅する位相 */
function buildEmbers() {
  const rng = seededRandom(41);
  const grain = Array.from({ length: ROWS }, () => [rng(), rng(), rng()]);
  const blob = (x: number, y: number, cx: number, cy: number, rx: number, ry: number, tilt = 0) => {
    const dy = y - cy - (x - cx) * tilt;
    return 1 - smooth(Math.hypot((x - cx) / rx, dy / ry) * 1.25 - 0.25);
  };
  // 照り返しの輪郭と明るさを崩す、横に長いまだら
  const spots = Array.from({ length: 18 * 32 }, rng);
  const mottle = (x: number, y: number) => {
    const gx = x / 58;
    const gy = y / 30;
    const c = Math.floor(gx);
    const r = Math.floor(gy);
    const a = smooth(gx - c);
    const b = smooth(gy - r);
    const row = (k: number) => spots[k * 18 + c] * (1 - a) + spots[k * 18 + c + 1] * a;
    return row(r) * (1 - b) + row(r + 1) * b;
  };
  const level = new Float32Array(CELLS);
  const phase = new Float32Array(CELLS);
  for (let r = 0; r < ROWS; r++) {
    // 木目に沿って横に筋が入る
    const [a, b, c] = grain[r];
    for (let q = 0; q < COLS; q++) {
      const x = (q + 0.5) * CELL_W;
      const y = (r + 0.5) * CELL_H;
      const streak = 0.72 + 0.28 * Math.sin(x * (0.018 + 0.02 * a) + b * 40) * Math.sin(x * 0.05 + c * 40);
      // 左の太い薪は炎に近い右側ほど明るく、左へ細く消える
      const wedge = smooth((x - 20) / 210) * (1 - smooth((x - 215) / 40)) * (1 - smooth(Math.abs(y - 626) / (12 + 0.17 * x) - 0.35));
      const left = 0.72 * wedge;
      const under = 0.85 * blob(x, y, 272, 700, 84, 40, -0.12);
      const gap = 0.85 * blob(x, y, 478, 680, 84, 46, -0.5);
      const right = 0.7 * blob(x, y, 662, 614, 52, 38, -0.04);
      const far = 0.36 * blob(x, y, 740, 640, 90, 16, -0.12);
      const line = 0.34 * blob(x, y, 160, 742, 180, 13, -0.06);
      const i = r * COLS + q;
      const lit = Math.max(left, under, gap, right, far, line);
      level[i] = clamp01(lit * (0.68 + 0.75 * mottle(x, y)) - 0.12 * mottle(x + 150, y + 90)) * streak * edge(x, y);
      phase[i] = x * 0.012 + a * 5;
    }
  }
  return { level, phase };
}

export function createCampfire(canvas: HTMLCanvasElement, reduced: boolean): GateArt {
  const ctx = canvas.getContext('2d')!;
  const text = createGlyphLayer(GLYPHS, COLS, ROWS, 1.72, CELL_W, CELL_H);
  const glowCells = createCanvas(COLS, ROWS);
  const glowCtx = glowCells.getContext('2d')!;
  const ink = new ImageData(COLS, ROWS);
  const glow = new ImageData(COLS, ROWS);
  const chars = new Uint8Array(CELLS);
  const tones = new Float32Array(CELLS);
  const halo = new Float32Array(CELLS * 3);
  const fps = isCoarse() ? 20 : 30;

  const fire = createFire();
  const embers = buildEmbers();
  const open = new Float32Array(CELLS * 4);
  const fade = new Float32Array(CELLS);
  let ready = false;
  let running = false;
  let last = 0;
  // 炎の勢い。薪の照り返しの明るさに使う
  let flare = 0.9;

  function prepare() {
    for (let i = 0; i < CELLS; i++) {
      const x = (i % COLS) * CELL_W;
      const y = Math.floor(i / COLS) * CELL_H;
      fade[i] = edge(x + CELL_W / 2, y + CELL_H / 2);
      for (let k = 0; k < 4; k++) open[i * 4 + k] = behindLogs(x + (k & 1 ? 4.5 : 1.5), y + (k & 2 ? 7.5 : 2.5));
    }
    const steps = Math.round((reduced ? STILL_AT : WARM_UP) / STEP);
    for (let k = 0; k < steps; k++) fire.step(STEP);
    ready = true;
  }

  function put(i: number, tone: number, colors: Uint8ClampedArray, light: boolean) {
    const v = clamp01(tone);
    const c = Math.round(v * 255) * 3;
    chars[i] = Math.min(GLYPHS.length - 1, Math.floor(v ** 0.68 * (GLYPHS.length - 0.6)));
    tones[i] = v;
    const p = i * 4;
    ink.data[p] = colors[c];
    ink.data[p + 1] = colors[c + 1];
    ink.data[p + 2] = colors[c + 2];
    ink.data[p + 3] = 255 * (light ? clamp01(0.35 + 1.2 * v) : 0.72 + 0.28 * v);
  }

  function compose(light: boolean) {
    const { flame, ember } = light ? COLORS.light : COLORS.dark;
    const t = fire.time;
    // 炎の勢いに合わせて、薪の照り返しも明滅する
    let total = 0;
    for (let i = 0; i < CELLS; i++) {
      const x = (i % COLS) * CELL_W;
      const y = Math.floor(i / COLS) * CELL_H;
      let mean = 0;
      let peak = 0;
      for (let k = 0; k < 4; k++) {
        const v = fire.light(x + (k & 1 ? 4.5 : 1.5), y + (k & 2 ? 7.5 : 2.5)) * open[i * 4 + k];
        mean += v / 4;
        if (v > peak) peak = v;
      }
      const tone = (mean + 0.24 * (peak - mean)) * fade[i];
      total += tone;
      const level = embers.level[i];
      const wood = level ? level * (0.8 + 0.12 * Math.sin(1.9 * t + embers.phase[i]) + 0.08 * Math.sin(5.3 * t + 2 * embers.phase[i])) * flare : 0;
      if (tone > wood) put(i, tone, flame, light);
      else put(i, wood, ember, light);
    }
    flare += (clamp01(0.55 + total / 1900) - flare) * 0.2;

    for (const s of fire.sparks) {
      const i = Math.floor(s.y / CELL_H) * COLS + Math.floor(s.x / CELL_W);
      if (i < 0 || i >= CELLS || tones[i] > 0.2) continue;
      const v = (0.75 - 0.5 * (s.age / s.life)) * (0.75 + 0.25 * Math.sin(19 * s.age + s.life * 9)) * fade[i];
      put(i, v, flame, light);
      chars[i] = GLYPHS.indexOf(v > 0.5 ? '*' : v > 0.3 ? "'" : '.');
    }
  }

  /** 文字の周りの暖かい光。セルの大きさのままぼかして、拡大して重ねる */
  function buildGlow(light: boolean) {
    if (!light) {
      for (let i = 0; i < CELLS; i++) {
        for (let k = 0; k < 3; k++) halo[i * 3 + k] = ink.data[i * 4 + k] * tones[i];
      }
    }
    for (let i = 0, p = 0; i < CELLS; i++, p += 4) {
      const c = i % COLS;
      const r = Math.floor(i / COLS);
      let near = 0;
      let red = 0;
      let green = 0;
      let blue = 0;
      for (let dy = -2; dy <= 2; dy++) {
        if (r + dy < 0 || r + dy >= ROWS) continue;
        for (let dx = -2; dx <= 2; dx++) {
          if (c + dx < 0 || c + dx >= COLS) continue;
          const w = BLUR[dy + 2] * BLUR[dx + 2];
          const j = i + dy * COLS + dx;
          near += w * tones[j];
          if (light) continue;
          red += w * halo[j * 3];
          green += w * halo[j * 3 + 1];
          blue += w * halo[j * 3 + 2];
        }
      }
      if (light) {
        glow.data[p] = 255;
        glow.data[p + 1] = 190;
        glow.data[p + 2] = 70;
        glow.data[p + 3] = 255 * Math.min(0.55, near * 0.6) * fade[i];
      } else {
        const v = tones[i];
        const own = v * (0.12 + 0.17 * v);
        red = ink.data[p] * own + 0.17 * red;
        green = ink.data[p + 1] * own + 0.17 * green;
        blue = ink.data[p + 2] * own + 0.17 * blue;
        const most = Math.max(red, green, blue, 1);
        glow.data[p] = (red / most) * 255;
        glow.data[p + 1] = (green / most) * 255;
        glow.data[p + 2] = (blue / most) * 255;
        glow.data[p + 3] = most;
      }
    }
  }

  function paint() {
    const light = isLight();
    compose(light);
    buildGlow(light);
    text.paint(chars, ink);
    glowCtx.putImageData(glow, 0, 0);

    ctx.clearRect(0, 0, ART_PX, ART_PX);
    ctx.globalCompositeOperation = 'source-over';
    ctx.drawImage(glowCells, 0, 0, COLS * CELL_W, ART_PX);
    ctx.globalCompositeOperation = light ? 'source-over' : 'lighter';
    ctx.drawImage(text.canvas, 0, 0);
  }

  const loop = createLoop((now) => {
    // 描画が遅れても計算が乱れないよう、一度に進める時間を抑える
    fire.step(Math.min(1 / 15, Math.max(1 / 60, (now - last) / 1000)));
    last = now;
    paint();
  }, fps);

  if (reduced) {
    window.addEventListener('vivibio:scheme', () => {
      if (running) paint();
    });
  }

  return {
    start() {
      if (!ready) prepare();
      running = true;
      canvas.width = ART_PX;
      canvas.height = ART_PX;
      if (reduced) {
        paint();
        return;
      }
      last = performance.now();
      loop.start();
    },
    stop() {
      running = false;
      loop.stop();
    },
  };
}
