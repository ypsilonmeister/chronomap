import { MindMapNode, Edge, NodeMedia, Position } from '../types';

/**
 * タイムライン時点再現（Issue #9）の純粋ロジック。
 *
 * 履歴（HistoryEntry）を時刻順に前方フォールドし、終端整合（reconcile）パスで
 * 「stateAt(+∞) == 現行 DB の生存状態」を保証したうえで、エンティティごとの
 * 変化点配列を作る。スライダー操作時は各エンティティを二分探索するだけで済み、
 * 同じイベント区間内の時刻には同じスナップショット参照を返す（区間メモ化）。
 *
 * DOM と IndexedDB には依存しない。画像の Blob URL 解決は接続層で行う。
 */

// ---------------------------------------------------------------------------
// 型
// ---------------------------------------------------------------------------

export type ReplayEvent = { t: number; seq: number; synthetic?: boolean } & (
  | { kind: 'nodeSnapshot'; node: MindMapNode; parentNodeId?: string | null }
  | { kind: 'nodeAttrs'; nodeId: string; text?: string; color?: string | undefined; hasColor?: boolean; media?: Partial<NodeMedia> }
  | { kind: 'nodePositions'; positions: [string, Position][] }
  | { kind: 'nodeDelete'; nodeIds: string[] }
  // origin: 'create' は旧形式の create_node {nodes, edges}、'restore' は restore_nodes
  | { kind: 'nodesRestore'; nodes: MindMapNode[]; edges: Edge[]; origin: 'create' | 'restore' }
  | { kind: 'edgeCreate'; source: string; target: string; edgeId?: string }
  | { kind: 'edgeDelete'; edgeId: string }
);

export type ImageStatus = 'none' | 'available' | 'lost' | 'unknown';

export type ReplayNode = MindMapNode & {
  imageStatus: ImageStatus;
  /** imageStatus === 'lost' の理由。replaced: 後で差し替えられた / missing: Blob が残っていない */
  imageLostReason?: 'replaced' | 'missing';
  /** 追跡外ノードで、値が不確か（最初の既知イベントより前）な区間 */
  approximate?: boolean;
};

export interface ReplaySnapshot {
  readonly nodes: readonly ReplayNode[];
  readonly edges: readonly Edge[];
}

export interface ReplayDiagnostics {
  /** normalizeHistory で捨てたエントリ数（未知の action・壊れた payload・不正な timestamp） */
  dropped: number;
  /** キャンバスに寄与しないため無視したエントリ数（update_page_title） */
  ignored: number;
  /** 対象ノードの状態が無い／エッジ ID を解決できず適用できなかったイベント数 */
  unresolved: number;
  /** reconcile・追跡外補完で合成した変化点の数 */
  synthetic: number;
}

interface NodeTrack {
  id: string;
  /** 変化点の時刻（昇順）。同時刻が並ぶ場合は後ろが勝つ */
  ts: number[];
  /** 各変化点以降の状態。null は存在しない（未作成・削除済み） */
  vals: (ReplayNode | null)[];
}

interface EdgeTrack {
  key: string;
  ts: number[];
  vals: (Edge | null)[];
}

export interface TimelineIndex {
  readonly mode: 'replay' | 'legacy';
  readonly diagnostics: ReplayDiagnostics;
  /** @internal 全変化点時刻（昇順・一意） */
  readonly times: readonly number[];
  /** @internal */
  readonly nodeTracks: readonly NodeTrack[];
  /** @internal */
  readonly edgeTracks: readonly EdgeTrack[];
  /** @internal */
  readonly range: { min: number; max: number } | null;
  /** @internal 区間メモ化のキャッシュ（stateAt が更新する） */
  memo: { interval: number; snapshot: ReplaySnapshot } | null;
}

export interface BuildTimelineInput {
  /** 削除済みを含む全ノード。media.imageRef は永続キー（img-…）のまま */
  nodes: readonly MindMapNode[];
  /** 削除済みを含む全エッジ */
  edges: readonly Edge[];
  history: readonly unknown[];
  /** 画像ストアに Blob が存在するキー */
  availableImageKeys: ReadonlySet<string>;
}

// ---------------------------------------------------------------------------
// ユーティリティ
// ---------------------------------------------------------------------------

/** ID が分からないエッジ実体（parentNodeId からの暗黙エッジ・合成した作成など）の実体キー */
const ANON_EDGE = '\u0000anon';

const EMPTY_MEDIA: NodeMedia = { hasImage: false, imageRef: '', hasAudio: false, audioRef: '' };

function parseTime(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const t = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

function isObject(v: unknown): v is Record<string, any> {
  return typeof v === 'object' && v !== null;
}

function isPosition(v: unknown): v is Position {
  return isObject(v) && typeof v.x === 'number' && typeof v.y === 'number';
}

function edgeKey(source: string, target: string): string {
  return `${source}\u0000${target}`;
}

/** sorted 昇順配列で value 以下の最後の要素の添字（無ければ -1） */
function lastIndexAtOrBefore(sorted: readonly number[], value: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid] <= value) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

function normalizeMedia(m: unknown): NodeMedia {
  if (!isObject(m)) return { ...EMPTY_MEDIA };
  return {
    hasImage: m.hasImage === true,
    imageRef: typeof m.imageRef === 'string' ? m.imageRef : '',
    hasAudio: m.hasAudio === true,
    audioRef: typeof m.audioRef === 'string' ? m.audioRef : '',
  };
}

/** 履歴 payload のノードスナップショットを正規化する（id が無ければ null） */
function normalizeNodeSnapshot(n: unknown): MindMapNode | null {
  if (!isObject(n) || typeof n.id !== 'string') return null;
  const node: MindMapNode = {
    id: n.id,
    pageId: typeof n.pageId === 'string' ? n.pageId : '',
    text: typeof n.text === 'string' ? n.text : '',
    media: normalizeMedia(n.media),
    position: isPosition(n.position) ? { x: n.position.x, y: n.position.y } : { x: 0, y: 0 },
    createdAt: typeof n.createdAt === 'string' ? n.createdAt : '',
    updatedAt: typeof n.updatedAt === 'string' ? n.updatedAt : '',
  };
  if (typeof n.color === 'string') node.color = n.color;
  return node;
}

function normalizeEdge(e: unknown): Edge | null {
  if (!isObject(e) || typeof e.source !== 'string' || typeof e.target !== 'string') return null;
  return {
    id: typeof e.id === 'string' ? e.id : '',
    pageId: typeof e.pageId === 'string' ? e.pageId : '',
    source: e.source,
    target: e.target,
    createdAt: typeof e.createdAt === 'string' ? e.createdAt : '',
    updatedAt: typeof e.updatedAt === 'string' ? e.updatedAt : undefined,
  };
}

function normalizePositions(list: unknown): [string, Position][] | null {
  if (!Array.isArray(list)) return null;
  const out: [string, Position][] = [];
  for (const item of list) {
    if (Array.isArray(item) && typeof item[0] === 'string' && isPosition(item[1])) {
      out.push([item[0], { x: item[1].x, y: item[1].y }]);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// normalizeHistory
// ---------------------------------------------------------------------------

/**
 * HistoryEntry（旧形式を含む）を ReplayEvent に変換し、(timestamp, 入力順) で安定ソートする。
 * 例外は投げず、解釈できないエントリは捨てて dropped を数える。
 */
export function normalizeHistory(entries: readonly unknown[]): { events: ReplayEvent[]; dropped: number; ignored: number } {
  const events: ReplayEvent[] = [];
  let dropped = 0;
  let ignored = 0;

  entries.forEach((raw, seq) => {
    if (!isObject(raw)) { dropped++; return; }
    const t = parseTime(raw.timestamp);
    const p = raw.payload;
    if (t === null || !isObject(p)) { dropped++; return; }

    switch (raw.action) {
      case 'create_node': {
        if (isObject(p.node)) {
          const node = normalizeNodeSnapshot(p.node);
          if (!node) { dropped++; return; }
          const parentNodeId = typeof p.parentNodeId === 'string' ? p.parentNodeId : null;
          events.push({ t, seq, kind: 'nodeSnapshot', node, parentNodeId });
          return;
        }
        if (Array.isArray(p.nodes)) {
          // 旧形式 {nodes, edges}
          const nodes = p.nodes.map(normalizeNodeSnapshot).filter((n: MindMapNode | null): n is MindMapNode => n !== null);
          const edges = Array.isArray(p.edges) ? p.edges.map(normalizeEdge).filter((e: Edge | null): e is Edge => e !== null) : [];
          events.push({ t, seq, kind: 'nodesRestore', nodes, edges, origin: 'create' });
          return;
        }
        dropped++;
        return;
      }
      case 'restore_nodes': {
        if (!Array.isArray(p.nodes)) { dropped++; return; }
        const nodes = p.nodes.map(normalizeNodeSnapshot).filter((n: MindMapNode | null): n is MindMapNode => n !== null);
        const edges = Array.isArray(p.edges) ? p.edges.map(normalizeEdge).filter((e: Edge | null): e is Edge => e !== null) : [];
        events.push({ t, seq, kind: 'nodesRestore', nodes, edges, origin: 'restore' });
        return;
      }
      case 'update_node': {
        if (typeof p.nodeId !== 'string') { dropped++; return; }
        const ev: ReplayEvent = { t, seq, kind: 'nodeAttrs', nodeId: p.nodeId };
        if (typeof p.text === 'string') ev.text = p.text;
        // キーが存在すれば（値が undefined でも）色を設定する（色リセットの Undo）
        if ('color' in p) {
          ev.hasColor = true;
          ev.color = typeof p.color === 'string' ? p.color : undefined;
        }
        if (isObject(p.media)) {
          const media: Partial<NodeMedia> = {};
          if (typeof p.media.hasImage === 'boolean') media.hasImage = p.media.hasImage;
          if (typeof p.media.imageRef === 'string') media.imageRef = p.media.imageRef;
          if (typeof p.media.hasAudio === 'boolean') media.hasAudio = p.media.hasAudio;
          if (typeof p.media.audioRef === 'string') media.audioRef = p.media.audioRef;
          ev.media = media;
        }
        events.push(ev);
        return;
      }
      case 'move_node':
      case 'move_nodes': {
        if (typeof p.nodeId === 'string' && isPosition(p.position)) {
          events.push({ t, seq, kind: 'nodePositions', positions: [[p.nodeId, { x: p.position.x, y: p.position.y }]] });
          return;
        }
        const positions = normalizePositions(p.positions);
        if (!positions) { dropped++; return; }
        events.push({ t, seq, kind: 'nodePositions', positions });
        return;
      }
      case 'delete_node': {
        const ids = Array.isArray(p.cascadeIds)
          ? p.cascadeIds.filter((id: unknown): id is string => typeof id === 'string')
          : typeof p.nodeId === 'string' ? [p.nodeId] : null;
        if (!ids) { dropped++; return; }
        events.push({ t, seq, kind: 'nodeDelete', nodeIds: ids });
        return;
      }
      case 'create_edge': {
        const edge = normalizeEdge(p.edge);
        if (!edge) { dropped++; return; }
        events.push({ t, seq, kind: 'edgeCreate', source: edge.source, target: edge.target, edgeId: edge.id || undefined });
        return;
      }
      case 'delete_edge': {
        if (typeof p.edgeId !== 'string') { dropped++; return; }
        events.push({ t, seq, kind: 'edgeDelete', edgeId: p.edgeId });
        return;
      }
      case 'update_page_title':
        ignored++;
        return;
      default:
        dropped++;
    }
  });

  events.sort((a, b) => a.t - b.t || a.seq - b.seq);
  return { events, dropped, ignored };
}

// ---------------------------------------------------------------------------
// buildTimelineIndex
// ---------------------------------------------------------------------------

/** フォールド中のノード状態 */
interface NodeVal {
  alive: boolean;
  text: string;
  color: string | undefined;
  position: Position;
  media: NodeMedia;
  approximate: boolean;
}

function sameColor(a: string | undefined, b: string | undefined): boolean {
  return (a || undefined) === (b || undefined);
}

/**
 * 履歴と現行 DB（削除済みを含む）から、エンティティ別の変化点インデックスを構築する。
 * 計算量は O(E log E + (N + M))。データ版ごとに 1 回だけ呼ぶ想定。
 */
export function buildTimelineIndex(input: BuildTimelineInput): TimelineIndex {
  const { events, dropped, ignored } = normalizeHistory(input.history);
  const diagnostics: ReplayDiagnostics = { dropped, ignored, unresolved: 0, synthetic: 0 };

  if (events.length === 0) {
    return buildLegacyIndex(input, diagnostics);
  }

  const dbNodes = new Map<string, MindMapNode>();
  for (const n of input.nodes) dbNodes.set(n.id, n);

  // ---- 事前走査: 追跡状況・属性ごとの最古の既知値・画像添付時刻 ----
  const firstRefKind = new Map<string, 'create' | 'other'>();
  const firstEventT = new Map<string, number>();
  const firstText = new Map<string, { t: number; v: string }>();
  const firstColor = new Map<string, { t: number; v: string | undefined }>();
  const firstPos = new Map<string, { t: number; v: Position }>();
  const attachTimes = new Map<string, number[]>();
  const trackedEdgeKeys = new Set<string>();

  // エッジ ID → 端点キーの解決表（DB の削除済みを含むエッジ＋履歴中のエッジ）
  const edgeIdToKey = new Map<string, string>();
  for (const e of input.edges) edgeIdToKey.set(e.id, edgeKey(e.source, e.target));

  const touch = (id: string, kind: 'create' | 'other', t: number) => {
    if (!firstRefKind.has(id)) {
      firstRefKind.set(id, kind);
      firstEventT.set(id, t);
    }
  };

  for (const ev of events) {
    switch (ev.kind) {
      case 'nodeSnapshot':
        touch(ev.node.id, 'create', ev.t);
        break;
      case 'nodesRestore':
        for (const n of ev.nodes) touch(n.id, ev.origin === 'create' ? 'create' : 'other', ev.t);
        for (const e of ev.edges) {
          if (e.id) edgeIdToKey.set(e.id, edgeKey(e.source, e.target));
        }
        break;
      case 'nodeAttrs':
        touch(ev.nodeId, 'other', ev.t);
        if (ev.text !== undefined && !firstText.has(ev.nodeId)) firstText.set(ev.nodeId, { t: ev.t, v: ev.text });
        if (ev.hasColor && !firstColor.has(ev.nodeId)) firstColor.set(ev.nodeId, { t: ev.t, v: ev.color });
        if (ev.media?.hasImage === true) {
          let list = attachTimes.get(ev.nodeId);
          if (!list) attachTimes.set(ev.nodeId, (list = []));
          list.push(ev.t);
        }
        break;
      case 'nodePositions':
        for (const [id, pos] of ev.positions) {
          touch(id, 'other', ev.t);
          if (!firstPos.has(id)) firstPos.set(id, { t: ev.t, v: pos });
        }
        break;
      case 'nodeDelete':
        for (const id of ev.nodeIds) touch(id, 'other', ev.t);
        break;
      case 'edgeCreate': {
        if (ev.edgeId) edgeIdToKey.set(ev.edgeId, edgeKey(ev.source, ev.target));
        break;
      }
      case 'edgeDelete':
        // 解決はフォールド時に行う（解決表は全走査後に完成する）
        break;
    }
  }
  // エッジは「最初の参照が作成」のときだけ追跡済みとみなす（最初が削除・復元なら、それ以前から存在した）
  const firstEdgeRef = new Map<string, { kind: 'create' | 'other'; t: number }>();
  const touchEdge = (k: string, kind: 'create' | 'other', t: number) => {
    if (!firstEdgeRef.has(k)) firstEdgeRef.set(k, { kind, t });
  };
  for (const ev of events) {
    if (ev.kind === 'nodeSnapshot' && ev.parentNodeId) touchEdge(edgeKey(ev.parentNodeId, ev.node.id), 'create', ev.t);
    else if (ev.kind === 'nodesRestore') for (const e of ev.edges) touchEdge(edgeKey(e.source, e.target), ev.origin === 'create' ? 'create' : 'other', ev.t);
    else if (ev.kind === 'edgeCreate') touchEdge(edgeKey(ev.source, ev.target), 'create', ev.t);
    else if (ev.kind === 'edgeDelete') {
      const k = edgeIdToKey.get(ev.edgeId);
      if (k) touchEdge(k, 'other', ev.t);
    }
  }
  for (const [k, ref] of firstEdgeRef) if (ref.kind === 'create') trackedEdgeKeys.add(k);

  // ---- 追跡外エンティティの「作成」を合成する ----
  type SynthNode = { t: number; node: MindMapNode; val: NodeVal; approximateUntil: number };
  const synthNodes: SynthNode[] = [];
  const untrackedNodeIds = new Set<string>();
  for (const n of input.nodes) {
    if (firstRefKind.get(n.id) === 'create') continue;
    untrackedNodeIds.add(n.id);
    const created = parseTime(n.createdAt);
    const firstT = firstEventT.get(n.id);
    let t0 = created ?? firstT ?? null;
    if (t0 === null) { diagnostics.unresolved++; continue; }
    if (firstT !== undefined && firstT < t0) t0 = firstT;

    const ft = firstText.get(n.id);
    const fc = firstColor.get(n.id);
    const fp = firstPos.get(n.id);
    let approximateUntil = -Infinity;
    for (const f of [ft, fc, fp]) if (f && f.t > t0) approximateUntil = Math.max(approximateUntil, f.t);

    synthNodes.push({
      t: t0,
      node: n,
      approximateUntil,
      val: {
        alive: true,
        text: ft ? ft.v : n.text,
        color: fc ? fc.v : n.color,
        position: fp ? fp.v : { ...n.position },
        media: normalizeMedia(n.media),
        approximate: approximateUntil > t0,
      },
    });
  }
  synthNodes.sort((a, b) => a.t - b.t);

  type SynthEdge = { t: number; source: string; target: string };
  const synthEdges: SynthEdge[] = [];
  const dbEdgesByKey = new Map<string, Edge[]>();
  for (const e of input.edges) {
    const k = edgeKey(e.source, e.target);
    let list = dbEdgesByKey.get(k);
    if (!list) dbEdgesByKey.set(k, (list = []));
    list.push(e);
  }
  for (const [k, list] of dbEdgesByKey) {
    if (trackedEdgeKeys.has(k)) continue;
    let t0 = Infinity;
    for (const e of list) {
      const c = parseTime(e.createdAt);
      if (c !== null && c < t0) t0 = c;
    }
    const ref = firstEdgeRef.get(k);
    if (ref && ref.t < t0) t0 = ref.t;
    if (!Number.isFinite(t0)) { diagnostics.unresolved++; continue; }
    synthEdges.push({ t: t0, source: list[0].source, target: list[0].target });
  }
  synthEdges.sort((a, b) => a.t - b.t);

  // ---- 前方フォールド ----
  const nodeState = new Map<string, NodeVal>();
  const nodeBase = new Map<string, MindMapNode>(); // id/pageId/createdAt の出典
  const nodePts = new Map<string, { t: number; v: NodeVal }[]>();
  const nodeOrder: string[] = [];
  const approxUntil = new Map<string, number>();

  // 端点ペアごとの「生きているエッジ実体」。キーはエッジ ID（不明なら ANON_EDGE）、値は追加時刻と処理順。
  // 出力は端点ペア単位だが、同じ端点のエッジが複数本あり得る（バイパス削除で既存の P→C と同じ端点の
  // エッジが作られる）ため、削除は実際に消えた実体だけに効かせる。ペアは実体が 1 つでもあれば生存。
  // 処理順（ord）は同じミリ秒のイベントの前後関係を区別するために使う。
  type EdgeInstance = { t: number; ord: number };
  const edgeInst = new Map<string, Map<string, EdgeInstance>>();
  const isEdgeAlive = (k: string) => (edgeInst.get(k)?.size ?? 0) > 0;
  let curOrd = 0;
  const nodeDeletedAt = new Map<string, { t: number; ord: number }>();
  // 端点ペアごとに、ID 指定の delete_edge で消した実体（追加時刻・処理順）の記録
  const explicitlyRemoved = new Map<string, EdgeInstance[]>();
  const edgeEnds = new Map<string, { source: string; target: string; id?: string; createdAt?: number }>();
  const edgePts = new Map<string, { t: number; alive: boolean }[]>();
  const edgeOrder: string[] = [];
  const adjacency = new Map<string, Set<string>>(); // nodeId → 接続エッジキー

  const pushNode = (id: string, t: number, v: NodeVal) => {
    nodeState.set(id, v);
    let pts = nodePts.get(id);
    if (!pts) { nodePts.set(id, (pts = [])); nodeOrder.push(id); }
    pts.push({ t, v });
  };

  const edgeInstances = (k: string): Map<string, EdgeInstance> => {
    let inst = edgeInst.get(k);
    if (!inst) edgeInst.set(k, (inst = new Map()));
    return inst;
  };

  /** 生死が変わったときだけ変化点を積む */
  const commitEdge = (k: string, wasAlive: boolean, t: number) => {
    const alive = isEdgeAlive(k);
    if (alive === wasAlive) return;
    let pts = edgePts.get(k);
    if (!pts) edgePts.set(k, (pts = []));
    pts.push({ t, alive });
  };

  /** エッジ実体を 1 つ生かす（ID 不明なら ANON_EDGE として 1 つだけ持つ） */
  const addEdge = (source: string, target: string, t: number, edgeId?: string) => {
    const k = edgeKey(source, target);
    if (!edgeEnds.has(k)) {
      edgeEnds.set(k, { source, target, id: edgeId, createdAt: t });
      edgeOrder.push(k);
      for (const nid of [source, target]) {
        let s = adjacency.get(nid);
        if (!s) adjacency.set(nid, (s = new Set()));
        s.add(k);
      }
    } else {
      const info = edgeEnds.get(k)!;
      if (edgeId) info.id = edgeId;
      if (info.createdAt === undefined) info.createdAt = t;
    }
    const wasAlive = isEdgeAlive(k);
    const inst = edgeInstances(k);
    const id = edgeId || ANON_EDGE;
    if (!inst.has(id)) inst.set(id, { t, ord: curOrd });
    commitEdge(k, wasAlive, t);
  };

  /**
   * ID 指定の削除。その ID の実体だけを消す。ID が実体に無い（ID 不明で作られた・振り直された）ときは
   * ID 不明の実体を消し、それも無ければ従来どおり端点ペアごと消す。
   */
  const removeEdgeById = (k: string, edgeId: string, t: number) => {
    const wasAlive = isEdgeAlive(k);
    const inst = edgeInstances(k);
    const hit = inst.has(edgeId) ? edgeId : inst.has(ANON_EDGE) ? ANON_EDGE : undefined;
    if (hit !== undefined) {
      let rm = explicitlyRemoved.get(k);
      if (!rm) explicitlyRemoved.set(k, (rm = []));
      rm.push(inst.get(hit)!);
      inst.delete(hit);
    } else inst.clear();
    commitEdge(k, wasAlive, t);
  };

  /** 端点ペアの全実体を消す（ノード削除に伴う接続エッジの削除・終端整合） */
  const killEdge = (k: string, t: number) => {
    const wasAlive = isEdgeAlive(k);
    edgeInst.get(k)?.clear();
    commitEdge(k, wasAlive, t);
  };

  const killEdgesOf = (nodeId: string, t: number) => {
    const keys = adjacency.get(nodeId);
    if (!keys) return;
    for (const k of keys) killEdge(k, t);
  };

  // approximate フラグは、最初の既知イベントの時刻で解除する
  const withApprox = (id: string, t: number, v: NodeVal): NodeVal => {
    const until = approxUntil.get(id);
    const approximate = until !== undefined && t < until;
    return v.approximate === approximate ? v : { ...v, approximate };
  };

  const updateNode = (id: string, t: number, patch: (prev: NodeVal) => NodeVal): void => {
    const prev = nodeState.get(id);
    if (!prev) { diagnostics.unresolved++; return; }
    pushNode(id, t, withApprox(id, t, patch(prev)));
  };

  const snapshotToVal = (n: MindMapNode): NodeVal => ({
    alive: true,
    text: n.text,
    color: n.color,
    position: { ...n.position },
    media: normalizeMedia(n.media),
    approximate: false,
  });

  let si = 0;
  let sei = 0;
  const flushSynthetic = (upTo: number) => {
    while (si < synthNodes.length && synthNodes[si].t <= upTo) {
      const s = synthNodes[si++];
      curOrd++;
      nodeBase.set(s.node.id, s.node);
      if (s.approximateUntil > s.t) approxUntil.set(s.node.id, s.approximateUntil);
      pushNode(s.node.id, s.t, s.val);
      diagnostics.synthetic++;
    }
    while (sei < synthEdges.length && synthEdges[sei].t <= upTo) {
      const s = synthEdges[sei++];
      curOrd++;
      addEdge(s.source, s.target, s.t);
      diagnostics.synthetic++;
    }
  };

  for (const ev of events) {
    // 合成された作成は同時刻のイベントより先に適用する
    flushSynthetic(ev.t);
    const t = ev.t;
    curOrd++;

    switch (ev.kind) {
      case 'nodeSnapshot': {
        const id = ev.node.id;
        if (!nodeBase.has(id)) nodeBase.set(id, dbNodes.get(id) ?? ev.node);
        pushNode(id, t, withApprox(id, t, snapshotToVal(ev.node)));
        if (ev.parentNodeId) {
          // 親エッジの ID は payload に無い。DB に同じ端点のエッジが 1 本だけならその ID とみなす
          const list = dbEdgesByKey.get(edgeKey(ev.parentNodeId, id));
          addEdge(ev.parentNodeId, id, t, list && list.length === 1 ? list[0].id : undefined);
        }
        break;
      }
      case 'nodesRestore': {
        const restored = new Set<string>();
        for (const n of ev.nodes) {
          // restore_nodes の payload は deleted/updatedAt が上書き済みのため、値だけを使う
          if (!nodeBase.has(n.id)) nodeBase.set(n.id, dbNodes.get(n.id) ?? n);
          pushNode(n.id, t, withApprox(n.id, t, snapshotToVal(n)));
          restored.add(n.id);
        }
        const restoredEdges: Edge[] = [];
        for (const e of ev.edges) {
          addEdge(e.source, e.target, t, e.id || undefined);
          restoredEdges.push(e);
        }
        if (ev.origin === 'restore') {
          // バイパス削除の逆操作: s→X と X→t が戻るなら、X の削除と同時に作られた s→t の実体だけを消す。
          // - 現行の Undo は、バイパスエッジを ID 指定の delete_edge で消してから restore_nodes を記録する。
          //   バイパスの実体（下の条件に当たる実体）が delete_edge で消し済みなら、記録された逆操作に任せて何もしない。
          // - delete_edge を記録しない旧い Undo の履歴では推測で消す。対象は「X の削除と同じ時刻に、
          //   イベント順で X の削除より後に作られた」実体だけ。同じミリ秒でも削除前からあるエッジは残す。
          for (const x of restored) {
            const deleted = nodeDeletedAt.get(x);
            if (deleted === undefined) continue;
            const ins = restoredEdges.filter((e) => e.target === x).map((e) => e.source);
            const outs = restoredEdges.filter((e) => e.source === x).map((e) => e.target);
            for (const s of ins) {
              for (const tg of outs) {
                const k = edgeKey(s, tg);
                const inst = edgeInst.get(k);
                if (!inst) continue;
                const isBypass = (added: EdgeInstance) => added.t === deleted.t && added.ord > deleted.ord;
                if (explicitlyRemoved.get(k)?.some(isBypass)) continue;
                const wasAlive = isEdgeAlive(k);
                for (const [id, added] of Array.from(inst)) {
                  if (isBypass(added)) inst.delete(id);
                }
                commitEdge(k, wasAlive, t);
              }
            }
          }
        }
        break;
      }
      case 'nodeAttrs':
        updateNode(ev.nodeId, t, (prev) => {
          const next: NodeVal = { ...prev };
          if (ev.text !== undefined) next.text = ev.text;
          if (ev.hasColor) next.color = ev.color;
          if (ev.media) next.media = { ...prev.media, ...ev.media };
          return next;
        });
        break;
      case 'nodePositions':
        for (const [id, pos] of ev.positions) {
          updateNode(id, t, (prev) => ({ ...prev, position: pos }));
        }
        break;
      case 'nodeDelete':
        for (const id of ev.nodeIds) {
          updateNode(id, t, (prev) => ({ ...prev, alive: false }));
          nodeDeletedAt.set(id, { t, ord: curOrd });
          killEdgesOf(id, t);
        }
        break;
      case 'edgeCreate':
        addEdge(ev.source, ev.target, t, ev.edgeId);
        break;
      case 'edgeDelete': {
        const k = edgeIdToKey.get(ev.edgeId);
        if (!k) { diagnostics.unresolved++; break; }
        removeEdgeById(k, ev.edgeId, t);
        break;
      }
    }
  }
  flushSynthetic(Infinity);

  // ---- 終端整合（reconcile）: stateAt(+∞) を現行 DB に一致させる ----
  const lastT = (pts: { t: number }[] | undefined) => (pts && pts.length > 0 ? pts[pts.length - 1].t : -Infinity);

  for (const n of input.nodes) {
    const cur = nodeState.get(n.id);
    const want: NodeVal = {
      alive: !n.deleted,
      text: n.text,
      color: n.color,
      position: { ...n.position },
      media: normalizeMedia(n.media),
      approximate: false,
    };
    if (!cur) continue; // 時刻を決められなかった（unresolved で計上済み）
    const differs =
      cur.alive !== want.alive ||
      cur.text !== want.text ||
      !sameColor(cur.color, want.color) ||
      cur.position.x !== want.position.x ||
      cur.position.y !== want.position.y ||
      cur.media.hasImage !== want.media.hasImage ||
      (want.media.hasImage && cur.media.imageRef !== want.media.imageRef);
    if (!differs) continue;
    const updated = parseTime(n.updatedAt) ?? -Infinity;
    const tFix = Math.max(updated, lastT(nodePts.get(n.id)));
    // 生存側の補正は「その時点で正しい値」になるので approximate を外す
    pushNode(n.id, tFix, want);
    diagnostics.synthetic++;
  }
  // 履歴にだけ存在して DB に無いノードは、最後のイベントの直後に消す
  for (const id of nodeOrder) {
    if (dbNodes.has(id)) continue;
    const cur = nodeState.get(id)!;
    if (cur.alive) {
      pushNode(id, lastT(nodePts.get(id)) + 1, { ...cur, alive: false });
      diagnostics.synthetic++;
    }
  }

  for (const [k, list] of dbEdgesByKey) {
    const wantAlive = list.some((e) => !e.deleted);
    if (isEdgeAlive(k) === wantAlive) {
      if (wantAlive) {
        const info = edgeEnds.get(k);
        const live = list.find((e) => !e.deleted)!;
        if (info) info.id = live.id;
      }
      continue;
    }
    let updated = -Infinity;
    for (const e of list) {
      const u = parseTime(e.updatedAt ?? e.createdAt);
      if (u !== null && u > updated) updated = u;
    }
    const tFix = Math.max(updated, lastT(edgePts.get(k)));
    const live = list.find((e) => !e.deleted);
    if (wantAlive) addEdge(list[0].source, list[0].target, tFix, live?.id);
    else killEdge(k, tFix);
    diagnostics.synthetic++;
  }
  for (const k of edgeOrder) {
    if (dbEdgesByKey.has(k)) continue;
    if (isEdgeAlive(k)) {
      killEdge(k, lastT(edgePts.get(k)) + 1);
      diagnostics.synthetic++;
    }
  }

  // ---- 変化点を ReplayNode / Edge に確定させる ----
  const allTimes: number[] = [];
  const nodeTracks: NodeTrack[] = [];
  for (const id of nodeOrder) {
    const pts = nodePts.get(id)!;
    const base = nodeBase.get(id) ?? dbNodes.get(id);
    if (!base) continue;
    const db = dbNodes.get(id);
    const untracked = untrackedNodeIds.has(id);
    const attaches = attachTimes.get(id) ?? [];

    // 追跡外の画像ノードは updatedAt を境界として変化点に加える（unknown → available）
    const boundaries: number[] = [];
    if (untracked && attaches.length === 0 && db?.media?.hasImage) {
      const u = parseTime(db.updatedAt);
      if (u !== null) boundaries.push(u);
    }
    const allPts = pts.slice();
    for (const b of boundaries) {
      const i = lastIndexAtOrBefore(allPts.map((p) => p.t), b);
      if (i >= 0 && allPts[i].t !== b) allPts.splice(i + 1, 0, { t: b, v: allPts[i].v });
    }

    const ts: number[] = [];
    const vals: (ReplayNode | null)[] = [];
    let prevVal: NodeVal | null = null;
    let prevOut: ReplayNode | null = null;
    let prevStatusKey = '';
    for (const p of allPts) {
      let out: ReplayNode | null = null;
      if (p.v.alive) {
        const status = imageStatusAt(p.t, p.v.media, attaches, untracked, db, input.availableImageKeys);
        const statusKey = `${status.status}|${status.reason ?? ''}`;
        if (prevOut && prevVal === p.v && prevStatusKey === statusKey) {
          out = prevOut; // 同じ値は同じ参照を共有する（Canvas の sizeCache を効かせる）
        } else {
          out = {
            id,
            pageId: base.pageId,
            createdAt: base.createdAt,
            updatedAt: new Date(p.t).toISOString(),
            deleted: false,
            text: p.v.text,
            position: p.v.position,
            media: status.status === 'available' || status.status === 'none'
              ? p.v.media
              : { ...p.v.media, imageRef: '' }, // 復元できない版は現行 Blob を指さない
            imageStatus: status.status,
          };
          if (p.v.color !== undefined) out.color = p.v.color;
          if (status.reason) out.imageLostReason = status.reason;
          if (p.v.approximate) out.approximate = true;
        }
        prevStatusKey = statusKey;
      }
      prevVal = p.v;
      prevOut = out;
      ts.push(p.t);
      vals.push(out);
      allTimes.push(p.t);
    }
    nodeTracks.push({ id, ts, vals });
  }

  const edgeTracks: EdgeTrack[] = [];
  for (const k of edgeOrder) {
    const pts = edgePts.get(k);
    if (!pts || pts.length === 0) continue;
    const info = edgeEnds.get(k)!;
    const dbList = dbEdgesByKey.get(k);
    const id = info.id ?? dbList?.[0]?.id ?? `replay:${info.source}->${info.target}`;
    const createdAt = info.createdAt ?? pts[0].t;
    const edge: Edge = {
      id,
      pageId: dbList?.[0]?.pageId ?? nodeBase.get(info.source)?.pageId ?? '',
      source: info.source,
      target: info.target,
      createdAt: new Date(createdAt).toISOString(),
    };
    const ts: number[] = [];
    const vals: (Edge | null)[] = [];
    for (const p of pts) {
      ts.push(p.t);
      vals.push(p.alive ? edge : null);
      allTimes.push(p.t);
    }
    edgeTracks.push({ key: k, ts, vals });
  }

  // ---- 再生範囲 ----
  let min = Infinity;
  let max = -Infinity;
  const widen = (t: number | null | undefined) => {
    if (t === null || t === undefined || !Number.isFinite(t)) return;
    if (t < min) min = t;
    if (t > max) max = t;
  };
  for (const n of input.nodes) { widen(parseTime(n.createdAt)); widen(parseTime(n.updatedAt)); }
  for (const e of input.edges) { widen(parseTime(e.createdAt)); widen(parseTime(e.updatedAt)); }
  widen(events[0].t);
  widen(events[events.length - 1].t);
  for (const t of allTimes) widen(t);

  const times = Array.from(new Set(allTimes)).sort((a, b) => a - b);
  return {
    mode: 'replay',
    diagnostics,
    times,
    nodeTracks,
    edgeTracks,
    range: Number.isFinite(min) && Number.isFinite(max) ? { min, max } : null,
    memo: null,
  };
}

function imageStatusAt(
  t: number,
  media: NodeMedia,
  attaches: readonly number[],
  untracked: boolean,
  db: MindMapNode | undefined,
  available: ReadonlySet<string>
): { status: ImageStatus; reason?: 'replaced' | 'missing' } {
  if (!media.hasImage) return { status: 'none' };
  const ref = media.imageRef;
  if (!ref || (ref.startsWith('img-') && !available.has(ref))) return { status: 'lost', reason: 'missing' };
  if (attaches.length > 0) {
    if (t >= attaches[attaches.length - 1]) return { status: 'available' };
    if (untracked && t < attaches[0]) return { status: 'unknown' };
    return { status: 'lost', reason: 'replaced' };
  }
  if (untracked && db) {
    const u = parseTime(db.updatedAt);
    if (u !== null && t < u) return { status: 'unknown' };
  }
  return { status: 'available' };
}

/**
 * 履歴が 1 件も無いページ用。現行の applyTimeFilter（createdAt <= T で絞り込み、値は現行のまま）と
 * 同じ結果を返す。範囲も従来どおり生存エンティティから求める。
 */
function buildLegacyIndex(input: BuildTimelineInput, diagnostics: ReplayDiagnostics): TimelineIndex {
  const allTimes: number[] = [];
  const nodeTracks: NodeTrack[] = [];
  let min = Infinity;
  let max = -Infinity;

  for (const n of input.nodes) {
    if (n.deleted) continue;
    const c = parseTime(n.createdAt);
    if (c === null) continue;
    const u = parseTime(n.updatedAt) ?? c;
    min = Math.min(min, c);
    max = Math.max(max, u);
    const media = normalizeMedia(n.media);
    let imageStatus: ImageStatus = 'none';
    let imageLostReason: 'missing' | undefined;
    if (media.hasImage) {
      if (!media.imageRef || (media.imageRef.startsWith('img-') && !input.availableImageKeys.has(media.imageRef))) {
        imageStatus = 'lost';
        imageLostReason = 'missing';
      } else {
        imageStatus = 'available';
      }
    }
    const out: ReplayNode = {
      ...n,
      media: imageStatus === 'lost' ? { ...media, imageRef: '' } : media,
      imageStatus,
    };
    if (imageLostReason) out.imageLostReason = imageLostReason;
    nodeTracks.push({ id: n.id, ts: [c], vals: [out] });
    allTimes.push(c);
  }

  const edgeTracks: EdgeTrack[] = [];
  for (const e of input.edges) {
    if (e.deleted) continue;
    const c = parseTime(e.createdAt);
    if (c === null) continue;
    min = Math.min(min, c);
    max = Math.max(max, c);
    edgeTracks.push({ key: e.id, ts: [c], vals: [e] });
    allTimes.push(c);
  }

  const hasNodes = nodeTracks.length > 0;
  return {
    mode: 'legacy',
    diagnostics,
    times: Array.from(new Set(allTimes)).sort((a, b) => a - b),
    nodeTracks,
    edgeTracks,
    range: hasNodes && Number.isFinite(min) && Number.isFinite(max) ? { min, max } : null,
    memo: null,
  };
}

// ---------------------------------------------------------------------------
// stateAt / timelineRange
// ---------------------------------------------------------------------------

/**
 * 時刻 t（ms）の状態を返す。同じイベント区間内の t には同じ参照を返す。
 * t = +Infinity は現行 DB の生存状態と一致する（replay モードの不変条件）。
 */
export function stateAt(index: TimelineIndex, t: number): ReplaySnapshot {
  const interval = lastIndexAtOrBefore(index.times, t);
  if (index.memo && index.memo.interval === interval) return index.memo.snapshot;

  const nodes: ReplayNode[] = [];
  const aliveIds = new Set<string>();
  for (const track of index.nodeTracks) {
    const i = lastIndexAtOrBefore(track.ts, t);
    const v = i >= 0 ? track.vals[i] : null;
    if (v) {
      nodes.push(v);
      aliveIds.add(v.id);
    }
  }

  const edges: Edge[] = [];
  for (const track of index.edgeTracks) {
    const i = lastIndexAtOrBefore(track.ts, t);
    const v = i >= 0 ? track.vals[i] : null;
    if (!v) continue;
    // replay モードでは端点が両方存在するエッジだけを出す（legacy は従来どおり createdAt のみで判定）
    if (index.mode === 'replay' && (!aliveIds.has(v.source) || !aliveIds.has(v.target))) continue;
    edges.push(v);
  }

  const snapshot: ReplaySnapshot = { nodes, edges };
  index.memo = { interval, snapshot };
  return snapshot;
}

/** 再生範囲（ms）。表示できるノードが無ければ null */
export function timelineRange(index: TimelineIndex): { min: number; max: number } | null {
  return index.range;
}
