/** Pure geometry for a readable, top-down outcome tree and its pannable camera. */
const positive = (value, name) => {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(`${name} must be positive and finite.`);
  return value;
};
const finite = (value, name) => {
  if (!Number.isFinite(value)) throw new RangeError(`${name} must be finite.`);
  return value;
};

export function binaryRank(id) {
  if (id === 'root' || id === '') return 0;
  if (typeof id !== 'string' || !/^[WL]+$/.test(id) || id.length > 30)
    throw new RangeError('A binary tree node ID must be root or a W/L path of at most 30 games.');
  return [...id].reduce((rank, outcome) => rank * 2 + Number(outcome === 'L'), 0);
}

/**
 * x/y are card centers. Each row grows independently around the root, so the
 * first two generations remain readable without shrinking a 64-leaf diagram.
 * Original node objects are retained as descriptor.node and are never mutated.
 */
export function layoutTree(inputNodes, {
  pitch = 88, rowGap = 82, nodeWidth = 76, nodeHeight = 48, leafHeight = 86, padding = 16,
} = {}) {
  if (!Array.isArray(inputNodes)) throw new TypeError('Tree nodes must be an array.');
  for (const [name, value] of Object.entries({ pitch, rowGap, nodeWidth, nodeHeight, leafHeight })) positive(value, name);
  if (!Number.isFinite(padding) || padding < 0) throw new RangeError('Padding must be nonnegative.');
  const ids = new Set();
  const normalized = inputNodes.map(node => {
    const id = node.id === '' ? 'root' : node.id;
    const rank = binaryRank(id), depth = id === 'root' ? 0 : id.length;
    if (ids.has(id)) throw new RangeError(`Duplicate tree node ${id}.`);
    if (node.depth !== undefined && node.depth !== depth) throw new RangeError(`Depth disagrees with node ${id}.`);
    ids.add(id);
    return { node, id, depth, rank };
  });
  const maxDepth = Math.max(0, ...normalized.map(node => node.depth));
  const width = Math.max(nodeWidth, 2 ** maxDepth * pitch) + padding * 2;
  const rootIsLeaf = maxDepth === 0 && normalized.length > 0
    && (normalized[0].node.leaf ?? (Object.hasOwn(normalized[0].node, 'nextGame') ? normalized[0].node.nextGame === null : true));
  const top = padding + (rootIsLeaf ? leafHeight : nodeHeight) / 2;
  const nodes = normalized.map(descriptor => {
    const { node, depth, rank } = descriptor;
    const leaf = node.leaf ?? (Object.hasOwn(node, 'nextGame') ? node.nextGame === null : depth === maxDepth);
    return { ...descriptor, leaf, width: nodeWidth, height: leaf ? leafHeight : nodeHeight,
      x: width / 2 + (rank + .5 - 2 ** depth / 2) * pitch,
      y: top + depth * rowGap };
  });
  const byId = new Map(nodes.map(node => [node.id, node]));
  const edges = [];
  for (const child of nodes) {
    if (!child.depth) continue;
    const parentId = child.depth === 1 ? 'root' : child.id.slice(0, -1);
    const parent = byId.get(parentId);
    if (!parent) continue;
    edges.push({ parentId, childId: child.id, outcome: child.id.at(-1),
      x1: parent.x, y1: parent.y + parent.height / 2,
      x2: child.x, y2: child.y - child.height / 2 });
  }
  const height = nodes.length ? Math.max(...nodes.map(node => node.y + node.height / 2)) + padding : nodeHeight + padding * 2;
  return { width, height, maxDepth, centerX: width / 2, top, pitch, rowGap, padding, nodes, byId, edges };
}

function dimensions(viewport, layout) {
  positive(viewport?.width, 'Viewport width'); positive(viewport?.height, 'Viewport height');
  positive(layout?.width, 'World width'); positive(layout?.height, 'World height');
}

/** Camera x/y are CSS-pixel translations: screen = world * scale + translation. */
export function clampCamera(camera, viewport, layout) {
  dimensions(viewport, layout);
  const scale = positive(camera.scale, 'Camera scale');
  const width = layout.width * scale, height = layout.height * scale;
  const x = finite(camera.x ?? 0, 'Camera x'), y = finite(camera.y ?? 0, 'Camera y');
  return { scale,
    x: width <= viewport.width ? (viewport.width - width) / 2 : Math.max(viewport.width - width, Math.min(0, x)),
    y: height <= viewport.height ? 0 : Math.max(viewport.height - height, Math.min(0, y)) };
}

/** Readable 1x by default; never silently fits the complete tree to phone width. */
export function initialCamera(layout, viewport, { scale = 1 } = {}) {
  positive(scale, 'Camera scale');
  const rootX = layout.byId?.get('root')?.x ?? layout.width / 2;
  return clampCamera({ scale, x: viewport.width / 2 - rootX * scale, y: 0 }, viewport, layout);
}

export function worldToScreen(point, camera) {
  return { x: point.x * camera.scale + camera.x, y: point.y * camera.scale + camera.y };
}

export function screenToWorld(point, camera) {
  positive(camera.scale, 'Camera scale');
  return { x: (point.x - camera.x) / camera.scale, y: (point.y - camera.y) / camera.scale };
}

/** Keep the focal world point under the finger, unless a world boundary intervenes. */
export function zoomAroundPoint(camera, newScale, screenPoint, viewport, layout) {
  positive(newScale, 'Camera scale');
  const point = screenToWorld(screenPoint, camera);
  return clampCamera({ scale: newScale, x: screenPoint.x - point.x * newScale,
    y: screenPoint.y - point.y * newScale }, viewport, layout);
}

export function panCamera(camera, delta, viewport, layout) {
  const x = finite(delta.x ?? delta.dx ?? 0, 'Pan x'), y = finite(delta.y ?? delta.dy ?? 0, 'Pan y');
  return clampCamera({ ...camera, x: camera.x + x, y: camera.y + y }, viewport, layout);
}

/** Return the nearest containing card. Optional padding is measured in screen pixels. */
export function hitTest(layout, screenPoint, camera, { padding = 0 } = {}) {
  if (!Number.isFinite(padding) || padding < 0) throw new RangeError('Hit padding must be nonnegative.');
  const point = screenToWorld(screenPoint, camera), extra = padding / camera.scale;
  let nearest = null, distance = Infinity;
  for (const node of layout.nodes) {
    const dx = point.x - node.x, dy = point.y - node.y;
    if (Math.abs(dx) > node.width / 2 + extra || Math.abs(dy) > node.height / 2 + extra) continue;
    const candidate = dx * dx + dy * dy;
    if (candidate < distance) { nearest = node; distance = candidate; }
  }
  return nearest;
}
