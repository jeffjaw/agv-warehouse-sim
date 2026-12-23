import type { WarehouseGrid } from './grid.ts';
import type { AgvType, GridPos } from './types.ts';

/**
 * Space-Time Reservation Table for lightweight MAPF (Multi-Agent Path Finding).
 * Tracks vertex occupancy (x, y, t) and edge transitions to prevent collisions & head-on swaps.
 */
export class ReservationTable {
  private vertexMap = new Map<number, number>(); // key(x,y,t) -> agvId
  private edgeMap = new Map<number, number>(); // key(fx,fy,tx,ty,t) -> agvId
  private readonly width: number;
  private readonly height: number;
  private readonly gridSize: number;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.gridSize = width * height;
  }

  clear(): void {
    this.vertexMap.clear();
    this.edgeMap.clear();
  }

  private vKey(x: number, y: number, t: number): number {
    return t * this.gridSize + y * this.width + x;
  }

  private eKey(fx: number, fy: number, tx: number, ty: number, t: number): number {
    const fromIdx = fy * this.width + fx;
    const toIdx = ty * this.width + tx;
    // Safe integer packing for grids up to 64x64 (gridSize <= 4096)
    return ((t * this.gridSize + fromIdx) * this.gridSize) + toIdx;
  }

  reserveVertex(x: number, y: number, t: number, agvId: number): void {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    this.vertexMap.set(this.vKey(x, y, t), agvId);
  }

  reserveEdge(fx: number, fy: number, tx: number, ty: number, t: number, agvId: number): void {
    this.edgeMap.set(this.eKey(fx, fy, tx, ty, t), agvId);
  }

  isVertexReserved(x: number, y: number, t: number, ignoreAgvId: number): boolean {
    const holder = this.vertexMap.get(this.vKey(x, y, t));
    return holder !== undefined && holder !== ignoreAgvId;
  }

  isEdgeSwapped(fx: number, fy: number, tx: number, ty: number, t: number, ignoreAgvId: number): boolean {
    // Another agent moving from (tx, ty) -> (fx, fy) at time t -> t+1
    const holder = this.edgeMap.get(this.eKey(tx, ty, fx, fy, t));
    return holder !== undefined && holder !== ignoreAgvId;
  }

  canMove(
    fx: number,
    fy: number,
    tx: number,
    ty: number,
    t: number,
    agvId: number
  ): boolean {
    if (this.isVertexReserved(tx, ty, t + 1, agvId)) return false;
    if (this.isEdgeSwapped(fx, fy, tx, ty, t, agvId)) return false;
    return true;
  }

  /**
   * Reserves an AGV's planned trajectory over a short horizon (3–5 ticks).
   */
  reserveHorizon(
    agvId: number,
    startX: number,
    startY: number,
    path: GridPos[],
    ticksPerTile: number,
    horizon = 5
  ): void {
    let cx = startX;
    let cy = startY;
    this.reserveVertex(cx, cy, 0, agvId);
    let pathIdx = 0;

    for (let t = 0; t < horizon; t++) {
      const shouldStep = pathIdx < path.length && (t % ticksPerTile === 0);
      if (shouldStep) {
        const next = path[pathIdx];
        if (!this.canMove(cx, cy, next.x, next.y, t, agvId)) {
          // Stay in place for the remainder of the horizon if blocked
          this.reserveVertex(cx, cy, t + 1, agvId);
        } else {
          this.reserveEdge(cx, cy, next.x, next.y, t, agvId);
          cx = next.x;
          cy = next.y;
          this.reserveVertex(cx, cy, t + 1, agvId);
          pathIdx++;
        }
      } else {
        this.reserveVertex(cx, cy, t + 1, agvId);
      }
    }
  }
}

interface HeapNode {
  idx: number;
  f: number;
}

class MinHeap {
  private data: HeapNode[] = [];

  get size(): number {
    return this.data.length;
  }

  push(node: HeapNode): void {
    this.data.push(node);
    this.bubbleUp(this.data.length - 1);
  }

  pop(): HeapNode | undefined {
    if (this.data.length === 0) return undefined;
    const top = this.data[0];
    const last = this.data.pop()!;
    if (this.data.length > 0) {
      this.data[0] = last;
      this.sinkDown(0);
    }
    return top;
  }

  private bubbleUp(i: number): void {
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.data[i].f >= this.data[parent].f) break;
      const tmp = this.data[i];
      this.data[i] = this.data[parent];
      this.data[parent] = tmp;
      i = parent;
    }
  }

  private sinkDown(i: number): void {
    const n = this.data.length;
    while (true) {
      let smallest = i;
      const l = i * 2 + 1;
      const r = l + 1;
      if (l < n && this.data[l].f < this.data[smallest].f) smallest = l;
      if (r < n && this.data[r].f < this.data[smallest].f) smallest = r;
      if (smallest === i) break;
      const tmp = this.data[i];
      this.data[i] = this.data[smallest];
      this.data[smallest] = tmp;
      i = smallest;
    }
  }
}

const NEIGHBORS = [
  { dx: 1, dy: 0 },
  { dx: -1, dy: 0 },
  { dx: 0, dy: 1 },
  { dx: 0, dy: -1 },
];

/**
 * Weighted Grid A* respecting one-way lanes and optional dynamic occupancy penalties.
 * Returns array of tiles from first step to goal (excluding start).
 */
export function findPathAStar(
  grid: WarehouseGrid,
  start: GridPos,
  goal: GridPos,
  agvType: AgvType,
  occupiedTiles?: Set<number>,
  congestionBias = 0
): GridPos[] | null {
  if (start.x === goal.x && start.y === goal.y) return [];
  if (!grid.isDrivable(goal.x, goal.y, agvType)) return null;

  const w = grid.width;
  const total = w * grid.height;
  const gScore = new Float32Array(total);
  gScore.fill(Infinity);
  const cameFrom = new Int32Array(total);
  cameFrom.fill(-1);
  const closed = new Uint8Array(total);

  const startIdx = start.y * w + start.x;
  const goalIdx = goal.y * w + goal.x;
  gScore[startIdx] = 0;

  const open = new MinHeap();
  // Admissible heuristic scaled by min highway cost (0.72)
  const hScale = 0.72;
  open.push({
    idx: startIdx,
    f: (Math.abs(goal.x - start.x) + Math.abs(goal.y - start.y)) * hScale,
  });

  while (open.size > 0) {
    const current = open.pop()!;
    const cIdx = current.idx;
    if (cIdx === goalIdx) {
      // Reconstruct path
      const path: GridPos[] = [];
      let cur = goalIdx;
      while (cur !== startIdx && cur !== -1) {
        path.push({ x: cur % w, y: Math.floor(cur / w) });
        cur = cameFrom[cur];
      }
      path.reverse();
      return path;
    }

    if (closed[cIdx]) continue;
    closed[cIdx] = 1;

    const cx = cIdx % w;
    const cy = Math.floor(cIdx / w);
    const cg = gScore[cIdx];

    for (let i = 0; i < 4; i++) {
      const nx = cx + NEIGHBORS[i].dx;
      const ny = cy + NEIGHBORS[i].dy;
      if (!grid.inBounds(nx, ny)) continue;

      const nIdx = ny * w + nx;
      if (closed[nIdx]) continue;

      let stepCost = grid.getStepCost(cx, cy, nx, ny, agvType);
      if (!Number.isFinite(stepCost)) continue;

      // Add congestion avoidance penalty if requested (used on replanning around traffic jams)
      if (occupiedTiles && nIdx !== goalIdx && occupiedTiles.has(nIdx)) {
        stepCost += 4.5 + congestionBias;
      }

      if (congestionBias > 0) {
        const cell = grid.cells[nIdx];
        stepCost += cell.congestionHeat * congestionBias * 0.4;
      }

      const tentativeG = cg + stepCost;
      if (tentativeG < gScore[nIdx]) {
        cameFrom[nIdx] = cIdx;
        gScore[nIdx] = tentativeG;
        const h = (Math.abs(goal.x - nx) + Math.abs(goal.y - ny)) * hScale;
        open.push({ idx: nIdx, f: tentativeG + h });
      }
    }
  }

  return null;
}

/**
 * Finds the best reachable dock tile adjacent to a solid cell (like a Rack).
 */
export function findBestPathToAdjacent(
  grid: WarehouseGrid,
  start: GridPos,
  targetSolid: GridPos,
  agvType: AgvType,
  occupiedTiles?: Set<number>
): { dock: GridPos; path: GridPos[] } | null {
  const candidates = grid.getAdjacentDrivable(targetSolid.x, targetSolid.y, agvType);
  if (candidates.length === 0) return null;

  // Sort by Manhattan distance first for fast pruning
  candidates.sort(
    (a, b) =>
      Math.abs(a.x - start.x) + Math.abs(a.y - start.y) -
      (Math.abs(b.x - start.x) + Math.abs(b.y - start.y))
  );

  let best: { dock: GridPos; path: GridPos[]; score: number } | null = null;
  for (const dock of candidates) {
    const path = findPathAStar(grid, start, dock, agvType, occupiedTiles);
    if (!path) continue;
    const occPenalty = occupiedTiles && occupiedTiles.has(dock.y * grid.width + dock.x) ? 4 : 0;
    const score = path.length + occPenalty;
    if (!best || score < best.score) {
      best = { dock, path, score };
    }
  }

  return best ? { dock: best.dock, path: best.path } : null;
}
