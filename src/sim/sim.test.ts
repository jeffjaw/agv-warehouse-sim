import { describe, expect, it } from 'vitest';
import { SimulationEngine } from './engine.ts';
import { getLevelById } from './levels.ts';
import type { LevelConfig } from './types.ts';

describe('AGV Warehouse Simulation Engine (Pure Logic / Zero Three.js)', () => {
  it('Phase 0 Exit Criteria: 1 Runner completes full pickup -> deliver cycle', () => {
    const miniLevel: LevelConfig = {
      id: 'unit-single',
      name: 'Single AGV Test',
      subtitle: '',
      badge: 'TEST',
      width: 10,
      height: 6,
      orderIntervalTicks: 20,
      orderLifetimeTicks: 300,
      enableBattery: false,
      enableSurge: false,
      enableHotSku: false,
      allowDirectRunnerPick: true,
      objective: {
        title: 'Deliver 2',
        description: '',
        targetCompletedOrders: 2,
        maxExpiredAllowed: 0,
      },
      cells: [
        { x: 1, y: 2, kind: 'rack', sku: 'amber' },
        { x: 8, y: 2, kind: 'outbound' },
      ],
      initialAgvs: [{ type: 'runner', x: 4, y: 2 }],
    };

    const sim = new SimulationEngine(miniLevel);
    for (let i = 0; i < 160; i++) {
      sim.step();
    }

    expect(sim.completedOrders).toBeGreaterThanOrEqual(2);
    expect(sim.expiredOrders).toBe(0);
  });

  it('Phase 2 Exit Criteria: Dual AGV (Picker + Runner) cooperate via Handoff Buffer Station', () => {
    const level2 = getLevelById('level-2');
    const sim = new SimulationEngine(level2);

    let handoffCount = 0;
    let deliverCount = 0;
    for (let i = 0; i < 400; i++) {
      sim.step();
      for (const ev of sim.events) {
        if (ev.type === 'handoff') handoffCount++;
        if (ev.type === 'deliver') deliverCount++;
      }
    }

    expect(handoffCount).toBeGreaterThan(5);
    expect(deliverCount).toBeGreaterThan(4);
    expect(sim.completedOrders).toBe(deliverCount);
  });

  it('Phase 2 Stress Criteria: 100 AGVs run continuously without overlapping or deadlocking', () => {
    const sandbox = getLevelById('sandbox');
    const sim = new SimulationEngine(sandbox);

    // Bring fleet up to 100 AGVs (50 Pickers + 50 Runners)
    sim.spawnFleetBatch('picker', 38);
    sim.spawnFleetBatch('runner', 38);
    expect(sim.agvs.length).toBe(100);

    let prevCompleted = 0;
    let progressIntervals = 0;

    // Run 600 ticks (60 simulated seconds with 100 AGVs)
    for (let t = 1; t <= 600; t++) {
      sim.step();

      // Verify invariant: no two AGVs share the exact same tile
      const seen = new Set<number>();
      for (const agv of sim.agvs) {
        const key = agv.y * sim.grid.width + agv.x;
        expect(seen.has(key)).toBe(false);
        seen.add(key);
      }

      if (t % 150 === 0) {
        if (sim.completedOrders > prevCompleted) {
          progressIntervals++;
          prevCompleted = sim.completedOrders;
        }
      }
    }

    // Throughput must keep flowing continuously with 100 AGVs
    expect(sim.completedOrders).toBeGreaterThan(15);
    expect(progressIntervals).toBeGreaterThanOrEqual(3);
  });

  it('JSON export/import preserves map layout and fleet count', () => {
    const level3 = getLevelById('level-3');
    const sim = new SimulationEngine(level3);
    sim.editOneWay(9, 5, 'E');
    const json = sim.exportJson();

    const sim2 = new SimulationEngine(getLevelById('level-1'));
    expect(sim2.importJson(json)).toBe(true);
    expect(sim2.grid.width).toBe(level3.width);
    expect(sim2.grid.height).toBe(level3.height);
    expect(sim2.grid.get(9, 5)?.oneWay).toBe('E');
    expect(sim2.agvs.length).toBe(level3.initialAgvs.length);
  });

  it('Newly spawned AGVs get prioritized fairly and start moving when orders burst', () => {
    const level1 = getLevelById('level-1');
    const sim = new SimulationEngine(level1);
    for (let i = 0; i < 40; i++) sim.step();

    // Spawn a brand-new Runner and inject 1 order
    const fresh = sim.spawnAgv('runner', 1, 5)!;
    expect(fresh).not.toBeNull();
    sim.spawnOrdersBurst(1);

    const startX = fresh.x;
    const startY = fresh.y;
    for (let i = 0; i < 15; i++) sim.step();

    // Fresh AGV must have been assigned and actually moved!
    expect(fresh.lastAssignedTick).toBeGreaterThanOrEqual(40);
    expect(fresh.x !== startX || fresh.y !== startY).toBe(true);
    expect(sim.inspectAt(fresh.x, fresh.y)).toContain(`#${fresh.id}`);
    expect(sim.getCoachTip().text.length).toBeGreaterThan(5);
  });
});
