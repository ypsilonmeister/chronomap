import { describe, it, expect } from 'vitest';
import { playbackTimeFor } from '../../src/timeline/timeline-end';

describe('playbackTimeFor（右端判定・レビュー指摘 #1）', () => {
  const max = Date.parse('2026-01-01T00:00:10.000Z');

  it('右端ちょうど（と、それを越えた値）だけが現在表示（null）になる', () => {
    expect(playbackTimeFor(max, max)).toBeNull();
    expect(playbackTimeFor(max + 1, max)).toBeNull();
  });

  it('右端の 500ms 前・1ms 前は指定時刻を再生する（現在表示に切り替えない）', () => {
    expect(playbackTimeFor(max - 500, max)).toBe('2026-01-01T00:00:09.500Z');
    expect(playbackTimeFor(max - 1, max)).toBe('2026-01-01T00:00:09.999Z');
  });
});
