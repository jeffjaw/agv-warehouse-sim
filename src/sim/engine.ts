import { WarehouseGrid } from './grid.ts';
import { findBestPathToAdjacent, findPathAStar, ReservationTable } from './pathfinding.ts';
import {
  DIR_ANGLES,
  directionFromDelta,
  type AgvEntity,
  type AgvType,
  type CellKind,
  type CoachTip,
  type Direction,
  type GridPos,
  type KpiSnapshot,
  type LevelConfig,
  type Order,
  type SerializedMap,
  type SimEvent,
  type SkuColor,
} from './types.ts';

export const SIM_HZ = 10; // 10 ticks per second fixed timestep
export const SIM_DT = 1 / SIM_HZ;

const LOADING_TICKS_RUNNER = 5;
const LOADING_TICKS_PICKER = 8;
const RESERVATION_HORIZON = 5;
const LOW_BATTERY_THRESHOLD = 22;
const CHARGED_BATTERY_THRESHOLD = 95;
const SURGE_CYCLE_TICKS = 450; // every 45s
const SURGE_DURATION_TICKS = 150; // lasts 15s
const HOT_SKU_ROTATION_TICKS = 350; // shifts every 35s

/**
 * Pure deterministic Warehouse Simulation Engine.
 * Zero Three.js or DOM dependencies — safe to run in Vitest or a Web Worker.
 */
export class SimulationEngine {
  grid!: WarehouseGrid;
  agvs: AgvEntity[] = [];
  orders: Order[] = [];
  level!: LevelConfig;

  tick = 0;
  completedOrders = 0;
  expiredOrders = 0;
  hotSku: SkuColor = 'amber';
  surgeActive = false;
  objectiveCompleted = false;

  /** Events produced during the latest tick (for audio / UI toast hooks) */
  events: SimEvent[] = [];

  private nextAgvId = 1;
  private nextOrderId = 1;
  private orderSpawnAccumulator = 0;
  private completionTimestamps: number[] = []; // ticks of recent completions (last 60s window)
  private reservations!: ReservationTable;
  private rngState = 1337;

  constructor(level: LevelConfig) {
    this.loadLevel(level);
  }

  /** Simple deterministic PRNG (Mulberry32) so tests & replays are reproducible */
  private rand(): number {
    let t = (this.rngState += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  loadLevel(level: LevelConfig): void {
    this.level = level;
    this.grid = new WarehouseGrid(level.width, level.height);
    this.reservations = new ReservationTable(level.width, level.height);
    this.agvs = [];
    this.orders = [];
    this.events = [];
    this.tick = 0;
    this.completedOrders = 0;
    this.expiredOrders = 0;
    this.completionTimestamps = [];
    this.nextAgvId = 1;
    this.nextOrderId = 1;
    this.orderSpawnAccumulator = level.orderIntervalTicks - 4; // first order arrives quickly
    this.hotSku = 'amber';
    this.surgeActive = false;
    this.objectiveCompleted = false;
    this.rngState = 1337;

    for (const c of level.cells) {
      this.grid.setCell(c.x, c.y, c.kind, {
        oneWay: c.oneWay ?? null,
        sku: c.sku ?? null,
      });
    }

    for (const a of level.initialAgvs) {
      this.spawnAgv(a.type, a.x, a.y);
    }

    // Seed 3 initial orders so AGVs spring into action immediately!
    for (let i = 0; i < 3; i++) {
      this.spawnOrder();
    }
  }

  spawnAgv(type: AgvType, x: number, y: number): AgvEntity | null {
    if (!this.grid.isDrivable(x, y, type)) return null;
    if (this.agvs.some((a) => a.x === x && a.y === y)) return null;

    const agv: AgvEntity = {
      id: this.nextAgvId++,
      type,
      x,
      y,
      prevX: x,
      prevY: y,
      facing: 0,
      prevFacing: 0,
      moveCooldown: 0,
      ticksPerTile: type === 'runner' ? 2 : 3, // Runner: 5 tiles/sec, Picker: 3.33 tiles/sec
      state: 'idle',
      liftHeight: 0,
      prevLiftHeight: 0,
      cargoSku: null,
      cargoOrderId: null,
      pickupTarget: null,
      dropoffTarget: null,
      actionTimer: 0,
      path: [],
      waitTicks: 0,
      totalWaitTicks: 0,
      totalActiveTicks: 0,
      battery: 78 + Math.floor(this.rand() * 22),
      chargerTarget: null,
      lastAssignedTick: -1,
      idleReason: '準備接單中...',
    };

    this.agvs.push(agv);
    return agv;
  }

  /**
   * Immediately injects a burst of orders so newly added AGVs or stress tests activate right away.
   */
  spawnOrdersBurst(count: number): number {
    let created = 0;
    for (let i = 0; i < count; i++) {
      const before = this.orders.length;
      this.spawnOrder(true);
      if (this.orders.length > before) created++;
    }
    return created;
  }

  removeAgvAt(x: number, y: number): boolean {
    const idx = this.agvs.findIndex((a) => a.x === x && a.y === y);
    if (idx === -1) return false;
    const removed = this.agvs[idx];
    this.releaseAgvReservations(removed);
    this.agvs.splice(idx, 1);
    return true;
  }

  /**
   * Spawns up to `count` AGVs spread across open floor tiles (great for stress-testing!).
   */
  spawnFleetBatch(type: AgvType, count: number): number {
    let spawned = 0;
    const occupied = new Set(this.agvs.map((a) => this.grid.indexOf(a.x, a.y)));
    const candidates: GridPos[] = [];
    for (let y = 1; y < this.grid.height - 1; y++) {
      for (let x = 1; x < this.grid.width - 1; x++) {
        const cell = this.grid.get(x, y);
        if (!cell || cell.kind !== 'floor') continue;
        if (occupied.has(this.grid.indexOf(x, y))) continue;
        candidates.push({ x, y });
      }
    }
    // Prefer storage side for pickers and highway side for runners, with deterministic shuffle
    const midX = this.grid.width / 2;
    candidates.sort((a, b) => {
      const sideA = type === 'picker' ? (a.x <= midX ? 0 : 1) : (a.x >= midX ? 0 : 1);
      const sideB = type === 'picker' ? (b.x <= midX ? 0 : 1) : (b.x >= midX ? 0 : 1);
      if (sideA !== sideB) return sideA - sideB;
      return ((a.x * 31 + a.y * 17) % 97) - ((b.x * 31 + b.y * 17) % 97);
    });

    for (const pos of candidates) {
      if (spawned >= count) break;
      if (this.spawnAgv(type, pos.x, pos.y)) {
        spawned++;
      }
    }
    return spawned;
  }

  /**
   * Player map edit hook: safely updates a cell and clears stale AGV paths.
   */
  editCell(
    x: number,
    y: number,
    kind: CellKind,
    options?: { oneWay?: Direction | null; sku?: SkuColor | null }
  ): boolean {
    const cell = this.grid.get(x, y);
    if (!cell) return false;

    // Prevent placing a solid obstacle directly on top of an AGV
    if ((kind === 'rack' || kind === 'wall') && this.agvs.some((a) => a.x === x && a.y === y)) {
      return false;
    }

    this.grid.setCell(x, y, kind, options);

    // Invalidate existing paths so AGVs adapt immediately to new roads/racks/handoffs
    for (const agv of this.agvs) {
      agv.path = [];
    }
    return true;
  }

  editOneWay(x: number, y: number, dir: Direction | null): boolean {
    const ok = this.grid.setOneWay(x, y, dir);
    if (ok) {
      for (const agv of this.agvs) {
        agv.path = [];
      }
    }
    return ok;
  }

  private releaseAgvReservations(agv: AgvEntity): void {
    if (agv.cargoOrderId !== null) {
      const order = this.orders.find((o) => o.id === agv.cargoOrderId);
      if (order && order.status !== 'completed' && order.status !== 'expired') {
        order.status = order.handoffPos ? 'at_handoff' : 'pending';
        order.assignedAgvId = null;
      }
    }
    // Clear handoff crate reservation
    for (const cell of this.grid.cells) {
      if (cell.kind === 'handoff') {
        for (const crate of cell.buffer) {
          if (crate.reservedByAgvId === agv.id) {
            crate.reservedByAgvId = null;
          }
        }
      }
    }
  }

  private getAvailableSkus(): SkuColor[] {
    const set = new Set<SkuColor>();
    for (const c of this.grid.cells) {
      if (c.kind === 'rack' && c.sku) set.add(c.sku);
    }
    const list = Array.from(set);
    return list.length > 0 ? list : ['amber'];
  }

  private spawnOrder(allowHigherCap = false): void {
    const available = this.getAvailableSkus();
    // Scale active order cap with fleet size so adding extra AGVs can always be utilized
    const activeOrders = this.orders.filter(
      (o) => o.status !== 'completed' && o.status !== 'expired'
    );
    const dynamicCap = Math.max(24, Math.min(80, this.agvs.length + 12));
    const cap = allowHigherCap ? dynamicCap : Math.min(36, Math.max(24, Math.ceil(this.agvs.length * 0.75)));
    if (activeOrders.length >= cap) return;

    // 55% chance to pick current Hot SKU if available & enabled
    let sku: SkuColor;
    if (this.level.enableHotSku && available.includes(this.hotSku) && this.rand() < 0.55) {
      sku = this.hotSku;
    } else {
      sku = available[Math.floor(this.rand() * available.length)];
    }

    this.orders.push({
      id: this.nextOrderId++,
      sku,
      createdTick: this.tick,
      deadlineTick: this.tick + this.level.orderLifetimeTicks,
      status: 'pending',
      assignedAgvId: null,
      handoffPos: null,
    });
  }

  /**
   * Advances simulation by exactly 1 fixed tick (0.1s at 10 Hz).
   */
  step(): void {
    this.tick++;
    this.events = [];

    // 1. Save previous positions & animations for smooth renderer interpolation
    for (const agv of this.agvs) {
      agv.prevX = agv.x;
      agv.prevY = agv.y;
      agv.prevFacing = agv.facing;
      agv.prevLiftHeight = agv.liftHeight;
    }

    // 2. Dynamic Hot SKU & Surge Wave timers
    this.updateDynamics();

    // 3. Spawn & expire orders
    this.updateOrders();

    // 4. Replenish rack stocks slowly from warehouse backend (so racks never permanently dry out)
    if (this.tick % 40 === 0) {
      for (const cell of this.grid.cells) {
        if (cell.kind === 'rack' && cell.stock < cell.maxStock) {
          cell.stock++;
        }
      }
    }

    // 5. Assign idle AGVs to charging / picking / runner delivery tasks
    this.dispatchTasks();

    // 6. Execute movement & state transitions using Space-Time Reservation Table
    this.stepAgvs();

    // 7. Decay heatmaps and prune old completion timestamps (60s rolling window)
    this.grid.decayHeatmaps();
    const windowCutoff = this.tick - 60 * SIM_HZ;
    while (this.completionTimestamps.length > 0 && this.completionTimestamps[0] < windowCutoff) {
      this.completionTimestamps.shift();
    }

    // 8. Check level objective completion
    if (
      !this.objectiveCompleted &&
      this.completedOrders >= this.level.objective.targetCompletedOrders
    ) {
      this.objectiveCompleted = true;
      this.events.push({
        type: 'level_complete',
        message: `達成目標：完成 ${this.level.objective.targetCompletedOrders} 筆出貨！`,
      });
    }
  }

  private updateDynamics(): void {
    // Hot SKU rotation
    if (this.level.enableHotSku && this.tick > 0 && this.tick % HOT_SKU_ROTATION_TICKS === 0) {
      const available = this.getAvailableSkus();
      if (available.length > 1) {
        const currentIdx = available.indexOf(this.hotSku);
        this.hotSku = available[(currentIdx + 1) % available.length];
        this.events.push({
          type: 'hot_sku_change',
          sku: this.hotSku,
          message: `熱銷品切換！請注意 ABC 儲位動線`,
        });
      }
    }

    // Surge Wave cycle
    if (this.level.enableSurge) {
      const cyclePos = this.tick % SURGE_CYCLE_TICKS;
      const shouldBeSurge = this.tick >= SURGE_CYCLE_TICKS - SURGE_DURATION_TICKS && cyclePos >= SURGE_CYCLE_TICKS - SURGE_DURATION_TICKS;
      if (shouldBeSurge && !this.surgeActive) {
        this.surgeActive = true;
        this.events.push({
          type: 'surge_start',
          message: '⚡ 爆單尖峰波次來襲！訂單速率翻倍！',
        });
      } else if (!shouldBeSurge && this.surgeActive) {
        this.surgeActive = false;
      }
    }
  }

  private updateOrders(): void {
    // Spawn new orders
    const interval = this.surgeActive
      ? Math.max(6, Math.floor(this.level.orderIntervalTicks * 0.5))
      : this.level.orderIntervalTicks;

    this.orderSpawnAccumulator++;
    if (this.orderSpawnAccumulator >= interval) {
      this.orderSpawnAccumulator = 0;
      this.spawnOrder();
    }

    // Expire overdue orders
    for (const order of this.orders) {
      if (
        order.status !== 'completed' &&
        order.status !== 'expired' &&
        this.tick >= order.deadlineTick
      ) {
        order.status = 'expired';
        this.expiredOrders++;
        this.events.push({ type: 'expired', sku: order.sku });

        // Clean up any unpicked crate sitting on a handoff buffer for this expired order
        if (order.handoffPos) {
          const cell = this.grid.get(order.handoffPos.x, order.handoffPos.y);
          if (cell && cell.kind === 'handoff') {
            const idx = cell.buffer.findIndex((b) => b.orderId === order.id && b.reservedByAgvId === null);
            if (idx !== -1) cell.buffer.splice(idx, 1);
          }
        }
      }
    }

    // Keep list trimmed (retain recent completed/expired only briefly)
    if (this.orders.length > 80) {
      this.orders = this.orders.filter(
        (o) =>
          (o.status !== 'completed' && o.status !== 'expired') ||
          this.tick - o.createdTick < 400
      );
    }
  }

  private dispatchTasks(): void {
    const outbounds = this.grid.findCellsByKind('outbound');
    const handoffs = this.grid.findCellsByKind('handoff');
    const chargers = this.grid.findCellsByKind('charger');
    const hasPickers = this.agvs.some((a) => a.type === 'picker');
    const useHandoffMode = !this.level.allowDirectRunnerPick && hasPickers && handoffs.length > 0;

    // Fair round-robin order: never-assigned AGVs go first (newest spawned first so player-added cars move immediately!)
    const idleAgvs = this.agvs
      .filter((a) => a.state === 'idle')
      .sort((a, b) => a.lastAssignedTick - b.lastAssignedTick || b.id - a.id);

    for (const agv of idleAgvs) {
      // Priority 1: Low battery -> head to nearest charger
      if (this.level.enableBattery && agv.battery <= LOW_BATTERY_THRESHOLD && chargers.length > 0) {
        const charger = this.pickBestCharger(agv, chargers);
        if (charger) {
          const path = findPathAStar(this.grid, { x: agv.x, y: agv.y }, charger, agv.type);
          if (path) {
            agv.chargerTarget = { x: charger.x, y: charger.y };
            agv.path = path;
            agv.state = 'moving_to_charger';
            agv.lastAssignedTick = this.tick;
            agv.idleReason = null;
            continue;
          }
        }
      }

      // Priority 2: Dispatch based on AGV role
      if (agv.type === 'picker') {
        this.assignPickerOrder(agv, handoffs, outbounds);
      } else {
        // Runner
        if (useHandoffMode) {
          this.assignRunnerFromHandoff(agv, handoffs, outbounds);
        } else {
          // Direct Runner mode (Level 1 or fallback if no handoffs/pickers exist)
          this.assignDirectRunnerOrder(agv, outbounds);
        }
      }
    }
  }

  private pickBestCharger(agv: AgvEntity, chargers: Array<{ x: number; y: number }>): GridPos | null {
    // Prefer chargers with fewest AGVs currently heading to or charging on them
    let best: GridPos | null = null;
    let bestScore = Infinity;
    for (const c of chargers) {
      const busy = this.agvs.filter(
        (other) =>
          other.id !== agv.id &&
          ((other.x === c.x && other.y === c.y) ||
            (other.chargerTarget && other.chargerTarget.x === c.x && other.chargerTarget.y === c.y))
      ).length;
      const dist = Math.abs(c.x - agv.x) + Math.abs(c.y - agv.y);
      const score = dist + busy * 10;
      if (score < bestScore) {
        bestScore = score;
        best = { x: c.x, y: c.y };
      }
    }
    return best;
  }

  private assignPickerOrder(
    agv: AgvEntity,
    handoffs: Array<{ x: number; y: number; buffer: unknown[]; bufferCapacity: number }>,
    outbounds: Array<{ x: number; y: number }>
  ): void {
    // Find oldest pending order
    const order = this.orders.find((o) => o.status === 'pending');
    if (!order) {
      agv.idleReason = '待命中：目前無待揀訂單（點「⚡ 來單」可立即派單）';
      return;
    }

    // Find best rack containing this SKU
    const racks = this.grid.cells.filter(
      (c) => c.kind === 'rack' && c.sku === order.sku && c.stock > 0
    );
    if (racks.length === 0) {
      agv.idleReason = '等待貨架自動補貨中...';
      return;
    }

    // Find destination: prefer handoff station with open space; fallback to outbound if no handoffs
    let dropoff: GridPos | null = null;
    if (handoffs.length > 0) {
      // Count incoming pickers per handoff so we don't overload one station
      let bestScore = Infinity;
      for (const h of handoffs) {
        const incoming = this.agvs.filter(
          (a) =>
            a.type === 'picker' &&
            a.dropoffTarget &&
            a.dropoffTarget.x === h.x &&
            a.dropoffTarget.y === h.y
        ).length;
        if (h.buffer.length + incoming >= h.bufferCapacity) continue;
        const dist = Math.abs(h.x - agv.x) + Math.abs(h.y - agv.y);
        const score = dist + (h.buffer.length + incoming) * 4;
        if (score < bestScore) {
          bestScore = score;
          dropoff = { x: h.x, y: h.y };
        }
      }
      // If all handoffs are full, Picker cannot accept yet -> creates upstream backpressure!
      if (!dropoff) {
        agv.idleReason = '接駁站已滿！請擴建「接駁站」或加派頂升車清貨';
        return;
      }
    } else if (outbounds.length > 0) {
      dropoff = { x: outbounds[0].x, y: outbounds[0].y };
    } else {
      agv.idleReason = '地圖缺少接駁站或出貨口，請建造後即可出發';
      return;
    }

    // Choose rack minimizing (agv -> rack + rack -> dropoff)
    racks.sort((a, b) => {
      const da =
        Math.abs(a.x - agv.x) + Math.abs(a.y - agv.y) +
        Math.abs(a.x - dropoff!.x) + Math.abs(a.y - dropoff!.y);
      const db =
        Math.abs(b.x - agv.x) + Math.abs(b.y - agv.y) +
        Math.abs(b.x - dropoff!.x) + Math.abs(b.y - dropoff!.y);
      return da - db;
    });

    for (const rack of racks) {
      const route = findBestPathToAdjacent(this.grid, { x: agv.x, y: agv.y }, rack, agv.type);
      if (route) {
        order.status = 'assigned_picker';
        order.assignedAgvId = agv.id;
        agv.cargoOrderId = order.id;
        agv.cargoSku = null;
        agv.pickupTarget = { x: rack.x, y: rack.y };
        agv.dropoffTarget = dropoff;
        agv.path = route.path;
        agv.state = 'moving_to_pickup';
        agv.lastAssignedTick = this.tick;
        agv.idleReason = null;
        return;
      }
    }
    agv.idleReason = '無法抵達目標貨架（請檢查通道是否被封閉）';
  }

  private assignRunnerFromHandoff(
    agv: AgvEntity,
    handoffs: Array<{ x: number; y: number }>,
    outbounds: Array<{ x: number; y: number }>
  ): void {
    if (outbounds.length === 0) {
      agv.idleReason = '地圖缺少出貨口，無法配送';
      return;
    }

    // Look for any unreserved crate waiting on a Handoff Station
    let bestHandoff: { x: number; y: number; crateIdx: number; score: number } | null = null;
    for (const h of handoffs) {
      const cell = this.grid.get(h.x, h.y);
      if (!cell) continue;
      const crateIdx = cell.buffer.findIndex((c) => c.reservedByAgvId === null);
      if (crateIdx === -1) continue;
      const dist = Math.abs(h.x - agv.x) + Math.abs(h.y - agv.y);
      // Prioritize fuller buffers so we relieve backpressure quickly
      const score = dist - cell.buffer.length * 3;
      if (!bestHandoff || score < bestHandoff.score) {
        bestHandoff = { x: h.x, y: h.y, crateIdx, score };
      }
    }

    if (!bestHandoff) {
      agv.idleReason = '待命中：等待「取箱車」將貨物放上黃框接駁站';
      return;
    }

    const handoffCell = this.grid.get(bestHandoff.x, bestHandoff.y)!;
    const crate = handoffCell.buffer[bestHandoff.crateIdx];

    // Pick closest outbound from that handoff
    const bestOut = [...outbounds].sort(
      (a, b) =>
        Math.abs(a.x - bestHandoff!.x) + Math.abs(a.y - bestHandoff!.y) -
        (Math.abs(b.x - bestHandoff!.x) + Math.abs(b.y - bestHandoff!.y))
    )[0];

    const path = findPathAStar(
      this.grid,
      { x: agv.x, y: agv.y },
      { x: bestHandoff.x, y: bestHandoff.y },
      agv.type
    );
    if (!path) {
      agv.idleReason = '無法抵達接駁站（請檢查通道是否暢通）';
      return;
    }

    crate.reservedByAgvId = agv.id;
    if (crate.orderId !== null) {
      const order = this.orders.find((o) => o.id === crate.orderId);
      if (order && order.status === 'at_handoff') {
        order.status = 'assigned_runner';
        order.assignedAgvId = agv.id;
      }
    }

    agv.cargoOrderId = crate.orderId;
    agv.cargoSku = null;
    agv.pickupTarget = { x: bestHandoff.x, y: bestHandoff.y };
    agv.dropoffTarget = { x: bestOut.x, y: bestOut.y };
    agv.path = path;
    agv.state = 'moving_to_pickup';
    agv.lastAssignedTick = this.tick;
    agv.idleReason = null;
  }

  private assignDirectRunnerOrder(
    agv: AgvEntity,
    outbounds: Array<{ x: number; y: number }>
  ): void {
    if (outbounds.length === 0) {
      agv.idleReason = '地圖缺少出貨口，無法出貨';
      return;
    }
    const order = this.orders.find((o) => o.status === 'pending');
    if (!order) {
      agv.idleReason = '待命中：目前無待處理訂單（點「⚡ 來單」可立即派單）';
      return;
    }

    const racks = this.grid.cells.filter(
      (c) => c.kind === 'rack' && c.sku === order.sku && c.stock > 0
    );
    if (racks.length === 0) {
      agv.idleReason = '等待貨架自動補貨中...';
      return;
    }

    racks.sort(
      (a, b) =>
        Math.abs(a.x - agv.x) + Math.abs(a.y - agv.y) -
        (Math.abs(b.x - agv.x) + Math.abs(b.y - agv.y))
    );

    for (const rack of racks) {
      const route = findBestPathToAdjacent(this.grid, { x: agv.x, y: agv.y }, rack, agv.type);
      if (!route) continue;

      const bestOut = [...outbounds].sort(
        (a, b) =>
          Math.abs(a.x - rack.x) + Math.abs(a.y - rack.y) -
          (Math.abs(b.x - rack.x) + Math.abs(b.y - rack.y))
      )[0];

      order.status = 'assigned_runner';
      order.assignedAgvId = agv.id;
      agv.cargoOrderId = order.id;
      agv.cargoSku = null;
      agv.pickupTarget = { x: rack.x, y: rack.y };
      agv.dropoffTarget = { x: bestOut.x, y: bestOut.y };
      agv.path = route.path;
      agv.state = 'moving_to_pickup';
      agv.lastAssignedTick = this.tick;
      agv.idleReason = null;
      return;
    }
    agv.idleReason = '無法抵達目標貨架（請檢查通道是否被封閉）';
  }

  private stepAgvs(): void {
    this.reservations.clear();

    // Seed current tile occupancy at t=0 and index AGVs by tile for cooperative yielding
    const occupiedSet = new Set<number>();
    const agvByTile = new Map<number, AgvEntity>();
    for (const agv of this.agvs) {
      const idx = this.grid.indexOf(agv.x, agv.y);
      this.reservations.reserveVertex(agv.x, agv.y, 0, agv.id);
      occupiedSet.add(idx);
      agvByTile.set(idx, agv);
    }

    // Priority sort: AGVs carrying cargo or waiting longest plan & move first
    const ordered = [...this.agvs].sort((a, b) => {
      const scoreA =
        (a.cargoSku ? 100 : 0) +
        (a.state === 'idle' ? -80 : 0) +
        a.waitTicks * 5 +
        (a.state === 'charging' ? -50 : 0);
      const scoreB =
        (b.cargoSku ? 100 : 0) +
        (b.state === 'idle' ? -80 : 0) +
        b.waitTicks * 5 +
        (b.state === 'charging' ? -50 : 0);
      return scoreB - scoreA || a.id - b.id;
    });

    const yieldRequests = new Set<number>();

    for (const agv of ordered) {
      // KPI accounting
      if (agv.state !== 'idle' && agv.state !== 'charging') {
        agv.totalActiveTicks++;
      }

      // Battery drain
      if (this.level.enableBattery && agv.state !== 'charging') {
        const drain = agv.state === 'idle' ? 0.015 : agv.cargoSku ? 0.14 : 0.09;
        agv.battery = Math.max(4, agv.battery - drain);
      }

      // Smooth lift height animation target
      const wantLift =
        agv.cargoSku !== null || agv.state === 'loading' || agv.state === 'unloading' ? 1 : 0;
      agv.liftHeight += (wantLift - agv.liftHeight) * 0.45;

      switch (agv.state) {
        case 'idle': {
          const curCell = this.grid.get(agv.x, agv.y);
          // Clear docks, handoffs, chargers, one-way lanes, or yield when bumped by a working AGV
          const shouldClear =
            yieldRequests.has(agv.id) ||
            (curCell !== null &&
              (curCell.kind === 'handoff' ||
                curCell.kind === 'outbound' ||
                curCell.kind === 'charger' ||
                curCell.oneWay !== null));
          if (shouldClear && agv.moveCooldown <= 0) {
            const step = this.findSidestepTile(agv, occupiedSet);
            if (step) {
              this.executeStep(agv, step, occupiedSet, agvByTile, agv.ticksPerTile);
            }
          } else if (agv.moveCooldown > 0) {
            agv.moveCooldown--;
          }
          this.reservations.reserveHorizon(
            agv.id,
            agv.x,
            agv.y,
            [],
            agv.ticksPerTile,
            RESERVATION_HORIZON
          );
          break;
        }

        case 'loading':
          this.handleLoading(agv);
          this.reservations.reserveHorizon(agv.id, agv.x, agv.y, [], agv.ticksPerTile, RESERVATION_HORIZON);
          break;

        case 'unloading':
          this.handleUnloading(agv);
          this.reservations.reserveHorizon(agv.id, agv.x, agv.y, [], agv.ticksPerTile, RESERVATION_HORIZON);
          break;

        case 'charging':
          agv.battery = Math.min(100, agv.battery + 1.8);
          if (agv.battery >= CHARGED_BATTERY_THRESHOLD) {
            agv.state = 'idle';
            agv.chargerTarget = null;
          }
          this.reservations.reserveHorizon(agv.id, agv.x, agv.y, [], agv.ticksPerTile, RESERVATION_HORIZON);
          break;

        case 'moving_to_pickup':
        case 'moving_to_handoff':
        case 'moving_to_outbound':
        case 'moving_to_charger':
          this.handleMoving(agv, occupiedSet, agvByTile, yieldRequests);
          break;
      }
    }
  }

  private executeStep(
    agv: AgvEntity,
    dest: GridPos,
    occupiedSet: Set<number>,
    agvByTile: Map<number, AgvEntity>,
    ticksPerTile: number
  ): void {
    const dir = directionFromDelta(dest.x - agv.x, dest.y - agv.y);
    if (dir) agv.facing = DIR_ANGLES[dir];

    const oldIdx = this.grid.indexOf(agv.x, agv.y);
    const newIdx = this.grid.indexOf(dest.x, dest.y);
    occupiedSet.delete(oldIdx);
    agvByTile.delete(oldIdx);
    this.reservations.reserveEdge(agv.x, agv.y, dest.x, dest.y, 0, agv.id);

    agv.x = dest.x;
    agv.y = dest.y;
    occupiedSet.add(newIdx);
    agvByTile.set(newIdx, agv);
    agv.moveCooldown = ticksPerTile - 1;
  }

  private handleMoving(
    agv: AgvEntity,
    occupiedSet: Set<number>,
    agvByTile: Map<number, AgvEntity>,
    yieldRequests: Set<number>
  ): void {
    // Check arrival first
    if (this.hasArrived(agv)) {
      this.onArrived(agv);
      this.reservations.reserveHorizon(agv.id, agv.x, agv.y, [], agv.ticksPerTile, RESERVATION_HORIZON);
      return;
    }

    // Recompute path if missing
    if (agv.path.length === 0) {
      this.recomputePath(agv, occupiedSet, 0);
      if (agv.path.length === 0) {
        // Still unreachable: count as wait and occasionally drop stale task
        agv.waitTicks++;
        agv.totalWaitTicks++;
        if (agv.waitTicks > 35) {
          this.abortAgvTask(agv);
        }
        this.reservations.reserveHorizon(agv.id, agv.x, agv.y, [], agv.ticksPerTile, RESERVATION_HORIZON);
        return;
      }
    }

    // Respect AGV speed (Runner faster than Picker; low battery slows slightly)
    const effectiveTicksPerTile =
      this.level.enableBattery && agv.battery < 10 ? agv.ticksPerTile + 2 : agv.ticksPerTile;

    if (agv.moveCooldown > 0) {
      agv.moveCooldown--;
      this.reservations.reserveHorizon(agv.id, agv.x, agv.y, agv.path, effectiveTicksPerTile, RESERVATION_HORIZON);
      return;
    }

    const next = agv.path[0];

    // Check if next tile is still drivable (player may have placed a rack!)
    if (!this.grid.isDrivable(next.x, next.y, agv.type)) {
      agv.path = [];
      this.recomputePath(agv, occupiedSet, 1);
      this.reservations.reserveHorizon(agv.id, agv.x, agv.y, agv.path, effectiveTicksPerTile, RESERVATION_HORIZON);
      return;
    }

    // Check space-time reservation + current occupancy
    const nextIdx = this.grid.indexOf(next.x, next.y);
    const blocker = agvByTile.get(nextIdx);

    // If blocked by an idle AGV, ask it to yield immediately so we can flow through!
    if (blocker && blocker.id !== agv.id && blocker.state === 'idle') {
      yieldRequests.add(blocker.id);
    }

    const blockedByAgent =
      !this.reservations.canMove(agv.x, agv.y, next.x, next.y, 0, agv.id) ||
      occupiedSet.has(nextIdx);

    if (!blockedByAgent) {
      this.executeStep(agv, next, occupiedSet, agvByTile, effectiveTicksPerTile);
      agv.path.shift();
      agv.waitTicks = 0;

      // Reserve future horizon from new position
      this.reservations.reserveHorizon(agv.id, agv.x, agv.y, agv.path, effectiveTicksPerTile, RESERVATION_HORIZON);
    } else {
      // Congestion / conflict!
      agv.waitTicks++;
      agv.totalWaitTicks++;

      const curCell = this.grid.get(agv.x, agv.y);
      if (curCell) {
        curCell.congestionHeat = Math.min(10, curCell.congestionHeat + 0.35);
      }

      // After short wait, replan with congestion penalty to detour around jams
      if (agv.waitTicks === 3 || agv.waitTicks === 8 || agv.waitTicks % 12 === 0) {
        this.recomputePath(agv, occupiedSet, 2.5);
      }

      // Deadlock breaker: if stuck >= 6 ticks, try sidestepping to an open adjacent tile
      if (agv.waitTicks >= 6 && agv.waitTicks % 3 === 0) {
        const sidestep = this.findSidestepTile(agv, occupiedSet);
        if (sidestep) {
          this.executeStep(agv, sidestep, occupiedSet, agvByTile, effectiveTicksPerTile);
          agv.path = []; // will replan cleanly next tick
          agv.waitTicks = Math.max(0, agv.waitTicks - 3);
        }
      }

      this.reservations.reserveHorizon(agv.id, agv.x, agv.y, [], effectiveTicksPerTile, RESERVATION_HORIZON);
    }
  }

  private findSidestepTile(agv: AgvEntity, occupiedSet: Set<number>): GridPos | null {
    const dirs = [
      { dx: 1, dy: 0 },
      { dx: -1, dy: 0 },
      { dx: 0, dy: 1 },
      { dx: 0, dy: -1 },
    ];
    let best: { pos: GridPos; cost: number } | null = null;
    for (const d of dirs) {
      const nx = agv.x + d.dx;
      const ny = agv.y + d.dy;
      if (!this.grid.isDrivable(nx, ny, agv.type)) continue;
      const idx = this.grid.indexOf(nx, ny);
      if (occupiedSet.has(idx)) continue;
      if (!this.reservations.canMove(agv.x, agv.y, nx, ny, 0, agv.id)) continue;
      const cost = this.grid.getStepCost(agv.x, agv.y, nx, ny, agv.type) + this.rand() * 0.5;
      if (!best || cost < best.cost) {
        best = { pos: { x: nx, y: ny }, cost };
      }
    }
    return best ? best.pos : null;
  }

  private hasArrived(agv: AgvEntity): boolean {
    if (agv.state === 'moving_to_pickup' && agv.pickupTarget) {
      const targetCell = this.grid.get(agv.pickupTarget.x, agv.pickupTarget.y);
      if (!targetCell) return false;
      if (targetCell.kind === 'rack') {
        // Must be orthogonally adjacent to the rack
        return Math.abs(agv.x - agv.pickupTarget.x) + Math.abs(agv.y - agv.pickupTarget.y) === 1;
      }
      return agv.x === agv.pickupTarget.x && agv.y === agv.pickupTarget.y;
    }

    if (
      (agv.state === 'moving_to_handoff' || agv.state === 'moving_to_outbound') &&
      agv.dropoffTarget
    ) {
      return agv.x === agv.dropoffTarget.x && agv.y === agv.dropoffTarget.y;
    }

    if (agv.state === 'moving_to_charger' && agv.chargerTarget) {
      return agv.x === agv.chargerTarget.x && agv.y === agv.chargerTarget.y;
    }

    return false;
  }

  private onArrived(agv: AgvEntity): void {
    agv.path = [];
    agv.waitTicks = 0;

    if (agv.state === 'moving_to_pickup') {
      // Turn to face rack if picking from rack
      if (agv.pickupTarget) {
        const dir = directionFromDelta(agv.pickupTarget.x - agv.x, agv.pickupTarget.y - agv.y);
        if (dir) agv.facing = DIR_ANGLES[dir];
      }
      agv.state = 'loading';
      agv.actionTimer = agv.type === 'picker' ? LOADING_TICKS_PICKER : LOADING_TICKS_RUNNER;
      return;
    }

    if (agv.state === 'moving_to_handoff' || agv.state === 'moving_to_outbound') {
      agv.state = 'unloading';
      agv.actionTimer = agv.type === 'picker' ? LOADING_TICKS_PICKER - 2 : LOADING_TICKS_RUNNER - 1;
      return;
    }

    if (agv.state === 'moving_to_charger') {
      agv.state = 'charging';
    }
  }

  private handleLoading(agv: AgvEntity): void {
    agv.actionTimer--;
    if (agv.actionTimer > 0) return;

    if (!agv.pickupTarget) {
      this.abortAgvTask(agv);
      return;
    }

    const cell = this.grid.get(agv.pickupTarget.x, agv.pickupTarget.y);
    if (!cell) {
      this.abortAgvTask(agv);
      return;
    }

    if (cell.kind === 'rack') {
      if (!cell.sku) {
        this.abortAgvTask(agv);
        return;
      }
      cell.stock = Math.max(0, cell.stock - 1);
      cell.accessHeat = Math.min(10, cell.accessHeat + 1.8);
      agv.cargoSku = cell.sku;
      this.events.push({ type: 'pickup', x: cell.x, y: cell.y, sku: cell.sku });
    } else if (cell.kind === 'handoff') {
      const idx = cell.buffer.findIndex((c) => c.reservedByAgvId === agv.id);
      if (idx === -1) {
        // Crate disappeared (e.g. expired or removed)
        this.abortAgvTask(agv);
        return;
      }
      const [crate] = cell.buffer.splice(idx, 1);
      cell.accessHeat = Math.min(10, cell.accessHeat + 1.4);
      agv.cargoSku = crate.sku;
      agv.cargoOrderId = crate.orderId;
      this.events.push({ type: 'pickup', x: cell.x, y: cell.y, sku: crate.sku });
    } else {
      this.abortAgvTask(agv);
      return;
    }

    // Route to dropoff (Handoff for Picker, Outbound for Runner)
    if (!agv.dropoffTarget) {
      this.abortAgvTask(agv);
      return;
    }

    const dropCell = this.grid.get(agv.dropoffTarget.x, agv.dropoffTarget.y);
    const isHandoff = dropCell?.kind === 'handoff';
    agv.state = isHandoff ? 'moving_to_handoff' : 'moving_to_outbound';
    agv.path =
      findPathAStar(this.grid, { x: agv.x, y: agv.y }, agv.dropoffTarget, agv.type) ?? [];
  }

  private handleUnloading(agv: AgvEntity): void {
    agv.actionTimer--;
    if (agv.actionTimer > 0) return;

    const target = agv.dropoffTarget;
    const cell = target ? this.grid.get(target.x, target.y) : null;
    const sku = agv.cargoSku;

    if (cell && cell.kind === 'handoff' && sku) {
      if (cell.buffer.length >= cell.bufferCapacity) {
        // Handoff buffer is full! Wait briefly & record congestion heat!
        agv.actionTimer = 3;
        agv.waitTicks += 3;
        agv.totalWaitTicks += 3;
        cell.congestionHeat = Math.min(10, cell.congestionHeat + 0.8);
        return;
      }

      cell.buffer.push({
        sku,
        orderId: agv.cargoOrderId,
        reservedByAgvId: null,
      });
      cell.accessHeat = Math.min(10, cell.accessHeat + 1.2);

      if (agv.cargoOrderId !== null) {
        const order = this.orders.find((o) => o.id === agv.cargoOrderId);
        if (order && order.status === 'assigned_picker') {
          order.status = 'at_handoff';
          order.assignedAgvId = null;
          order.handoffPos = { x: cell.x, y: cell.y };
        }
      }
      this.events.push({ type: 'handoff', x: cell.x, y: cell.y, sku });
    } else if (cell && cell.kind === 'outbound' && sku) {
      // Order delivered!
      this.completedOrders++;
      this.completionTimestamps.push(this.tick);
      cell.accessHeat = Math.min(10, cell.accessHeat + 2.0);

      if (agv.cargoOrderId !== null) {
        const order = this.orders.find((o) => o.id === agv.cargoOrderId);
        if (order && order.status !== 'completed') {
          order.status = 'completed';
        }
      }
      this.events.push({ type: 'deliver', x: cell.x, y: cell.y, sku });
    }

    agv.cargoSku = null;
    agv.cargoOrderId = null;
    agv.pickupTarget = null;
    agv.dropoffTarget = null;
    agv.state = 'idle';
  }

  private recomputePath(agv: AgvEntity, occupiedSet: Set<number>, congestionBias: number): void {
    if (agv.state === 'moving_to_pickup' && agv.pickupTarget) {
      const cell = this.grid.get(agv.pickupTarget.x, agv.pickupTarget.y);
      if (!cell) {
        this.abortAgvTask(agv);
        return;
      }
      if (cell.kind === 'rack') {
        const route = findBestPathToAdjacent(
          this.grid,
          { x: agv.x, y: agv.y },
          agv.pickupTarget,
          agv.type,
          occupiedSet
        );
        agv.path = route ? route.path : [];
      } else {
        agv.path =
          findPathAStar(
            this.grid,
            { x: agv.x, y: agv.y },
            agv.pickupTarget,
            agv.type,
            occupiedSet,
            congestionBias
          ) ?? [];
      }
      return;
    }

    if (
      (agv.state === 'moving_to_handoff' || agv.state === 'moving_to_outbound') &&
      agv.dropoffTarget
    ) {
      agv.path =
        findPathAStar(
          this.grid,
          { x: agv.x, y: agv.y },
          agv.dropoffTarget,
          agv.type,
          occupiedSet,
          congestionBias
        ) ?? [];
      return;
    }

    if (agv.state === 'moving_to_charger' && agv.chargerTarget) {
      agv.path =
        findPathAStar(
          this.grid,
          { x: agv.x, y: agv.y },
          agv.chargerTarget,
          agv.type,
          occupiedSet,
          congestionBias
        ) ?? [];
    }
  }

  private abortAgvTask(agv: AgvEntity): void {
    this.releaseAgvReservations(agv);
    agv.cargoSku = null;
    agv.cargoOrderId = null;
    agv.pickupTarget = null;
    agv.dropoffTarget = null;
    agv.chargerTarget = null;
    agv.path = [];
    agv.waitTicks = 0;
    agv.state = 'idle';
  }

  getKpiSnapshot(): KpiSnapshot {
    const elapsedSeconds = this.tick / SIM_HZ;
    const windowSec = Math.max(10, Math.min(60, elapsedSeconds));
    const throughputPerMin = (this.completionTimestamps.length / windowSec) * 60;

    let runnerCount = 0;
    let pickerCount = 0;
    let congested = 0;
    let totalActive = 0;
    let totalWait = 0;

    for (const a of this.agvs) {
      if (a.type === 'runner') runnerCount++;
      else pickerCount++;
      if (a.waitTicks >= 6) congested++;
      totalActive += a.totalActiveTicks;
      totalWait += a.totalWaitTicks;
    }

    const totalPossible = Math.max(1, this.agvs.length * Math.max(1, this.tick));
    const utilizationPct = Math.min(100, (totalActive / totalPossible) * 100);
    const avgWaitSeconds = this.agvs.length > 0 ? totalWait / this.agvs.length / SIM_HZ : 0;

    const pendingOrders = this.orders.filter(
      (o) => o.status !== 'completed' && o.status !== 'expired'
    ).length;

    const cyclePos = this.tick % SURGE_CYCLE_TICKS;
    const surgeStartOffset = SURGE_CYCLE_TICKS - SURGE_DURATION_TICKS;
    const surgeSecondsRemaining = this.surgeActive
      ? Math.max(0, (SURGE_CYCLE_TICKS - cyclePos) / SIM_HZ)
      : 0;
    const nextSurgeSeconds = this.level.enableSurge
      ? this.surgeActive
        ? 0
        : Math.max(0, (surgeStartOffset - cyclePos) / SIM_HZ)
      : 0;

    return {
      tick: this.tick,
      elapsedSeconds,
      completedOrders: this.completedOrders,
      expiredOrders: this.expiredOrders,
      throughputPerMin: Number.isFinite(throughputPerMin) ? throughputPerMin : 0,
      utilizationPct,
      avgWaitSeconds,
      congestedAgvCount: congested,
      activeAgvCount: this.agvs.length,
      runnerCount,
      pickerCount,
      pendingOrders,
      hotSku: this.hotSku,
      surgeActive: this.surgeActive,
      surgeSecondsRemaining,
      nextSurgeSeconds,
      objectiveProgress: Math.min(
        1,
        this.completedOrders / Math.max(1, this.level.objective.targetCompletedOrders)
      ),
      objectiveCompleted: this.objectiveCompleted,
    };
  }

  /**
   * Produces a concise, context-aware coaching tip based on live bottlenecks or current level goal.
   */
  getCoachTip(): CoachTip {
    if (this.objectiveCompleted) {
      return {
        tone: 'good',
        text: '🎉 關卡達標！可點「控制」前往下一關，或繼續微調動線衝高出貨/分',
      };
    }

    const congested = this.agvs.filter((a) => a.waitTicks >= 6).length;
    if (congested >= 3) {
      return {
        tone: 'warn',
        text: `⚠ ${congested} 台車塞車中！用「單行道」按住拖曳畫出反向雙車道即可疏通`,
      };
    }

    const handoffs = this.grid.findCellsByKind('handoff');
    const hasPickers = this.agvs.some((a) => a.type === 'picker');
    const useHandoffMode = !this.level.allowDirectRunnerPick && hasPickers && handoffs.length > 0;

    if (useHandoffMode) {
      const fullHandoffs = handoffs.filter((h) => h.buffer.length >= h.bufferCapacity).length;
      if (fullHandoffs > 0 && fullHandoffs === handoffs.length) {
        return {
          tone: 'warn',
          text: '⚠ 所有黃框接駁站都滿載了！請擴建「接駁站」或加派「頂升車」清貨',
        };
      }
    }

    const idleAgvs = this.agvs.filter((a) => a.state === 'idle');
    const pendingOrders = this.orders.filter((o) => o.status === 'pending').length;
    if (idleAgvs.length >= 4 && pendingOrders === 0) {
      if (useHandoffMode) {
        const handoffCrates = handoffs.reduce((sum, h) => sum + h.buffer.length, 0);
        if (handoffCrates === 0) {
          return {
            tone: 'info',
            text: `💡 ${idleAgvs.length} 台車待命中（目前無待處理訂單）— 點「⚡ 來單」立即派單讓車隊動起來`,
          };
        }
      } else {
        return {
          tone: 'info',
          text: `💡 ${idleAgvs.length} 台車待命中（車隊運能大於訂單）— 點「⚡ 來單」立刻派單測試車流`,
        };
      }
    }

    switch (this.level.id) {
      case 'level-1':
        return {
          tone: 'info',
          text: '👉 目標：選「單行道」在中央走道上下拖曳鋪出反向單行道，讓頂升車順暢往返貨架與綠框出貨口',
        };
      case 'level-2':
        return {
          tone: 'info',
          text: '👉 雙車種分工：取箱車（高柱）揀貨放上「黃框接駁站」→ 頂升車（低身）接手衝刺「綠框出貨口」',
        };
      case 'level-3':
        return {
          tone: 'info',
          text: '👉 高壓管理：注意熱銷品與爆單波次，切「熱力圖」找瓶頸並適時補「充電樁」與「接駁站」',
        };
      default:
        return {
          tone: 'info',
          text: '👉 沙盒模式：點任何車輛可查狀態；按「+10 車」與「⚡ 來單」隨時壓測百車調度',
        };
    }
  }

  /**
   * Returns a human-readable status line for inspecting an AGV or tile at (x, y).
   */
  inspectAt(x: number, y: number): string | null {
    const agv = this.agvs.find((a) => a.x === x && a.y === y);
    if (agv) {
      const role = agv.type === 'runner' ? '頂升車' : '取箱車';
      const bat = this.level.enableBattery ? ` · 電量 ${Math.round(agv.battery)}%` : '';
      if (agv.state === 'idle') {
        return `${role} #${agv.id}（${agv.idleReason ?? '待命中'}）${bat}`;
      }
      if (agv.waitTicks >= 6) {
        return `${role} #${agv.id} · 塞車等待中（建議畫單行道疏通）${bat}`;
      }
      const stateLabel: Record<typeof agv.state, string> = {
        moving_to_pickup: agv.type === 'runner' && !this.level.allowDirectRunnerPick ? '前往接駁站取貨' : '前往貨架揀貨',
        loading: '裝載貨物中',
        moving_to_handoff: '運送至黃框接駁站',
        unloading: '卸貨中',
        moving_to_outbound: '衝刺前往綠框出貨口',
        moving_to_charger: '前往充電樁',
        charging: '充電中',
      };
      return `${role} #${agv.id} · ${stateLabel[agv.state]}${bat}`;
    }

    const cell = this.grid.get(x, y);
    if (!cell) return null;
    if (cell.kind === 'handoff') {
      return `黃框接駁站 (${x},${y}) · 緩衝貨物 ${cell.buffer.length}/${cell.bufferCapacity}（取箱車放貨 → 頂升車取貨）`;
    }
    if (cell.kind === 'rack' && cell.sku) {
      return `貨架 (${x},${y}) · 庫存 ${cell.stock}/${cell.maxStock}`;
    }
    if (cell.kind === 'outbound') {
      return `綠框出貨口 (${x},${y}) · 頂升車將貨物送達此處即完成訂單`;
    }
    if (cell.kind === 'charger') {
      return `充電樁 (${x},${y}) · 低電量 AGV 自動前來充電`;
    }
    return null;
  }

  exportJson(): string {
    const payload: SerializedMap = {
      version: 1,
      name: this.level.name,
      width: this.grid.width,
      height: this.grid.height,
      enableBattery: this.level.enableBattery,
      enableSurge: this.level.enableSurge,
      enableHotSku: this.level.enableHotSku,
      allowDirectRunnerPick: this.level.allowDirectRunnerPick,
      cells: this.grid.cells
        .filter((c) => c.kind !== 'floor' || c.oneWay !== null)
        .map((c) => ({
          x: c.x,
          y: c.y,
          kind: c.kind,
          oneWay: c.oneWay,
          sku: c.sku,
        })),
      agvs: this.agvs.map((a) => ({ type: a.type, x: a.x, y: a.y })),
    };
    return JSON.stringify(payload, null, 2);
  }

  importJson(raw: string): boolean {
    try {
      const parsed = JSON.parse(raw) as Partial<SerializedMap>;
      if (
        parsed.version !== 1 ||
        typeof parsed.width !== 'number' ||
        typeof parsed.height !== 'number' ||
        parsed.width < 8 ||
        parsed.height < 8 ||
        parsed.width > 40 ||
        parsed.height > 40 ||
        !Array.isArray(parsed.cells) ||
        !Array.isArray(parsed.agvs)
      ) {
        return false;
      }

      const customLevel: LevelConfig = {
        id: 'custom-import',
        name: parsed.name || '自訂匯入地圖',
        subtitle: '由 JSON 匯入的倉儲動線佈局',
        badge: '自訂',
        width: parsed.width,
        height: parsed.height,
        orderIntervalTicks: 18,
        orderLifetimeTicks: 320,
        enableBattery: Boolean(parsed.enableBattery),
        enableSurge: Boolean(parsed.enableSurge),
        enableHotSku: Boolean(parsed.enableHotSku),
        allowDirectRunnerPick: Boolean(parsed.allowDirectRunnerPick),
        objective: {
          title: '自訂佈局運轉測試（出貨 30 筆）',
          description: '驗證匯入地圖的動線效率與吞吐量。',
          targetCompletedOrders: 30,
          maxExpiredAllowed: 999,
        },
        cells: parsed.cells,
        initialAgvs: parsed.agvs,
      };
      this.loadLevel(customLevel);
      return true;
    } catch {
      return false;
    }
  }
}
