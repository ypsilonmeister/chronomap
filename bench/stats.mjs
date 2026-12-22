// 分位点（nearest-rank）と集計の純粋関数

export function quantile(values, q) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)];
}

export function summarize(values, threshold) {
  return {
    n: values.length,
    p50: quantile(values, 0.5),
    p95: quantile(values, 0.95),
    max: values.length ? Math.max(...values) : null,
    overRate: values.length ? values.filter((v) => v > threshold).length / values.length : null,
  };
}

/** 間隔は 16.7ms 刻みに寄るので、超過判定には余裕を持たせる */
export const PROCESSING_THRESHOLD_MS = 16.7;
export const INTERVAL_THRESHOLD_MS = 17.5;

/** frames: { input, raf, interval }[] */
export function summarizeFrames(frames) {
  return {
    processing: summarize(frames.map((f) => f.input + f.raf), PROCESSING_THRESHOLD_MS),
    input: summarize(frames.map((f) => f.input), PROCESSING_THRESHOLD_MS),
    raf: summarize(frames.map((f) => f.raf), PROCESSING_THRESHOLD_MS),
    interval: summarize(frames.map((f) => f.interval), INTERVAL_THRESHOLD_MS),
  };
}
