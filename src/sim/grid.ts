import {
  directionFromDelta,
  oppositeDirection,
  type AgvType,
  type CellKind,
  type Direction,
  type GridCell,
  type GridPos,
  type SkuColor,
} from './types.ts';

export class WarehouseGrid {
  readonly width: number;
  readonly height: number;
  readonly cells: GridCell[];

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.cells = new Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        this.cells[y * width + x] = {
          x,
          y,
          kind: 'floor',
          oneWay: null,
          sku: null,
          stock: 0,
          maxStock: 6,
          buffer: [],
          bufferCapacity: 3,
          congestionHeat: 0,
          accessHeat: 0,
        };
      }
    }
  }

  inBounds(x: number, y: number): boolean {
    return x >= 0 && y >= 0 && x < this.width && y < this.height;
  }

  get(x: number, y: number): GridCell | null {
    if (!this.inBounds(x, y)) return null;
    return this.cells[y * this.width + x];
  }

  indexOf(x: number, y: number): number {
    return y * this.width + x;
  }

  setCell(
    x: number,
    y: number,
    kind: CellKind,
    options?: { oneWay?: Direction | null; sku?: SkuColor | null }
  ): GridCell | null {
    const cell = this.get(x, y);
    if (!cell) return null;
    cell.kind = kind;
    cell.oneWay = kind === 'floor' ? (options?.oneWay ?? null) : null;
    if (kind === 'rack') {
      cell.sku = options?.sku ?? 'amber';
      cell.stock = cell.maxStock;
    } else {
      cell.sku = null;
      cell.stock = 0;
    }
    if (kind !== 'handoff') {
      cell.buffer = [];
    }
    return cell;
  }

  setOneWay(x: number, y: number, dir: Direction | null): boolean {
    const cell = this.get(x, y);
    if (!cell || cell.kind !== 'floor') return false;
    cell.oneWay = dir;
    return true;
  }

  /**
   * Determines whether an AGV can drive *through* a cell.
   * Floor, inbound, outbound, charger, and handoff stations are drivable
   * (handoff/inbound/outbound/charger can be entered to dock; racks & walls are solid obstacles).
   */
  isDrivable(x: number, y: number, _agvType?: AgvType): boolean {
    const cell = this.get(x, y);
    if (!cell) return false;
    return cell.kind !== 'rack' && cell.kind !== 'wall';
  }

  /**
   * Computes movement cost from (fx, fy) to adjacent (tx, ty).
   * Respects one-way lanes strongly so AGVs follow player-painted highways,
   * while keeping a very high penalty for reversing instead of hard-crashing if trapped.
   */
  getStepCost(fx: number, fy: number, tx: number, ty: number, agvType: AgvType): number {
    const from = this.get(fx, fy);
    const to = this.get(tx, ty);
    if (!from || !to || !this.isDrivable(tx, ty, agvType)) {
      return Infinity;
    }

    const stepDir = directionFromDelta(tx - fx, ty - fy);
    if (!stepDir) return Infinity;

    let cost = 1.0;

    // Respect one-way direction on destination tile
    if (to.oneWay !== null) {
      if (to.oneWay === stepDir) {
        // Highway bonus encourages using player-painted lanes
        cost *= 0.72;
      } else if (to.oneWay === oppositeDirection(stepDir)) {
        // Strongly forbid going against a one-way lane (effectively blocked unless completely cornered)
        cost += 28.0;
      } else {
        // Crossing perpendicular to a lane has mild merge cost
        cost += 0.35;
      }
    }

    // Also respect leaving a one-way tile against its arrow
    if (from.oneWay !== null && from.oneWay === oppositeDirection(stepDir)) {
      cost += 20.0;
    }

    // Mildly discourage driving straight across chargers/handoffs unless it's the target
    if (to.kind === 'charger' || to.kind === 'handoff') {
      cost += 1.4;
    }

    return cost;
  }

  /**
   * Returns walkable cells orthogonally adjacent to (x, y) — used for docking beside a rack.
   */
  getAdjacentDrivable(x: number, y: number, agvType?: AgvType): GridPos[] {
    const out: GridPos[] = [];
    const dirs = [
      { x: 0, y: -1 },
      { x: 1, y: 0 },
      { x: 0, y: 1 },
      { x: -1, y: 0 },
    ];
    for (const d of dirs) {
      const nx = x + d.x;
      const ny = y + d.y;
      if (this.isDrivable(nx, ny, agvType)) {
        out.push({ x: nx, y: ny });
      }
    }
    return out;
  }

  findCellsByKind(kind: CellKind): GridCell[] {
    return this.cells.filter((c) => c.kind === kind);
  }

  decayHeatmaps(congestionDecay = 0.992, accessDecay = 0.997): void {
    for (let i = 0; i < this.cells.length; i++) {
      const c = this.cells[i];
      if (c.congestionHeat > 0.001) c.congestionHeat *= congestionDecay;
      else c.congestionHeat = 0;
      if (c.accessHeat > 0.001) c.accessHeat *= accessDecay;
      else c.accessHeat = 0;
    }
  }
}
