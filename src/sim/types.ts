export type Direction = 'N' | 'E' | 'S' | 'W';

export type CellKind =
  | 'floor'
  | 'rack'
  | 'handoff'
  | 'inbound'
  | 'outbound'
  | 'charger'
  | 'wall';

export type SkuColor = 'amber' | 'cyan' | 'coral' | 'emerald';

export const SKU_LIST: readonly SkuColor[] = ['amber', 'cyan', 'coral', 'emerald'];

export const SKU_LABELS: Record<SkuColor, string> = {
  amber: 'A-快銷橘',
  cyan: 'B-電控藍',
  coral: 'C-易碎紅',
  emerald: 'D-生鮮綠',
};

export const SKU_HEX: Record<SkuColor, string> = {
  amber: '#f59e0b',
  cyan: '#06b6d4',
  coral: '#f43f5e',
  emerald: '#10b981',
};

export interface GridPos {
  x: number;
  y: number;
}

export interface GridCell {
  x: number;
  y: number;
  kind: CellKind;
  /** Optional one-way traffic preference on walkable floor cells */
  oneWay: Direction | null;
  /** SKU assigned to rack cells */
  sku: SkuColor | null;
  /** Current stock count on a rack (0..maxStock) */
  stock: number;
  maxStock: number;
  /** Handoff station buffer slots (crates waiting to be picked up by Runner) */
  buffer: HandoffCrate[];
  bufferCapacity: number;
  /** Heatmap telemetry */
  congestionHeat: number;
  accessHeat: number;
}

export interface HandoffCrate {
  sku: SkuColor;
  orderId: number | null;
  reservedByAgvId: number | null;
}

export type AgvType = 'runner' | 'picker';

export type AgvState =
  | 'idle'
  | 'moving_to_pickup'
  | 'loading'
  | 'moving_to_handoff'
  | 'unloading'
  | 'moving_to_outbound'
  | 'moving_to_charger'
  | 'charging';

export interface AgvEntity {
  id: number;
  type: AgvType;
  /** Current integer grid position */
  x: number;
  y: number;
  /** Previous integer grid position for smooth render interpolation */
  prevX: number;
  prevY: number;
  /** Orientation angle in radians (0 = +X East, PI/2 = +Z South) */
  facing: number;
  prevFacing: number;
  /** Move progress between ticks (for variable speed: runner faster than picker) */
  moveCooldown: number;
  ticksPerTile: number;
  /** Current FSM state */
  state: AgvState;
  /** Lift / fork animation factor 0..1 */
  liftHeight: number;
  prevLiftHeight: number;
  /** Carried cargo */
  cargoSku: SkuColor | null;
  cargoOrderId: number | null;
  /** Assigned targets */
  pickupTarget: GridPos | null;
  dropoffTarget: GridPos | null;
  /** Remaining action timer in ticks (loading/unloading) */
  actionTimer: number;
  /** Planned path (next tiles to step into) */
  path: GridPos[];
  /** Consecutive ticks waited due to congestion / reservation conflict */
  waitTicks: number;
  /** Total ticks spent waiting & working for KPI calculation */
  totalWaitTicks: number;
  totalActiveTicks: number;
  /** Battery 0..100 */
  battery: number;
  /** Assigned charger cell */
  chargerTarget: GridPos | null;
  /** Tick when AGV was last dispatched (for fair round-robin dispatch) */
  lastAssignedTick: number;
  /** Human-readable diagnostic reason when state === 'idle' */
  idleReason: string | null;
}

export interface CoachTip {
  tone: 'info' | 'warn' | 'good';
  text: string;
}

export interface Order {
  id: number;
  sku: SkuColor;
  createdTick: number;
  deadlineTick: number;
  status: 'pending' | 'assigned_picker' | 'at_handoff' | 'assigned_runner' | 'completed' | 'expired';
  assignedAgvId: number | null;
  handoffPos: GridPos | null;
}

export interface SimEvent {
  type: 'pickup' | 'handoff' | 'deliver' | 'expired' | 'surge_start' | 'hot_sku_change' | 'level_complete';
  x?: number;
  y?: number;
  sku?: SkuColor;
  message?: string;
}

export interface KpiSnapshot {
  tick: number;
  elapsedSeconds: number;
  completedOrders: number;
  expiredOrders: number;
  throughputPerMin: number;
  utilizationPct: number;
  avgWaitSeconds: number;
  congestedAgvCount: number;
  activeAgvCount: number;
  runnerCount: number;
  pickerCount: number;
  pendingOrders: number;
  hotSku: SkuColor;
  surgeActive: boolean;
  surgeSecondsRemaining: number;
  nextSurgeSeconds: number;
  objectiveProgress: number;
  objectiveCompleted: boolean;
}

export interface LevelObjective {
  title: string;
  description: string;
  targetCompletedOrders: number;
  maxExpiredAllowed: number;
  minThroughputPerMin?: number;
}

export interface LevelConfig {
  id: string;
  name: string;
  subtitle: string;
  badge: string;
  width: number;
  height: number;
  orderIntervalTicks: number;
  orderLifetimeTicks: number;
  enableBattery: boolean;
  enableSurge: boolean;
  enableHotSku: boolean;
  allowDirectRunnerPick: boolean;
  objective: LevelObjective;
  cells: Array<{
    x: number;
    y: number;
    kind: CellKind;
    oneWay?: Direction | null;
    sku?: SkuColor | null;
  }>;
  initialAgvs: Array<{
    type: AgvType;
    x: number;
    y: number;
  }>;
}

export interface SerializedMap {
  version: 1;
  name: string;
  width: number;
  height: number;
  enableBattery: boolean;
  enableSurge: boolean;
  enableHotSku: boolean;
  allowDirectRunnerPick: boolean;
  cells: Array<{
    x: number;
    y: number;
    kind: CellKind;
    oneWay?: Direction | null;
    sku?: SkuColor | null;
  }>;
  agvs: Array<{
    type: AgvType;
    x: number;
    y: number;
  }>;
}

export const DIR_VECTORS: Record<Direction, GridPos> = {
  N: { x: 0, y: -1 },
  E: { x: 1, y: 0 },
  S: { x: 0, y: 1 },
  W: { x: -1, y: 0 },
};

export const DIR_ANGLES: Record<Direction, number> = {
  E: 0,
  S: Math.PI / 2,
  W: Math.PI,
  N: -Math.PI / 2,
};

export function directionFromDelta(dx: number, dy: number): Direction | null {
  if (dx === 1 && dy === 0) return 'E';
  if (dx === -1 && dy === 0) return 'W';
  if (dx === 0 && dy === 1) return 'S';
  if (dx === 0 && dy === -1) return 'N';
  return null;
}

export function oppositeDirection(dir: Direction): Direction {
  switch (dir) {
    case 'N': return 'S';
    case 'S': return 'N';
    case 'E': return 'W';
    case 'W': return 'E';
  }
}

export function rotateDirectionCW(dir: Direction): Direction {
  switch (dir) {
    case 'N': return 'E';
    case 'E': return 'S';
    case 'S': return 'W';
    case 'W': return 'N';
  }
}
