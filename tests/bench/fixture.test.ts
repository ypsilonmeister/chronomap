import { describe, it, expect } from 'vitest';
import { createFixture, gridCell } from '../../bench/fixture.mjs';
import { buildTimelineIndex, stateAt } from '../../src/domain/replay';

const fixture = createFixture({ seed: 14, nodes: 500, images: 50 });

describe('bench fixture', () => {
  it('同じシードなら同じデータ、別のシードなら異なる', () => {
    expect(createFixture({ seed: 14, nodes: 500, images: 50 })).toEqual(fixture);
    expect(createFixture({ seed: 15, nodes: 500, images: 50 })).not.toEqual(fixture);
  });

  it('件数と ID の一意性', () => {
    const { nodes, edges, images, history } = fixture;
    expect([nodes.length, edges.length, images.length, history.length]).toEqual([500, 499, 50, 700]);
    expect(history.filter((h: any) => h.action === 'move_node')).toHaveLength(100);
    expect(history.filter((h: any) => h.action === 'update_node')).toHaveLength(100);
    expect(new Set(nodes.map((n: any) => n.id)).size).toBe(500);
    expect(new Set(history.map((h: any) => h.entryId)).size).toBe(700);
  });

  it('1 本の木で、子は最大 4', () => {
    const seen = new Set([fixture.nodes[0].id]);
    const childCount = new Map<string, number>();
    for (const e of fixture.edges) {
      expect(seen.has(e.source)).toBe(true);
      expect(seen.has(e.target)).toBe(false);
      seen.add(e.target);
      childCount.set(e.source, (childCount.get(e.source) ?? 0) + 1);
    }
    expect(seen.size).toBe(500);
    expect(Math.max(...childCount.values())).toBeLessThanOrEqual(4);
  });

  it('画像ノードは縦に隣接しない', () => {
    const cells = fixture.images.map((i: any) => gridCell(i.nodeIndex));
    const keys = new Set(cells.map((c: any) => `${c.row},${c.col}`));
    for (const c of cells) expect(keys.has(`${c.row + 1},${c.col}`)).toBe(false);
  });

  it('履歴リプレイの最終状態が DB と一致し、画像は常に表示できる', () => {
    const index = buildTimelineIndex({
      nodes: fixture.nodes,
      edges: fixture.edges,
      history: fixture.history,
      availableImageKeys: new Set<string>(fixture.images.map((i: any) => i.id)),
    });
    expect(index.mode).toBe('replay');
    expect(index.diagnostics).toMatchObject({ dropped: 0, unresolved: 0, synthetic: 0 });

    for (const h of fixture.history) {
      for (const n of stateAt(index, Date.parse(h.timestamp)).nodes) {
        if (n.media.hasImage) expect(n.imageStatus).toBe('available');
      }
    }

    const last = stateAt(index, Infinity);
    expect(last.nodes).toHaveLength(500);
    expect(last.edges).toHaveLength(499);
    const byId = new Map(last.nodes.map((n) => [n.id, n]));
    for (const n of fixture.nodes) {
      expect(byId.get(n.id)).toMatchObject({ text: n.text, color: n.color, position: n.position, media: n.media });
    }
  });
});
