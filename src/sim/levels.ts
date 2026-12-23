import type { CellKind, Direction, LevelConfig, SkuColor } from './types.ts';

type CellPlacement = {
  x: number;
  y: number;
  kind: CellKind;
  oneWay?: Direction | null;
  sku?: SkuColor | null;
};

function addLine(
  cells: CellPlacement[],
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  kind: CellKind,
  opts?: { oneWay?: Direction | null; sku?: SkuColor | null }
): void {
  const dx = Math.sign(x2 - x1);
  const dy = Math.sign(y2 - y1);
  let x = x1;
  let y = y1;
  while (true) {
    cells.push({ x, y, kind, oneWay: opts?.oneWay ?? null, sku: opts?.sku ?? null });
    if (x === x2 && y === y2) break;
    x += dx;
    y += dy;
  }
}

function buildLevel1(): LevelConfig {
  const cells: CellPlacement[] = [];

  // Racks on the left (2 SKU colors)
  for (let y = 2; y <= 4; y++) {
    cells.push({ x: 2, y, kind: 'rack', sku: 'amber' });
    cells.push({ x: 4, y, kind: 'rack', sku: 'amber' });
  }
  for (let y = 7; y <= 9; y++) {
    cells.push({ x: 2, y, kind: 'rack', sku: 'cyan' });
    cells.push({ x: 4, y, kind: 'rack', sku: 'cyan' });
  }

  // Central dividing walls creating a narrow 2-lane corridor (y=5 and y=6)
  // Without one-way lanes, Runners collide head-on! Painting y=5 East & y=6 West unlocks smooth flow.
  for (let x = 6; x <= 10; x++) {
    cells.push({ x, y: 4, kind: 'wall' });
    cells.push({ x, y: 7, kind: 'wall' });
  }

  // Outbound docks on the right
  cells.push({ x: 14, y: 4, kind: 'outbound' });
  cells.push({ x: 14, y: 7, kind: 'outbound' });

  // Inbound dock on far left-top for visual balance
  cells.push({ x: 1, y: 1, kind: 'inbound' });

  return {
    id: 'level-1',
    name: 'L1 · 單行道導流',
    subtitle: '中段雙向廊道容易對撞回堵 — 試著拖曳鋪設「東行／西行」單行道環路！',
    badge: '教學 01',
    width: 16,
    height: 12,
    orderIntervalTicks: 24, // every 2.4s
    orderLifetimeTicks: 260,
    enableBattery: false,
    enableSurge: false,
    enableHotSku: false,
    allowDirectRunnerPick: true,
    objective: {
      title: '疏通中央廊道並出貨 18 筆訂單',
      description: '用單行道工具在中央通道上下鋪出反向單行道，讓頂升車順暢循環。',
      targetCompletedOrders: 18,
      maxExpiredAllowed: 5,
    },
    cells,
    initialAgvs: [
      { type: 'runner', x: 5, y: 5 },
      { type: 'runner', x: 11, y: 5 },
      { type: 'runner', x: 6, y: 6 },
      { type: 'runner', x: 12, y: 6 },
      { type: 'runner', x: 12, y: 3 },
      { type: 'runner', x: 12, y: 8 },
      { type: 'runner', x: 3, y: 5 },
      { type: 'runner', x: 3, y: 6 },
    ],
  };
}

function buildLevel2(): LevelConfig {
  const cells: CellPlacement[] = [];

  // High-density storage zone on the left (Picker / CTU zone)
  const skus: SkuColor[] = ['amber', 'cyan', 'coral', 'emerald'];
  for (let row = 0; row < 4; row++) {
    const y = 2 + row * 3;
    const sku = skus[row];
    for (let x = 2; x <= 6; x++) {
      if (x === 4) continue; // cross aisle
      cells.push({ x, y, kind: 'rack', sku });
    }
  }

  // Separating partition with Handoff Buffer Zone in the middle (x = 9)
  for (let y = 0; y < 14; y++) {
    if (y === 4 || y === 9) {
      cells.push({ x: 9, y, kind: 'handoff' });
    } else if (y === 6 || y === 7) {
      // Open pass-through or expandable handoff slots
      cells.push({ x: 9, y, kind: 'floor' });
    } else if (y === 1 || y === 12) {
      cells.push({ x: 9, y, kind: 'wall' });
    } else if (y === 0 || y === 13) {
      cells.push({ x: 9, y, kind: 'wall' });
    }
  }
  // Add one more handoff to start with 3 total (players can add more at y=6,7!)
  cells.push({ x: 9, y: 6, kind: 'handoff' });

  // Starter one-way highway hint on Runner side
  addLine(cells, 11, 3, 15, 3, 'floor', { oneWay: 'E' });
  addLine(cells, 15, 10, 11, 10, 'floor', { oneWay: 'W' });

  // Outbound docks on far right
  cells.push({ x: 16, y: 3, kind: 'outbound' });
  cells.push({ x: 16, y: 6, kind: 'outbound' });
  cells.push({ x: 16, y: 10, kind: 'outbound' });

  // Inbound dock on top left
  cells.push({ x: 1, y: 0, kind: 'inbound' });

  return {
    id: 'level-2',
    name: 'L2 · 雙車種接駁',
    subtitle: '高架取箱車（Picker）負責揀貨送至「接駁站」，頂升車（Runner）接手衝刺出貨！',
    badge: '教學 02',
    width: 18,
    height: 14,
    orderIntervalTicks: 22,
    orderLifetimeTicks: 320,
    enableBattery: false,
    enableSurge: false,
    enableHotSku: true,
    allowDirectRunnerPick: false,
    objective: {
      title: '透過接駁緩衝站完成 25 筆出貨',
      description: '若接駁站滿載會造成上游 Picker 回堵；適時擴建接駁站並規劃主幹道單行道。',
      targetCompletedOrders: 25,
      maxExpiredAllowed: 6,
    },
    cells,
    initialAgvs: [
      // Pickers on storage side
      { type: 'picker', x: 3, y: 3 },
      { type: 'picker', x: 5, y: 3 },
      { type: 'picker', x: 3, y: 6 },
      { type: 'picker', x: 5, y: 9 },
      { type: 'picker', x: 7, y: 5 },
      { type: 'picker', x: 7, y: 8 },
      // Runners on highway side
      { type: 'runner', x: 11, y: 4 },
      { type: 'runner', x: 11, y: 6 },
      { type: 'runner', x: 11, y: 9 },
      { type: 'runner', x: 13, y: 4 },
      { type: 'runner', x: 13, y: 9 },
      { type: 'runner', x: 14, y: 6 },
    ],
  };
}

function buildLevel3(): LevelConfig {
  const cells: CellPlacement[] = [];

  // 4-zone storage bays (ABC slotting challenge: hot SKU shifts dynamically!)
  const skuGrid: SkuColor[] = ['amber', 'cyan', 'coral', 'emerald'];
  for (let bay = 0; bay < 4; bay++) {
    const startY = 1 + bay * 3;
    const sku = skuGrid[bay];
    for (let x = 2; x <= 7; x++) {
      if (x === 4 || x === 5) continue;
      cells.push({ x, y: startY, kind: 'rack', sku });
      cells.push({ x, y: startY + 1, kind: 'rack', sku });
    }
  }

  // Handoff buffer spine at x = 10
  for (const y of [2, 5, 8, 11]) {
    cells.push({ x: 10, y, kind: 'handoff' });
  }

  // Charging bay at bottom & top
  cells.push({ x: 8, y: 0, kind: 'charger' });
  cells.push({ x: 12, y: 0, kind: 'charger' });
  cells.push({ x: 12, y: 13, kind: 'charger' });

  // Starter highway loop on right side
  addLine(cells, 11, 2, 17, 2, 'floor', { oneWay: 'E' });
  addLine(cells, 17, 3, 17, 11, 'floor', { oneWay: 'S' });
  addLine(cells, 17, 12, 11, 12, 'floor', { oneWay: 'W' });
  addLine(cells, 11, 11, 11, 3, 'floor', { oneWay: 'N' });

  // Outbound docks on far right
  cells.push({ x: 18, y: 3, kind: 'outbound' });
  cells.push({ x: 18, y: 6, kind: 'outbound' });
  cells.push({ x: 18, y: 9, kind: 'outbound' });
  cells.push({ x: 18, y: 11, kind: 'outbound' });

  // Inbound dock
  cells.push({ x: 0, y: 6, kind: 'inbound' });

  return {
    id: 'level-3',
    name: 'L3 · 爆單尖峰壓測',
    subtitle: '開啟電量消耗、動態熱銷品切換與定時「爆單波次」— 善用熱力圖調整儲位與充電樁！',
    badge: '高壓 03',
    width: 20,
    height: 14,
    orderIntervalTicks: 18,
    orderLifetimeTicks: 300,
    enableBattery: true,
    enableSurge: true,
    enableHotSku: true,
    allowDirectRunnerPick: false,
    objective: {
      title: '撐過爆單尖峰並出貨 40 筆訂單',
      description: '監控塞車與儲位熱力圖，把熱銷色貨架移近接駁區並確保充電樁充足。',
      targetCompletedOrders: 40,
      maxExpiredAllowed: 8,
    },
    cells,
    initialAgvs: [
      { type: 'picker', x: 4, y: 2 },
      { type: 'picker', x: 5, y: 4 },
      { type: 'picker', x: 4, y: 7 },
      { type: 'picker', x: 5, y: 10 },
      { type: 'picker', x: 8, y: 3 },
      { type: 'picker', x: 8, y: 6 },
      { type: 'picker', x: 8, y: 9 },
      { type: 'picker', x: 8, y: 11 },
      { type: 'runner', x: 12, y: 2 },
      { type: 'runner', x: 14, y: 2 },
      { type: 'runner', x: 16, y: 4 },
      { type: 'runner', x: 16, y: 7 },
      { type: 'runner', x: 16, y: 10 },
      { type: 'runner', x: 14, y: 12 },
      { type: 'runner', x: 12, y: 10 },
      { type: 'runner', x: 12, y: 6 },
    ],
  };
}

function buildSandbox(): LevelConfig {
  const cells: CellPlacement[] = [];
  const skus: SkuColor[] = ['amber', 'cyan', 'coral', 'emerald'];

  // Clean high-capacity layout ready for 100+ AGV stress testing
  for (let bay = 0; bay < 4; bay++) {
    const y = 2 + bay * 4;
    const sku = skus[bay];
    for (let x = 2; x <= 9; x++) {
      if (x === 5 || x === 6) continue;
      cells.push({ x, y, kind: 'rack', sku });
      cells.push({ x, y: y + 1, kind: 'rack', sku });
    }
  }

  // One-way aisles in picker zone
  addLine(cells, 5, 1, 5, 16, 'floor', { oneWay: 'S' });
  addLine(cells, 6, 16, 6, 1, 'floor', { oneWay: 'N' });
  addLine(cells, 11, 1, 11, 16, 'floor', { oneWay: 'S' });
  addLine(cells, 12, 16, 12, 1, 'floor', { oneWay: 'N' });

  // 6 Handoff buffer stations
  for (const y of [2, 5, 8, 10, 13, 15]) {
    cells.push({ x: 13, y, kind: 'handoff' });
  }

  // Express ring on Runner side
  addLine(cells, 14, 1, 21, 1, 'floor', { oneWay: 'E' });
  addLine(cells, 21, 2, 21, 16, 'floor', { oneWay: 'S' });
  addLine(cells, 21, 17, 14, 17, 'floor', { oneWay: 'W' });
  addLine(cells, 14, 16, 14, 2, 'floor', { oneWay: 'N' });

  // Chargers along top and bottom
  for (const x of [4, 8, 15, 18]) {
    cells.push({ x, y: 0, kind: 'charger' });
    cells.push({ x, y: 17, kind: 'charger' });
  }

  // Outbound docks along right wall
  for (const y of [3, 6, 9, 12, 15]) {
    cells.push({ x: 22, y, kind: 'outbound' });
  }

  // Inbound docks along left wall
  cells.push({ x: 0, y: 4, kind: 'inbound' });
  cells.push({ x: 0, y: 13, kind: 'inbound' });

  const initialAgvs: LevelConfig['initialAgvs'] = [];
  for (let i = 0; i < 12; i++) {
    initialAgvs.push({ type: 'picker', x: 5 + (i % 2), y: 2 + i });
  }
  for (let i = 0; i < 12; i++) {
    initialAgvs.push({ type: 'runner', x: 15 + (i % 4), y: 3 + Math.floor(i / 4) * 4 });
  }

  return {
    id: 'sandbox',
    name: '沙盒 · 無盡壓測場',
    subtitle: '24×18 開放式巨型倉庫 — 自由設計動線、支援匯入/匯出 JSON 與百車效能壓測！',
    badge: '沙盒',
    width: 24,
    height: 18,
    orderIntervalTicks: 14,
    orderLifetimeTicks: 340,
    enableBattery: true,
    enableSurge: true,
    enableHotSku: true,
    allowDirectRunnerPick: false,
    objective: {
      title: '無盡優化挑戰（目標 100 筆出貨）',
      description: '自由測試不同單行道拓撲、ABC 儲位策略，或一次投放 +10 台車挑戰百車調度。',
      targetCompletedOrders: 100,
      maxExpiredAllowed: 999,
    },
    cells,
    initialAgvs,
  };
}

export const LEVELS: readonly LevelConfig[] = [
  buildLevel1(),
  buildLevel2(),
  buildLevel3(),
  buildSandbox(),
];

export function getLevelById(id: string): LevelConfig {
  return LEVELS.find((l) => l.id === id) ?? LEVELS[0];
}
