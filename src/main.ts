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

let simSpeed = 1;
let lastSpeedBeforePause = 1;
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
  onToggleAudio() {
    return audio.toggle();
  },
  onSelectTool(tool) {
    activeTool = tool;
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
  onStressTestBatch() {
    let added = 0;
    if (sim.level.allowDirectRunnerPick) {
      added = sim.spawnFleetBatch('runner', 10);
    } else {
      added = sim.spawnFleetBatch('picker', 5) + sim.spawnFleetBatch('runner', 5);
    }
    audio.playPlace();
    hud.showToast(`已新增 ${added} 台 AGV（目前車隊共 ${sim.agvs.length} 台）`);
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

// --- Mouse & Keyboard Editor Interaction ---
let isPainting = false;
let isPanning = false;
let lastPanX = 0;
let lastPanY = 0;
let lastPaintCell: { x: number; y: number } | null = null;
let hoverCell: { x: number; y: number } | null = null;

function toolHoverColor(): string {
  switch (activeTool) {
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
    case 'oneway': {
      const dir = inferredDir ?? activeDir;
      if (sim.editOneWay(x, y, dir)) {
        audio.playRoad();
      }
      break;
    }
    case 'rack': {
      if (sim.editCell(x, y, 'rack', { sku: activeSku })) {
        audio.playPlace();
      }
      break;
    }
    case 'handoff': {
      if (sim.editCell(x, y, 'handoff')) {
        audio.playPlace();
      }
      break;
    }
    case 'charger': {
      if (sim.editCell(x, y, 'charger')) {
        audio.playPlace();
      }
      break;
    }
    case 'outbound': {
      if (sim.editCell(x, y, 'outbound')) {
        audio.playPlace();
      }
      break;
    }
    case 'inbound': {
      if (sim.editCell(x, y, 'inbound')) {
        audio.playPlace();
      }
      break;
    }
    case 'runner': {
      if (sim.spawnAgv('runner', x, y)) {
        audio.playPlace();
      }
      break;
    }
    case 'picker': {
      if (sim.spawnAgv('picker', x, y)) {
        audio.playPlace();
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
      if (changed) audio.playDelete();
      break;
    }
  }
}

const canvas = sceneMgr.renderer.domElement;

canvas.addEventListener('contextmenu', (e) => e.preventDefault());

canvas.addEventListener('pointerdown', (e) => {
  if (e.button === 2 || e.button === 1 || (e.button === 0 && e.shiftKey)) {
    isPanning = true;
    lastPanX = e.clientX;
    lastPanY = e.clientY;
    canvas.setPointerCapture(e.pointerId);
    return;
  }

  if (e.button === 0) {
    isPainting = true;
    canvas.setPointerCapture(e.pointerId);
    const pos = sceneMgr.screenToGrid(e.clientX, e.clientY);
    if (pos) {
      applyToolAt(pos.x, pos.y);
      lastPaintCell = pos;
    }
  }
});

canvas.addEventListener('pointermove', (e) => {
  if (isPanning) {
    const dx = e.clientX - lastPanX;
    const dy = e.clientY - lastPanY;
    lastPanX = e.clientX;
    lastPanY = e.clientY;
    sceneMgr.panByScreenDelta(dx, dy);
    return;
  }

  const pos = sceneMgr.screenToGrid(e.clientX, e.clientY);
  hoverCell = pos;

  if (isPainting && pos) {
    if (!lastPaintCell || lastPaintCell.x !== pos.x || lastPaintCell.y !== pos.y) {
      // Auto-orient one-way road along drag direction!
      if (activeTool === 'oneway' && lastPaintCell) {
        const dx = Math.sign(pos.x - lastPaintCell.x);
        const dy = Math.sign(pos.y - lastPaintCell.y);
        const dragDir = directionFromDelta(dx, dy);
        if (dragDir) {
          activeDir = dragDir;
          hud.setDirUI(dragDir);
          // Retroactively orient the start cell so continuous drags form clean pipelines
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

canvas.addEventListener('pointerup', (e) => {
  isPainting = false;
  isPanning = false;
  lastPaintCell = null;
  if (canvas.hasPointerCapture(e.pointerId)) {
    canvas.releasePointerCapture(e.pointerId);
  }
});

canvas.addEventListener('pointerleave', () => {
  hoverCell = null;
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
