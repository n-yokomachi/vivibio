// クラゲの計算（Worker）と描画（画面側）で受け渡す形。計算側を読み込まずに使えるよう分けている

// 左右の6文字ずつは、端を背景へ溶かすための余白
export const COLS = 120;
export const ROWS = 75;
/** 動きが1周する長さ（秒） */
export const DURATION = 20;
/** 使う文字。chars はこの番号で、0 は空白 */
export const GLYPHS = " .·:;=+*#%,~@-/|\\()'_`";

export type JellyRequest = { t: number; light: boolean };
/** ink は文字の色（セルごとの RGBA） */
export type JellyFrame = { chars: Uint8Array; ink: Uint8ClampedArray };
