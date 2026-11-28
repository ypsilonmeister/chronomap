import type { ReplayNode } from '../domain/replay';
import type { MindMapNode } from '../types';

/**
 * 拡大表示に使う画像の出どころを決める（Issue #9）。
 * - 再生中: Canvas が描いている再構成スナップショットの URL をそのまま使う。DB の現行 Blob は読まない
 *   （スナップショット構築後に画像が差し替えられると、当時の版と別の画像を出してしまうため）。
 *   当時の版と一致しない（available 以外の）画像は拡大しない。
 * - 現在表示: 従来どおり DB の現行 Blob を優先する。
 */
export function resolveViewerSource(
  node: Pick<MindMapNode, 'media'> & Partial<Pick<ReplayNode, 'imageStatus'>>,
  inPlayback: boolean
): { kind: 'none' } | { kind: 'snapshot'; src: string } | { kind: 'current'; src: string } {
  if (!node.media.hasImage || !node.media.imageRef) return { kind: 'none' };
  if (!inPlayback) return { kind: 'current', src: node.media.imageRef };
  if (node.imageStatus !== undefined && node.imageStatus !== 'available') return { kind: 'none' };
  return { kind: 'snapshot', src: node.media.imageRef };
}
