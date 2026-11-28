/**
 * スライダーの現在時刻を Store に渡す値へ変換する（Issue #9）。
 * 右端（currentTime >= maxTime）だけを現在表示（null）とし、その手前は 1ms 前でも指定時刻を再生する。
 * 以前は右端から 1 秒以内を現在表示にしていたため、範囲の最後の 1 秒にある操作（最新の編集・削除・
 * 画像の差し替え）が、指定時刻より前なのに先に表示されていた。
 */
export function playbackTimeFor(currentTime: number, maxTime: number): string | null {
  return currentTime >= maxTime ? null : new Date(currentTime).toISOString();
}
