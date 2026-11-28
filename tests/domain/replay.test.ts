import { describe, it, expect } from 'vitest';
import { buildTimelineIndex, normalizeHistory, stateAt, timelineRange, ReplaySnapshot, TimelineIndex } from '../../src/domain/replay';
import { MindMapNode, Edge, HistoryEntry, NodeMedia, Position } from '../../src/types';

// ---------------------------------------------------------------------------
// フィクスチャビルダ
// ---------------------------------------------------------------------------

const BASE = Date.parse('2026-01-01T00:00:00.000Z');
const iso = (sec: number) => new Date(BASE + sec * 1000).toISOString();
const at = (sec: number) => BASE + sec * 1000;
const NO_MEDIA: NodeMedia = { hasImage: false, imageRef: '', hasAudio: false, audioRef: '' };

function node(id: string, opts: Partial<MindMapNode> & { created: number; updated?: number }): MindMapNode {
  const { created, updated, ...rest } = opts;
  return {
    id,
    pageId: 'p',
    text: id,
    media: { ...NO_MEDIA },
    position: { x: 0, y: 0 },
    createdAt: iso(created),
    updatedAt: iso(updated ?? created),
    ...rest,
  };
}

function edge(id: string, source: string, target: string, created: number, opts: Partial<Edge> & { updated?: number } = {}): Edge {
  const { updated, ...rest } = opts;
  return { id, pageId: 'p', source, target, createdAt: iso(created), updatedAt: iso(updated ?? created), ...rest };
}

let seq = 0;
function h<A extends HistoryEntry['action']>(sec: number, action: A, payload: Extract<HistoryEntry, { action: A }>['payload']): HistoryEntry {
  return { entryId: `e${seq++}`, pageId: 'p', timestamp: iso(sec), action, payload } as HistoryEntry;
}

function build(nodes: MindMapNode[], edges: Edge[], history: unknown[], images: string[] = []): TimelineIndex {
  return buildTimelineIndex({ nodes, edges, history, availableImageKeys: new Set(images) });
}

const ids = (s: ReplaySnapshot) => s.nodes.map((n) => n.id).sort();
const nodeAt = (s: ReplaySnapshot, id: string) => s.nodes.find((n) => n.id === id);
const pairs = (s: ReplaySnapshot) => s.edges.map((e) => `${e.source}->${e.target}`).sort();

/**
 * 不変条件: stateAt(+∞) が現行 DB の生存状態と一致する。
 * ノードの id・text・position・color・media.hasImage と、画像の imageStatus・imageRef
 * （永続キー img-… は Blob があれば available でキーそのまま、無ければ lost(missing) で空。img- 以外の URL は available）、生存エッジの端点ペアを比較する。
 */
function expectEndMatchesDb(index: TimelineIndex, nodes: MindMapNode[], edges: Edge[], images: string[] = []) {
  const end = stateAt(index, Infinity);
  const liveNodes = nodes.filter((n) => !n.deleted);
  expect(ids(end)).toEqual(liveNodes.map((n) => n.id).sort());
  for (const n of liveNodes) {
    const r = nodeAt(end, n.id)!;
    expect(r.text).toBe(n.text);
    expect(r.position).toEqual(n.position);
    expect(r.color || undefined).toBe(n.color || undefined);
    expect(r.media.hasImage).toBe(n.media.hasImage);
    if (!n.media.hasImage) {
      expect(r.imageStatus).toBe('none');
    } else if (n.media.imageRef && (!n.media.imageRef.startsWith('img-') || images.includes(n.media.imageRef))) {
      expect(r.imageStatus).toBe('available');
      expect(r.media.imageRef).toBe(n.media.imageRef);
    } else {
      expect(r.imageStatus).toBe('lost');
      expect(r.imageLostReason).toBe('missing');
      expect(r.media.imageRef).toBe('');
    }
    expect(r.approximate).toBeFalsy();
  }
  const livePairs = Array.from(new Set(edges.filter((e) => !e.deleted).map((e) => `${e.source}->${e.target}`))).sort();
  expect(pairs(end)).toEqual(livePairs);
}

// ---------------------------------------------------------------------------
// テスト
// ---------------------------------------------------------------------------

describe('replay: 作成→編集→移動→削除→復元', () => {
  it('各イベントの前後で text/position/color/alive が変わり、復元後は削除直前の値になる', () => {
    const r0 = node('R', { created: 0, text: 'root' });
    const aCreated = node('A', { created: 10, text: '新規ノード', position: { x: 100, y: 0 } });
    const aBeforeDelete = { ...aCreated, text: 'A1', position: { x: 150, y: 20 }, color: 'blue' };
    const dbA = { ...aBeforeDelete, updatedAt: iso(50) };
    const nodes = [r0, dbA];
    const edges = [edge('e1', 'R', 'A', 10, { updated: 50 })];
    const history = [
      h(0, 'create_node', { node: r0, parentNodeId: null }),
      h(10, 'create_node', { node: aCreated, parentNodeId: 'R' }),
      h(20, 'update_node', { nodeId: 'A', text: 'A1' }),
      h(30, 'move_node', { nodeId: 'A', position: { x: 150, y: 20 } }),
      h(35, 'update_node', { nodeId: 'A', color: 'blue' }),
      h(40, 'delete_node', { nodeId: 'A', cascadeIds: ['A'] }),
      h(50, 'restore_nodes', { nodes: [aBeforeDelete], edges: [edges[0]] }),
    ];
    const index = build(nodes, edges, history);
    expect(index.mode).toBe('replay');

    expect(ids(stateAt(index, at(5)))).toEqual(['R']);
    expect(nodeAt(stateAt(index, at(15)), 'A')!.text).toBe('新規ノード');
    expect(pairs(stateAt(index, at(15)))).toEqual(['R->A']);
    expect(nodeAt(stateAt(index, at(25)), 'A')!.text).toBe('A1');
    expect(nodeAt(stateAt(index, at(25)), 'A')!.position).toEqual({ x: 100, y: 0 });
    expect(nodeAt(stateAt(index, at(32)), 'A')!.position).toEqual({ x: 150, y: 20 });
    expect(nodeAt(stateAt(index, at(32)), 'A')!.color).toBeUndefined();
    expect(nodeAt(stateAt(index, at(36)), 'A')!.color).toBe('blue');
    expect(ids(stateAt(index, at(45)))).toEqual(['R']);
    expect(pairs(stateAt(index, at(45)))).toEqual([]);
    const restored = nodeAt(stateAt(index, at(55)), 'A')!;
    expect(restored.text).toBe('A1');
    expect(restored.position).toEqual({ x: 150, y: 20 });
    expect(pairs(stateAt(index, at(55)))).toEqual(['R->A']);
    expectEndMatchesDb(index, nodes, edges);
  });
});

describe('replay: Undo による値の戻り', () => {
  it('update_node(new) → update_node(old) で Undo 後の時刻に old が出る', () => {
    const r = node('R', { created: 0, text: 'old' });
    const nodes = [{ ...r, updatedAt: iso(20) }];
    const history = [
      h(0, 'create_node', { node: r, parentNodeId: null }),
      h(10, 'update_node', { nodeId: 'R', text: 'new' }),
      h(20, 'update_node', { nodeId: 'R', text: 'old' }),
    ];
    const index = build(nodes, [], history);
    expect(nodeAt(stateAt(index, at(5)), 'R')!.text).toBe('old');
    expect(nodeAt(stateAt(index, at(15)), 'R')!.text).toBe('new');
    expect(nodeAt(stateAt(index, at(25)), 'R')!.text).toBe('old');
    expectEndMatchesDb(index, nodes, []);
  });
});

describe('replay: 色のリセット', () => {
  it('color: undefined のキーがあれば色が消える', () => {
    const r = node('R', { created: 0 });
    const nodes = [{ ...r, updatedAt: iso(20) }];
    const history = [
      h(0, 'create_node', { node: r, parentNodeId: null }),
      h(10, 'update_node', { nodeId: 'R', color: 'red' }),
      h(20, 'update_node', { nodeId: 'R', color: undefined }),
    ];
    const index = build(nodes, [], history);
    expect(nodeAt(stateAt(index, at(15)), 'R')!.color).toBe('red');
    expect(nodeAt(stateAt(index, at(25)), 'R')!.color).toBeUndefined();
    expectEndMatchesDb(index, nodes, []);
  });

  it('JSON 往復でキーが消えた payload では色は変わらず、reconcile が右端を補正する', () => {
    const r = node('R', { created: 0 });
    const nodes = [{ ...r, updatedAt: iso(20) }];
    const history = JSON.parse(JSON.stringify([
      h(0, 'create_node', { node: r, parentNodeId: null }),
      h(10, 'update_node', { nodeId: 'R', color: 'red' }),
      h(20, 'update_node', { nodeId: 'R', color: undefined }),
    ]));
    const index = build(nodes, [], history);
    expect(nodeAt(stateAt(index, at(15)), 'R')!.color).toBe('red');
    expect(index.diagnostics.synthetic).toBeGreaterThan(0);
    expectEndMatchesDb(index, nodes, []);
  });
});

describe('replay: 整列と Undo', () => {
  it('move_nodes の一括適用と元位置への一括復帰', () => {
    const a = node('A', { created: 0, position: { x: 0, y: 0 } });
    const b = node('B', { created: 1, position: { x: 10, y: 10 } });
    const nodes = [{ ...a, updatedAt: iso(20) }, { ...b, updatedAt: iso(20) }];
    const edges = [edge('e', 'A', 'B', 1)];
    const history = [
      h(0, 'create_node', { node: a, parentNodeId: null }),
      h(1, 'create_node', { node: b, parentNodeId: 'A' }),
      h(10, 'move_nodes', { positions: [['A', { x: 100, y: 100 }], ['B', { x: 300, y: 100 }]] }),
      h(20, 'move_nodes', { positions: [['A', { x: 0, y: 0 }], ['B', { x: 10, y: 10 }]] }),
    ];
    const index = build(nodes, edges, history);
    const s = stateAt(index, at(15));
    expect(nodeAt(s, 'A')!.position).toEqual({ x: 100, y: 100 });
    expect(nodeAt(s, 'B')!.position).toEqual({ x: 300, y: 100 });
    const s2 = stateAt(index, at(25));
    expect(nodeAt(s2, 'B')!.position).toEqual({ x: 10, y: 10 });
    expectEndMatchesDb(index, nodes, edges);
  });
});

describe('replay: 暗黙エッジ', () => {
  it('create_node(parentNodeId) で parent→node が出現し、delete_node で接続エッジが消える', () => {
    const r = node('R', { created: 0 });
    const a = node('A', { created: 10 });
    const nodes = [r, { ...a, deleted: true, updatedAt: iso(20) }];
    const edges = [edge('e', 'R', 'A', 10, { deleted: true, updated: 20 })];
    const history = [
      h(0, 'create_node', { node: r, parentNodeId: null }),
      h(10, 'create_node', { node: a, parentNodeId: 'R' }),
      h(20, 'delete_node', { nodeId: 'A' }),
    ];
    const index = build(nodes, edges, history);
    expect(pairs(stateAt(index, at(15)))).toEqual(['R->A']);
    expect(pairs(stateAt(index, at(25)))).toEqual([]);
    expect(ids(stateAt(index, at(25)))).toEqual(['R']);
    expect(index.diagnostics.synthetic).toBe(0);
    expectEndMatchesDb(index, nodes, edges);
  });
});

describe('replay: バイパス削除と Undo', () => {
  it('restore_nodes で P→C が消え、P→X と X→C が戻る', () => {
    const p = node('P', { created: 0 });
    const x = node('X', { created: 1 });
    const c = node('C', { created: 2 });
    const ePX = edge('ePX', 'P', 'X', 1, { updated: 30 });
    const eXC = edge('eXC', 'X', 'C', 2, { updated: 30 });
    const ePC = edge('ePC', 'P', 'C', 20, { deleted: true, updated: 30 });
    const nodes = [p, { ...x, updatedAt: iso(30) }, c];
    const edges = [ePX, eXC, ePC];
    const history = [
      h(0, 'create_node', { node: p, parentNodeId: null }),
      h(1, 'create_node', { node: x, parentNodeId: 'P' }),
      h(2, 'create_node', { node: c, parentNodeId: 'X' }),
      h(20, 'delete_node', { nodeId: 'X', cascadeIds: ['X'] }),
      h(20, 'create_edge', { edge: ePC }),
      h(30, 'restore_nodes', { nodes: [x], edges: [ePX, eXC] }),
    ];
    const index = build(nodes, edges, history);
    expect(pairs(stateAt(index, at(10)))).toEqual(['P->X', 'X->C']);
    expect(pairs(stateAt(index, at(25)))).toEqual(['P->C']);
    expect(ids(stateAt(index, at(25)))).toEqual(['C', 'P']);
    expect(pairs(stateAt(index, at(35)))).toEqual(['P->X', 'X->C']);
    // 逆操作の規則だけで右端が一致する（reconcile による補正に頼らない）
    expect(index.diagnostics.synthetic).toBe(0);
    expectEndMatchesDb(index, nodes, edges);
  });
});

describe('replay: バイパス削除の Undo と、同じ端点の既存エッジ（レビュー指摘 #2）', () => {
  // P→X→C に加えて、削除前から P→C（ePC0）がある。X をバイパス削除すると DB には
  // 同じ端点の P→C（ePC1）がもう 1 本作られる。Undo で消えるのは ePC1 だけで、ePC0 は生き続ける。
  const p = node('P', { created: 0 });
  const x = node('X', { created: 1 });
  const c = node('C', { created: 2 });
  const ePX = edge('ePX', 'P', 'X', 1, { updated: 30 });
  const eXC = edge('eXC', 'X', 'C', 2, { updated: 30 });
  const ePC0 = edge('ePC0', 'P', 'C', 3);
  const ePC1 = edge('ePC1', 'P', 'C', 20, { deleted: true, updated: 30 });
  const ePC2 = edge('ePC2', 'P', 'C', 40);
  const nodes = [p, { ...x, updatedAt: iso(30) }, c];
  const edges = [ePX, eXC, ePC0, ePC1, ePC2];
  const head = [
    h(0, 'create_node', { node: p, parentNodeId: null }),
    h(1, 'create_node', { node: x, parentNodeId: 'P' }),
    h(2, 'create_node', { node: c, parentNodeId: 'X' }),
    h(3, 'create_edge', { edge: ePC0 }),
    h(20, 'delete_node', { nodeId: 'X', cascadeIds: ['X'] }),
    h(20, 'create_edge', { edge: ePC1 }),
  ];
  const tail = [
    h(30, 'restore_nodes', { nodes: [x], edges: [ePX, eXC] }),
    h(40, 'create_edge', { edge: ePC2 }),
  ];

  const check = (index: TimelineIndex) => {
    expect(pairs(stateAt(index, at(10)))).toEqual(['P->C', 'P->X', 'X->C']);
    expect(pairs(stateAt(index, at(25)))).toEqual(['P->C']);
    // Undo 直後〜後続の作成まで、元からある P→C は消えない
    expect(pairs(stateAt(index, at(30)))).toEqual(['P->C', 'P->X', 'X->C']);
    expect(pairs(stateAt(index, at(35)))).toEqual(['P->C', 'P->X', 'X->C']);
    expect(pairs(stateAt(index, at(45)))).toEqual(['P->C', 'P->X', 'X->C']);
    expect(index.diagnostics.unresolved).toBe(0);
    // reconcile の補正なしで右端が一致する
    expect(index.diagnostics.synthetic).toBe(0);
    expectEndMatchesDb(index, nodes, edges);
  };

  it('現行の記録（Undo でバイパスエッジの delete_edge を記録する）', () => {
    check(build(nodes, edges, [...head, h(30, 'delete_edge', { edgeId: 'ePC1' }), ...tail]));
  });

  it('旧い記録（delete_edge が無く restore_nodes の逆操作で消す）', () => {
    check(build(nodes, edges, [...head, ...tail]));
  });
});

describe('replay: バイパス削除の Undo と既存エッジが同一ミリ秒（再レビュー指摘 #1）', () => {
  // 既存の P→C（ePC0）の作成・X の削除・バイパス P→C（ePC1）の作成がすべて同じ timestamp。
  // 入力順は維持する。Undo で消えるのは X の削除より後に作られた ePC1 だけで、ePC0 は残る。
  const p = node('P', { created: 0 });
  const x = node('X', { created: 1 });
  const c = node('C', { created: 2 });
  const ePX = edge('ePX', 'P', 'X', 1, { updated: 30 });
  const eXC = edge('eXC', 'X', 'C', 2, { updated: 30 });
  const ePC0 = edge('ePC0', 'P', 'C', 20);
  const ePC1 = edge('ePC1', 'P', 'C', 20, { deleted: true, updated: 30 });
  // Undo 後に同じ端点のエッジを作る。右端の補正（reconcile）が Undo 時刻の欠落を隠さないようにするため
  const ePC2 = edge('ePC2', 'P', 'C', 40);
  const nodes = [p, { ...x, updatedAt: iso(30) }, c];
  const edges = [ePX, eXC, ePC0, ePC1, ePC2];
  const head = [
    h(0, 'create_node', { node: p, parentNodeId: null }),
    h(1, 'create_node', { node: x, parentNodeId: 'P' }),
    h(2, 'create_node', { node: c, parentNodeId: 'X' }),
    h(20, 'create_edge', { edge: ePC0 }),
    h(20, 'delete_node', { nodeId: 'X', cascadeIds: ['X'] }),
    h(20, 'create_edge', { edge: ePC1 }),
  ];
  const restore = h(30, 'restore_nodes', { nodes: [x], edges: [ePX, eXC] });
  const tail = [restore, h(40, 'create_edge', { edge: ePC2 })];

  const check = (index: TimelineIndex) => {
    expect(pairs(stateAt(index, at(10)))).toEqual(['P->X', 'X->C']);
    expect(pairs(stateAt(index, at(20)))).toEqual(['P->C']);
    expect(pairs(stateAt(index, at(25)))).toEqual(['P->C']);
    // Undo 時刻ちょうどと、その後
    expect(pairs(stateAt(index, at(30)))).toEqual(['P->C', 'P->X', 'X->C']);
    expect(pairs(stateAt(index, at(35)))).toEqual(['P->C', 'P->X', 'X->C']);
    expect(pairs(stateAt(index, at(45)))).toEqual(['P->C', 'P->X', 'X->C']);
    expect(index.diagnostics.unresolved).toBe(0);
    expect(index.diagnostics.synthetic).toBe(0);
    expectEndMatchesDb(index, nodes, edges);
  };

  it('現行の記録（Undo でバイパスエッジの delete_edge を記録する）', () => {
    check(build(nodes, edges, [...head, h(30, 'delete_edge', { edgeId: 'ePC1' }), ...tail]));
  });

  it('旧い記録（delete_edge が無く restore_nodes の逆操作で消す）', () => {
    check(build(nodes, edges, [...head, ...tail]));
  });

  it('Undo まで同一ミリ秒でも、イベント順で既存エッジを残す（現行・旧形式）', () => {
    // 既存 P→C の作成から Undo までを t=20 に揃え、後続の作成だけ t=40 に置く
    const sameMs = (e: HistoryEntry) => ({ ...e, timestamp: iso(20) });
    for (const undo of [[h(30, 'delete_edge', { edgeId: 'ePC1' }), restore], [restore]]) {
      const hist = [...head.slice(0, 3), ...[...head.slice(3), ...undo].map(sameMs), h(40, 'create_edge', { edge: ePC2 })];
      const index = build(nodes, edges, hist);
      expect(pairs(stateAt(index, at(20)))).toEqual(['P->C', 'P->X', 'X->C']);
      expect(pairs(stateAt(index, at(35)))).toEqual(['P->C', 'P->X', 'X->C']);
      expect(index.diagnostics.synthetic).toBe(0);
    }
  });
});

describe('replay: カスケード削除と Undo', () => {
  it('子孫がまとめて消え、まとめて戻る', () => {
    const r = node('R', { created: 0 });
    const a = node('A', { created: 1 });
    const b = node('B', { created: 2 });
    const eRA = edge('eRA', 'R', 'A', 1, { updated: 30 });
    const eAB = edge('eAB', 'A', 'B', 2, { updated: 30 });
    const nodes = [r, a, b].map((n) => ({ ...n, updatedAt: iso(30) }));
    const edges = [eRA, eAB];
    const history = [
      h(0, 'create_node', { node: r, parentNodeId: null }),
      h(1, 'create_node', { node: a, parentNodeId: 'R' }),
      h(2, 'create_node', { node: b, parentNodeId: 'A' }),
      h(20, 'delete_node', { nodeId: 'R', cascadeIds: ['R', 'A', 'B'] }),
      h(30, 'restore_nodes', { nodes: [r, a, b], edges: [eRA, eAB] }),
    ];
    const index = build(nodes, edges, history);
    expect(ids(stateAt(index, at(25)))).toEqual([]);
    expect(pairs(stateAt(index, at(25)))).toEqual([]);
    expect(ids(stateAt(index, at(35)))).toEqual(['A', 'B', 'R']);
    expect(pairs(stateAt(index, at(35)))).toEqual(['A->B', 'R->A']);
    expectEndMatchesDb(index, nodes, edges);
  });
});

describe('replay: エッジ分割（InsertNodeOnEdge）と Undo', () => {
  it('S→T が S→N→T に分割され、Undo で S→T に戻る', () => {
    const s = node('S', { created: 0 });
    const t = node('T', { created: 1 });
    const n = node('N', { created: 10 });
    const eST = edge('eST', 'S', 'T', 1, { updated: 20 });
    const eSN = edge('eSN', 'S', 'N', 10, { deleted: true, updated: 20 });
    const eNT = edge('eNT', 'N', 'T', 10, { deleted: true, updated: 20 });
    const nodes = [s, t, { ...n, deleted: true, updatedAt: iso(20) }];
    const edges = [eST, eSN, eNT];
    const history = [
      h(0, 'create_node', { node: s, parentNodeId: null }),
      h(1, 'create_node', { node: t, parentNodeId: 'S' }),
      h(10, 'delete_edge', { edgeId: 'eST' }),
      h(10, 'create_node', { node: n, parentNodeId: 'S' }),
      h(10, 'create_edge', { edge: eNT }),
      h(20, 'delete_node', { nodeId: 'N' }),
      h(20, 'create_edge', { edge: eST }),
    ];
    const index = build(nodes, edges, history);
    expect(pairs(stateAt(index, at(5)))).toEqual(['S->T']);
    expect(pairs(stateAt(index, at(15)))).toEqual(['N->T', 'S->N']);
    expect(pairs(stateAt(index, at(25)))).toEqual(['S->T']);
    expect(ids(stateAt(index, at(25)))).toEqual(['S', 'T']);
    expectEndMatchesDb(index, nodes, edges);
  });
});

describe('replay: Redo の記録漏れ', () => {
  it('create → delete(Undo) だけがあり DB では alive の場合、updatedAt 以降に再出現する', () => {
    const r = node('R', { created: 0 });
    const a = node('A', { created: 10 });
    const nodes = [r, { ...a, updatedAt: iso(30) }];
    const edges = [edge('e', 'R', 'A', 10, { updated: 30 })];
    const history = [
      h(0, 'create_node', { node: r, parentNodeId: null }),
      h(10, 'create_node', { node: a, parentNodeId: 'R' }),
      h(20, 'delete_node', { nodeId: 'A' }),
    ];
    const index = build(nodes, edges, history);
    expect(ids(stateAt(index, at(15)))).toEqual(['A', 'R']);
    expect(ids(stateAt(index, at(25)))).toEqual(['R']);
    expect(ids(stateAt(index, at(30)))).toEqual(['A', 'R']);
    expect(pairs(stateAt(index, at(30)))).toEqual(['R->A']);
    expectEndMatchesDb(index, nodes, edges);
  });
});

describe('replay: 画像', () => {
  it('(a) 画像なしで作成 → 添付: 添付前は none、後は available', () => {
    const created = node('B', { created: 60 });
    const db = { ...created, media: { ...NO_MEDIA, hasImage: true, imageRef: 'img-B' }, updatedAt: iso(65) };
    const history = [
      h(60, 'create_node', { node: created, parentNodeId: null }),
      h(65, 'update_node', { nodeId: 'B', media: { hasImage: true, imageRef: 'img-B' } }),
    ];
    const index = build([db], [], history, ['img-B']);
    expect(nodeAt(stateAt(index, at(62)), 'B')!.imageStatus).toBe('none');
    const after = nodeAt(stateAt(index, at(66)), 'B')!;
    expect(after.imageStatus).toBe('available');
    expect(after.media.imageRef).toBe('img-B');
    expectEndMatchesDb(index, [db], [], ['img-B']);
  });

  it('(b) 2 回添付（差し替え）: 1 回目と 2 回目の間は lost、2 回目以降は available', () => {
    const created = node('B', { created: 0 });
    const db = { ...created, media: { ...NO_MEDIA, hasImage: true, imageRef: 'img-B' }, updatedAt: iso(20) };
    const history = [
      h(0, 'create_node', { node: created, parentNodeId: null }),
      h(10, 'update_node', { nodeId: 'B', media: { hasImage: true, imageRef: 'img-B' } }),
      h(20, 'update_node', { nodeId: 'B', media: { hasImage: true, imageRef: 'img-B' } }),
    ];
    const index = build([db], [], history, ['img-B']);
    const mid = nodeAt(stateAt(index, at(15)), 'B')!;
    expect(mid.imageStatus).toBe('lost');
    expect(mid.imageLostReason).toBe('replaced');
    expect(mid.media.imageRef).toBe('');
    expect(nodeAt(stateAt(index, at(25)), 'B')!.imageStatus).toBe('available');
    expectEndMatchesDb(index, [db], [], ['img-B']);
  });

  it('(c) hasImage だが Blob キーが無ければ lost(missing)', () => {
    const created = node('B', { created: 0 });
    const db = { ...created, media: { ...NO_MEDIA, hasImage: true, imageRef: 'img-B' }, updatedAt: iso(10) };
    const history = [
      h(0, 'create_node', { node: created, parentNodeId: null }),
      h(10, 'update_node', { nodeId: 'B', media: { hasImage: true, imageRef: 'img-B' } }),
    ];
    const index = build([db], [], history, []);
    const s = nodeAt(stateAt(index, at(15)), 'B')!;
    expect(s.imageStatus).toBe('lost');
    expect(s.imageLostReason).toBe('missing');
    expect(s.media.imageRef).toBe('');
    expectEndMatchesDb(index, [db], [], []);
  });

  it('(d) 追跡外ノードの画像は createdAt ≤ T < updatedAt で unknown', () => {
    const other = node('O', { created: 0 });
    const db = node('U', { created: 5, updated: 20, media: { ...NO_MEDIA, hasImage: true, imageRef: 'img-U' } });
    const history = [h(0, 'create_node', { node: other, parentNodeId: null })];
    const index = build([other, db], [], history, ['img-U']);
    const s = nodeAt(stateAt(index, at(10)), 'U')!;
    expect(s.imageStatus).toBe('unknown');
    expect(s.media.imageRef).toBe('');
    expect(nodeAt(stateAt(index, at(20)), 'U')!.imageStatus).toBe('available');
    expectEndMatchesDb(index, [other, db], [], ['img-U']);
  });
});

describe('replay: 履歴なしページ（レガシーモード）', () => {
  it('history=[] で mode=legacy、結果は createdAt <= T の絞り込みと一致する', () => {
    const nodes = [
      node('R', { created: 0, updated: 50, text: 'edited' }),
      node('A', { created: 10 }),
      node('D', { created: 5, deleted: true }),
    ];
    const edges = [edge('e', 'R', 'A', 10), edge('ed', 'R', 'D', 5, { deleted: true })];
    const index = build(nodes, edges, []);
    expect(index.mode).toBe('legacy');
    for (const sec of [-1, 0, 5, 10, 100]) {
      const T = at(sec);
      const s = stateAt(index, T);
      const expectedNodes = nodes.filter((n) => !n.deleted && Date.parse(n.createdAt) <= T);
      const expectedEdges = edges.filter((e) => !e.deleted && Date.parse(e.createdAt) <= T);
      expect(ids(s)).toEqual(expectedNodes.map((n) => n.id).sort());
      expect(s.edges.map((e) => e.id).sort()).toEqual(expectedEdges.map((e) => e.id).sort());
      for (const n of expectedNodes) expect(nodeAt(s, n.id)!.text).toBe(n.text); // 値は現行のまま
    }
    expect(timelineRange(index)).toEqual({ min: at(0), max: at(50) });
  });
});

describe('replay: 一部追跡外', () => {
  it('ルートに create_node が無く update_node だけの場合、createdAt から出現し最初の更新までは approximate', () => {
    const root = node('R', { created: 0, updated: 20, text: 'renamed' });
    const a = node('A', { created: 10 });
    const nodes = [root, a];
    const edges = [edge('e', 'R', 'A', 10)];
    const history = [
      h(10, 'create_node', { node: a, parentNodeId: 'R' }),
      h(20, 'update_node', { nodeId: 'R', text: 'renamed' }),
    ];
    const index = build(nodes, edges, history);
    const early = nodeAt(stateAt(index, at(5)), 'R')!;
    expect(early).toBeDefined();
    expect(early.approximate).toBe(true);
    expect(nodeAt(stateAt(index, at(25)), 'R')!.approximate).toBeFalsy();
    expect(ids(stateAt(index, at(-1)))).toEqual([]);
    expectEndMatchesDb(index, nodes, edges);
  });
});

describe('replay: 旧形式の payload', () => {
  it('create_node {nodes, edges} と move_node {positions} が新形式と同じ結果になる', () => {
    const r = node('R', { created: 0 });
    const a = node('A', { created: 0 });
    const e = edge('e', 'R', 'A', 0);
    const nodes = [r, { ...a, position: { x: 5, y: 5 }, updatedAt: iso(10) }];
    const legacy = [
      { entryId: 'x1', pageId: 'p', timestamp: iso(0), action: 'create_node', payload: { nodes: [r, a], edges: [e] } },
      { entryId: 'x2', pageId: 'p', timestamp: iso(10), action: 'move_node', payload: { positions: [['A', { x: 5, y: 5 }]] } },
    ];
    const modern = [
      h(0, 'create_node', { node: r, parentNodeId: null }),
      h(0, 'create_node', { node: a, parentNodeId: 'R' }),
      h(10, 'move_nodes', { positions: [['A', { x: 5, y: 5 }]] }),
    ];
    const i1 = build(nodes, [e], legacy);
    const i2 = build(nodes, [e], modern);
    for (const sec of [0, 5, 10]) {
      const s1 = stateAt(i1, at(sec));
      const s2 = stateAt(i2, at(sec));
      expect(ids(s1)).toEqual(ids(s2));
      expect(pairs(s1)).toEqual(pairs(s2));
      expect(nodeAt(s1, 'A')!.position).toEqual(nodeAt(s2, 'A')!.position);
    }
    expectEndMatchesDb(i1, nodes, [e]);
  });

  it('未知の action・壊れた timestamp・壊れた payload は捨てて dropped を数える（例外を投げない）', () => {
    const r = node('R', { created: 0 });
    const history = [
      h(0, 'create_node', { node: r, parentNodeId: null }),
      { entryId: 'a', pageId: 'p', timestamp: iso(1), action: 'teleport', payload: {} },
      { entryId: 'b', pageId: 'p', timestamp: 'not-a-date', action: 'update_node', payload: { nodeId: 'R', text: 'x' } },
      { entryId: 'c', pageId: 'p', timestamp: iso(2), action: 'update_node', payload: null },
      null,
      h(3, 'update_page_title', { title: 't' }),
    ];
    const { dropped, ignored } = normalizeHistory(history);
    expect(dropped).toBe(4);
    expect(ignored).toBe(1);
    const index = build([r], [], history);
    expect(index.diagnostics.dropped).toBe(4);
    expect(nodeAt(stateAt(index, at(5)), 'R')!.text).toBe('R');
  });
});

describe('replay: インポート後の履歴', () => {
  it('エッジ ID が振り直された create_edge は端点で効き、解決できない delete_edge は捨てて右端は reconcile で一致', () => {
    const p = node('P', { created: 0 });
    const c = node('C', { created: 1 });
    const x = node('X', { created: 2 });
    // DB のエッジ ID（インポートで振り直し済み）と履歴中の ID は一致しない
    const dbPC = edge('db-pc', 'P', 'C', 1, { deleted: true, updated: 30 });
    const dbPX = edge('db-px', 'P', 'X', 2);
    const nodes = [p, c, x];
    const edges = [dbPC, dbPX];
    const history = [
      h(0, 'create_node', { node: p, parentNodeId: null }),
      h(1, 'create_node', { node: c, parentNodeId: null }),
      h(1, 'create_edge', { edge: { ...dbPC, id: 'hist-pc-1' } }),
      h(2, 'create_node', { node: x, parentNodeId: null }),
      h(2, 'create_edge', { edge: { ...dbPX, id: 'hist-px-2' } }),
      h(30, 'delete_edge', { edgeId: 'old-id-not-mapped' }),
    ];
    const index = build(nodes, edges, history);
    expect(pairs(stateAt(index, at(10)))).toEqual(['P->C', 'P->X']);
    expect(index.diagnostics.unresolved).toBe(1);
    expectEndMatchesDb(index, nodes, edges);
  });
});

describe('replay: インポート後の履歴（restore_nodes）', () => {
  it('エッジ ID が振り直された restore_nodes の結線が、復元時刻に端点ペアで戻る（reconcile に頼らない）', () => {
    const r = node('R', { created: 0 });
    const a = node('A', { created: 1 });
    const b = node('B', { created: 2 });
    // DB 側の ID（インポートで振り直し済み）
    const dbRA = edge('db-ra', 'R', 'A', 1, { updated: 30 });
    const dbAB = edge('db-ab', 'A', 'B', 2, { updated: 30 });
    const nodes = [r, a, b].map((n) => ({ ...n, updatedAt: iso(30) }));
    const edges = [dbRA, dbAB];
    const history = [
      h(0, 'create_node', { node: r, parentNodeId: null }),
      h(1, 'create_node', { node: a, parentNodeId: null }),
      h(1, 'create_edge', { edge: { ...dbRA, id: 'hist-ra' } }),
      h(2, 'create_node', { node: b, parentNodeId: null }),
      h(2, 'create_edge', { edge: { ...dbAB, id: 'hist-ab' } }),
      h(20, 'delete_node', { nodeId: 'A', cascadeIds: ['A', 'B'] }),
      // 復元 payload のエッジ ID も DB と一致しない
      h(30, 'restore_nodes', { nodes: [a, b], edges: [{ ...dbRA, id: 'hist-ra' }, { ...dbAB, id: 'hist-ab' }] }),
    ];
    const index = build(nodes, edges, history);
    expect(pairs(stateAt(index, at(10)))).toEqual(['A->B', 'R->A']);
    expect(ids(stateAt(index, at(25)))).toEqual(['R']);
    expect(pairs(stateAt(index, at(25)))).toEqual([]);
    // 復元時刻ちょうどに結線が戻る
    expect(ids(stateAt(index, at(30)))).toEqual(['A', 'B', 'R']);
    expect(pairs(stateAt(index, at(30)))).toEqual(['A->B', 'R->A']);
    expect(index.diagnostics.unresolved).toBe(0);
    expect(index.diagnostics.synthetic).toBe(0);
    expectEndMatchesDb(index, nodes, edges);
  });
});

describe('replay: 同時刻の順序', () => {
  it('同じ timestamp のイベントは入力順（seq）で適用される', () => {
    const r = node('R', { created: 0 });
    const nodes = [{ ...r, text: 'second', updatedAt: iso(10) }];
    const history = [
      h(0, 'create_node', { node: r, parentNodeId: null }),
      h(10, 'update_node', { nodeId: 'R', text: 'first' }),
      h(10, 'update_node', { nodeId: 'R', text: 'second' }),
    ];
    const index = build(nodes, [], history);
    expect(nodeAt(stateAt(index, at(10)), 'R')!.text).toBe('second');
    expect(index.diagnostics.synthetic).toBe(0);
  });
});

describe('replay: 範囲', () => {
  it('timelineRange に削除済みノードの存在期間と最後のイベント時刻が含まれる', () => {
    const r = node('R', { created: 10 });
    const gone = node('G', { created: 5, updated: 40, deleted: true });
    const nodes = [r, gone];
    const history = [
      h(5, 'create_node', { node: node('G', { created: 5 }), parentNodeId: null }),
      h(10, 'create_node', { node: r, parentNodeId: null }),
      h(40, 'delete_node', { nodeId: 'G' }),
      h(60, 'update_page_title', { title: 'ignored' }),
    ];
    const index = build(nodes, [], history);
    expect(timelineRange(index)).toEqual({ min: at(5), max: at(40) });
    expect(ids(stateAt(index, at(20)))).toEqual(['G', 'R']);
  });

  it('ノードが無いページの範囲は null', () => {
    expect(timelineRange(build([], [], []))).toBeNull();
  });
});

describe('replay: メモ化', () => {
  it('同じ区間内の 2 つの T は同じ参照、区間をまたぐと別の参照', () => {
    const r = node('R', { created: 0 });
    const nodes = [{ ...r, text: 'b', updatedAt: iso(10) }];
    const history = [
      h(0, 'create_node', { node: r, parentNodeId: null }),
      h(10, 'update_node', { nodeId: 'R', text: 'b' }),
    ];
    const index = build(nodes, [], history);
    const s1 = stateAt(index, at(2));
    const s2 = stateAt(index, at(8));
    expect(s2).toBe(s1);
    const s3 = stateAt(index, at(12));
    expect(s3).not.toBe(s1);
    // 戻っても値は正しい
    expect(nodeAt(stateAt(index, at(3)), 'R')!.text).toBe('R');
  });
});

describe('replay: 規模', () => {
  it('500 ノード・5 万イベントで構築と stateAt が目安時間内に終わる', () => {
    const N = 500;
    const E = 50_000;
    const edges: Edge[] = [];
    const history: HistoryEntry[] = [];
    for (let i = 0; i < N; i++) {
      const n = node(`n${i}`, { created: i });
      history.push(h(i, 'create_node', { node: n, parentNodeId: i > 0 ? `n${Math.floor((i - 1) / 3)}` : null }));
      if (i > 0) edges.push(edge(`e${i}`, `n${Math.floor((i - 1) / 3)}`, `n${i}`, i));
    }
    const finalPos = new Map<string, Position>();
    const finalText = new Map<string, string>();
    for (let k = N; k < E; k++) {
      const id = `n${k % N}`;
      if (k % 2 === 0) {
        const pos = { x: k, y: -k };
        finalPos.set(id, pos);
        history.push(h(k, 'move_node', { nodeId: id, position: pos }));
      } else {
        finalText.set(id, `t${k}`);
        history.push(h(k, 'update_node', { nodeId: id, text: `t${k}` }));
      }
    }
    const dbNodes = Array.from({ length: N }, (_, i) => node(`n${i}`, {
      created: i,
      updated: E,
      text: finalText.get(`n${i}`) ?? `n${i}`,
      position: finalPos.get(`n${i}`) ?? { x: 0, y: 0 },
    }));

    const t0 = performance.now();
    const index = build(dbNodes, edges, history);
    const buildMs = performance.now() - t0;

    const t1 = performance.now();
    const samples = 200;
    for (let i = 0; i < samples; i++) stateAt(index, at((i * E) / samples + 0.5));
    const perCall = (performance.now() - t1) / samples;

    expect(index.diagnostics.synthetic).toBe(0);
    // CI のばらつきを考慮して閾値は緩め（目安: 構築 < 2s、stateAt < 16ms）
    expect(buildMs).toBeLessThan(2000);
    expect(perCall).toBeLessThan(16);
    expectEndMatchesDb(index, dbNodes, edges);
  });
});

describe('replay: デモデータ相当', () => {
  it('ルート以外のエッジは parentNodeId から再現され、フォールバック（合成）は不要', () => {
    const root = node('R', { created: 0 });
    const a = node('A', { created: 10 });
    const b = node('B', { created: 60, media: { ...NO_MEDIA, hasImage: true, imageRef: 'img-B' } });
    const nodes = [root, a, b];
    const edges = [edge('e1', 'R', 'A', 10), edge('e2', 'A', 'B', 60)];
    const history = [
      h(0, 'create_node', { node: root, parentNodeId: null }),
      h(10, 'create_node', { node: a, parentNodeId: 'R' }),
      h(60, 'create_node', { node: { ...b, media: { ...NO_MEDIA } }, parentNodeId: 'A' }),
      h(65, 'update_node', { nodeId: 'B', media: { hasImage: true, imageRef: 'img-B' } }),
    ];
    const index = build(nodes, edges, history, ['img-B']);
    expect(index.diagnostics.synthetic).toBe(0);
    expect(nodeAt(stateAt(index, at(62)), 'B')!.imageStatus).toBe('none');
    expect(nodeAt(stateAt(index, at(65)), 'B')!.imageStatus).toBe('available');
    expectEndMatchesDb(index, nodes, edges, ['img-B']);
  });
});
