import type { SpecMapNode, SpecMapSnapshot } from "@mermaide/protocol";

export const NODE_WIDTH = 252;
export const NODE_HEIGHT = 88;
export const COLUMN_GAP = 72;
export const ROW_GAP = 24;
export const GRAPH_PADDING = 20;
export const GRAPH_HEADER = 48;
export const COLUMN_COUNT = 4;

export interface PositionedNode {
  readonly node: SpecMapNode;
  readonly x: number;
  readonly y: number;
}

/** A bounded snapshot keeps the fixed-column layout usable without a layout dependency. */
export function mapLayout(snapshot: SpecMapSnapshot): { nodes: PositionedNode[]; width: number; height: number } {
  const rows = [0, 0, 0, 0];
  const nodes = snapshot.nodes.map((node) => {
    const column = node.kind === "design" ? 1 : node.kind === "task" ? 2 : node.kind === "evidence" ? 3 : 0;
    const row = rows[column]!;
    rows[column] = row + 1;
    return { node, x: GRAPH_PADDING + column * (NODE_WIDTH + COLUMN_GAP), y: GRAPH_HEADER + row * (NODE_HEIGHT + ROW_GAP) };
  });
  return {
    nodes,
    width: GRAPH_PADDING * 2 + COLUMN_COUNT * NODE_WIDTH + (COLUMN_COUNT - 1) * COLUMN_GAP,
    height: GRAPH_HEADER + Math.max(1, ...rows) * (NODE_HEIGHT + ROW_GAP),
  };
}
