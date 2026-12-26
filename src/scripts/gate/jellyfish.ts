// クラゲの描画。計算は Worker（jellyfish-sim.ts）で行い、ここでは返ってきた文字と色を canvas に描く。
import { ART_PX, createCanvas, createGlyphLayer, createLoop, isCoarse, isLight, smooth, type GateArt } from './gate-art';
import { COLS, DURATION, GLYPHS, ROWS, type JellyFrame, type JellyRequest } from './jellyfish-format';

const STILL_AT = 9;
const BOOST = 0.9;

export function createJellyfish(canvas: HTMLCanvasElement, reduced: boolean): GateArt {
  const ctx = canvas.getContext('2d')!;
  const text = createGlyphLayer(GLYPHS, COLS, ROWS, 1.6, ART_PX / COLS, ART_PX / ROWS);
  const mask = createCanvas(100, 100);

  let worker: Worker | null = null;
  let waiting = false;
  let running = false;
  let shownAt = 0;
  let startedAt = 0;

  /** 角の丸い形で端へ向かって消し、ページの背景との境目が出ないようにする */
  function buildMask() {
    const g = mask.getContext('2d')!;
    const { width, height } = mask;
    const image = g.createImageData(width, height);
    for (let y = 0, i = 3; y < height; y++) {
      for (let x = 0; x < width; x++, i += 4) {
        const u = Math.abs((2 * (x + 0.5)) / width - 1);
        const v = (2 * (y + 0.5)) / height - 1;
        const d = (u ** 2.6 + Math.abs(v) ** 2.6) ** (1 / 2.6);
        // 上は傘の頂点が近いので、消し始める位置を外側にする
        const from = v < 0 ? 0.52 + 0.2 * ((v * v) / (u * u + v * v)) : 0.52;
        image.data[i] = 255 * (1 - smooth((d - from) / (0.97 - from)));
      }
    }
    g.putImageData(image, 0, 0);
  }

  function paint(frame: JellyFrame, light: boolean) {
    text.paint(frame.chars, new ImageData(new Uint8ClampedArray(frame.ink), COLS, ROWS));

    ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, ART_PX, ART_PX);
    ctx.drawImage(text.canvas, 0, 0);
    if (!light) {
      // 文字の外へ光を広げずに、文字だけを明るくする
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = BOOST;
      ctx.drawImage(text.canvas, 0, 0);
      ctx.globalAlpha = 1;
    }
    ctx.globalCompositeOperation = 'destination-in';
    ctx.drawImage(mask, 0, 0, ART_PX, ART_PX);
  }

  function request(t: number) {
    if (!worker || waiting) return;
    const light = isLight();
    waiting = true;
    worker.onmessage = ({ data }: MessageEvent<JellyFrame>) => {
      waiting = false;
      if (!running) return;
      // 計算の途中で配色が変わったら、その絵は捨てて描き直す
      if (light !== isLight()) request(t);
      else paint(data, light);
    };
    worker.postMessage({ t, light } satisfies JellyRequest);
  }

  const loop = createLoop((now) => {
    // Worker の計算が追いつかない端末では、終わるまで次を頼まない
    if (waiting) return;
    shownAt = ((now - startedAt) / 1000) % DURATION;
    request(shownAt);
  }, isCoarse() ? 15 : 30); // 計算が重いので、スマホでは1秒あたりの枚数を半分にする

  if (reduced) {
    window.addEventListener('vivibio:scheme', () => {
      if (running) request(STILL_AT);
    });
  }

  return {
    start() {
      if (!worker) {
        worker = new Worker(new URL('./jellyfish-worker.ts', import.meta.url), { type: 'module' });
        buildMask();
      }
      running = true;
      canvas.width = ART_PX;
      canvas.height = ART_PX;
      if (reduced) {
        request(STILL_AT);
        return;
      }
      // 止めた所の続きから動かす
      startedAt = performance.now() - shownAt * 1000;
      loop.start();
    },
    stop() {
      running = false;
      loop.stop();
    },
  };
}
