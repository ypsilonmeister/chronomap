import { describe, it, expect } from 'vitest';
import { runAutoLayout } from '../../src/domain/layout';
import { MindMapNode, Edge, Position } from '../../src/types';

describe('layout algorithm', () => {
  const rootNode: MindMapNode = {
    id: 'root',
    pageId: 'page1',
    text: 'Root',
    media: { hasImage: false, imageRef: '', hasAudio: false, audioRef: '' },
    position: { x: 0, y: 0 },
    createdAt: '2026-06-12T00:00:00Z',
    updatedAt: '2026-06-12T00:00:00Z',
  };

  const child1: MindMapNode = {
    id: 'child1',
    pageId: 'page1',
    text: 'Child 1',
    media: { hasImage: false, imageRef: '', hasAudio: false, audioRef: '' },
    position: { x: 0, y: 0 },
    createdAt: '2026-06-12T00:01:00Z',
    updatedAt: '2026-06-12T00:01:00Z',
  };

  const child2: MindMapNode = {
    id: 'child2',
    pageId: 'page1',
    text: 'Child 2',
    media: { hasImage: false, imageRef: '', hasAudio: false, audioRef: '' },
    position: { x: 0, y: 0 },
    createdAt: '2026-06-12T00:02:00Z',
    updatedAt: '2026-06-12T00:02:00Z',
  };

  const nodes = [rootNode, child1, child2];
  const edges: Edge[] = [
    { id: 'e1', pageId: 'page1', source: 'root', target: 'child1', createdAt: '2026-06-12T00:01:00Z' },
    { id: 'e2', pageId: 'page1', source: 'root', target: 'child2', createdAt: '2026-06-12T00:02:00Z' },
  ];

  it('runAutoLayout should position root at (0, 0) and arrange children radially', () => {
    const outPositions = new Map<string, Position>();
    runAutoLayout(nodes, edges, rootNode, outPositions);

    // Root should be centered
    expect(outPositions.get('root')).toEqual({ x: 0, y: 0 });

    // Children should be placed at a distance
    const pos1 = outPositions.get('child1')!;
    const pos2 = outPositions.get('child2')!;

    expect(pos1).toBeDefined();
    expect(pos2).toBeDefined();

    // Verify distance from center (approx radiusStep = 240)
    const dist1 = Math.hypot(pos1.x, pos1.y);
    const dist2 = Math.hypot(pos2.x, pos2.y);
    expect(dist1).toBeCloseTo(240, 1);
    expect(dist2).toBeCloseTo(240, 1);

    // Verify radial spacing (angles should be diametrically opposed since 2 nodes are arranged in 360 degrees)
    // angle difference should be approx 180 degrees (Math.PI)
    const angle1 = Math.atan2(pos1.y, pos1.x);
    const angle2 = Math.atan2(pos2.y, pos2.x);
    let diff = Math.abs(angle1 - angle2);
    if (diff > Math.PI) diff = 2 * Math.PI - diff;
    expect(diff).toBeCloseTo(Math.PI, 1);
  });

  it('runAutoLayout should never produce overlapping nodes, even with many large children', () => {
    // ルートに大きめのサイズの子ノードを多数ぶら下げ、放射状配置だけでは重なる状況を作る
    const manyNodes: MindMapNode[] = [rootNode];
    const manyEdges: Edge[] = [];
    const CHILD_COUNT = 12;
    for (let i = 0; i < CHILD_COUNT; i++) {
      manyNodes.push({
        id: `c${i}`,
        pageId: 'page1',
        text: `Child ${i}`,
        media: { hasImage: false, imageRef: '', hasAudio: false, audioRef: '' },
        position: { x: 0, y: 0 },
        createdAt: '2026-06-12T00:00:00Z',
        updatedAt: '2026-06-12T00:00:00Z',
      });
      manyEdges.push({ id: `e${i}`, pageId: 'page1', source: 'root', target: `c${i}`, createdAt: '2026-06-12T00:00:00Z' });
    }

    // 大きめの固定サイズを返す measureNode（重なりを誘発しやすくする）
    const measureNode = () => ({ width: 200, height: 100 });

    const outPositions = new Map<string, Position>();
    runAutoLayout(manyNodes, manyEdges, rootNode, outPositions, measureNode);

    // 全ノードペアについて矩形（サイズのみ、余白は含めず厳密な重なりを検査）が重ならないことを確認
    const ids = manyNodes.map((n) => n.id);
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const pa = outPositions.get(ids[i])!;
        const pb = outPositions.get(ids[j])!;
        const sa = measureNode();
        const sb = measureNode();
        const overlapX = sa.width / 2 + sb.width / 2 - Math.abs(pb.x - pa.x);
        const overlapY = sa.height / 2 + sb.height / 2 - Math.abs(pb.y - pa.y);
        const overlapping = overlapX > 0 && overlapY > 0;
        expect(overlapping, `nodes ${ids[i]} and ${ids[j]} overlap`).toBe(false);
      }
    }
  });
});
