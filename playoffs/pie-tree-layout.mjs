/** Width-bounded geometry for game-probability pies and their final outcomes. */
const positive = (value, name) => {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(`${name} must be positive and finite.`);
  return value;
};
const nonnegative = (value, name) => {
  if (!Number.isFinite(value) || value < 0) throw new RangeError(`${name} must be nonnegative and finite.`);
  return value;
};

function binaryPosition(id) {
  if (id === 'root' || id === '') return { id: 'root', depth: 0, rank: 0 };
  if (typeof id !== 'string' || !/^[WL]+$/.test(id) || id.length > 30)
    throw new RangeError('A pie-tree node ID must be root or a W/L path of at most 30 games.');
  return { id, depth: id.length, rank: [...id].reduce((rank, outcome) => rank * 2 + Number(outcome === 'L'), 0) };
}

/**
 * Every row spans the same exact width. Internal nodes represent their next
 * game; actual terminal nodes are zero-radius endpoint anchors, not game pies.
 * There is no camera or width-fitting scale: returned positions are CSS pixels.
 * A depth-limited node with nextGame still present remains a game/preview node.
 */
export function layoutPieTree(inputNodes, {
  width = 390, padding = 14, rowGap = 56, top = 24,
  maxRadius = 14, leafGap = 30, bottom = 12,
} = {}) {
  if (!Array.isArray(inputNodes)) throw new TypeError('Pie-tree nodes must be an array.');
  for (const [name, value] of Object.entries({ width, rowGap, maxRadius, leafGap })) positive(value, name);
  for (const [name, value] of Object.entries({ padding, top, bottom })) nonnegative(value, name);
  if (padding * 2 >= width) throw new RangeError('Pie-tree width must exceed twice its padding.');
  const innerWidth = width - padding * 2, ids = new Set();
  let maxDepth = 0;
  const normalized = inputNodes.map(node => {
    const position = binaryPosition(node?.id);
    if (ids.has(position.id)) throw new RangeError(`Duplicate pie-tree node ${position.id}.`);
    if (node.depth !== undefined && node.depth !== position.depth)
      throw new RangeError(`Depth disagrees with pie-tree node ${position.id}.`);
    ids.add(position.id);
    maxDepth = Math.max(maxDepth, position.depth);
    return { node, ...position };
  });
  const nodes = normalized.map(descriptor => {
    const { node, depth, rank } = descriptor;
    const terminal = node.terminal ?? (Object.hasOwn(node, 'nextGame') ? node.nextGame === null : depth === maxDepth);
    const game = terminal ? null : node.nextGame || null;
    const slotWidth = innerWidth / 2 ** depth;
    const radius = terminal ? 0 : Math.min(maxRadius, Math.max(0, slotWidth / 2 - 1));
    const y = top + (terminal && depth ? (depth - 1) * rowGap + leafGap : depth * rowGap);
    return { ...descriptor, terminal, game, slotWidth, radius,
      x: padding + (rank + .5) * slotWidth, y };
  }).sort((a, b) => a.depth - b.depth || a.rank - b.rank);
  const byId = new Map(nodes.map(node => [node.id, node]));
  const edges = [];
  for (const child of nodes) {
    if (!child.depth) continue;
    const parentId = child.depth === 1 ? 'root' : child.id.slice(0, -1);
    const parent = byId.get(parentId);
    if (!parent) continue;
    edges.push({ parentId, childId: child.id, outcome: child.id.at(-1),
      x1: parent.x, y1: parent.y + parent.radius,
      x2: child.x, y2: child.y - child.radius });
  }
  const rowMap = new Map();
  for (const node of nodes) {
    if (!rowMap.has(node.depth)) rowMap.set(node.depth, { depth: node.depth, y: node.y,
      game: node.game, terminal: node.terminal, slotWidth: node.slotWidth, nodes: [] });
    rowMap.get(node.depth).nodes.push(node);
  }
  const rows = [...rowMap.values()].map(row => ({ ...row, count: row.nodes.length }));
  const leaves = nodes.filter(node => node.terminal).sort((a, b) => a.rank - b.rank || a.depth - b.depth);
  const boundaryNodes = nodes.filter(node => !byId.has(node.id === 'root' ? 'W' : node.id + 'W')
    && !byId.has(node.id === 'root' ? 'L' : node.id + 'L'));
  const height = nodes.reduce((value, node) => Math.max(value, node.y + node.radius), top) + bottom;
  return { width, height, maxDepth, innerWidth, padding, top, rowGap, maxRadius, leafGap, bottom,
    rows, nodes, byId, edges, leaves, boundaryNodes };
}
