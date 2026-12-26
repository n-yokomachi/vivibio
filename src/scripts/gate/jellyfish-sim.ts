// クラゲの計算。
//
// 発光する組織の光を 120x75 の文字セルに集め、その光が水中を広がって透明な組織を照らす。セルごとの明るさと線の向きから文字と色を決める。
// 動きはすべて20秒で元に戻るので、繰り返しのつなぎ目は出ない。
// 1フレームに十数万点を計算するので Worker（jellyfish-worker.ts）で動かす。
import { TAU, clamp01, seededRandom, smooth } from './gate-art';
import { COLS, DURATION, GLYPHS, ROWS, type JellyFrame } from './jellyfish-format';
import { JELLY_SEED, type JellySeed } from './jellyfish-seeds';

const CELLS = COLS * ROWS;

type V3 = [number, number, number];
/** 1周期分の値。drift は1周期で進む量で、その分ずらしながら前後に無限に続く */
type Track = { v: Float64Array; drift: number };

const W = COLS * 10;
const CW = 10;
const CH = 16;
const GH = ROWS * CH;

const CLEAR: V3 = [0.62, 0.74, 0.95];
const FRILL: V3 = [0.95, 0.86, 0.92];
const MASS: V3 = [1.0, 0.72, 0.78];
const CORE: V3 = [0.45, 0.82, 1.0];
const RIM_GFP: V3 = [0.35, 1.0, 0.72];
const ARM_EDGE: V3 = [0.4, 0.92, 0.95];
const AMB: V3 = [0.02, 0.03, 0.05];
const ABSORB: V3 = [1 / 900, 1 / 2600, 1 / 6000];
const K_LIT = 0.06;
const L_CAP = 0.45;
const GAIN = 1.5;

const fract = (v: number) => v - Math.floor(v);
const hash01 = (a: number, b: number, c = 0) => fract(Math.sin(a * 12.9898 + b * 78.233 + c * 37.719) * 43758.5453);
const mod = (a: number, b: number) => ((a % b) + b) % b;
const gauss = (d: number, sigma: number) => Math.exp(-((d / sigma) ** 2));

// 水は赤い光から先に吸収する。奥行きごとの減衰を表にしておく
const WATER_STEP = 8;
const WATER_N = 1100;
const WATER = new Float32Array(WATER_N * 3);
for (let i = 0; i < WATER_N; i++) {
  for (let k = 0; k < 3; k++) WATER[i * 3 + k] = Math.exp(-Math.max(i * WATER_STEP - 1000, 0) * ABSORB[k]);
}

// --- 時間の軸。動きをすべて20秒周期にして始まりと終わりをつなぐ
const RATE = 240;
const T_COUNT = DURATION * RATE;
const timeAt = (i: number) => i / RATE;
const PERIODS = [-2, -1, 0, 1];

/** 揺れの位相。rate に最も近い、1周期で整数回だけ揺れる速さに直す */
const SWAY_STEP = TAU / DURATION;
const sway = (rate: number, t: number) => Math.max(1, Math.round(rate / SWAY_STEP)) * SWAY_STEP * t;

function at({ v, drift }: Track, t: number) {
  const lap = Math.floor(t / DURATION);
  const x = (t - lap * DURATION) * RATE;
  const i = Math.min(T_COUNT - 1, x | 0);
  return v[i] + (v[i + 1] - v[i]) * (x - i) + lap * drift;
}

/** 脈の間隔をわずかに伸び縮みさせて1周期に整数回で収め、前後の周期にも並べる */
function loopPulses(ps: number[]) {
  const first = ps.findIndex((p) => p >= 0);
  let end = first + 1;
  for (let i = end; i < ps.length; i++) {
    if (Math.abs(ps[i] - ps[first] - DURATION) < Math.abs(ps[end] - ps[first] - DURATION)) end = i;
  }
  const stretch = DURATION / (ps[end] - ps[first]);
  const lap = ps.slice(first, end).map((p) => ps[first] + (p - ps[first]) * stretch);
  return PERIODS.flatMap((k) => lap.map((p) => p + k * DURATION));
}

/** 傘の収縮。素早く縮み、水を吸いながらゆっくり開く */
function contraction(ps: number[]): Track {
  const v = new Float64Array(T_COUNT + 1);
  let i = 0;
  for (let k = 0; k <= T_COUNT; k++) {
    const t = timeAt(k);
    while (ps[i + 1] <= t) i++;
    const ph = t - ps[i];
    v[k] = ph < 0.45 ? smooth(ph / 0.45) : 1 - smooth((ph - 0.45) / Math.min(1.6, (ps[i + 1] - ps[i] - 0.45) * 0.9));
  }
  return { v, drift: 0 };
}

/** 縮むたびに前へ噴き出し、その後は惰性で進む */
function thrust(ps: number[]) {
  const out = new Float64Array(T_COUNT + 1);
  for (const p of ps) {
    for (let k = Math.max(0, Math.ceil(p * RATE)); k <= T_COUNT; k++) {
      const x = (timeAt(k) - p) / 0.45;
      if (x > 30) break;
      out[k] += x * Math.exp(1 - x);
    }
  }
  return out;
}

type Bell = {
  n: number;
  np: number;
  na: number;
  // 点ごとに決まる値。角度の倍数ごとの sin と cos を持ち、時刻による位相は加法定理で合成する
  trig: Record<'1' | '2' | '3' | '5' | '7' | '16', { s: Float32Array; c: Float32Array }>;
  u: Float32Array;
  sinPhi: Float32Array;
  crown: Float32Array;
  jelly: Float32Array;
  groove: Float32Array;
  rim: Float32Array;
  lead: Float32Array;
  albedo: Float32Array;
  glow: Float32Array;
  spot: Float32Array;
  th: Float32Array;
  keep: Uint8Array;
  P: Float32Array;
};

type Core = { sinA: Float32Array; cosA: Float32Array; b: Float32Array; lobe: Float32Array; fold: Float32Array; wave: Float32Array; sin6A: Float32Array; speck: Float32Array };

type Jelly = {
  seed: JellySeed;
  pulses: number[];
  C: Track; X: Track; Y: Track; roll: Track;
  Z: number; R: number; Hb: number; pm: number; pitch: number;
  glow: V3; rim: V3;
  nt: number; no: number;
  oralW: number; fan: number; tk: number; tw: number;
  bell: Bell;
  core: Core;
};

type JellyOptions = {
  X0: number; Y0: number; Z: number; R: number; Hb: number; step: number; roll0: number; glow: V3;
  NP: number; NA: number; nt: number; no: number;
  pm: number; pitch: number; alb: number; rim: V3;
  oralW: number; fill: number; fan: number; tk: number; tw: number;
};

const LAPPETS = 32;

function lappetEdge(th: number) {
  const e = 1 - 0.06 * (1 - Math.sqrt(Math.abs(Math.cos((LAPPETS * th) / 2))));
  return e - 0.07 * gauss(Math.sin(4 * th), 0.15);
}

function makeBell(seed: JellySeed, o: JellyOptions, rng: () => number): Bell {
  const { NP: np, NA: na, pm, alb, fill } = o;
  const n = np * na;
  const q = seed.q;
  const [w1, w2] = [q[4], q[5]];
  const array = () => new Float32Array(n);
  const pair = () => ({ s: array(), c: array() });
  const bell: Bell = {
    n, np, na,
    trig: { 1: pair(), 2: pair(), 3: pair(), 5: pair(), 7: pair(), 16: pair() },
    u: array(), sinPhi: array(), crown: array(), jelly: array(), groove: array(), rim: array(), lead: array(),
    albedo: array(), glow: array(), spot: array(), th: array(),
    keep: new Uint8Array(n),
    P: new Float32Array(n * 3),
  };
  const jitter = () => rng() * 0.5 - 0.25;
  for (let i = 0, k = 0; i < np; i++) {
    for (let j = 0; j < na; j++, k++) {
      const phi = 0.02 + ((pm - 0.02) * i) / (np - 1) + (jitter() * pm) / np;
      const th = ((j + 0.5 + jitter()) * TAU) / na;
      const u = phi / pm;
      const cp = Math.cos(phi);
      for (const m of [1, 2, 3, 5, 7, 16] as const) {
        bell.trig[m].s[k] = Math.sin(m * th);
        bell.trig[m].c[k] = Math.cos(m * th);
      }
      bell.u[k] = u;
      bell.th[k] = th;
      bell.sinPhi[k] = Math.sin(phi);
      bell.crown[k] = Math.sign(cp) * Math.abs(cp) ** 0.68;
      bell.jelly[k] = 0.035 * Math.sin(9 * phi + 2 * th + w1) * Math.sin(5 * th - 3 * phi + w2);
      bell.groove[k] = 1 - 0.08 * gauss(Math.sin(4 * th), 0.18) * Math.max(0, u) ** 1.5;
      bell.rim[k] = Math.max(0, (u - 0.8) / 0.2) ** 2;
      bell.lead[k] = 1 + Math.cos(th - q[3]);
      bell.spot[k] = rng();
      bell.keep[k] = u <= lappetEdge(th) ? 1 : 0;
      const tex = 0.6 + 0.8 * clamp01(
        0.5 + 0.3 * Math.sin(5 * phi + 3 * th + q[0]) * Math.sin(7 * th - 4 * phi + q[1]) +
        0.2 * Math.sin(11 * phi + q[2]) * Math.sin(9 * th + q[3]),
      );
      const stripe = gauss(Math.sin(8 * th), 0.16);
      bell.albedo[k] = alb * (0.45 + 1.2 * (1 - u) ** 2) * (0.85 + 0.4 * stripe) * tex;
      bell.glow[k] = 0.08 * fill * tex * (0.7 + 0.8 * clamp01(1 - u) ** 1.2);
    }
  }
  return bell;
}

/** 傘の中央に透ける胃と生殖腺。4つに折れたかたまりになる */
function makeCore(rng: () => number): Core {
  const n = 40 * 120;
  const array = () => new Float32Array(n);
  const core: Core = { sinA: array(), cosA: array(), b: array(), lobe: array(), fold: array(), wave: array(), sin6A: array(), speck: array() };
  for (let i = 0, k = 0; i < 40; i++) {
    for (let j = 0; j < 120; j++, k++) {
      const a = 0.05 + (2.65 * i) / 39 + (rng() - 0.5) * 0.04;
      const b = (j * TAU) / 120 + (rng() - 0.5) * 0.06;
      const lobe = Math.abs(Math.sin(2 * b)) ** 0.7;
      core.sinA[k] = Math.sin(a);
      core.cosA[k] = Math.cos(a);
      core.b[k] = b;
      core.lobe[k] = lobe;
      core.fold[k] = 0.55 + 0.6 * lobe + 0.12 * Math.abs(Math.sin(9 * b + 0.3 * Math.sin(3 * a))) ** 0.6;
      core.wave[k] = 13 * b + 9 * a;
      core.sin6A[k] = Math.sin(6 * a);
      core.speck[k] = Math.sin(13 * b + 9 * a) > 0.6 ? 1.3 : 0.7;
    }
  }
  return core;
}

function makeJelly(seed: JellySeed, o: JellyOptions): Jelly {
  const { q } = seed;
  const ps = loopPulses(seed.pulses);
  const V = thrust(ps);
  const roll = new Float64Array(T_COUNT + 1);
  const xs = new Float64Array(T_COUNT + 1);
  const ys = new Float64Array(T_COUNT + 1);
  let x = o.X0;
  let y = o.Y0;
  for (let k = 0; k <= T_COUNT; k++) {
    const t = timeAt(k);
    const rl = o.roll0 + 0.07 * Math.sin(sway(0.21, t) + q[0]) + 0.04 * Math.sin(sway(0.53, t) + q[1]);
    const v = (o.step / 1.223) * V[k];
    roll[k] = rl;
    xs[k] = x;
    ys[k] = y;
    x -= (v * Math.sin(rl)) / RATE;
    y += (v * Math.cos(rl) - 6) / RATE;
  }
  const rng = seededRandom(1000);
  return {
    seed, pulses: ps, C: contraction(ps), roll: { v: roll, drift: 0 },
    X: { v: xs, drift: xs[T_COUNT] - xs[0] }, Y: { v: ys, drift: ys[T_COUNT] - ys[0] },
    Z: o.Z, R: o.R, Hb: o.Hb, pm: o.pm, pitch: o.pitch,
    glow: o.glow, rim: o.rim, nt: o.nt, no: o.no,
    oralW: o.oralW, fan: o.fan, tk: o.tk, tw: o.tw,
    bell: makeBell(seed, o, rng),
    core: makeCore(rng),
  };
}

const JELLY = makeJelly(JELLY_SEED, {
  X0: 0, Y0: 0, Z: 1400, R: 300, Hb: 205, pm: 1.62, alb: 0.3, step: 95, roll0: 0.24, pitch: 0.17,
  oralW: 0.6, fill: 0.3, fan: 0.55, tk: 0.95, tw: 20, NP: 96, NA: 360, nt: 150, no: 260,
  glow: [0.25, 0.7, 1.0], rim: RIM_GFP,
});

// --- カメラ。クラゲに遅れて付いていき、ごくゆっくり寄る
function follow(track: Track, offset: number): Track {
  const v = new Float64Array(T_COUNT + 1);
  // 遅れが落ち着くまで何周か空回しする
  const from = -3 * T_COUNT;
  let x = at(track, timeAt(from));
  let sum = 0;
  for (let i = from; i <= T_COUNT; i++) {
    x += (at(track, timeAt(i)) - x) / RATE / 1.6;
    if (i < 0) continue;
    v[i] = x;
    sum += at(track, timeAt(i)) - x;
  }
  const shift = sum / (T_COUNT + 1) + offset;
  for (let i = 0; i <= T_COUNT; i++) v[i] += shift;
  return { v, drift: track.drift };
}
// 上の端を溶かす余白を取るため、傘を画面の中央より少し上に収める
const CAMX = follow(JELLY.X, 0);
const CAMY = follow(JELLY.Y, -185);

/** 1周期の半分でごくゆっくり寄り、残りの半分で戻る */
const zoom = (t: number) => 1430 - 30 * Math.cos(SWAY_STEP * t);

// --- 文字セルに光を集める
const plane = () => new Float32Array(CELLS);
const planes = () => [plane(), plane(), plane()] as const;
const E = planes();
const T = planes();
const LIT = planes();
const LF = planes();
const LW = planes();
const lineW = plane();
const lineC = plane();
const lineS = plane();
const lineSide = plane();
const lineY = plane();
const pointB = plane();
const frillB = plane();

let camX = 0;
let camY = 0;
let camF = 1400;

const AREA = 0;
const LINE = 1;
const POINT = 2;

// 直前に光を置いたセルと明るさ。線や点の情報を続けて書き込むときに使う
let hit = -1;
let hitY = 0;
let covR = 0;
let covG = 0;
let covB = 0;

function locate(x: number, y: number, z: number, m: number, col: V3, geom: number) {
  hit = -1;
  if (m <= 0) return false;
  const s = camF / Math.max(z, 1);
  const gx = (W / 2 + (x - camX) * s) / CW;
  const gy = (GH / 2 - (y - camY) * s) / CH;
  if (gx < 0 || gx >= COLS || gy < 0 || gy >= ROWS) return false;
  const row = gy | 0;
  hit = row * COLS + (gx | 0);
  hitY = gy - row;
  const cov = geom === AREA ? (m * s * s) / (CW * CH) : geom === LINE ? (m * s) / CH : m;
  const w = Math.min(WATER_N - 1, Math.max(0, (z / WATER_STEP) | 0)) * 3;
  covR = cov * col[0] * WATER[w];
  covG = cov * col[1] * WATER[w + 1];
  covB = cov * col[2] * WATER[w + 2];
  return true;
}

function addLine(weight: number, dx: number, dy: number, side: number, cell: number, fy: number) {
  const d2 = dx * dx + dy * dy || 1;
  lineW[cell] += weight;
  lineC[cell] += (weight * (dx * dx - dy * dy)) / d2;
  lineS[cell] += (weight * 2 * dx * dy) / d2;
  lineSide[cell] += weight * side;
  lineY[cell] += weight * fy;
}

/** 自ら光る点。line は線の文字にする重み、dx と dy は線の向き */
function emit(x: number, y: number, z: number, m: number, col: V3, geom: number, line = 0, dx = 1, dy = 0, side = 0) {
  if (!locate(x, y, z, m, col, geom)) return;
  E[0][hit] += covR;
  E[1][hit] += covG;
  E[2][hit] += covB;
  const bright = Math.max(covR, covG, covB);
  if (geom === POINT) pointB[hit] += bright;
  if (line) addLine(bright * line, dx, dy, side, hit, hitY);
}

// 透明な組織は届いた光の分だけ見える。光が全部集まるまで明るさが決まらないので、ためておいて後で加える
const TISSUE_MAX = 130000;
const FIELDS = 8;
const tissueCell = new Int32Array(TISSUE_MAX);
const tissueData = new Float32Array(TISSUE_MAX * FIELDS);
let tissueCount = 0;

function tissue(x: number, y: number, z: number, m: number, col: V3, geom: number, frill = 0, line = 0, dx = 1, dy = 0, side = 0) {
  if (tissueCount >= TISSUE_MAX || !locate(x, y, z, m, col, geom)) return;
  const i = tissueCount * FIELDS;
  tissueCell[tissueCount++] = hit;
  tissueData[i] = covR;
  tissueData[i + 1] = covG;
  tissueData[i + 2] = covB;
  tissueData[i + 3] = frill;
  tissueData[i + 4] = line;
  tissueData[i + 5] = dx;
  tissueData[i + 6] = dy;
  // 左右の壁の向き（-1〜1）と、セルの中の高さを1つの値にまとめる
  tissueData[i + 7] = (side + 2) * 4 + hitY;
}

function settleTissue() {
  for (let n = 0, i = 0; n < tissueCount; n++, i += FIELDS) {
    const cell = tissueCell[n];
    const r = tissueData[i] * (AMB[0] + LIT[0][cell]);
    const g = tissueData[i + 1] * (AMB[1] + LIT[1][cell]);
    const b = tissueData[i + 2] * (AMB[2] + LIT[2][cell]);
    T[0][cell] += r;
    T[1][cell] += g;
    T[2][cell] += b;
    const bright = Math.max(r, g, b);
    if (tissueData[i + 3]) frillB[cell] += bright;
    if (tissueData[i + 4]) {
      const packed = tissueData[i + 7];
      const side = Math.floor(packed / 4);
      addLine(bright * tissueData[i + 4], tissueData[i + 5], tissueData[i + 6], side - 2, cell, packed - side * 4);
    }
  }
}

/** 縦横に分けたガウスぼかし。sigma は800px に縮める前のピクセル数 */
function makeBlur(sigma: number, width = COLS, height = ROWS, cellW = CW, cellH = CH) {
  const kernel = (cell: number) => {
    const s = sigma / cell;
    const radius = Math.ceil(s * 3.2);
    const k = Float32Array.from({ length: radius * 2 + 1 }, (_, i) => Math.exp(-(((i - radius) / s) ** 2) / 2));
    return { k, radius };
  };
  const rows = kernel(cellH);
  const cols = kernel(cellW);
  const tmp = new Float32Array(width * height);
  return (src: Float32Array, out: Float32Array) => {
    tmp.fill(0);
    for (let r = 0; r < height; r++) {
      const from = Math.max(0, r - rows.radius);
      const to = Math.min(height - 1, r + rows.radius);
      const base = r * width;
      for (let q = from; q <= to; q++) {
        const w = rows.k[q - r + rows.radius];
        const line = q * width;
        for (let c = 0; c < width; c++) tmp[base + c] += w * src[line + c];
      }
    }
    for (let r = 0; r < height; r++) {
      const base = r * width;
      for (let c = 0; c < width; c++) {
        const from = Math.max(0, c - cols.radius);
        const to = Math.min(width - 1, c + cols.radius);
        let sum = 0;
        for (let q = from, k = from - c + cols.radius; q <= to; q++, k++) sum += cols.k[k] * tmp[base + q];
        out[base + c] = sum;
      }
    }
  };
}
/** 広くにじむ光は細かさが要らないので、縦横半分の格子で計算して滑らかに戻す */
function makeCoarseBlur(sigma: number) {
  const width = COLS / 2;
  const height = Math.ceil(ROWS / 2);
  const small = new Float32Array(width * height);
  const wide = new Float32Array(width * height);
  const blur = makeBlur(sigma, width, height, CW * 2, CH * 2);
  return (src: Float32Array, out: Float32Array) => {
    small.fill(0);
    for (let r = 0, i = 0; r < ROWS; r++) {
      for (let c = 0; c < COLS; c++, i++) small[(r >> 1) * width + (c >> 1)] += src[i];
    }
    blur(small, wide);
    for (let r = 0, i = 0; r < ROWS; r++) {
      const y = Math.min(height - 1, Math.max(0, r / 2 - 0.25));
      const y0 = Math.min(height - 2, y | 0);
      const fy = y - y0;
      for (let c = 0; c < COLS; c++, i++) {
        const x = Math.min(width - 1, Math.max(0, c / 2 - 0.25));
        const x0 = Math.min(width - 2, x | 0);
        const fx = x - x0;
        const k = y0 * width + x0;
        out[i] = (wide[k] * (1 - fx) + wide[k + 1] * fx) * (1 - fy) + (wide[k + width] * (1 - fx) + wide[k + width + 1] * fx) * fy;
      }
    }
  };
}
const blurNear = makeBlur(55);
const blurWide = makeCoarseBlur(190);

// --- 向き。体の座標を世界の座標に直す行列
const M = new Float64Array(9);
function setRotation(spin: number, roll: number, pitch: number) {
  const cs = Math.cos(spin), ss = Math.sin(spin);
  const cr = Math.cos(roll), sr = Math.sin(roll);
  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  M[0] = cs * cr; M[1] = -sr; M[2] = ss * cr;
  M[3] = cs * sr * cp + ss * sp; M[4] = cr * cp; M[5] = ss * sr * cp - cs * sp;
  M[6] = cs * sr * sp - ss * cp; M[7] = cr * sp; M[8] = ss * sr * sp + cs * cp;
}
const rotX = (x: number, y: number, z: number) => M[0] * x + M[1] * y + M[2] * z;
const rotY = (x: number, y: number, z: number) => M[3] * x + M[4] * y + M[5] * z;
const rotZ = (x: number, y: number, z: number) => M[6] * x + M[7] * y + M[8] * z;

/** 傘の断面。半径と高さを shapeR と shapeY に入れる */
let shapeR = 0;
let shapeY = 0;
function bellShape(J: Jelly, phi: number, th: number, c: number, t: number) {
  const { R, Hb } = J;
  const u = phi / J.pm;
  const w1 = J.seed.q[4];
  const w2 = J.seed.q[5];
  let soft = 1 + 0.025 * Math.sin(2 * th + sway(0.6, t) + w1) + 0.015 * Math.sin(3 * th - sway(0.45, t) + w2);
  soft += (0.3 + u) * (0.085 * Math.sin(th + sway(0.31, t) + w2) + 0.055 * Math.sin(2 * th - sway(0.23, t) + 2 * w1) + 0.028 * Math.sin(5 * th + sway(0.47, t) + w1));
  soft += 0.035 * Math.sin(9 * phi + 2 * th + w1) * Math.sin(5 * th - 3 * phi + w2);
  const groove = 1 - 0.08 * gauss(Math.sin(4 * th), 0.18) * u ** 1.5;
  shapeR = R * Math.sin(phi) * soft * groove * (1 - 0.3 * c * u * u);
  const cp = Math.cos(phi);
  shapeY = Hb * Math.sign(cp) * Math.abs(cp) ** 0.68 * (1 + 0.16 * c) * (2 - soft);
  shapeY += Hb * u * u * (0.15 * Math.sin(th - sway(0.27, t) + w2) + 0.06 * Math.sin(3 * th + sway(0.5, t) + w1));
  if (u > 0.8) {
    const rim = ((u - 0.8) / 0.2) ** 2;
    let flare = 0.09 * (1 - c) - 0.05 * c + 0.02 * Math.sin(3 * th - sway(1.7, t));
    flare += (0.035 * Math.sin(16 * th - sway(2.3, t) + w1) + 0.03 * Math.sin(7 * th + sway(1.4, t) + w2));
    shapeR += R * rim * flare;
    shapeY -= R * rim * (0.05 + 0.04 * c);
  }
}

// 1周期で元の向きに戻るよう、左右にゆっくり向きを変える
const spinAt = (J: Jelly, t: number) => J.seed.q[2] + (0.035 / SWAY_STEP) * Math.sin(SWAY_STEP * t);

/** 触手は泳ぐ向きと逆へ流れ、少し垂れる */
function wake(J: Jelly, t: number, out: V3, fx = 0, fy = 0, fz = 0) {
  const rl = at(J.roll, t);
  const cr = Math.cos(rl);
  let x = 0.75 * Math.sin(rl);
  let y = -0.75 * cr * Math.cos(J.pitch) - 0.45;
  let z = -0.75 * cr * Math.sin(J.pitch);
  let len = Math.hypot(x, y, z);
  x = x / len + fx;
  y = y / len + fy;
  z = z / len + fz;
  len = Math.hypot(x, y, z);
  out[0] = x / len;
  out[1] = y / len;
  out[2] = z / len;
}

// --- 触手や口腕の芯。根元が少し前に通った跡をたどり、そこから水に流される
const TRAIL_N = 120;
const trailP = new Float64Array(TRAIL_N * 3);
const trailL = new Float64Array(TRAIL_N);
const Q = new Float64Array(260 * 3);
const Qu = new Float64Array(260);
const Qt = new Float64Array(260 * 3);
const Qs = new Float64Array(260);

type Path = (t: number, out: V3) => void;

function trail(root: Path, stream: Path, t: number, L: number, lag: number, count: number, amp: number, ph: number, curl: number) {
  const p: V3 = [0, 0, 0];
  const w: V3 = [0, 0, 0];
  for (let i = 0; i < TRAIL_N; i++) {
    const s = (1.4 * i) / (TRAIL_N - 1);
    const tau = t - (s * L) / lag;
    root(tau, p);
    stream(tau, w);
    const sw = amp * L * s ** 1.3;
    const k = 0.75 * s * L;
    let x = p[0] + k * w[0] + sw * Math.sin(TAU * 1.2 * s - sway(0.9, t) + ph) + 0.045 * L * s * Math.sin(TAU * 3.5 * s - sway(1.7, t) + 3 * ph);
    let y = p[1] + k * w[1] + 0.5 * sw * Math.sin(TAU * 0.9 * s - sway(0.7, t) + 2 * ph);
    const z = p[2] + k * w[2] + sw * Math.cos(TAU * s - sway(0.8, t) + 2 * ph);
    if (curl && s > 0.7) {
      const r = curl * 0.06 * L * clamp01((s - 0.7) / 0.6) ** 2;
      x += r * Math.cos(TAU * 4 * s - sway(1.3, t) + ph);
      y += r * Math.sin(TAU * 4 * s - sway(1.3, t) + ph);
    }
    const j = i * 3;
    trailP[j] = x;
    trailP[j + 1] = y;
    trailP[j + 2] = z;
    trailL[i] = i ? trailL[i - 1] + Math.hypot(x - trailP[j - 3], y - trailP[j - 2], z - trailP[j - 1]) : 0;
  }
  // 本来の長さを保つよう、道のりで等間隔に取り直す
  const end = Math.min(L, trailL[TRAIL_N - 1]);
  for (let i = 0, a = 0; i < count; i++) {
    const u = (end * i) / (count - 1);
    while (a < TRAIL_N - 2 && trailL[a + 1] < u) a++;
    const f = clamp01((u - trailL[a]) / (trailL[a + 1] - trailL[a] || 1));
    Qu[i] = u;
    for (let k = 0; k < 3; k++) Q[i * 3 + k] = trailP[a * 3 + k] + (trailP[a * 3 + 3 + k] - trailP[a * 3 + k]) * f;
  }
}

/** 芯の接線と、点ごとの長さ */
function tangents(count: number) {
  for (let i = 0; i < count; i++) {
    const a = Math.max(0, i - 1) * 3;
    const b = Math.min(count - 1, i + 1) * 3;
    const d = (b - a) / 3;
    for (let k = 0; k < 3; k++) Qt[i * 3 + k] = (Q[b + k] - Q[a + k]) / d;
    Qs[i] = Math.hypot(Qt[i * 3], Qt[i * 3 + 1], Qt[i * 3 + 2]);
  }
}

// --- 警戒。光の波が何度も走る
const FLASH = Array.from({ length: 6 }, (_, k) => [12 + 0.55 * k, 0.8 ** k] as const);
const alarm = (t: number) => smooth((t - 11.9) / 0.3) * (1 - smooth((t - 14.2) / 1.4));

const GLOW_ON = [[0, 0.55], [2.8, 1], [17, 1], [DURATION, 0.55]] as const;
function glowOn(t: number) {
  for (let i = 0; i < GLOW_ON.length - 1; i++) {
    const [t0, v0] = GLOW_ON[i];
    const [t1, v1] = GLOW_ON[i + 1];
    if (t < t1) return v0 + (v1 - v0) * smooth((t - t0) / (t1 - t0));
  }
  return GLOW_ON[GLOW_ON.length - 1][1];
}

// 正面から見た厚み（1〜6）のべき乗の表
const POW_N = 600;
const POW_TISSUE = Float32Array.from({ length: POW_N + 1 }, (_, i) => (i / 100 / 2.5) ** 0.9);
const POW_GLOW = Float32Array.from({ length: POW_N + 1 }, (_, i) => (i / 100 / 2) ** 1.3);
const pulseByU = new Float32Array(260);

function drawBell(J: Jelly, t: number, c: number, on: number, cx: number, cy: number) {
  const B = J.bell;
  const { R, Hb } = J;
  const [w1, w2] = [J.seed.q[4], J.seed.q[5]];
  const { np, na, n, P } = B;
  const phase = (a: number) => [Math.sin(a), Math.cos(a)] as const;
  const [s2a, c2a] = phase(sway(0.6, t) + w1);
  const [s3a, c3a] = phase(-sway(0.45, t) + w2);
  const [s1a, c1a] = phase(sway(0.31, t) + w2);
  const [s2b, c2b] = phase(-sway(0.23, t) + 2 * w1);
  const [s5a, c5a] = phase(sway(0.47, t) + w1);
  const [s1b, c1b] = phase(-sway(0.27, t) + w2);
  const [s3b, c3b] = phase(sway(0.5, t) + w1);
  const [s3c, c3c] = phase(-sway(1.7, t));
  const [s16, c16] = phase(-sway(2.3, t) + w1);
  const [s7, c7] = phase(sway(1.4, t) + w2);
  const { 1: h1, 2: h2, 3: h3, 5: h5, 7: h7, 16: h16 } = B.trig;
  const lag = 0.17;

  for (let k = 0; k < n; k++) {
    const u = B.u[k];
    const ct = at(J.C, t - lag * B.lead[k]);
    let soft = 1 + 0.025 * (h2.s[k] * c2a + h2.c[k] * s2a) + 0.015 * (h3.s[k] * c3a + h3.c[k] * s3a);
    soft += (0.3 + u) * (0.085 * (h1.s[k] * c1a + h1.c[k] * s1a) + 0.055 * (h2.s[k] * c2b + h2.c[k] * s2b) + 0.028 * (h5.s[k] * c5a + h5.c[k] * s5a)) + B.jelly[k];
    let rho = R * B.sinPhi[k] * soft * B.groove[k] * (1 - 0.3 * ct * u * u);
    let y = Hb * B.crown[k] * (1 + 0.16 * ct) * (2 - soft);
    y += Hb * u * u * (0.15 * (h1.s[k] * c1b + h1.c[k] * s1b) + 0.06 * (h3.s[k] * c3b + h3.c[k] * s3b));
    const rim = B.rim[k];
    if (rim > 0) {
      let flare = 0.09 * (1 - ct) - 0.05 * ct + 0.02 * (h3.s[k] * c3c + h3.c[k] * s3c);
      flare += (0.035 * (h16.s[k] * c16 + h16.c[k] * s16) + 0.03 * (h7.s[k] * c7 + h7.c[k] * s7));
      rho += R * rim * flare;
      y -= R * rim * (0.05 + 0.04 * ct);
    }
    P[k * 3] = rho * h1.c[k];
    P[k * 3 + 1] = y;
    P[k * 3 + 2] = rho * h1.s[k];
  }

  // 脈のたびに、頂から縁へ光の輪が走る
  const base = 0.22 * (0.7 + 0.6 * c);
  for (let i = 0; i < pulseByU.length; i++) {
    let v = base;
    for (const p of J.pulses) {
      const w = (t - p) / 0.8;
      if (w > -0.1 && w < 1.4) v += 0.7 * gauss(i / 200 - w, 0.12);
    }
    pulseByU[i] = v;
  }
  const spin = spinAt(J, t);
  const flashes = FLASH.filter(([f]) => t - f > 0 && t - f < 1.6);
  const level = (u: number, th: number, sinPhi: number) => {
    let lv = pulseByU[Math.max(0, Math.min(259, Math.round(u * 200)))];
    if (flashes.length) {
      const d = R * Math.hypot((1 - u) * J.pm, (mod(th - spin + Math.PI, TAU) - Math.PI) * sinPhi);
      for (const [f, a] of flashes) lv += a * gauss(d - 380 * (t - f), 40);
    }
    return lv;
  };

  let sum = 0;
  for (let i = 0, k = 0; i < np; i++) {
    const up = i ? -na * 3 : 0;
    const down = i < np - 1 ? na * 3 : 0;
    const half = i && i < np - 1 ? 0.5 : 1;
    for (let j = 0; j < na; j++, k++) {
      const lv = level(B.u[k], B.th[k], B.sinPhi[k]);
      sum += lv;
      if (!B.keep[k]) continue;
      const a = k * 3;
      const l = (j ? k - 1 : k + na - 1) * 3;
      const r = (j < na - 1 ? k + 1 : k - na + 1) * 3;
      const ax = 0.5 * (P[r] - P[l]), ay = 0.5 * (P[r + 1] - P[l + 1]), az = 0.5 * (P[r + 2] - P[l + 2]);
      const bx = half * (P[a + down] - P[a + up]), by = half * (P[a + down + 1] - P[a + up + 1]), bz = half * (P[a + down + 2] - P[a + up + 2]);
      const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
      const area = Math.sqrt(nx * nx + ny * ny + nz * nz);
      const x = rotX(P[a], P[a + 1], P[a + 2]) + cx;
      const y = rotY(P[a], P[a + 1], P[a + 2]) + cy;
      const z = rotZ(P[a], P[a + 1], P[a + 2]) + J.Z;
      const vx = camX - x, vy = camY - y;
      const dot = Math.abs(rotX(nx, ny, nz) * vx + rotY(nx, ny, nz) * vy - rotZ(nx, ny, nz) * z) / (area * Math.sqrt(vx * vx + vy * vy + z * z) || 1e-9);
      // 膜を斜めに見るほど光の通る道のりが長く、明るくなる
      const g = Math.min(6, Math.max(1, 1 / Math.max(dot, 0.16)));
      const gi = (g * 100) | 0;
      const spot = B.spot[k] > 0.94 ? 0.5 + 1.6 * (0.6 + 0.4 * Math.sin(sway(1.7, t) + 40 * B.spot[k])) : 0.5;
      tissue(x, y, z, area * B.albedo[k] * POW_TISSUE[gi], CLEAR, AREA);
      emit(x, y, z, area * spot * lv * B.glow[k] * POW_GLOW[gi] * on, J.glow, AREA);
    }
  }

  // 傘の縁まで光を運ぶ16本の管
  const strip = new Float64Array(80 * 3);
  for (let m = 0; m < 16; m++) {
    const th = ((m + 0.5) * TAU) / 16;
    const cc = at(J.C, t - lag * (1 + Math.cos(th - J.seed.q[3])));
    const cos = Math.cos(th), sin = Math.sin(th);
    const phiAt = (i: number) => 0.2 + ((J.pm * 0.93 - 0.2) * i) / 79;
    for (let i = 0; i < 80; i++) {
      bellShape(J, phiAt(i), th, cc, t);
      const lx = shapeR * cos, lz = shapeR * sin;
      strip[i * 3] = rotX(lx, shapeY, lz) + cx;
      strip[i * 3 + 1] = rotY(lx, shapeY, lz) + cy;
      strip[i * 3 + 2] = rotZ(lx, shapeY, lz) + J.Z;
    }
    for (let i = 0; i < 80; i++) {
      const p = Math.max(0, i - 1) * 3;
      const q = Math.min(79, i + 1) * 3;
      const len = Math.hypot(strip[q] - strip[p], strip[q + 1] - strip[p + 1], strip[q + 2] - strip[p + 2]) / ((q - p) / 3);
      const phi = phiAt(i);
      emit(strip[i * 3], strip[i * 3 + 1], strip[i * 3 + 2], len * level(phi / J.pm, th, Math.sin(phi)) * on, J.glow, LINE);
    }
  }
  return sum / n;
}

function drawRim(J: Jelly, t: number, c: number, on: number, cx: number, cy: number) {
  const { R } = J;
  const N = 180;
  const ring = new Float64Array(N * 3);
  for (let i = 0; i < N; i++) {
    const th = (i * TAU) / N;
    bellShape(J, J.pm * 0.93, th, c, t);
    const lx = shapeR * Math.cos(th), lz = shapeR * Math.sin(th);
    ring[i * 3] = rotX(lx, shapeY, lz) + cx;
    ring[i * 3 + 1] = rotY(lx, shapeY, lz) + cy;
    ring[i * 3 + 2] = rotZ(lx, shapeY, lz) + J.Z;
  }
  const bright = 0.52 * (0.7 + 0.6 * c) + alarm(t);
  for (let i = 0; i < N; i++) {
    const a = Math.max(0, i - 1) * 3;
    const b = Math.min(N - 1, i + 1) * 3;
    emit(ring[i * 3], ring[i * 3 + 1], ring[i * 3 + 2], ((TAU * R) / N) * bright * on, J.rim, LINE, 1, ring[b] - ring[a], ring[b + 1] - ring[a + 1]);
  }
  for (let i = 0; i < 8; i++) {
    const th = ((i * 4 + 0.5) * TAU) / LAPPETS;
    bellShape(J, J.pm * 0.95, th, c, t);
    const lx = shapeR * Math.cos(th), lz = shapeR * Math.sin(th);
    emit(rotX(lx, shapeY, lz) + cx, rotY(lx, shapeY, lz) + cy, rotZ(lx, shapeY, lz) + J.Z, 0.85 * on * (0.8 + 0.4 * c), J.rim, POINT);
  }
}

function drawCore(J: Jelly, t: number, c: number, on: number, cx: number, cy: number, meanLevel: number) {
  const K = J.core;
  const n = K.b.length;
  const each = (2.4 * (0.4 * J.R) ** 2) / n;
  for (let k = 0; k < n; k++) {
    const fold = K.fold[k] + 0.06 * Math.sin(K.wave[k] - sway(0.8, t)) * K.sin6A[k];
    const r = 0.42 * J.R * K.sinA[k] * fold * (1 - 0.1 * c);
    const ly = J.Hb * (0.38 + 0.36 * K.cosA[k]) * (1 + 0.08 * c);
    const lx = r * Math.cos(K.b[k]), lz = r * Math.sin(K.b[k]);
    const x = rotX(lx, ly, lz) + cx, y = rotY(lx, ly, lz) + cy, z = rotZ(lx, ly, lz) + J.Z;
    tissue(x, y, z, 0.3 * each, MASS, AREA);
    emit(x, y, z, 0.4 * each * (0.45 + 0.5 * c + meanLevel) * (0.25 + 0.9 * K.lobe[k]) * K.speck[k] * on, CORE, AREA);
  }
}

/** 体の上の1点を、過去の時刻の姿勢でたどる */
function bodyRoot(J: Jelly, local: (c: number, tau: number) => V3): Path {
  return (tau, out) => {
    const [lx, ly, lz] = local(at(J.C, tau), tau);
    setRotation(spinAt(J, tau), at(J.roll, tau), J.pitch);
    out[0] = rotX(lx, ly, lz) + at(J.X, tau);
    out[1] = rotY(lx, ly, lz) + at(J.Y, tau);
    out[2] = rotZ(lx, ly, lz) + J.Z;
  };
}

function drawTentacles(J: Jelly, t: number, on: number, spin: number, roll: number) {
  const launch: [number, number][] = J.pulses.filter((p) => t - 3 < p + 0.4 && p + 0.4 <= t).map((p) => [p + 0.4, 0.35]);
  for (const [f, a] of FLASH) if (t - 3 < f + 0.15 && f + 0.15 <= t) launch.push([f + 0.15, 1.2 * a]);
  const N = J.nt;
  for (const [th0, L, ph, thick, amp, curl, inset] of J.seed.tentacles) {
    const cos = Math.cos(th0), sin = Math.sin(th0);
    setRotation(spin, roll, J.pitch);
    const fan = (0.25 + 0.35 * hash01(th0, 7)) * J.fan * (0.4 + (0.6 * (inset - 0.8)) / 0.17);
    const fx = fan * rotX(cos, 0, sin), fy = fan * rotY(cos, 0, sin), fz = fan * rotZ(cos, 0, sin);
    const root = bodyRoot(J, (c, tau) => {
      bellShape(J, J.pm * inset, th0, c, tau);
      return [shapeR * cos, shapeY, shapeR * sin];
    });
    trail(root, (tau, out) => wake(J, tau, out, fx, fy, fz), t, L, 280 + 160 * hash01(th0, 3), N, amp, ph, curl);
    tangents(N);
    const touched = t > 11.5 && t < 12 && Math.cos(th0 - spin) > 0.3;
    for (let i = 0; i < N; i++) {
      const u = Qu[i];
      const j = i * 3;
      const [x, y, z] = [Q[j], Q[j + 1], Q[j + 2]];
      const [tx, ty, tz] = [Qt[j], Qt[j + 1], Qt[j + 2]];
      let run = 0;
      for (const [tl, a] of launch) run += a * gauss(u - (t - tl) * 600, 35);
      let glow = J.tk * 0.1 * Math.exp(-u / 2600) + run * Math.exp(-u / 900);
      if (touched) glow += 1.2 * gauss(u - (0.55 * L * (12 - t)) / 0.5, 35);
      const taper = Qs[i] * (1 - (0.5 * u) / L);
      // 近くで見る触手は太さのある管。両側の壁は線の文字で、芯は明るさで描く
      const ex = camX - x, ey = camY - y, ez = -z;
      let sx = ty * ez - tz * ey, sy = tz * ex - tx * ez, sz = tx * ey - ty * ex;
      const len = Math.hypot(sx, sy, sz) || 1e-9;
      sx /= len;
      sy /= len;
      sz /= len;
      const hw = J.tw * thick * Math.min(1, Math.max(0.04, 1 - (0.85 * u) / L)) ** 1.3;
      const body = taper * (0.75 + 0.25 * Math.sin((TAU * u) / 24 + 7 * ph));
      for (let k = -2; k <= 2; k++) {
        const d = (k / 2) * hw;
        const wall = k === -2 || k === 2 ? 1 : 0;
        const side = wall ? Math.sign(k * sx) : 0;
        tissue(x + d * sx, y + d * sy, z + d * sz, J.tk * 0.3 * body, CLEAR, LINE, 0, wall, tx, ty, side);
        emit(x + d * sx, y + d * sy, z + d * sz, 0.5 * body * glow * on, J.glow, LINE, wall, tx, ty, side);
      }
    }
  }
}

const armP = new Float64Array(17 * 260 * 3);

// 口腕。ふちが波打つ4枚の長い幕
function drawArms(J: Jelly, t: number, on: number, spin: number, roll: number) {
  const { R } = J;
  const N = J.no;
  const nk = 17;
  const stream: Path = (tau, out) => wake(J, tau, out);
  for (const [th0, L, ph] of J.seed.arms) {
    const widthAt = (u: number) => R * J.oralW * (1 - (0.6 * u) / L) * (1 + 0.15 * Math.sin((TAU * 2.3 * u) / L + th0)) + 8;
    const cos = Math.cos(th0), sin = Math.sin(th0);
    const local: V3 = [0.1 * R * cos, 0.12 * J.Hb, 0.1 * R * sin];
    trail(bodyRoot(J, () => local), stream, t, L, 230, N, 0.08, ph, 0);
    setRotation(spin, roll, J.pitch);
    const ox = rotX(cos, 0, sin), oy = rotY(cos, 0, sin), oz = rotZ(cos, 0, sin);
    for (let i = 0; i < N; i++) {
      const k = 0.14 * Qu[i];
      Q[i * 3] += k * ox;
      Q[i * 3 + 1] += k * oy;
      Q[i * 3 + 2] += k * oz;
    }
    tangents(N);
    for (let i = 0; i < N; i++) {
      const u = Qu[i];
      const len = Qs[i] || 1e-9;
      const tx = Qt[i * 3] / len, ty = Qt[i * 3 + 1] / len, tz = Qt[i * 3 + 2] / len;
      const psi = th0 + spin + (TAU * u) / L + 0.3 * Math.sin(sway(0.8, t) + th0);
      let dx = Math.cos(psi), dy = 0, dz = Math.sin(psi);
      const along = dx * tx + dz * tz;
      dx -= along * tx;
      dy -= along * ty;
      dz -= along * tz;
      const dl = Math.hypot(dx, dy, dz) || 1e-9;
      dx /= dl;
      dy /= dl;
      dz /= dl;
      const nx = ty * dz - tz * dy, ny = tz * dx - tx * dz, nz = tx * dy - ty * dx;
      const wid = widthAt(u);
      for (let a = 0; a < nk; a++) {
        const kk = (2 * a) / (nk - 1) - 1;
        const crk = R * (0.1 * Math.abs(kk) ** 1.3 * Math.sin(TAU * ((12 * u) / L + 0.4 * kk) - sway(1.6, t) + th0) + 0.035 * Math.sin((TAU * 37 * u) / L + 5 * kk + th0));
        const p = (a * N + i) * 3;
        armP[p] = Q[i * 3] + kk * wid * dx + crk * nx;
        armP[p + 1] = Q[i * 3 + 1] + kk * wid * dy + crk * ny;
        armP[p + 2] = Q[i * 3 + 2] + kk * wid * dz + crk * nz;
      }
    }
    for (let i = 0; i < N; i++) {
      const u = Qu[i];
      const wid = widthAt(u);
      let wave = 0;
      for (const p of J.pulses) if (t - p - 0.5 > 0 && t - p - 0.5 < 4) wave += gauss(u - (t - p - 0.5) * 300, 60);
      const em = 0.12 + 0.45 * alarm(t) + 0.3 * wave;
      const fade = em * Math.exp(-u / 2500);
      const near = 0.3 + 0.7 * smooth(u / 400);
      for (let a = 0; a < nk; a++) {
        const p = (a * N + i) * 3;
        const x = armP[p], y = armP[p + 1], z = armP[p + 2];
        let mm = (Qs[i] * wid * 2) / nk;
        // 折り目を真横から見る所が明るくなり、幕がレースのように見える
        const a0 = a ? p - N * 3 : p, a1 = a < nk - 1 ? p + N * 3 : p;
        const i0 = i ? p - 3 : p, i1 = i < N - 1 ? p + 3 : p;
        const ax = armP[a1] - armP[a0], ay = armP[a1 + 1] - armP[a0 + 1], az = armP[a1 + 2] - armP[a0 + 2];
        const bx = armP[i1] - armP[i0], by = armP[i1 + 1] - armP[i0 + 1], bz = armP[i1 + 2] - armP[i0 + 2];
        const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
        const vx = camX - x, vy = camY - y;
        const cosv = Math.abs(nx * vx + ny * vy - nz * z) / (Math.sqrt((nx * nx + ny * ny + nz * nz) * (vx * vx + vy * vy + z * z)) || 1e-9);
        mm *= (Math.min(4, Math.max(1, 1 / Math.max(cosv, 0.2))) / 2) ** 1.5 * near;
        const edge = Math.abs((2 * a) / (nk - 1) - 1) > 0.6;
        tissue(x, y, z, 0.22 * mm, FRILL, AREA, 1);
        emit(x, y, z, 0.03 * mm * (edge ? 1 : 0.25) * fade * on, edge ? ARM_EDGE : J.glow, AREA);
      }
    }
  }
}

function drawJelly(J: Jelly, t: number) {
  const c = at(J.C, t);
  const spin = spinAt(J, t);
  const roll = at(J.roll, t);
  const cx = at(J.X, t);
  const cy = at(J.Y, t);
  const on = glowOn(t);
  setRotation(spin, roll, J.pitch);
  const meanLevel = drawBell(J, t, c, on, cx, cy);
  drawRim(J, t, c, on, cx, cy);
  drawCore(J, t, c, on, cx, cy, meanLevel);
  drawTentacles(J, t, on, spin, roll);
  drawArms(J, t, on, spin, roll);
}

// --- 明るさと線の向きから選ぶ文字
const glyphs = (s: string) => Uint8Array.from(s, (c) => GLYPHS.indexOf(c));
const RAMP = glyphs('..··::;=+*#%');
const FRILL_RAMP = glyphs('.,:;~~=*%%#@');
const [G_DOT, G_PLUS, G_STAR, G_DASH, G_SLASH, G_BAR, G_BACK, G_OPEN, G_CLOSE, G_HIGH, G_LOW] = glyphs(".+*-/|\\()'_");

// 画面の端を落とす暗がり
const VIGNETTE = Float32Array.from({ length: CELLS }, (_, i) => {
  const x = ((i % COLS) + 0.5) * CW;
  const y = (Math.floor(i / COLS) + 0.5) * CH + 20;
  return 1 - 0.45 * smooth(Math.hypot((x - W / 2) / (W * 0.62), (y - 620) / (1240 * 0.58)) - 0.25);
});

const ink = planes();

/** 時刻 t の絵を計算する。light が true なら明るい背景に載せる配色にする */
export function composeFrame(t: number, light: boolean): JellyFrame {
  camX = at(CAMX, t) + 6 * Math.sin(sway(0.7, t));
  camY = at(CAMY, t) + 5 * Math.sin(sway(0.53, t) + 1);
  camF = zoom(t);
  for (const buffer of [...E, ...T, ...ink, lineW, lineC, lineS, lineSide, lineY, pointB, frillB]) buffer.fill(0);
  tissueCount = 0;

  drawJelly(JELLY, t);

  for (let k = 0; k < 3; k++) {
    blurNear(E[k], LF[k]);
    blurWide(E[k], LW[k]);
    for (let i = 0; i < CELLS; i++) {
      LF[k][i] += 0.06 * LW[k][i];
      LIT[k][i] = L_CAP * (1 - Math.exp((-K_LIT * LF[k][i]) / L_CAP));
    }
  }
  settleTissue();

  const chars = new Uint8Array(CELLS);
  const strength = new Float32Array(CELLS);
  const beat = Math.floor(t * 8);
  for (let i = 0; i < CELLS; i++) {
    const r = T[0][i] + E[0][i];
    const g = T[1][i] + E[1][i];
    const b = T[2][i] + E[2][i];
    const bm = Math.max(r, g, b);
    const lum = 1 - Math.exp(-GAIN * bm);
    if (!(lum > 0.06 || (lum > 0.015 && hash01(i % COLS, Math.floor(i / COLS), beat) < lum * 9))) continue;
    const step = Math.min(11, Math.floor(lum * 12));
    let char = frillB[i] / bm > 0.5 ? FRILL_RAMP[step] : RAMP[step];
    const lw = lineW[i];
    if (lum > 0.2 && lw / bm > 0.45 && Math.hypot(lineC[i], lineS[i]) / lw > 0.5) {
      const deg = mod((Math.atan2(lineS[i], lineC[i]) * 90) / Math.PI, 180);
      const side = lineSide[i] / lw;
      const fy = lineY[i] / lw;
      switch (Math.floor((deg + 22.5) / 45) % 4) {
        case 0: char = fy < 0.3 ? G_HIGH : fy > 0.68 ? G_LOW : G_DASH; break;
        case 1: char = G_SLASH; break;
        case 2: char = side < -0.4 ? G_OPEN : side > 0.4 ? G_CLOSE : G_BAR; break;
        default: char = G_BACK;
      }
    }
    if (pointB[i] / bm > 0.5) char = lum > 0.72 ? G_STAR : lum > 0.4 ? G_PLUS : G_DOT;
    chars[i] = char;
    strength[i] = lum;
    const gain = 0.1 + 0.95 * lum;
    const white = Math.max(0, lum - 0.8) * 2.2;
    ink[0][i] = Math.min(1, (r / bm) * gain + white);
    ink[1][i] = Math.min(1, (g / bm) * gain + white);
    ink[2][i] = Math.min(1, (b / bm) * gain + white);
  }

  // 文字の色を、配色に合わせて書き出す
  const inkOut = new Uint8ClampedArray(CELLS * 4);
  for (let i = 0, p = 0; i < CELLS; i++, p += 4) {
    const vig = VIGNETTE[i];
    if (light) {
      // 文字のないセルの色は見えない
      if (!chars[i]) continue;
      const lum = strength[i];
      // 明るい所は暗い背景では白く飛ばすが、明るい背景では元の色のまま濃くする
      const hue = lum > 0.8 ? [0, 1, 2].map((k) => T[k][i] + E[k][i]) : [ink[0][i], ink[1][i], ink[2][i]];
      const im = Math.max(hue[0], hue[1], hue[2], 1e-6);
      for (let k = 0; k < 3; k++) inkOut[p + k] = (175 - 105 * lum) * (hue[k] / im) ** 1.8;
      inkOut[p + 3] = 255 * clamp01(0.2 + 1.1 * lum) * vig;
    } else {
      for (let k = 0; k < 3; k++) inkOut[p + k] = 255 * ink[k][i] * vig;
      inkOut[p + 3] = 255;
    }
  }
  return { chars, ink: inkOut };
}
