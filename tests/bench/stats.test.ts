import { describe, it, expect } from 'vitest';
import { quantile, summarize, summarizeFrames } from '../../bench/stats.mjs';

describe('bench stats', () => {
  it('nearest-rank の分位点（入力は並べ替えない）', () => {
    const values = [5, 1, 4, 2, 3];
    expect(quantile(values, 0.5)).toBe(3);
    expect(quantile(values, 0.95)).toBe(5);
    expect(quantile([10, 20], 0.5)).toBe(10);
    expect(quantile([], 0.5)).toBeNull();
    expect(values).toEqual([5, 1, 4, 2, 3]);
  });

  it('超過率はしきい値より大きい標本の割合', () => {
    expect(summarize([10, 16.7, 20, 30], 16.7)).toEqual({ n: 4, p50: 16.7, p95: 30, max: 30, overRate: 0.5 });
  });

  it('処理時間は入力と rAF の合算', () => {
    const s = summarizeFrames([{ input: 2, raf: 3, interval: 16.7 }]);
    expect(s.processing.p50).toBe(5);
    expect(s.interval.overRate).toBe(0);
  });
});
