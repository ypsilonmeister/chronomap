// 計測用の決定的なテストデータ（純粋関数）。乱数はシード固定で、現在時刻や UUID は使わない。

export const COLUMNS = 20;
export const SPACING_X = 320;
export const SPACING_Y = 170;
export const BASE_TIME = Date.parse('2026-01-01T00:00:00.000Z');
export const PAGE_ID = 'bench-page';

const COLORS = ['default', 'blue', 'green', 'orange', 'pink', 'purple', 'red'];
const CHARS = 'あいうえおかきくけこさしすせそたちつてとなにぬねの思考記録地図時間計画整理発想検討課題結果';
const MAX_CHILDREN = 4;

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 深さ優先順 k 番目の格子セル。行ごとに折り返して親子を近くに保つ */
export function gridCell(k) {
  const row = Math.floor(k / COLUMNS);
  const col = row % 2 === 0 ? k % COLUMNS : COLUMNS - 1 - (k % COLUMNS);
  return { row, col };
}

const pad = (n, width) => String(n).padStart(width, '0');
const iso = (seconds) => new Date(BASE_TIME + seconds * 1000).toISOString();

export function createFixture({ seed = 14, nodes: nodeCount = 500, images: imageCount = 50 } = {}) {
  const rand = mulberry32(seed);
  const int = (min, max) => min + Math.floor(rand() * (max - min + 1));
  const text = (min, max) => Array.from({ length: int(min, max) }, () => CHARS[int(0, CHARS.length - 1)]).join('');

  // 子は最大 MAX_CHILDREN の 1 本の木を作り、深さ優先順に番号を振り直す
  const children = Array.from({ length: nodeCount }, () => []);
  const open = [0];
  for (let i = 1; i < nodeCount; i++) {
    const slot = int(0, open.length - 1);
    const parent = open[slot];
    children[parent].push(i);
    if (children[parent].length === MAX_CHILDREN) open.splice(slot, 1);
    open.push(i);
  }
  const parentOf = [];
  const stack = [[0, -1]];
  while (stack.length > 0) {
    const [raw, parent] = stack.pop();
    const index = parentOf.length;
    parentOf.push(parent);
    for (let c = children[raw].length - 1; c >= 0; c--) stack.push([children[raw][c], index]);
  }

  // 画像ノードは縦に隣接させない（ルートは文字が大きいので除く）
  const candidates = Array.from({ length: nodeCount - 1 }, (_, i) => i + 1);
  for (let i = candidates.length - 1; i > 0; i--) {
    const j = int(0, i);
    [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
  }
  const imageIndexes = new Set();
  const usedCells = new Set();
  for (const k of candidates) {
    if (imageIndexes.size === imageCount) break;
    const { row, col } = gridCell(k);
    if (usedCells.has(`${row - 1},${col}`) || usedCells.has(`${row + 1},${col}`)) continue;
    usedCells.add(`${row},${col}`);
    imageIndexes.add(k);
  }
  if (imageIndexes.size !== imageCount) throw new Error(`画像ノードを ${imageCount} 個配置できません`);

  const rows = Math.ceil(nodeCount / COLUMNS);
  const home = (k) => {
    const { row, col } = gridCell(k);
    return { x: (col - (COLUMNS - 1) / 2) * SPACING_X, y: (row - (rows - 1) / 2) * SPACING_Y };
  };
  const nodeId = (k) => `bench-node-${pad(k, 3)}`;
  const nodeText = (k) => text(6, imageIndexes.has(k) ? 26 : 40);

  const history = [];
  const record = (seconds, action, payload) => {
    history.push({ entryId: `bench-history-${pad(history.length, 4)}`, pageId: PAGE_ID, timestamp: iso(seconds), action, payload });
  };

  const nodes = [];
  const edges = [];
  for (let k = 0; k < nodeCount; k++) {
    const id = nodeId(k);
    const hasImage = imageIndexes.has(k);
    const node = {
      id,
      pageId: PAGE_ID,
      text: nodeText(k),
      color: COLORS[int(0, COLORS.length - 1)],
      media: { hasImage, imageRef: hasImage ? `img-${id}` : '', hasAudio: false, audioRef: '' },
      position: home(k),
      createdAt: iso(k),
      updatedAt: iso(k),
    };
    nodes.push(node);
    const parent = parentOf[k];
    if (parent >= 0) {
      edges.push({ id: `bench-edge-${pad(k, 3)}`, pageId: PAGE_ID, source: nodeId(parent), target: id, createdAt: iso(k) });
    }
    record(k, 'create_node', { node: structuredClone(node), parentNodeId: parent >= 0 ? nodeId(parent) : null });
  }

  // 後半: 全ノードを表示したまま、移動と編集を交互に行う（media は変えない）
  const edits = Math.round(nodeCount * 0.4);
  for (let j = 0; j < edits; j++) {
    const seconds = nodeCount + j * 2.5;
    const k = int(0, nodeCount - 1);
    const node = nodes[k];
    if (j % 2 === 0) {
      node.position = { x: home(k).x + int(-50, 50), y: home(k).y };
      record(seconds, 'move_node', { nodeId: node.id, position: { ...node.position } });
    } else {
      node.text = nodeText(k);
      node.color = COLORS[int(0, COLORS.length - 1)];
      record(seconds, 'update_node', { nodeId: node.id, text: node.text, color: node.color });
    }
    node.updatedAt = iso(seconds);
  }

  const page = { pageId: PAGE_ID, title: 'ベンチマーク', createdAt: iso(0), updatedAt: history[history.length - 1].timestamp };
  const images = [...imageIndexes].sort((a, b) => a - b).map((k) => ({ id: `img-${nodeId(k)}`, nodeIndex: k }));
  return { page, nodes, edges, history, images };
}
