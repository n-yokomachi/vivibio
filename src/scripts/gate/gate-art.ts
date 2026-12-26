// 入口のアート（焚き火、クラゲ）に共通の型と道具。

export type GateArt = {
  /** 今の時刻の絵から動かし始める。動きを減らす設定では静止画を1枚だけ描く */
  start: () => void;
  stop: () => void;
};

export const TAU = Math.PI * 2;

// キャンバスは CSS の2倍の解像度で固定する。dpr が1の画面でも2倍で描くと、細かい文字がつぶれにくい
export const ART_PX = 800;

/** スマホなど指で操作する端末か。描画の負荷を抑えるのに使う */
export const isCoarse = () => window.matchMedia('(pointer: coarse)').matches;

export const isLight = () => document.documentElement.dataset.scheme === 'light';

export const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

export const smooth = (v: number) => {
  const x = clamp01(v);
  return x * x * (3 - 2 * x);
};

/** 種から決まる乱数（mulberry32）。毎回同じ並びになる */
export function seededRandom(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function createCanvas(width: number, height: number) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

/** 等幅の文字を cols x rows のセルに並べ、セルごとの色で塗る層。大きさは ART_PX 四方 */
export function createGlyphLayer(glyphs: string, cols: number, rows: number, fontScale: number, cellW: number, cellH: number) {
  const canvas = createCanvas(ART_PX, ART_PX);
  const ctx = canvas.getContext('2d')!;
  ctx.imageSmoothingEnabled = false;
  const cells = createCanvas(cols, rows);
  const cellsCtx = cells.getContext('2d')!;

  // 毎回 fillText すると遅いので、白い文字を1枚に並べておいて写す
  const atlasW = Math.ceil(cellW) + 4;
  const atlasH = Math.ceil(cellH) + 6;
  const atlas = createCanvas(atlasW * glyphs.length, atlasH);
  const g = atlas.getContext('2d')!;
  g.fillStyle = '#fff';
  g.font = `${cellW * fontScale}px Consolas, "DejaVu Sans Mono", Menlo, monospace`;
  g.textAlign = 'center';
  [...glyphs].forEach((char, i) => g.fillText(char, (i + 0.5) * atlasW, 3 + cellH * 0.78));

  return {
    canvas,
    /** chars は glyphs の番号（0 は空白）、ink はセルごとの色 */
    paint(chars: Uint8Array, ink: ImageData) {
      cellsCtx.putImageData(ink, 0, 0);
      ctx.globalCompositeOperation = 'source-over';
      ctx.clearRect(0, 0, ART_PX, ART_PX);
      for (let row = 0, i = 0; row < rows; row++) {
        for (let col = 0; col < cols; col++, i++) {
          if (!chars[i]) continue;
          ctx.drawImage(atlas, chars[i] * atlasW, 0, atlasW, atlasH, (col + 0.5) * cellW - atlasW / 2, row * cellH - 3, atlasW, atlasH);
        }
      }
      ctx.globalCompositeOperation = 'source-in';
      ctx.drawImage(cells, 0, 0, cols * cellW, rows * cellH);
    },
  };
}

/** 1秒あたりの枚数を fps に間引いた描画ループ。タブが隠れている間は rAF が呼ばれないので描画も止まる */
export function createLoop(render: (now: number) => void, fps = 30) {
  let raf = 0;
  let last = 0;
  const tick = (now: number) => {
    raf = requestAnimationFrame(tick);
    // 画面の更新の間隔にちょうど合うよう、判定に少し余裕を持たせる
    if (now - last < 1000 / fps - 4) return;
    last = now;
    render(now);
  };
  return {
    start() {
      cancelAnimationFrame(raf);
      last = 0;
      raf = requestAnimationFrame(tick);
    },
    stop() {
      cancelAnimationFrame(raf);
      raf = 0;
    },
  };
}
