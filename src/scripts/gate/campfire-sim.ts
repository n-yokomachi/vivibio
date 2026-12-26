// 焚き火の炎の計算。描画は campfire.ts で行う。
//
// 小さな2次元の流体計算で炎を作る。
// 薪の縁から燃料（fuel）を出し、浮力で昇らせながら一定の速さで燃え尽きさせる。燃料が残っている所が炎になる。
// 毎フレーム続きを計算し続けるので周期がなく、つなぎ目もない。
import { clamp01, seededRandom, smooth, TAU } from './gate-art';

/** 炎の計算に使う格子。1マスは描画の 5px */
const N = 160;
const PX = 5;
const SIZE = N * N;
const PRESSURE_STEPS = 14;

const RISE = 265; // 浮力（マス/秒²）
const DRAG = 0.9;
const GUST = 210; // 炎を乱す細かい風の強さ
const SWIRL = 20; // 渦を保つ強さ。大きいほど炎が細かく巻く

type Point = readonly [number, number];
/** 炎が出る線。life は燃え尽きるまでの秒数、width は出る線の太さ（マス） */
type Vent = { from: Point; to: Point; life: number; width: number; seed: number; gate: number };

// 位置は 800x800 の描画の座標
const VENTS: Vent[] = [
  // 薪の上の縁
  { from: [165, 668], to: [330, 596], life: 0.75, width: 2.6, seed: 1, gate: 0.05 },
  { from: [310, 602], to: [490, 550], life: 1.75, width: 4, seed: 2, gate: 0.16 },
  { from: [500, 552], to: [612, 512], life: 1, width: 2.8, seed: 3, gate: 0.25 },
  // 薪の下の隙間
  { from: [440, 680], to: [606, 572], life: 0.34, width: 3, seed: 4, gate: 0.15 },
  // 左の奥で時々上がる小さな炎
  { from: [196, 640], to: [262, 604], life: 1, width: 2.8, seed: 5, gate: 0.4 },
];

/** 手前の薪の影。炎はこの後ろに隠れる */
const LOGS: { from: Point; to: Point; r0: number; r1: number }[] = [
  { from: [150, 712], to: [360, 640], r0: 14, r1: 30 },
  { from: [360, 640], to: [606, 536], r0: 30, r1: 11 },
  { from: [350, 640], to: [372, 730], r0: 26, r1: 24 },
];

function segment([ax, ay]: Point, [bx, by]: Point, x: number, y: number) {
  const dx = bx - ax;
  const dy = by - ay;
  const s = clamp01(((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy));
  return { s, d: Math.hypot(x - ax - s * dx, y - ay - s * dy) };
}

/** 薪に隠れずに見える割合（0〜1） */
export function behindLogs(x: number, y: number) {
  let open = 1;
  for (const { from, to, r0, r1 } of LOGS) {
    const { s, d } = segment(from, to, x, y);
    const rough = 3 * Math.sin(x * 0.11 + 1.7) + 2 * Math.sin(x * 0.31 + y * 0.2);
    open = Math.min(open, smooth((d - (r0 + (r1 - r0) * s) - rough) / 7 + 0.5));
  }
  return open;
}

/** なめらかに変わる1次元の揺らぎ（およそ -1〜1）。周期が割り切れない波を重ねて繰り返しを避ける */
const drift = (t: number, seed: number) =>
  0.5 * Math.sin(1.31 * t + seed * 12.9) + 0.3 * Math.sin(2.93 * t + seed * 78.2) + 0.2 * Math.sin(6.17 * t + seed * 37.7);

export type Spark = { x: number; y: number; vx: number; vy: number; age: number; life: number };

export function createFire() {
  const rng = seededRandom(77);
  let u = new Float32Array(SIZE);
  let v = new Float32Array(SIZE);
  let fuel = new Float32Array(SIZE);
  // 炎の中の明るい筋。出た時の濃淡が流れに引き伸ばされて筋になる
  let hot = new Float32Array(SIZE);
  let next = [new Float32Array(SIZE), new Float32Array(SIZE), new Float32Array(SIZE), new Float32Array(SIZE)];
  const pressure = new Float32Array(SIZE);
  const div = new Float32Array(SIZE);
  const curl = new Float32Array(SIZE);
  const sparks: Spark[] = [];
  let time = 0;

  // 燃料が出るマスと、その強さ・線の上の位置を先に求めておく
  const sources = VENTS.flatMap((vent) => {
    const cells: { i: number; s: number; near: number; vent: Vent }[] = [];
    for (let y = 1; y < N - 1; y++) {
      for (let x = 1; x < N - 1; x++) {
        const { s, d } = segment(vent.from, vent.to, (x + 0.5) * PX, (y + 0.5) * PX);
        const near = 1 - d / PX / vent.width;
        if (near > 0) cells.push({ i: y * N + x, s, near, vent });
      }
    }
    return cells;
  });

  function emit(dt: number) {
    for (const { i, s, near, vent } of sources) {
      const k = vent.seed;
      // 線に沿って流れる濃淡で、火元をまだらに息づかせる
      const flow =
        0.5 +
        0.28 * Math.sin(s * 9 + 2.7 * time + k) * Math.sin(3.9 * time - s * 5 + 2 * k) +
        0.22 * Math.sin(s * 23 - 7.3 * time + 3 * k) +
        0.3 * drift(time * 0.9, k);
      const on = smooth((flow - vent.gate) / 0.35) * smooth(near * 2.2);
      const amount = vent.life * (0.55 + 0.45 * flow) * on;
      if (amount > fuel[i]) fuel[i] += (amount - fuel[i]) * Math.min(1, dt * 22);
      const streak = Math.sin(s * 31 + 5.1 * time + 4 * Math.sin(1.7 * time + k)) * Math.sin(s * 13 - 3.3 * time + 2 * k);
      const heat = clamp01(0.45 + 0.9 * streak) * on;
      hot[i] += (heat - hot[i]) * Math.min(1, dt * 18);
    }
  }

  function forces(dt: number) {
    const keep = Math.exp(-DRAG * dt);
    const breeze = 9 * drift(time * 0.45, 9);
    for (let y = 1; y < N - 1; y++) {
      for (let x = 1; x < N - 1; x++) {
        const i = y * N + x;
        curl[i] = 0.5 * (v[i + 1] - v[i - 1] - u[i + N] + u[i - N]);
      }
    }
    for (let y = 2; y < N - 2; y++) {
      for (let x = 2; x < N - 2; x++) {
        const i = y * N + x;
        const gx = Math.abs(curl[i + 1]) - Math.abs(curl[i - 1]);
        const gy = Math.abs(curl[i + N]) - Math.abs(curl[i - N]);
        const pull = (SWIRL * curl[i] * dt) / (Math.hypot(gx, gy) + 1e-3);
        const lift = Math.min(1, fuel[i] * 2.5);
        let du = gy * pull;
        let dv = -gx * pull;
        if (lift > 0) {
          // 大小2つの渦の模様を、炎と一緒に昇らせながら当てる
          const y1 = y * 0.2 + time * 9;
          const y2 = y * 0.47 + time * 25;
          const g1 = Math.cos(x * 0.23 + 2 * Math.sin(time * 0.9)) * Math.cos(y1 + 0.6 * Math.sin(x * 0.07 + time));
          const g2 = Math.cos(x * 0.53 + 3 * Math.sin(time * 1.3)) * Math.cos(y2 + Math.sin(x * 0.19 - time));
          du += (breeze + GUST * (g1 + 0.8 * g2)) * lift * dt;
          dv -= RISE * lift * (1 + 0.45 * g2) * dt;
        }
        u[i] = u[i] * keep + du;
        v[i] = v[i] * keep + dv;
      }
    }
  }

  /** 速度から湧き出しを除いて、渦を巻く流れにする */
  function project() {
    for (let y = 1; y < N - 1; y++) {
      for (let x = 1; x < N - 1; x++) {
        const i = y * N + x;
        div[i] = 0.5 * (u[i + 1] - u[i - 1] + v[i + N] - v[i - N]);
      }
    }
    for (let k = 0; k < PRESSURE_STEPS; k++) {
      for (let color = 0; color < 2; color++) {
        for (let y = 1; y < N - 1; y++) {
          for (let x = 1 + ((y + color) & 1); x < N - 1; x += 2) {
            const i = y * N + x;
            const p = 0.25 * (pressure[i - 1] + pressure[i + 1] + pressure[i - N] + pressure[i + N] - div[i]);
            pressure[i] += 1.6 * (p - pressure[i]);
          }
        }
      }
    }
    for (let y = 1; y < N - 1; y++) {
      for (let x = 1; x < N - 1; x++) {
        const i = y * N + x;
        u[i] -= 0.5 * (pressure[i + 1] - pressure[i - 1]);
        v[i] -= 0.5 * (pressure[i + N] - pressure[i - N]);
      }
    }
  }

  /** 流れに乗せて運ぶ */
  function advect(dt: number) {
    const [nu, nv, nf, nh] = next;
    for (let y = 1; y < N - 1; y++) {
      for (let x = 1; x < N - 1; x++) {
        const i = y * N + x;
        // 流れの中間点の速さで戻ると、渦の形が崩れにくい
        const mx = Math.min(N - 2, Math.max(0, x - 0.5 * dt * u[i]));
        const my = Math.min(N - 2, Math.max(0, y - 0.5 * dt * v[i]));
        const m = (my | 0) * N + (mx | 0);
        const fx = mx - (mx | 0);
        const fy = my - (my | 0);
        const at = (f: Float32Array, j: number, a: number, b: number) =>
          (f[j] * (1 - a) + f[j + 1] * a) * (1 - b) + (f[j + N] * (1 - a) + f[j + N + 1] * a) * b;
        const px = Math.min(N - 1.01, Math.max(0, x - dt * at(u, m, fx, fy)));
        const py = Math.min(N - 1.01, Math.max(0, y - dt * at(v, m, fx, fy)));
        const j = Math.min(N - 2, py | 0) * N + Math.min(N - 2, px | 0);
        const a = px - (px | 0);
        const b = py - (py | 0);
        nu[i] = at(u, j, a, b);
        nv[i] = at(v, j, a, b);
        nf[i] = Math.max(0, at(fuel, j, a, b) - dt);
        // 流れがこすれ合う所は明るい筋になる
        const h = at(hot, j, a, b);
        const shear = Math.min(1, Math.abs(curl[i]) / 26);
        nh[i] = h + (shear * shear - 0.12 - 0.25 * h) * 2.4 * dt;
        if (nh[i] < 0) nh[i] = 0;
        else if (nh[i] > 1) nh[i] = 1;
      }
    }
    const old = [u, v, fuel, hot];
    [u, v, fuel, hot] = next;
    next = old;
  }

  function moveSparks(dt: number) {
    if (sparks.length < 9 && rng() < dt * 3.2) {
      const x = 250 + 330 * rng();
      sparks.push({ x, y: 600 - (x - 250) * 0.24, vx: 60 * (rng() - 0.5), vy: -120 - 160 * rng(), age: 0, life: 0.9 + 1.5 * rng() });
    }
    for (let k = sparks.length - 1; k >= 0; k--) {
      const s = sparks[k];
      s.age += dt;
      const i = Math.min(N - 1, Math.max(0, (s.y / PX) | 0)) * N + Math.min(N - 1, Math.max(0, (s.x / PX) | 0));
      const pull = Math.min(1, 3 * dt);
      s.vx += (u[i] * PX * 0.8 + 50 * Math.sin(5 * s.age + s.life * TAU) - s.vx) * pull;
      s.vy += (Math.min(-90, v[i] * PX * 0.8) - s.vy) * pull;
      s.x += s.vx * dt;
      s.y += s.vy * dt;
      if (s.age > s.life || s.y < 0) sparks.splice(k, 1);
    }
  }

  return {
    sparks,
    get time() {
      return time;
    },
    step(dt: number) {
      time += dt;
      emit(dt);
      forces(dt);
      project();
      advect(dt);
      moveSparks(dt);
    },
    /** 描画の座標での炎の明るさ（0〜1） */
    light(x: number, y: number) {
      const gx = Math.min(N - 1.01, Math.max(0, x / PX - 0.5));
      const gy = Math.min(N - 1.01, Math.max(0, y / PX - 0.5));
      const i = (gy | 0) * N + (gx | 0);
      const a = gx - (gx | 0);
      const b = gy - (gy | 0);
      const mix = (f: Float32Array) => (f[i] * (1 - a) + f[i + 1] * a) * (1 - b) + (f[i + N] * (1 - a) + f[i + N + 1] * a) * b;
      const body = mix(fuel);
      if (body < 0.012) return 0;
      const h = mix(hot);
      return smooth(body / 0.13) * (0.27 + 0.2 * smooth(body / 0.9) + 0.42 * h + 0.42 * smooth((h - 0.35) / 0.4));
    },
  };
}
