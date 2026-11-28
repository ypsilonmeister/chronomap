import { createIcons, Plus, Search, CloudLightning, Menu, Undo2, Redo2, Sparkles, HelpCircle, Play, Pause, Edit3, Mic, Image, Trash2, X, Download, Upload, FileText, FileCode } from 'lucide';
import { MindMapNode } from './types';
import { MindMapCanvas } from './canvas';
import { CommandStack, AddNodeCommand, MoveNodeCommand, DeleteNodeCommand, InsertNodeOnEdgeCommand } from './history';
import { ShortcutManager } from './shortcuts';
import { SidebarManager } from './sidebar';
import { MediaManager } from './media';
import { RadialMenuManager } from './radial-menu';
import { PlaybackManager } from './playback';
import { ReplayController } from './timeline/replay-controller';
import { GoogleDriveSyncManager } from './sync';
import { store } from './app/store';
import { isRootNode } from './domain/graph';
import { calculateChildNodePosition, calculateSiblingNodePosition } from './domain/node-placement';

// Controllers
import { NodeEditorController } from './ui/node-editor';
import { PageController } from './ui/page-controller';
import { SyncController } from './ui/sync-controller';
import { ImageViewerController } from './ui/image-viewer';
import { ExportImportController } from './ui/export-import-controller';
import { NodeColorController } from './ui/node-color-controller';


function initIcons() {
  createIcons({
    icons: { Plus, Search, CloudLightning, Menu, Undo2, Redo2, Sparkles, HelpCircle, Play, Pause, Edit3, Mic, Image, Trash2, X, Download, Upload, FileText, FileCode }
  });
}


document.addEventListener('DOMContentLoaded', async () => {
  // DOM Elements Cache
  const undoBtn = document.getElementById('undo-btn') as HTMLButtonElement;
  const redoBtn = document.getElementById('redo-btn') as HTMLButtonElement;
  const alignBtn = document.getElementById('align-btn') as HTMLButtonElement;
  const currentPageTitleInput = document.getElementById('current-page-title') as HTMLInputElement;
  const zoomLevelSpan = document.getElementById('zoom-level') as HTMLSpanElement;
  const zoomFitBtn = document.getElementById('zoom-fit-btn') as HTMLButtonElement;
  const zoomResetBtn = document.getElementById('zoom-reset-btn') as HTMLButtonElement;
  const recordingToast = document.getElementById('recording-toast') as HTMLDivElement;
  const stopRecordingBtn = document.getElementById('stop-recording-btn') as HTMLButtonElement;
  const syncBtn = document.getElementById('sync-btn') as HTMLButtonElement;
  const syncStatusText = document.getElementById('sync-status-text') as HTMLSpanElement;

  initIcons();

  // Canvas
  const canvasManager = new MindMapCanvas('mindmap-canvas');
  canvasManager.resize();
  window.addEventListener('resize', () => canvasManager.resize());

  // Undo/Redo
  const commandStack = new CommandStack(() => {
    const isPast = canvasManager.isInPlaybackMode();
    undoBtn.disabled = isPast || !commandStack.canUndo();
    redoBtn.disabled = isPast || !commandStack.canRedo();
  });

  // Managers
  const shortcutManager = new ShortcutManager(
    () => canvasManager.getSelectedNodeId(),
    {
      onUndo: () => { if (commandStack.canUndo() && !canvasManager.isInPlaybackMode()) commandStack.undo(); },
      onRedo: () => { if (commandStack.canRedo() && !canvasManager.isInPlaybackMode()) commandStack.redo(); },
      onAddSibling: async (nodeId) => {
        const pageId = store.getState().currentPageId;
        if (!pageId || canvasManager.isInPlaybackMode()) return;
        const edges = store.getState().edges;
        const parentEdge = edges.find((e) => e.target === nodeId);
        const parentId = parentEdge ? parentEdge.source : null;
        if (parentId === null) return;
        const nodes = [...canvasManager.getNodes()];
        const newPos = calculateSiblingNodePosition(nodeId, nodes);
        if (!newPos) return;
        const createdOut = { node: null as MindMapNode | null };
        await commandStack.execute(new AddNodeCommand({ pageId, text: '新規ノード', media: { hasImage: false, imageRef: '', hasAudio: false, audioRef: '' }, position: newPos }, parentId, createdOut));
        nodeEditor.createAndEdit(createdOut.node);
      },
      onAddChild: (nodeId) => { canvasManager.onAddChildNode?.(nodeId); },
      onDeleteNode: async (nodeId) => {
        const pageId = store.getState().currentPageId;
        if (canvasManager.isInPlaybackMode() || !pageId) return;
        const edges = canvasManager.getEdges();
        const isRoot = isRootNode(nodeId, edges);
        const msg = isRoot 
          ? 'このテーマとすべての子ノードを削除しますか？' 
          : 'このノードを削除しますか？';
        if (confirm(msg)) await commandStack.execute(new DeleteNodeCommand(nodeId));
      },
      onEditText: (nodeId) => nodeEditor.startInlineEdit(nodeId),
      onAlign: () => pageController.triggerAutoLayout(canvasManager),
      onZoomFit: () => canvasManager.fitToScreen()
    }
  );

  const radialMenuManager = new RadialMenuManager();
  const playbackManager = new PlaybackManager();
  const replayController = new ReplayController(canvasManager, playbackManager);
  const syncManager = new GoogleDriveSyncManager();
  new SidebarManager(); // SidebarManager handles its own store subscriptions

  // Controllers
  const nodeEditor = new NodeEditorController(canvasManager, commandStack, shortcutManager, recordingToast);
  const pageController = new PageController(commandStack, currentPageTitleInput);
  const syncController = new SyncController(syncManager, syncBtn, syncStatusText);
  const imageViewer = new ImageViewerController(canvasManager, radialMenuManager, document.getElementById('image-modal')!, document.getElementById('modal-image')! as HTMLImageElement, document.getElementById('close-modal-btn')! as HTMLButtonElement);
  const exportImportController = new ExportImportController(canvasManager);

  pageController.initEvents();
  syncController.initEvents();
  imageViewer.initEvents();
  exportImportController.initEvents();
  new NodeColorController(canvasManager, commandStack);



  // Sidebar toggling & Help modals (Miscellaneous UI)
  const sidebar = document.getElementById('sidebar');
  const sidebarToggleBtn = document.getElementById('sidebar-toggle-btn');
  if (sidebar && sidebarToggleBtn) {
    sidebarToggleBtn.addEventListener('click', () => {
      if (window.innerWidth <= 768) sidebar.classList.toggle('show');
      else sidebar.classList.toggle('hidden');
      setTimeout(() => canvasManager.resize(), 300);
    });
    const closeSidebar = (e: Event) => {
      if (window.innerWidth <= 768 && sidebar.classList.contains('show')) {
        const target = e.target as HTMLElement;
        if (!sidebar.contains(target) && !sidebarToggleBtn.contains(target)) sidebar.classList.remove('show');
      }
    };
    document.addEventListener('touchstart', closeSidebar, { passive: true });
    document.addEventListener('mousedown', closeSidebar);
  }

  const helpBtn = document.getElementById('help-btn');
  const helpModal = document.getElementById('help-modal');
  const closeHelpBtn = document.getElementById('close-help-btn');
  if (helpBtn && helpModal && closeHelpBtn) {
    helpBtn.addEventListener('click', () => helpModal.classList.remove('hidden'));
    closeHelpBtn.addEventListener('click', () => helpModal.classList.add('hidden'));
    helpModal.querySelector('.modal-backdrop')?.addEventListener('click', () => helpModal.classList.add('hidden'));
  }

  zoomFitBtn.addEventListener('click', () => canvasManager.fitToScreen());
  zoomResetBtn.addEventListener('click', () => canvasManager.resetZoom());
  stopRecordingBtn.addEventListener('click', () => nodeEditor.stopSpeechRecognition());
  alignBtn.addEventListener('click', () => pageController.triggerAutoLayout(canvasManager));

  // Canvas callbacks
  canvasManager.onRender = () => nodeEditor.updateTextareaPosition();
  canvasManager.onZoomChanged = (scale) => { zoomLevelSpan.textContent = `${Math.round(scale * 100)}%`; };
  canvasManager.onNodeMoved = async (nodeId, pos) => { await commandStack.execute(new MoveNodeCommand(nodeId, pos)); };
  canvasManager.onAddChildNode = async (parentNodeId) => {
    const pageId = store.getState().currentPageId;
    if (!pageId || canvasManager.isInPlaybackMode()) return;
    const nodes = [...canvasManager.getNodes()];
    const edges = [...canvasManager.getEdges()];
    const newPos = calculateChildNodePosition(parentNodeId, nodes, edges);
    if (!newPos) return;
    const createdOut = { node: null as MindMapNode | null };
    await commandStack.execute(new AddNodeCommand({ pageId, text: '新規ノード', media: { hasImage: false, imageRef: '', hasAudio: false, audioRef: '' }, position: newPos }, parentNodeId, createdOut));
    nodeEditor.createAndEdit(createdOut.node);
  };
  canvasManager.onAddRootNode = async (pos) => {
    const pageId = store.getState().currentPageId;
    if (!pageId || canvasManager.isInPlaybackMode()) return;
    const nodes = canvasManager.getNodes();
    const edges = canvasManager.getEdges();
    if (nodes.some((node) => isRootNode(node.id, edges))) return;
    const createdOut = { node: null as MindMapNode | null };
    await commandStack.execute(new AddNodeCommand({ pageId, text: '新規テーマ', media: { hasImage: false, imageRef: '', hasAudio: false, audioRef: '' }, position: pos }, null, createdOut));
    nodeEditor.createAndEdit(createdOut.node);
  };
  canvasManager.onInsertNodeOnEdge = async (edgeId, pos) => {
    const pageId = store.getState().currentPageId;
    if (!pageId || canvasManager.isInPlaybackMode()) return;
    const edge = canvasManager.getEdges().find((e) => e.id === edgeId);
    if (!edge) return;
    const createdOut = { node: null as MindMapNode | null };
    await commandStack.execute(new InsertNodeOnEdgeCommand(pageId, edge, pos, '新規ノード', createdOut));
    nodeEditor.createAndEdit(createdOut.node);
  };
  canvasManager.onContextMenu = (nodeId, clientX, clientY) => {
    if (canvasManager.isInPlaybackMode()) return;
    radialMenuManager.show(nodeId, clientX, clientY, {
      onEditText: (id) => nodeEditor.startInlineEdit(id),
      onAudioInput: (id) => nodeEditor.startSpeechRecognition(id),
      onAttachImage: async (id) => {
        await MediaManager.attachImageToNode(id, async () => {
          canvasManager.clearImageCache();
          const pageId = store.getState().currentPageId;
          if (pageId) await store.reloadPageData(pageId);
        }, (err) => alert(`写真の添付に失敗しました: ${err.message || err}`));
      },
      onDeleteNode: async (id) => {
        const edges = canvasManager.getEdges();
        const isRoot = isRootNode(id, edges);
        const msg = isRoot 
          ? 'このテーマとすべての子ノードを削除しますか？' 
          : 'このノードを削除しますか？';
        if (confirm(msg)) await commandStack.execute(new DeleteNodeCommand(id));
      }
    });
  };
  canvasManager.onRadialSwipe = (clientX, clientY) => radialMenuManager.updateHighlight(clientX, clientY);
  canvasManager.onRadialRelease = () => radialMenuManager.executeActiveAction();

  // Store subscriptions（関心ごとに分割: 旧 god subscriber を廃止）

  // ページ変更
  store.subscribeSelector(
    (s) => s.currentPageId,
    (pageId, prevPageId) => {
      const oldPageId = prevPageId ?? null;
      if (pageId) {
        const page = store.getState().pages.find((p) => p.pageId === pageId);
        const titleVal = currentPageTitleInput.value;
        if (page && page.title !== titleVal && document.activeElement !== currentPageTitleInput) {
          currentPageTitleInput.value = page.title;
          currentPageTitleInput.disabled = false;
        }
        if (oldPageId !== null) {
          commandStack.clear();
        }
      } else {
        currentPageTitleInput.value = '';
        currentPageTitleInput.disabled = true;
      }
      radialMenuManager.hide();
      nodeEditor.removeInlineTextarea();
      nodeEditor.stopSpeechRecognition();
    }
  );

  // 再生モード (playbackTime) に応じた disabled 状態と後始末
  store.subscribeSelector(
    (s) => s.playbackTime,
    (playbackTime) => {
      const isPast = playbackTime !== null;
      undoBtn.disabled = isPast || !commandStack.canUndo();
      redoBtn.disabled = isPast || !commandStack.canRedo();
      alignBtn.disabled = isPast;
      currentPageTitleInput.disabled = isPast;
      const newPageBtn = document.getElementById('new-page-btn') as HTMLButtonElement;
      if (newPageBtn) newPageBtn.disabled = isPast;

      if (isPast) {
        nodeEditor.removeInlineTextarea();
        radialMenuManager.hide();
        nodeEditor.stopSpeechRecognition();
      }
    }
  );

  // タイムライン再構築（ページ or データ版の変化時）。
  // テキスト・色・位置・画像の更新や同期による再読込でも dataVersion が進むので、範囲と再構成をやり直す。
  // ページが変わったときだけ停止して右端に戻す（initPage）。同じページの版変化では現在時刻を維持する。
  store.subscribeSelector(
    (s) => ({ pageId: s.currentPageId, version: s.dataVersion }),
    async (sel, prev) => {
      const pageChanged = !prev || prev.pageId !== sel.pageId;
      if (pageChanged) {
        if (sel.pageId) {
          const isPlaying = playbackManager.getIsPlaying();
          await playbackManager.initPage(sel.pageId);
          if (isPlaying) playbackManager.play();
        } else {
          await playbackManager.initPage('');
        }
      }
      await replayController.refresh(sel.pageId);
    },
    (a, b) => a.pageId === b.pageId && a.version === b.version
  );

  // 同期ステータス表示
  store.subscribeSelector(
    (s) => s.syncStatus.status,
    (status) => {
      syncController.updateUI(status, store.getState().syncStatus.msg);
    }
  );

  // Initialization
  console.log('Initializing sync manager...');
  syncManager.initialize().catch((err) => console.error('Sync manager init error:', err));
  console.log('Initializing AppStore...');
  await store.initialize();
});
