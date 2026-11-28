import { describe, it, expect } from 'vitest';
import { resolveViewerSource } from '../../src/ui/image-viewer-source';

const media = (imageRef: string, hasImage = true) => ({ hasImage, imageRef, hasAudio: false, audioRef: '' });

describe('resolveViewerSource（再生中の画像拡大・レビュー指摘 #3）', () => {
  it('再生中で available なら、スナップショットの URL をそのまま使い DB の現行 Blob は読まない', () => {
    expect(resolveViewerSource({ media: media('blob:old'), imageStatus: 'available' }, true))
      .toEqual({ kind: 'snapshot', src: 'blob:old' });
  });

  it('再生中で available 以外（lost / unknown / none）は拡大しない', () => {
    for (const imageStatus of ['lost', 'unknown', 'none'] as const) {
      expect(resolveViewerSource({ media: media('blob:x'), imageStatus }, true)).toEqual({ kind: 'none' });
    }
  });

  it('再生中のレガシーモード（imageStatus なし）は表示中の URL を使う', () => {
    expect(resolveViewerSource({ media: media('blob:live') }, true)).toEqual({ kind: 'snapshot', src: 'blob:live' });
  });

  it('現在表示では従来どおり DB の現行 Blob を優先する', () => {
    expect(resolveViewerSource({ media: media('blob:live') }, false)).toEqual({ kind: 'current', src: 'blob:live' });
  });

  it('画像が無い・参照が空なら拡大しない', () => {
    expect(resolveViewerSource({ media: media('', true), imageStatus: 'available' }, true)).toEqual({ kind: 'none' });
    expect(resolveViewerSource({ media: media('blob:x', false) }, false)).toEqual({ kind: 'none' });
  });
});
