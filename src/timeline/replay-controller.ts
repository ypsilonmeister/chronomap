import { store } from '../app/store';
import * as nodeRepo from '../data/node-repo';
import * as edgeRepo from '../data/edge-repo';
import * as eventlogRepo from '../data/eventlog-repo';
import * as imageRepo from '../data/image-repo';
import { buildTimelineIndex, timelineRange } from '../domain/replay';
import type { MindMapCanvas } from '../canvas';
import { PlaybackManager, legacyRangeFromState } from '../playback';

/**
 * タイムライン時点再現（Issue #9）の接続層。
 * (ページ, データ版) が変わるたびに IndexedDB から削除済みを含む全データと履歴を読み、
 * 純粋関数 buildTimelineIndex でインデックスを作って Canvas と Playback に渡す。
 */
export class ReplayController {
  private token = 0;
  /** このコントローラが作った Blob URL（削除済みノードの画像用）。次の構築時に revoke する */
  private ownedUrls: string[] = [];

  constructor(
    private canvas: MindMapCanvas,
    private playback: PlaybackManager
  ) {}

  public async refresh(pageId: string | null): Promise<void> {
    const token = ++this.token;

    if (!pageId) {
      this.canvas.setReplay(null, null);
      this.releaseUrls();
      return;
    }

    const created: string[] = [];
    try {
      const [nodes, edges, history, keys] = await Promise.all([
        nodeRepo.getAllNodesByPage(pageId),
        edgeRepo.getAllEdgesByPage(pageId),
        eventlogRepo.getHistoryByPage(pageId),
        imageRepo.getAllImageKeys(),
      ]);
      if (token !== this.token) return;

      const availableImageKeys = new Set(keys);
      const index = buildTimelineIndex({ nodes, edges, history, availableImageKeys });

      // 永続キー（img-…）→ 表示用 Blob URL。生存ノードは store が解決済みの URL を再利用する
      const urlMap = new Map<string, string>();
      const state = store.getState();
      if (state.currentPageId === pageId) {
        const dbById = new Map(nodes.map((n) => [n.id, n]));
        for (const live of state.nodes) {
          const key = dbById.get(live.id)?.media.imageRef;
          if (key && key.startsWith('img-') && live.media.imageRef && live.media.imageRef !== key) {
            urlMap.set(key, live.media.imageRef);
          }
        }
      }
      for (const n of nodes) {
        const key = n.media?.imageRef;
        if (!n.media?.hasImage || !key || !key.startsWith('img-') || urlMap.has(key) || !availableImageKeys.has(key)) continue;
        const blob = await imageRepo.getImage(key);
        if (blob) {
          const url = URL.createObjectURL(blob);
          created.push(url);
          urlMap.set(key, url);
        }
      }
      if (token !== this.token) {
        created.forEach((u) => URL.revokeObjectURL(u));
        return;
      }

      if (index.diagnostics.dropped > 0 || index.diagnostics.unresolved > 0) {
        console.info('[replay] diagnostics', index.diagnostics);
      }

      this.canvas.setReplay(pageId, index, urlMap);
      this.releaseUrls();
      this.ownedUrls = created;
      this.playback.setRange(timelineRange(index), index.mode);
    } catch (err) {
      created.forEach((u) => URL.revokeObjectURL(u));
      if (token !== this.token) return;
      console.error('[replay] タイムラインの再構成に失敗しました。作成時刻フィルターで表示します。', err);
      this.canvas.setReplay(null, null);
      this.releaseUrls();
      this.playback.setRange(legacyRangeFromState(store.getState()), 'legacy');
    }
  }

  private releaseUrls() {
    for (const u of this.ownedUrls) URL.revokeObjectURL(u);
    this.ownedUrls = [];
  }
}
