import { Page, MindMapNode, Edge } from '../types';
import * as pageRepo from '../data/page-repo';
import * as nodeRepo from '../data/node-repo';
import * as edgeRepo from '../data/edge-repo';
import * as eventlogRepo from '../data/eventlog-repo';
import { MediaManager } from '../media';
import { createWelcomeDemoPage } from '../data/demo-data';

export type Listener<T> = (state: T) => void;

export interface AppState {
  pages: Page[];
  pageSummaries: Array<{ page: Page; nodeCount: number; nodeTexts: string[] }>;
  nodes: MindMapNode[];
  edges: Edge[];
  currentPageId: string | null;
  selectedNodeId: string | null;
  playbackTime: string | null;
  syncStatus: { status: 'idle' | 'syncing' | 'authenticated' | 'error' | 'offline'; msg?: string };
  // ページデータの版。reloadPageData のたびに +1 する（タイムライン再生範囲・再構成の再計算契機）
  dataVersion: number;
}

// getState()/購読者へ公開する読み取り専用ビュー。
// 配列・スカラーを readonly にし、ストア外からの状態ミューテーションをコンパイル時に禁止する。
// なお保証は浅い（トップレベルの再代入・push 等を防ぐ）。要素オブジェクト内部
// （例: nodes[i].text）の変更は型では防げないため、ストア外で書き換えないこと。
export type ReadonlyAppState = {
  readonly pages: readonly Page[];
  readonly pageSummaries: readonly { page: Page; nodeCount: number; nodeTexts: string[] }[];
  readonly nodes: readonly MindMapNode[];
  readonly edges: readonly Edge[];
  readonly currentPageId: string | null;
  readonly selectedNodeId: string | null;
  readonly playbackTime: string | null;
  readonly syncStatus: { readonly status: AppState['syncStatus']['status']; readonly msg?: string };
  readonly dataVersion: number;
};

export class AppStore {
  private state: AppState = {
    pages: [],
    pageSummaries: [],
    nodes: [],
    edges: [],
    currentPageId: null,
    selectedNodeId: null,
    playbackTime: null,
    syncStatus: { status: 'idle' },
    dataVersion: 0
  };

  private listeners = new Set<Listener<ReadonlyAppState>>();

  public getState(): ReadonlyAppState {
    return this.state;
  }

  public subscribe(listener: Listener<ReadonlyAppState>): () => void {
    this.listeners.add(listener);
    // 即座に現在の状態を通知する
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // セレクタで選んだ値が変化したときだけ listener を呼ぶ購読。
  // subscribe() は登録時に即時発火するため、初回は必ず1回呼ばれる（prev は undefined）。
  public subscribeSelector<T>(
    selector: (s: ReadonlyAppState) => T,
    listener: (value: T, prev: T | undefined) => void,
    isEqual: (a: T, b: T) => boolean = Object.is
  ): () => void {
    let prev: T | undefined;
    let hasPrev = false;
    return this.subscribe((state) => {
      const next = selector(state);
      if (!hasPrev || !isEqual(prev as T, next)) {
        const old = hasPrev ? prev : undefined;
        prev = next;
        hasPrev = true;
        listener(next, old);
      }
    });
  }

  private notify() {
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  // 初期化処理
  public async initialize() {
    this.state.pages = await pageRepo.getAllPages();
    this.state.pageSummaries = await pageRepo.getPageSummaries();
    
    if (this.state.pages.length > 0) {
      this.state.currentPageId = this.state.pages[0].pageId;
    } else {
      // リッチな初期ウェルカムデモページの作成
      const demoPageId = await createWelcomeDemoPage();
      this.state.pages = await pageRepo.getAllPages();
      this.state.pageSummaries = await pageRepo.getPageSummaries();
      this.state.currentPageId = demoPageId;
    }
    this.state.selectedNodeId = null;
    this.state.playbackTime = null;
    if (this.state.currentPageId) {
      await this.reloadPageData(this.state.currentPageId);
    }
  }

  // ページデータの再読み込みと画像 Blob URL 解決
  public async reloadPageData(pageId: string) {
    const rawNodes = await nodeRepo.getNodesByPage(pageId);
    const edges = await edgeRepo.getEdgesByPage(pageId);

    // 画像の Local Blob URL を復元して適用
    const nodes: MindMapNode[] = [];
    for (const node of rawNodes) {
      const clonedNode = { ...node };
      if (node.media.hasImage && node.media.imageRef) {
        const blobUrl = await MediaManager.loadAndCreateImageURL(node.media.imageRef);
        if (blobUrl) {
          clonedNode.media = {
            ...node.media,
            imageRef: blobUrl
          };
        }
      }
      nodes.push(clonedNode);
    }

    this.state.nodes = nodes;
    this.state.edges = edges;
    this.state.dataVersion++;
    
    // データが再読み込みされたらページサマリーも更新する (ノード数が変わるため)
    this.state.pageSummaries = await pageRepo.getPageSummaries();
    
    this.notify();
  }

  // ページ一覧のリロード
  public async reloadPages(selectedPageId: string | null = null) {
    this.state.pages = await pageRepo.getAllPages();
    this.state.pageSummaries = await pageRepo.getPageSummaries();
    if (selectedPageId) {
      this.state.currentPageId = selectedPageId;
    } else if (this.state.pages.length > 0) {
      if (!this.state.currentPageId || !this.state.pages.some(p => p.pageId === this.state.currentPageId)) {
        this.state.currentPageId = this.state.pages[0].pageId;
      }
    } else {
      this.state.currentPageId = null;
    }
    
    if (this.state.currentPageId) {
      await this.reloadPageData(this.state.currentPageId);
    } else {
      this.state.nodes = [];
      this.state.edges = [];
      this.state.selectedNodeId = null;
      this.state.dataVersion++;
      this.notify();
    }
  }

  // ページ選択
  public async selectPage(pageId: string) {
    this.state.currentPageId = pageId;
    this.state.selectedNodeId = null;
    this.state.playbackTime = null;
    await this.reloadPageData(pageId);
  }

  // 新規ページ作成
  public async createPage(title: string): Promise<string> {
    const newPage = await pageRepo.createPage(title);
    const root = await nodeRepo.createNode({
      pageId: newPage.pageId,
      text: '中心テーマ',
      media: {
        hasImage: false,
        imageRef: '',
        hasAudio: false,
        audioRef: ''
      },
      position: { x: 0, y: 0 }
    });
    // タイムライン再現のため、ルートノードの作成も履歴に残す（Issue #9）
    await eventlogRepo.addHistory({
      pageId: newPage.pageId,
      timestamp: root.createdAt,
      action: 'create_node',
      payload: { node: root, parentNodeId: null }
    });
    await this.reloadPages(newPage.pageId);
    return newPage.pageId;
  }

  // ページ複製
  public async clonePage(pageId: string): Promise<string> {
    const cloned = await pageRepo.clonePage(pageId);
    await this.reloadPages(cloned.pageId);
    return cloned.pageId;
  }

  // ページインポート
  public async importPage(jsonContent: string): Promise<string> {
    const importedPageId = await pageRepo.importPageJSON(jsonContent);
    await this.reloadPages(importedPageId);
    return importedPageId;
  }

  // ページ削除
  public async deletePage(pageId: string) {
    await pageRepo.deletePage(pageId);
    const wasActive = this.state.currentPageId === pageId;
    
    await this.reloadPages();
    
    if (wasActive && this.state.currentPageId) {
      await this.selectPage(this.state.currentPageId);
    }
  }

  // 選択ノードの更新
  public setSelectedNodeId(nodeId: string | null) {
    if (this.state.selectedNodeId !== nodeId) {
      this.state.selectedNodeId = nodeId;
      this.notify();
    }
  }

  // 再生タイムラインフィルターの更新
  public setPlaybackTime(time: string | null) {
    if (this.state.playbackTime !== time) {
      this.state.playbackTime = time;
      this.notify();
    }
  }

  // Google Drive 同期状態の更新
  public setSyncStatus(status: AppState['syncStatus']['status'], msg?: string) {
    this.state.syncStatus = { status, msg };
    this.notify();
  }
}

// シングルトンインスタンスのエクスポート
export const store = new AppStore();
