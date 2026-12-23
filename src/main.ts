import './style.css';
import { SoundEngine } from './render/audio.ts';
import { InstancedWorld, type HeatmapMode } from './render/InstancedWorld.ts';
import { SceneManager } from './render/SceneManager.ts';
import { SIM_DT, SimulationEngine } from './sim/engine.ts';
import { getLevelById, LEVELS } from './sim/levels.ts';
import {
  directionFromDelta,
  rotateDirectionCW,
  SKU_HEX,
  type Direction,
  type SkuColor,
} from './sim/types.ts';
import { HudController, type BuildTool } from './ui/HUD.ts';

const viewportEl = document.getElementById('viewport')!;
const hudRootEl = document.getElementById('hud-root')!;

const sim = new SimulationEngine(LEVELS[0]);
const sceneMgr = new SceneManager(viewportEl);
const world = new InstancedWorld(sceneMgr.scene);
const audio = new SoundEngine();

const isTouchPrimary =
  window.matchMedia?.('(pointer: coarse)').matches || window.innerWidth <= 820;

let simSpeed = 1;
let lastSpeedBeforePause = 1;
// Default to one-way painting so first action is immediately rewarding; mobile users can tap ✋ 視角 anytime
let activeTool: BuildTool = 'oneway';
let activeSku: SkuColor = 'amber';
let activeDir: Direction = 'E';
let heatmapMode: HeatmapMode = 'none';

const hud = new HudController(hudRootEl, {
  onSelectLevel(levelId) {
    const level = getLevelById(levelId);
    sim.loadLevel(level);
    sceneMgr.focusGrid(sim.grid.width, sim.grid.height);
    hud.syncLevelHeader(sim);
    hud.showToast(`已載入 ${level.name}`);
  },
  onResetLevel() {
    sim.loadLevel(sim.level);
    sceneMgr.focusGrid(sim.grid.width, sim.grid.height);
    hud.syncLevelHeader(sim);
    hud.showToast('已重置目前關卡');
  },
  onSetSpeed(speed) {
    simSpeed = speed;
    if (speed > 0) lastSpeedBeforePause = speed;
  },
  onRotateCamera(dir) {
    sceneMgr.rotate90(dir);
  },
  onZoomCamera(factor) {
    sceneMgr.zoomBy(factor);
  },
  onRecenterCamera() {
    sceneMgr.recenter();
  },
  onToggleAudio() {
    return audio.toggle();
  },
  onSelectTool(tool) {
    activeTool = tool;
    viewportEl.style.cursor = tool === 'pan' ? 'grab' : 'crosshair';
  },
  onSelectSku(sku) {
    activeSku = sku;
  },
  onRotateToolDir() {
    activeDir = rotateDirectionCW(activeDir);
    hud.setDirUI(activeDir);
  },
  onSetHeatmap(mode) {
    heatmapMode = mode;
  },
  onSpawnOrdersBurst() {
    const added = sim.spawnOrdersBurst(6);
    audio.playPlace();
    hud.showToast(
      added > 0
        ? `⚡ 已派發 ${added} 筆新訂單！待命車輛即將出動`
        : '目前訂單佇列已滿載運作中'
    );
  },
  onStressTestBatch() {
    let added = 0;
    if (sim.level.allowDirectRunnerPick) {
      added = sim.spawnFleetBatch('runner', 10);
    } else {
      added = sim.spawnFleetBatch('picker', 5) + sim.spawnFleetBatch('runner', 5);
    }
    const burst = sim.spawnOrdersBurst(Math.max(6, added));
    audio.playPlace();
    hud.showToast(
      `已新增 ${added} 台 AGV + 派發 ${burst} 筆訂單（車隊共 ${sim.agvs.length} 台）`
    );
  },
  onExportJson() {
    return sim.exportJson();
  },
  onImportJson(raw) {
    const ok = sim.importJson(raw);
    if (ok) {
      sceneMgr.focusGrid(sim.grid.width, sim.grid.height);
      hud.syncLevelHeader(sim);
    }
    return ok;
  },
});

sceneMgr.focusGrid(sim.grid.width, sim.grid.height);
hud.syncLevelHeader(sim);
if (isTouchPrimary) {
  hud.showToast('單指畫單行道 · 雙指縮放平移 · 點「?」查看完整指南');
}

// --- Unified Mouse + Multi-Touch Gesture & Editor Controller ---
interface PointerPos {
  x: number;
  y: number;
}

const activePointers = new Map<number, PointerPos>();
let gestureMode: 'none' | 'paint' | 'pan' | 'pinch' = 'none';
let primaryPointerId: number | null = null;
let panStartX = 0;
let panStartY = 0;
let panMovedDist = 0;
let lastPanX = 0;
let lastPanY = 0;
let prevPinchDist = 0;
let prevPinchMidX = 0;
let prevPinchMidY = 0;

// Touch paint grace buffer: avoids accidental build drop if user's 2nd finger lands for pinch-zoom
let pendingTouchPaint: { x: number; y: number; clientX: number; clientY: number; timer: number } | null = null;

let lastPaintCell: { x: number; y: number } | null = null;
let hoverCell: { x: number; y: number } | null = null;

function hapticTap(ms = 8): void {
  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    navigator.vibrate(ms);
  }
}

function clearPendingTouchPaint(): void {
  if (pendingTouchPaint !== null) {
    window.clearTimeout(pendingTouchPaint.timer);
    pendingTouchPaint = null;
  }
}

function toolHoverColor(): string {
  switch (activeTool) {
    case 'pan': return '#94a3b8';
    case 'oneway': return '#38bdf8';
    case 'rack': return SKU_HEX[activeSku];
    case 'handoff': return '#eab308';
    case 'charger': return '#2dd4bf';
    case 'outbound': return '#22c55e';
    case 'inbound': return '#0ea5e9';
    case 'runner': return '#94d2ff';
    case 'picker': return '#e2e8f0';
    case 'erase': return '#f43f5e';
  }
}

function applyToolAt(x: number, y: number, inferredDir?: Direction | null): void {
  if (!sim.grid.inBounds(x, y)) return;

  switch (activeTool) {
    case 'pan':
      break;
    case 'oneway': {
      const dir = inferredDir ?? activeDir;
      if (sim.editOneWay(x, y, dir)) {
        audio.playRoad();
        hapticTap(6);
      }
      break;
    }
    case 'rack': {
      if (sim.editCell(x, y, 'rack', { sku: activeSku })) {
        audio.playPlace();
        hapticTap(10);
      }
      break;
    }
    case 'handoff': {
      if (sim.editCell(x, y, 'handoff')) {
        audio.playPlace();
        hapticTap(10);
      }
      break;
    }
    case 'charger': {
      if (sim.editCell(x, y, 'charger')) {
        audio.playPlace();
        hapticTap(10);
      }
      break;
    }
    case 'outbound': {
      if (sim.editCell(x, y, 'outbound')) {
        audio.playPlace();
        hapticTap(10);
      }
      break;
    }
    case 'inbound': {
      if (sim.editCell(x, y, 'inbound')) {
        audio.playPlace();
        hapticTap(10);
      }
      break;
    }
    case 'runner': {
      const spawned = sim.spawnAgv('runner', x, y);
      if (spawned) {
        audio.playPlace();
        hapticTap(10);
        const handoffs = sim.grid.findCellsByKind('handoff');
        const hasPickers = sim.agvs.some((a) => a.type === 'picker');
        const handoffMode = !sim.level.allowDirectRunnerPick && hasPickers && handoffs.length > 0;
        const pendingCount = sim.orders.filter((o) => o.status === 'pending').length;
        if (pendingCount === 0) sim.spawnOrdersBurst(1);

        if (handoffMode) {
          const cratesWaiting = handoffs.reduce((s, h) => s + h.buffer.length, 0);
          hud.showToast(
            cratesWaiting > 0
              ? `已投放頂升車 #${spawned.id} — 前往接駁站取貨出貨！`
              : `已投放頂升車 #${spawned.id}（已補單，等取箱車放上黃框接駁站即出發）`
          );
        } else {
          hud.showToast(`已投放頂升車 #${spawned.id} — 已自動派單出發！`);
        }
      }
      break;
    }
    case 'picker': {
      const spawned = sim.spawnAgv('picker', x, y);
      if (spawned) {
        audio.playPlace();
        hapticTap(10);
        const pendingCount = sim.orders.filter((o) => o.status === 'pending').length;
        if (pendingCount === 0) sim.spawnOrdersBurst(1);
        hud.showToast(`已投放取箱車 #${spawned.id} — 已自動派單前往貨架揀貨！`);
      }
      break;
    }
    case 'erase': {
      const removedAgv = sim.removeAgvAt(x, y);
      const cell = sim.grid.get(x, y);
      let changed = removedAgv;
      if (cell) {
        if (cell.kind !== 'floor') {
          changed = sim.editCell(x, y, 'floor') || changed;
        } else if (cell.oneWay !== null) {
          changed = sim.editOneWay(x, y, null) || changed;
        }
      }
      if (changed) {
        audio.playDelete();
        hapticTap(8);
      }
      break;
    }
  }
}

function getTwoPointerStats(): { dist: number; midX: number; midY: number } | null {
  if (activePointers.size < 2) return null;
  const iter = activePointers.values();
  const p1 = iter.next().value!;
  const p2 = iter.next().value!;
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  return {
    dist: Math.hypot(dx, dy),
    midX: (p1.x + p2.x) / 2,
    midY: (p1.y + p2.y) / 2,
  };
}

const canvas = sceneMgr.renderer.domElement;

canvas.addEventListener('contextmenu', (e) => e.preventDefault());

canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId);
  activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  // Multi-touch (2+ fingers) ALWAYS transitions smoothly to pinch-zoom + 2-finger pan!
  if (activePointers.size >= 2) {
    clearPendingTouchPaint();
    gestureMode = 'pinch';
    lastPaintCell = null;
    hoverCell = null;
    const stats = getTwoPointerStats()!;
    prevPinchDist = Math.max(10, stats.dist);
    prevPinchMidX = stats.midX;
    prevPinchMidY = stats.midY;
    return;
  }

  primaryPointerId = e.pointerId;

  // Right-click, middle-click, Shift+Left, or explicit Pan mode ('pan') -> camera pan (or tap-to-inspect)
  if (
    e.button === 2 ||
    e.button === 1 ||
    (e.button === 0 && e.shiftKey) ||
    activeTool === 'pan'
  ) {
    gestureMode = 'pan';
    panStartX = e.clientX;
    panStartY = e.clientY;
    panMovedDist = 0;
    lastPanX = e.clientX;
    lastPanY = e.clientY;
    viewportEl.style.cursor = 'grabbing';
    return;
  }

  if (e.button === 0) {
    gestureMode = 'paint';
    const pos = sceneMgr.screenToGrid(e.clientX, e.clientY);
    hoverCell = pos;
    if (!pos) return;

    if (e.pointerType === 'touch') {
      // Short 65ms grace delay on touch so starting a 2-finger pinch never paints stray tiles
      clearPendingTouchPaint();
      const timer = window.setTimeout(() => {
        if (pendingTouchPaint && gestureMode === 'paint' && activePointers.size === 1) {
          applyToolAt(pendingTouchPaint.x, pendingTouchPaint.y);
          lastPaintCell = { x: pendingTouchPaint.x, y: pendingTouchPaint.y };
        }
        pendingTouchPaint = null;
      }, 65);
      pendingTouchPaint = {
        x: pos.x,
        y: pos.y,
        clientX: e.clientX,
        clientY: e.clientY,
        timer,
      };
    } else {
      applyToolAt(pos.x, pos.y);
      lastPaintCell = pos;
    }
  }
});

canvas.addEventListener('pointermove', (e) => {
  if (activePointers.has(e.pointerId)) {
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  }

  // Two-finger pinch-zoom + pan
  if (gestureMode === 'pinch' && activePointers.size >= 2) {
    const stats = getTwoPointerStats()!;
    const dx = stats.midX - prevPinchMidX;
    const dy = stats.midY - prevPinchMidY;
    sceneMgr.panByScreenDelta(dx, dy);

    const dist = Math.max(10, stats.dist);
    const ratio = dist / prevPinchDist;
    if (Math.abs(ratio - 1) > 0.004) {
      sceneMgr.zoomBy(ratio);
    }

    prevPinchDist = dist;
    prevPinchMidX = stats.midX;
    prevPinchMidY = stats.midY;
    return;
  }

  // Single-pointer pan
  if (gestureMode === 'pan' && e.pointerId === primaryPointerId) {
    const dx = e.clientX - lastPanX;
    const dy = e.clientY - lastPanY;
    panMovedDist = Math.max(panMovedDist, Math.hypot(e.clientX - panStartX, e.clientY - panStartY));
    lastPanX = e.clientX;
    lastPanY = e.clientY;
    sceneMgr.panByScreenDelta(dx, dy);
    return;
  }

  const pos = sceneMgr.screenToGrid(e.clientX, e.clientY);
  hoverCell = activeTool === 'pan' ? null : pos;

  // Flush pending touch paint immediately once finger drags intentionally across grid
  if (gestureMode === 'paint' && pendingTouchPaint && e.pointerId === primaryPointerId) {
    const moved = Math.hypot(
      e.clientX - pendingTouchPaint.clientX,
      e.clientY - pendingTouchPaint.clientY
    );
    if (moved > 10) {
      const startPos = { x: pendingTouchPaint.x, y: pendingTouchPaint.y };
      clearPendingTouchPaint();
      applyToolAt(startPos.x, startPos.y);
      lastPaintCell = startPos;
    }
  }

  if (gestureMode === 'paint' && pos && e.pointerId === primaryPointerId && !pendingTouchPaint) {
    if (!lastPaintCell || lastPaintCell.x !== pos.x || lastPaintCell.y !== pos.y) {
      // Auto-orient one-way road along drag direction!
      if (activeTool === 'oneway' && lastPaintCell) {
        const dx = Math.sign(pos.x - lastPaintCell.x);
        const dy = Math.sign(pos.y - lastPaintCell.y);
        const dragDir = directionFromDelta(dx, dy);
        if (dragDir) {
          activeDir = dragDir;
          hud.setDirUI(dragDir);
          sim.editOneWay(lastPaintCell.x, lastPaintCell.y, dragDir);
        }
        applyToolAt(pos.x, pos.y, dragDir ?? activeDir);
      } else if (activeTool !== 'runner' && activeTool !== 'picker') {
        applyToolAt(pos.x, pos.y);
      }
      lastPaintCell = pos;
    }
  }
});

function handlePointerEnd(e: PointerEvent): void {
  // Tap-to-inspect in Pan mode when finger/mouse didn't drag
  if (
    gestureMode === 'pan' &&
    activeTool === 'pan' &&
    e.pointerId === primaryPointerId &&
    panMovedDist < 9
  ) {
    const pos = sceneMgr.screenToGrid(e.clientX, e.clientY);
    if (pos) {
      const info = sim.inspectAt(pos.x, pos.y);
      if (info) hud.showToast(info);
    }
  }

  // Quick single tap on touch (<65ms) still commits placement cleanly!
  if (pendingTouchPaint && gestureMode === 'paint' && activePointers.size === 1) {
    const { x, y } = pendingTouchPaint;
    clearPendingTouchPaint();
    applyToolAt(x, y);
  } else {
    clearPendingTouchPaint();
  }

  activePointers.delete(e.pointerId);
  if (canvas.hasPointerCapture(e.pointerId)) {
    canvas.releasePointerCapture(e.pointerId);
  }

  if (activePointers.size === 0) {
    gestureMode = 'none';
    primaryPointerId = null;
    lastPaintCell = null;
    viewportEl.style.cursor = activeTool === 'pan' ? 'grab' : 'crosshair';
    if (e.pointerType === 'touch') {
      hoverCell = null;
    }
  } else if (activePointers.size === 1 && gestureMode === 'pinch') {
    // Transition smoothly back to pan after lifting one finger from a pinch
    const [remainingId, remainingPos] = activePointers.entries().next().value!;
    primaryPointerId = remainingId;
    gestureMode = 'pan';
    lastPanX = remainingPos.x;
    lastPanY = remainingPos.y;
  }
}

canvas.addEventListener('pointerup', handlePointerEnd);
canvas.addEventListener('pointercancel', handlePointerEnd);

canvas.addEventListener('pointerleave', (e) => {
  if (e.pointerType === 'mouse') {
    hoverCell = null;
  }
});

canvas.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    sceneMgr.zoomBy(factor);
  },
  { passive: false }
);

const TOOL_HOTKEYS: Record<string, BuildTool> = {
  Digit0: 'pan',
  KeyV: 'pan',
  Digit1: 'oneway',
  Digit2: 'rack',
  Digit3: 'handoff',
  Digit4: 'charger',
  Digit5: 'outbound',
  Digit6: 'inbound',
  Digit7: 'runner',
  Digit8: 'picker',
  Digit9: 'erase',
};

window.addEventListener('keydown', (e) => {
  const tag = (e.target as HTMLElement | null)?.tagName;
  if (tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT') return;

  if (e.code === 'KeyQ') {
    sceneMgr.rotate90(-1);
  } else if (e.code === 'KeyE') {
    sceneMgr.rotate90(1);
  } else if (e.code === 'KeyR') {
    activeDir = rotateDirectionCW(activeDir);
    hud.setDirUI(activeDir);
  } else if (e.code === 'Space') {
    e.preventDefault();
    simSpeed = simSpeed === 0 ? lastSpeedBeforePause : 0;
    hud.setSpeedUI(simSpeed);
  } else if (TOOL_HOTKEYS[e.code]) {
    activeTool = TOOL_HOTKEYS[e.code];
    hud.setToolUI(activeTool);
    viewportEl.style.cursor = activeTool === 'pan' ? 'grab' : 'crosshair';
  }
});

// --- Main Fixed-Timestep Simulation + Interpolated 60 FPS Render Loop ---
let accumulator = 0;
let lastFrameTime = performance.now();
let hudTimer = 0;
let smoothFps = 60;

function handleSimEvents(): void {
  for (const ev of sim.events) {
    if (ev.type === 'handoff') {
      audio.playHandoff();
    } else if (ev.type === 'deliver') {
      audio.playDeliver();
    } else if (ev.type === 'surge_start') {
      audio.playAlert();
      if (ev.message) hud.showToast(ev.message);
    } else if (ev.type === 'hot_sku_change') {
      if (ev.message) hud.showToast(ev.message);
    } else if (ev.type === 'level_complete') {
      audio.playSuccess();
      if (ev.message) hud.showToast(ev.message);
    }
  }
}

function frame(now: number): void {
  requestAnimationFrame(frame);

  const rawDt = Math.min(0.1, (now - lastFrameTime) / 1000);
  lastFrameTime = now;
  if (rawDt > 0.0001) {
    smoothFps += (1 / rawDt - smoothFps) * 0.08;
  }

  // Advance deterministic 10 Hz simulation ticks
  if (simSpeed > 0) {
    accumulator += rawDt * simSpeed;
    let steps = 0;
    while (accumulator >= SIM_DT && steps < 8) {
      sim.step();
      handleSimEvents();
      accumulator -= SIM_DT;
      steps++;
    }
  }

  // Interpolation alpha between previous and current simulation tick
  const alpha = simSpeed > 0 ? Math.min(1, accumulator / SIM_DT) : 1;

  // Update camera, hover ghost, instanced meshes, and render
  sceneMgr.update(rawDt);
  world.setHover(
    hoverCell,
    sim.grid.width,
    sim.grid.height,
    toolHoverColor(),
    activeTool === 'oneway' ? activeDir : null
  );
  world.sync(sim, alpha, heatmapMode, now / 1000);
  sceneMgr.render();

  // Refresh HUD telemetry at ~5 Hz to avoid DOM thrashing
  hudTimer += rawDt;
  if (hudTimer >= 0.2) {
    hudTimer = 0;
    hud.updateTelemetry(sim, smoothFps);
  }
}

hud.updateTelemetry(sim, 60);
requestAnimationFrame(frame);
