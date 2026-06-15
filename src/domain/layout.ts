import { MindMapNode, Edge, Position } from '../types';

/** ノードの描画サイズを返す関数。レイアウトを DOM 非依存に保つため外部から注入する。 */
export type NodeSizeFn = (node: MindMapNode) => { width: number; height: number };

// サイズ関数が渡されない場合の概算サイズ（テキスト計測ができない環境向けのフォールバック）
const DEFAULT_NODE_SIZE: NodeSizeFn = () => ({ width: 160, height: 48 });

// 重なり解消時にノード間へ確保する最小の余白（px）
const OVERLAP_GAP = 28;
// 反復回数の上限（病的なケースでの無限ループ防止。通常は数十回で収束する）
const MAX_OVERLAP_ITERATIONS = 600;

/**
 * 放射状レイアウトアルゴリズムに基づいて、ノードの自動整列座標を計算します。
 * 計算結果は引数で渡された outPositions マップに格納されます。
 * 放射状配置のあと、ノード同士が決して重ならないよう矩形分離パスを適用します。
 *
 * @param measureNode 各ノードの描画サイズを返す関数。重なり判定に使用する。
 */
export function runAutoLayout(
  nodes: readonly MindMapNode[],
  edges: readonly Edge[],
  rootNode: MindMapNode,
  outPositions: Map<string, Position>,
  measureNode: NodeSizeFn = DEFAULT_NODE_SIZE
): void {
  const getChildren = (nodeId: string) => {
    return nodes.filter((n) => edges.some((e) => e.source === nodeId && e.target === n.id));
  };

  // 各ノードのサブツリーに含まれる全ノード数（重み、最小1）を計算
  const subtreeWeights = new Map<string, number>();
  const calculateWeights = (nodeId: string): number => {
    const nodeChildren = getChildren(nodeId);
    if (nodeChildren.length === 0) {
      subtreeWeights.set(nodeId, 1);
      return 1;
    }
    let weight = 0;
    for (const child of nodeChildren) {
      weight += calculateWeights(child.id);
    }
    subtreeWeights.set(nodeId, weight);
    return weight;
  };

  calculateWeights(rootNode.id);

  // ルートノードを中央に配置
  outPositions.set(rootNode.id, { x: 0, y: 0 });

  const children = getChildren(rootNode.id);
  if (children.length === 0) return;

  const radiusStep = 240; // 階層ごとの距離

  // 再帰的に放射状に子ノードを配置する関数
  const layoutSubtree = (
    nodeId: string,
    parentX: number,
    parentY: number,
    startAngle: number,
    endAngle: number
  ) => {
    const nodeChildren = getChildren(nodeId);
    if (nodeChildren.length === 0) return;

    let childrenWeightSum = 0;
    for (const child of nodeChildren) {
      childrenWeightSum += subtreeWeights.get(child.id) || 1;
    }

    const parentAngleSpan = endAngle - startAngle;
    let currentAngle = startAngle;

    for (const child of nodeChildren) {
      const childWeight = subtreeWeights.get(child.id) || 1;
      const angleSpan = parentAngleSpan * (childWeight / childrenWeightSum);
      
      const angle = currentAngle + angleSpan / 2;
      const dist = 200; // 孫以降の距離はやや短めに

      const childX = parentX + dist * Math.cos(angle);
      const childY = parentY + dist * Math.sin(angle);

      outPositions.set(child.id, { x: childX, y: childY });

      // 親ノードの進行方向 angle を中心とした扇形に子ノードを広げる
      const maxSpan = Math.PI / 1.5; // 最大120度
      const childSpan = Math.min(angleSpan, maxSpan);
      const childStart = angle - childSpan / 2;
      const childEnd = angle + childSpan / 2;

      layoutSubtree(child.id, childX, childY, childStart, childEnd);

      currentAngle += angleSpan;
    }
  };

  // ルートノードの直接の子ノードたちを 360 度に均等（または重みに応じて）配置
  let currentAngle = 0;
  let rootChildrenWeightSum = 0;
  for (const c of children) {
    rootChildrenWeightSum += subtreeWeights.get(c.id) || 1;
  }

  for (const child of children) {
    const childWeight = subtreeWeights.get(child.id) || 1;
    const angleSpan = (2 * Math.PI) * (childWeight / rootChildrenWeightSum);
    const angle = currentAngle + angleSpan / 2;

    const childX = 0 + radiusStep * Math.cos(angle);
    const childY = 0 + radiusStep * Math.sin(angle);

    outPositions.set(child.id, { x: childX, y: childY });

    // 孫ノード以降の配置
    const maxSpan = children.length === 1 ? Math.PI : Math.min(angleSpan, Math.PI / 1.5);
    const childStart = angle - maxSpan / 2;
    const childEnd = angle + maxSpan / 2;

    layoutSubtree(child.id, childX, childY, childStart, childEnd);

    currentAngle += angleSpan;
  }

  // 放射状配置だけではサイズ可変なノードが重なりうるため、重なりを反復的に解消する
  resolveOverlaps(nodes, outPositions, measureNode, rootNode.id);
}

/**
 * ノードの矩形（描画サイズ + 余白）が互いに重ならないよう、座標を反復的に押し離します。
 * ルートノードは中心に固定し、移動させません。outPositions を直接書き換えます。
 */
function resolveOverlaps(
  nodes: readonly MindMapNode[],
  positions: Map<string, Position>,
  measureNode: NodeSizeFn,
  rootId: string
): void {
  // 各ノードの半幅・半高（余白込み）を事前計算
  const boxes = nodes
    .filter((n) => positions.has(n.id))
    .map((n) => {
      const size = measureNode(n);
      return {
        id: n.id,
        halfW: size.width / 2 + OVERLAP_GAP / 2,
        halfH: size.height / 2 + OVERLAP_GAP / 2,
        fixed: n.id === rootId,
      };
    });

  for (let iter = 0; iter < MAX_OVERLAP_ITERATIONS; iter++) {
    let movedAny = false;

    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i];
        const b = boxes[j];
        const pa = positions.get(a.id)!;
        const pb = positions.get(b.id)!;

        let dx = pb.x - pa.x;
        let dy = pb.y - pa.y;

        // 中心が完全に一致している場合は決定論的に微小ずらし（振動防止）
        if (dx === 0 && dy === 0) {
          dx = a.id < b.id ? -0.01 : 0.01;
          dy = 0.01;
        }

        const overlapX = a.halfW + b.halfW - Math.abs(dx);
        const overlapY = a.halfH + b.halfH - Math.abs(dy);

        // 両軸で重なっている場合のみ衝突
        if (overlapX > 0 && overlapY > 0) {
          // めり込みの浅い軸方向（最小移動量）に押し離す
          if (overlapX < overlapY) {
            const shift = (dx < 0 ? -1 : 1) * overlapX;
            applySeparation(pa, pb, a.fixed, b.fixed, shift, 0);
          } else {
            const shift = (dy < 0 ? -1 : 1) * overlapY;
            applySeparation(pa, pb, a.fixed, b.fixed, 0, shift);
          }
          movedAny = true;
        }
      }
    }

    if (!movedAny) break; // 重なりがなくなったら終了
  }
}

/**
 * 2 ノードを指定ベクトルだけ押し離します。固定ノードは動かさず、相手に全量を負担させます。
 * どちらも非固定なら半分ずつ分担します。
 */
function applySeparation(
  pa: Position,
  pb: Position,
  aFixed: boolean,
  bFixed: boolean,
  shiftX: number,
  shiftY: number
): void {
  if (aFixed && bFixed) return; // 両方固定（通常は起こらない）なら何もしない

  if (aFixed) {
    pb.x += shiftX;
    pb.y += shiftY;
  } else if (bFixed) {
    pa.x -= shiftX;
    pa.y -= shiftY;
  } else {
    pa.x -= shiftX / 2;
    pa.y -= shiftY / 2;
    pb.x += shiftX / 2;
    pb.y += shiftY / 2;
  }
}
