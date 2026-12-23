import type { HeatmapMode } from '../render/InstancedWorld.ts';
import type { SimulationEngine } from '../sim/engine.ts';
import { SIM_HZ } from '../sim/engine.ts';
import { LEVELS } from '../sim/levels.ts';
import {
  SKU_HEX,
  SKU_LABELS,
  SKU_LIST,
  type Direction,
  type Order,
  type SkuColor,
} from '../sim/types.ts';

export type BuildTool =
  | 'pan'
  | 'oneway'
  | 'rack'
  | 'handoff'
  | 'charger'
  | 'outbound'
  | 'inbound'
  | 'runner'
  | 'picker'
  | 'erase';

export interface HudCallbacks {
  onSelectLevel: (levelId: string) => void;
  onResetLevel: () => void;
  onSetSpeed: (speed: number) => void;
  onRotateCamera: (dir: 1 | -1) => void;
  onZoomCamera: (factor: number) => void;
  onRecenterCamera: () => void;
  onToggleAudio: () => boolean;
  onSelectTool: (tool: BuildTool) => void;
  onSelectSku: (sku: SkuColor) => void;
  onRotateToolDir: () => void;
  onSetHeatmap: (mode: HeatmapMode) => void;
  onSpawnOrdersBurst: () => void;
  onStressTestBatch: () => void;
  onExportJson: () => string;
  onImportJson: (raw: string) => boolean;
}

const DIR_SYMBOLS: Record<Direction, string> = {
  N: '↑ 北',
  E: '→ 東',
  S: '↓ 南',
  W: '← 西',
};

const ORDER_STATUS_TEXT: Record<Order['status'], string> = {
  pending: '待揀貨',
  assigned_picker: '取箱中',
  at_handoff: '接駁待運',
  assigned_runner: '衝刺出貨',
  completed: '已完成',
  expired: '已逾時',
};

const HEATMAP_CYCLE: HeatmapMode[] = ['none', 'congestion', 'access'];
const HEATMAP_LABELS: Record<HeatmapMode, string> = {
  none: '標準視野',
  congestion: '塞車熱圖',
  access: '儲位熱度',
};

const GUIDE_SEEN_KEY = 'gridflow_agv_guide_seen_v1';

export class HudController {
  private root: HTMLElement;
  private cb: HudCallbacks;

  private activeTool: BuildTool = 'oneway';
  private activeSku: SkuColor = 'amber';
  private activeDir: Direction = 'E';
  private activeSpeed = 1;
  private activeHeatmap: HeatmapMode = 'none';
  private rightCollapsed = false;
  private mobileDrawerOpen = false;
  private allowDirectRunnerPick = true;

  // Cached DOM references for low-overhead 5 Hz telemetry updates
  private levelSelect!: HTMLSelectElement;
  private kpiThroughput!: HTMLElement;
  private kpiCompleted!: HTMLElement;
  private kpiUtil!: HTMLElement;
  private kpiWait!: HTMLElement;
  private kpiJam!: HTMLElement;
  private hotSkuEl!: HTMLElement;
  private hotSkuDot!: HTMLElement;
  private hotSkuText!: HTMLElement;
  private surgeBadge!: HTMLElement;
  private coachStripEl!: HTMLElement;
  private coachTextEl!: HTMLElement;
  private audioBtn!: HTMLButtonElement;
  private mobileAudioBtn!: HTMLButtonElement;
  private mobileSpeedBtn!: HTMLButtonElement;
  private mobileDrawerBtn!: HTMLButtonElement;
  private mobileDrawerDot!: HTMLElement;
  private drawerBackdrop!: HTMLElement;
  private mobileHeatBtn!: HTMLButtonElement;
  private speedButtons = new Map<number, HTMLButtonElement>();
  private toolButtons = new Map<BuildTool, HTMLButtonElement>();
  private subPickerEl!: HTMLElement;
  private rightPanelEl!: HTMLElement;
  private rightBodyEl!: HTMLElement;
  private collapseBtn!: HTMLButtonElement;
  private missionTitleEl!: HTMLElement;
  private missionDescEl!: HTMLElement;
  private missionProgressFill!: HTMLElement;
  private missionCompleteEl!: HTMLElement;
  private nextLevelBtn!: HTMLButtonElement;
  private orderListEl!: HTMLElement;
  private heatmapButtons = new Map<HeatmapMode, HTMLButtonElement>();
  private perfReadoutEl!: HTMLElement;
  private toastEl!: HTMLElement;
  private toastTimer: number | null = null;

  // Modals
  private modalBackdrop!: HTMLElement;
  private modalTextarea!: HTMLTextAreaElement;
  private guideBackdrop!: HTMLElement;

  constructor(root: HTMLElement, callbacks: HudCallbacks) {
    this.root = root;
    this.cb = callbacks;
    this.renderStaticShell();
  }

  private renderStaticShell(): void {
    const levelOptions = LEVELS.map(
      (l) => `<option value="${l.id}">${l.name}</option>`
    ).join('');

    this.root.innerHTML = `
      <header class="hud-panel top-bar">
        <div class="brand-group">
          <div class="brand-mark">
            <div class="brand-logo">GF</div>
            <div class="brand-title">GRIDFLOW<span>AGV</span></div>
          </div>
          <select id="level-select" class="level-select" aria-label="選擇關卡">${levelOptions}</select>
          <button id="btn-reset" class="btn desktop-only" title="重置目前關卡">重置</button>
          <button id="btn-guide" class="btn desktop-only" title="開啟玩法說明">? 指南</button>
        </div>

        <div class="kpi-strip">
          <div class="kpi-item">
            <span class="kpi-label">出貨/分</span>
            <span id="kpi-throughput" class="kpi-val">0.0</span>
          </div>
          <div class="kpi-item">
            <span class="kpi-label">已完成</span>
            <span id="kpi-completed" class="kpi-val">0 / 18</span>
          </div>
          <div class="kpi-item desktop-only">
            <span class="kpi-label">稼動率</span>
            <span id="kpi-util" class="kpi-val">0%</span>
          </div>
          <div class="kpi-item desktop-only">
            <span class="kpi-label">平均等待</span>
            <span id="kpi-wait" class="kpi-val">0.0s</span>
          </div>
          <div class="kpi-item">
            <span class="kpi-label">塞車</span>
            <span id="kpi-jam" class="kpi-val">0</span>
          </div>
          <div class="kpi-divider desktop-only"></div>
          <div id="hot-sku-pill" class="hot-sku-pill desktop-only" style="display:none">
            <span id="hot-sku-dot" class="sku-dot"></span>
            <span id="hot-sku-text">熱銷: A</span>
          </div>
          <div id="surge-badge" class="surge-badge" style="display:none">波次 30s</div>
        </div>

        <div class="control-group desktop-only">
          <button id="spd-0" class="btn btn-mono" title="暫停 (Space)">⏸</button>
          <button id="spd-1" class="btn btn-mono active" title="1 倍速">1×</button>
          <button id="spd-2" class="btn btn-mono" title="2 倍速">2×</button>
          <button id="spd-4" class="btn btn-mono" title="4 倍速">4×</button>
          <button id="cam-ccw" class="btn btn-mono" title="逆時針旋轉 90° (Q)">↺</button>
          <button id="cam-cw" class="btn btn-mono" title="順時針旋轉 90° (E)">↻</button>
          <button id="btn-audio" class="btn btn-mono" title="開關音效">🔊</button>
        </div>

        <div class="control-group mobile-only">
          <button id="btn-mobile-speed" class="btn btn-mono active" title="切換倍速">1×</button>
          <button id="btn-mobile-guide" class="btn btn-mono" title="玩法指南">?</button>
          <button id="btn-mobile-drawer" class="btn" title="開啟控制中心">
            控制<span id="mobile-drawer-dot" class="drawer-dot"></span>
          </button>
        </div>
      </header>

      <div id="coach-strip" class="hud-panel coach-strip" role="status" aria-live="polite">
        <span id="coach-text" class="coach-text"></span>
        <button id="btn-quick-orders" class="btn coach-action-btn" title="立即新增 6 筆訂單讓待命車出發">⚡ 來單</button>
      </div>

      <aside class="hud-panel tool-dock" aria-label="建造工具列">
        <div class="dock-section-label desktop-only">操作模式</div>
        <button data-tool="pan" class="btn tool-btn" title="單指拖曳移動視角 / 點選車輛查狀態 (0)">
          <span class="tool-swatch tool-swatch-pan">✋</span>視角<span class="tool-shortcut">0</span>
        </button>

        <div class="dock-section-label desktop-only">動線與儲區</div>
        <button data-tool="oneway" class="btn tool-btn active">
          <span class="tool-swatch" style="background:#38bdf8"></span>單行道<span class="tool-shortcut">1</span>
        </button>
        <button data-tool="rack" class="btn tool-btn">
          <span class="tool-swatch" style="background:#f59e0b"></span>貨架<span class="tool-shortcut">2</span>
        </button>
        <button data-tool="handoff" class="btn tool-btn">
          <span class="tool-swatch" style="background:#eab308"></span>接駁站<span class="tool-shortcut">3</span>
        </button>
        <button data-tool="charger" class="btn tool-btn">
          <span class="tool-swatch" style="background:#2dd4bf"></span>充電樁<span class="tool-shortcut">4</span>
        </button>
        <button data-tool="outbound" class="btn tool-btn">
          <span class="tool-swatch" style="background:#22c55e"></span>出貨口<span class="tool-shortcut">5</span>
        </button>
        <button data-tool="inbound" class="btn tool-btn">
          <span class="tool-swatch" style="background:#0ea5e9"></span>入庫口<span class="tool-shortcut">6</span>
        </button>

        <div class="dock-section-label desktop-only">車隊投放</div>
        <button data-tool="runner" class="btn tool-btn">
          <span class="tool-swatch" style="background:#94d2ff"></span>頂升車<span class="tool-shortcut">7</span>
        </button>
        <button data-tool="picker" class="btn tool-btn">
          <span class="tool-swatch" style="background:#cbd5e1"></span>取箱車<span class="tool-shortcut">8</span>
        </button>
        <button data-tool="erase" class="btn tool-btn">
          <span class="tool-swatch" style="background:#f43f5e"></span>清除<span class="tool-shortcut">9</span>
        </button>
      </aside>

      <div id="sub-picker" class="hud-panel sub-picker-floating"></div>

      <div class="mobile-cam-cluster mobile-only" aria-label="快捷鏡頭控制">
        <button id="mcam-in" class="hud-panel fab-btn" title="放大" aria-label="放大">＋</button>
        <button id="mcam-out" class="hud-panel fab-btn" title="縮小" aria-label="縮小">－</button>
        <button id="mcam-rot" class="hud-panel fab-btn" title="旋轉 90°" aria-label="旋轉 90 度">↻</button>
        <button id="mcam-center" class="hud-panel fab-btn" title="鏡頭置中" aria-label="鏡頭置中">⌖</button>
        <button id="mcam-heat" class="hud-panel fab-btn" title="切換熱力圖" aria-label="切換熱力圖">🗺</button>
      </div>

      <div id="drawer-backdrop" class="drawer-backdrop"></div>

      <aside id="right-panel" class="hud-panel right-panel" aria-label="任務與監控面板">
        <div class="panel-header">
          <span class="panel-title">控制中心</span>
          <div style="display:flex;gap:6px">
            <button id="btn-mobile-audio" class="btn btn-mono mobile-only" title="開關音效">🔊</button>
            <button id="btn-mobile-reset" class="btn mobile-only" title="重置目前關卡">重置</button>
            <button id="btn-collapse" class="btn btn-mono" title="收合/關閉面板">−</button>
          </div>
        </div>
        <div id="right-body" style="display:flex;flex-direction:column;gap:11px">
          <section class="mission-box">
            <div id="mission-title" class="mission-title"></div>
            <div id="mission-desc" class="mission-desc"></div>
            <div class="progress-track">
              <div id="mission-progress-fill" class="progress-fill" style="width:0%"></div>
            </div>
            <div id="mission-complete" class="mission-complete-banner" style="display:none">
              <span>✓ 關卡達標！</span>
              <button id="btn-next-level" class="btn primary">下一關 →</button>
            </div>
          </section>

          <div>
            <div class="dock-section-label" style="padding-left:0;margin-bottom:4px">視覺疊層</div>
            <div class="seg-control">
              <button data-heat="none" class="seg-btn active">標準視野</button>
              <button data-heat="congestion" class="seg-btn">塞車熱圖</button>
              <button data-heat="access" class="seg-btn">儲位熱度</button>
            </div>
          </div>

          <div>
            <div class="dock-section-label" style="padding-left:0;margin-bottom:4px">即時訂單佇列</div>
            <div id="order-list" class="order-list"></div>
          </div>

          <div class="utility-row">
            <button id="btn-drawer-orders" class="btn" title="立即派發 6 筆新訂單">⚡ +6 來單</button>
            <button id="btn-stress" class="btn" title="一次增加 10 台 AGV 並派發壓測訂單">+10 車壓測</button>
          </div>
          <button id="btn-json" class="btn" style="width:100%" title="匯出或匯入 JSON 地圖">JSON 地圖匯出 / 匯入</button>
        </div>
      </aside>

      <footer class="hud-panel bottom-bar desktop-only">
        <div class="hints">
          <span><kbd class="hint-key">左鍵拖曳</kbd>建造 / 畫單行道</span>
          <span><kbd class="hint-key">右鍵拖曳</kbd>或<kbd class="hint-key">WASD</kbd>平移</span>
          <span><kbd class="hint-key">✋ 視角</kbd>點車輛看狀態</span>
          <span><kbd class="hint-key">Q / E</kbd>旋轉 90°</span>
          <span><kbd class="hint-key">R</kbd>轉向</span>
          <span><kbd class="hint-key">Space</kbd>暫停</span>
        </div>
        <div id="perf-readout" class="perf-readout">60 FPS · 0 AGV</div>
      </footer>

      <div id="toast" class="toast" role="status" aria-live="polite"></div>

      <div id="json-modal" class="modal-backdrop">
        <div class="hud-panel modal-card">
          <div class="panel-header">
            <span class="panel-title">JSON 地圖匯出 / 匯入</span>
            <button id="modal-close" class="btn btn-mono">✕</button>
          </div>
          <textarea id="modal-textarea" class="modal-textarea" spellcheck="false"></textarea>
          <div class="modal-actions">
            <button id="modal-copy" class="btn">複製 JSON</button>
            <button id="modal-import" class="btn primary">套用匯入地圖</button>
          </div>
        </div>
      </div>

      <div id="guide-modal" class="modal-backdrop">
        <div class="hud-panel modal-card guide-card">
          <div class="panel-header">
            <span class="panel-title">GRIDFLOW 快速上手指南</span>
            <button id="guide-close" class="btn btn-mono">✕</button>
          </div>
          <div class="guide-grid">
            <div class="guide-step">
              <div class="guide-step-title">① 倉儲怎麼運轉？</div>
              <p><b>L1 教學</b>：<b>頂升車</b>直接從貨架取貨 → 送達<b>綠框出貨口</b>。<br/><b>L2 / L3 / 沙盒</b>：<b>取箱車（高柱）</b>揀貨放上<b>黃框接駁站</b> → <b>頂升車（低身）</b>接手衝刺出貨。</p>
            </div>
            <div class="guide-step">
              <div class="guide-step-title">② 為什麼新加的車在待命？</div>
              <p>AGV 有訂單或接駁站有貨才會出發！若車隊運能大於訂單量，多餘車輛會亮<b>暗灰燈</b>待命。可點上方 <b>⚡ 來單</b> 馬上派單，或切到 <b>✋ 視角</b> 點擊任意車輛查看原因。</p>
            </div>
            <div class="guide-step">
              <div class="guide-step-title">③ 燈號與操作技巧</div>
              <div class="led-legend">
                <span><i style="background:#475569"></i>待命</span>
                <span><i style="background:#38bdf8"></i>空車前往</span>
                <span><i style="background:#4ade80"></i>載貨出貨</span>
                <span><i style="background:#fbbf24"></i>讓道</span>
                <span><i style="background:#ef4444"></i>塞車</span>
                <span><i style="background:#2dd4bf"></i>充電</span>
              </div>
              <p style="margin-top:6px">選<b>單行道</b>按住拖曳會自動畫出方向箭頭；手機可用<b>雙指縮放平移</b>或點 <b>✋ 視角</b> 單指移動。</p>
            </div>
          </div>
          <div class="modal-actions">
            <button id="guide-start" class="btn primary" style="width:100%;padding:9px">知道了，開始調度！</button>
          </div>
        </div>
      </div>
    `;

    // Bind refs
    this.levelSelect = this.root.querySelector('#level-select')!;
    this.kpiThroughput = this.root.querySelector('#kpi-throughput')!;
    this.kpiCompleted = this.root.querySelector('#kpi-completed')!;
    this.kpiUtil = this.root.querySelector('#kpi-util')!;
    this.kpiWait = this.root.querySelector('#kpi-wait')!;
    this.kpiJam = this.root.querySelector('#kpi-jam')!;
    this.hotSkuEl = this.root.querySelector('#hot-sku-pill')!;
    this.hotSkuDot = this.root.querySelector('#hot-sku-dot')!;
    this.hotSkuText = this.root.querySelector('#hot-sku-text')!;
    this.surgeBadge = this.root.querySelector('#surge-badge')!;
    this.coachStripEl = this.root.querySelector('#coach-strip')!;
    this.coachTextEl = this.root.querySelector('#coach-text')!;
    this.audioBtn = this.root.querySelector('#btn-audio')!;
    this.mobileAudioBtn = this.root.querySelector('#btn-mobile-audio')!;
    this.mobileSpeedBtn = this.root.querySelector('#btn-mobile-speed')!;
    this.mobileDrawerBtn = this.root.querySelector('#btn-mobile-drawer')!;
    this.mobileDrawerDot = this.root.querySelector('#mobile-drawer-dot')!;
    this.drawerBackdrop = this.root.querySelector('#drawer-backdrop')!;
    this.mobileHeatBtn = this.root.querySelector('#mcam-heat')!;
    this.subPickerEl = this.root.querySelector('#sub-picker')!;
    this.rightPanelEl = this.root.querySelector('#right-panel')!;
    this.rightBodyEl = this.root.querySelector('#right-body')!;
    this.collapseBtn = this.root.querySelector('#btn-collapse')!;
    this.missionTitleEl = this.root.querySelector('#mission-title')!;
    this.missionDescEl = this.root.querySelector('#mission-desc')!;
    this.missionProgressFill = this.root.querySelector('#mission-progress-fill')!;
    this.missionCompleteEl = this.root.querySelector('#mission-complete')!;
    this.nextLevelBtn = this.root.querySelector('#btn-next-level')!;
    this.orderListEl = this.root.querySelector('#order-list')!;
    this.perfReadoutEl = this.root.querySelector('#perf-readout')!;
    this.toastEl = this.root.querySelector('#toast')!;
    this.modalBackdrop = this.root.querySelector('#json-modal')!;
    this.modalTextarea = this.root.querySelector('#modal-textarea')!;
    this.guideBackdrop = this.root.querySelector('#guide-modal')!;

    // Event bindings
    this.levelSelect.addEventListener('change', () => {
      this.cb.onSelectLevel(this.levelSelect.value);
    });

    const handleReset = () => {
      this.cb.onResetLevel();
      this.setMobileDrawer(false);
    };
    this.root.querySelector('#btn-reset')!.addEventListener('click', handleReset);
    this.root.querySelector('#btn-mobile-reset')!.addEventListener('click', handleReset);

    const openGuide = () => {
      this.setMobileDrawer(false);
      this.guideBackdrop.classList.add('open');
    };
    const closeGuide = () => {
      this.guideBackdrop.classList.remove('open');
      try {
        window.localStorage.setItem(GUIDE_SEEN_KEY, '1');
      } catch {
        // ignore storage restrictions
      }
    };
    this.root.querySelector('#btn-guide')!.addEventListener('click', openGuide);
    this.root.querySelector('#btn-mobile-guide')!.addEventListener('click', openGuide);
    this.root.querySelector('#guide-close')!.addEventListener('click', closeGuide);
    this.root.querySelector('#guide-start')!.addEventListener('click', closeGuide);
    this.guideBackdrop.addEventListener('click', (e) => {
      if (e.target === this.guideBackdrop) closeGuide();
    });

    this.root.querySelector('#btn-quick-orders')!.addEventListener('click', () => {
      this.cb.onSpawnOrdersBurst();
    });
    this.root.querySelector('#btn-drawer-orders')!.addEventListener('click', () => {
      this.cb.onSpawnOrdersBurst();
    });

    for (const spd of [0, 1, 2, 4]) {
      const btn = this.root.querySelector<HTMLButtonElement>(`#spd-${spd}`)!;
      this.speedButtons.set(spd, btn);
      btn.addEventListener('click', () => {
        this.setSpeedUI(spd);
        this.cb.onSetSpeed(spd);
      });
    }

    const SPEED_CYCLE = [1, 2, 4, 0];
    this.mobileSpeedBtn.addEventListener('click', () => {
      const idx = SPEED_CYCLE.indexOf(this.activeSpeed);
      const next = SPEED_CYCLE[(idx + 1) % SPEED_CYCLE.length];
      this.setSpeedUI(next);
      this.cb.onSetSpeed(next);
    });

    this.root.querySelector('#cam-ccw')!.addEventListener('click', () => this.cb.onRotateCamera(-1));
    this.root.querySelector('#cam-cw')!.addEventListener('click', () => this.cb.onRotateCamera(1));

    // Mobile quick camera cluster
    this.root.querySelector('#mcam-in')!.addEventListener('click', () => this.cb.onZoomCamera(1.25));
    this.root.querySelector('#mcam-out')!.addEventListener('click', () => this.cb.onZoomCamera(1 / 1.25));
    this.root.querySelector('#mcam-rot')!.addEventListener('click', () => this.cb.onRotateCamera(1));
    this.root.querySelector('#mcam-center')!.addEventListener('click', () => {
      this.cb.onRecenterCamera();
      this.showToast('鏡頭已置中');
    });
    this.mobileHeatBtn.addEventListener('click', () => {
      const idx = HEATMAP_CYCLE.indexOf(this.activeHeatmap);
      const next = HEATMAP_CYCLE[(idx + 1) % HEATMAP_CYCLE.length];
      this.setHeatmapUI(next);
      this.cb.onSetHeatmap(next);
      this.showToast(`疊層：${HEATMAP_LABELS[next]}`);
    });

    const handleAudioToggle = () => {
      const enabled = this.cb.onToggleAudio();
      this.audioBtn.textContent = enabled ? '🔊' : '🔇';
      this.mobileAudioBtn.textContent = enabled ? '🔊' : '🔇';
    };
    this.audioBtn.addEventListener('click', handleAudioToggle);
    this.mobileAudioBtn.addEventListener('click', handleAudioToggle);

    this.root.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach((btn) => {
      const tool = btn.dataset.tool as BuildTool;
      this.toolButtons.set(tool, btn);
      btn.addEventListener('click', () => {
        this.setToolUI(tool);
        this.cb.onSelectTool(tool);
      });
    });

    this.root.querySelectorAll<HTMLButtonElement>('[data-heat]').forEach((btn) => {
      const mode = btn.dataset.heat as HeatmapMode;
      this.heatmapButtons.set(mode, btn);
      btn.addEventListener('click', () => {
        this.setHeatmapUI(mode);
        this.cb.onSetHeatmap(mode);
      });
    });

    this.mobileDrawerBtn.addEventListener('click', () => {
      this.setMobileDrawer(!this.mobileDrawerOpen);
    });

    this.drawerBackdrop.addEventListener('click', () => {
      this.setMobileDrawer(false);
    });

    this.collapseBtn.addEventListener('click', () => {
      if (this.isCompactViewport()) {
        this.setMobileDrawer(false);
        return;
      }
      this.rightCollapsed = !this.rightCollapsed;
      this.rightBodyEl.style.display = this.rightCollapsed ? 'none' : 'flex';
      this.rightPanelEl.classList.toggle('collapsed', this.rightCollapsed);
      this.collapseBtn.textContent = this.rightCollapsed ? '+' : '−';
    });

    this.nextLevelBtn.addEventListener('click', () => {
      const idx = LEVELS.findIndex((l) => l.id === this.levelSelect.value);
      const next = LEVELS[(idx + 1) % LEVELS.length];
      this.levelSelect.value = next.id;
      this.cb.onSelectLevel(next.id);
      this.setMobileDrawer(false);
    });

    this.root.querySelector('#btn-stress')!.addEventListener('click', () => {
      this.cb.onStressTestBatch();
    });

    this.root.querySelector('#btn-json')!.addEventListener('click', () => {
      this.modalTextarea.value = this.cb.onExportJson();
      this.setMobileDrawer(false);
      this.modalBackdrop.classList.add('open');
    });

    this.root.querySelector('#modal-close')!.addEventListener('click', () => {
      this.modalBackdrop.classList.remove('open');
    });

    this.modalBackdrop.addEventListener('click', (e) => {
      if (e.target === this.modalBackdrop) this.modalBackdrop.classList.remove('open');
    });

    this.root.querySelector('#modal-copy')!.addEventListener('click', () => {
      void navigator.clipboard?.writeText(this.modalTextarea.value);
      this.showToast('已複製地圖 JSON 至剪貼簿');
    });

    this.root.querySelector('#modal-import')!.addEventListener('click', () => {
      const ok = this.cb.onImportJson(this.modalTextarea.value);
      if (ok) {
        this.modalBackdrop.classList.remove('open');
        this.showToast('地圖匯入成功！');
      } else {
        this.showToast('JSON 格式不正確，請檢查欄位');
      }
    });

    this.renderSubPicker();
  }

  private isCompactViewport(): boolean {
    return window.innerWidth <= 820;
  }

  private setMobileDrawer(open: boolean): void {
    this.mobileDrawerOpen = open;
    this.rightPanelEl.classList.toggle('drawer-open', open);
    this.drawerBackdrop.classList.toggle('open', open);
    this.mobileDrawerBtn.classList.toggle('active', open);
    if (open) {
      this.rightBodyEl.style.display = 'flex';
      this.rightPanelEl.classList.remove('collapsed');
      this.collapseBtn.textContent = '✕';
    } else if (!this.isCompactViewport()) {
      this.collapseBtn.textContent = this.rightCollapsed ? '+' : '−';
    }
  }

  private renderSubPicker(): void {
    this.subPickerEl.style.display = 'flex';
    if (this.activeTool === 'oneway') {
      this.subPickerEl.innerHTML = `
        <span class="sub-picker-label">單行道</span>
        <span class="dir-badge">${DIR_SYMBOLS[this.activeDir]}</span>
        <button id="btn-rot-dir" class="btn sub-picker-action">轉向 (R)</button>
        <span class="sub-picker-tip">按住拖曳自動轉向</span>
      `;
      this.subPickerEl.querySelector('#btn-rot-dir')!.addEventListener('click', () => {
        this.cb.onRotateToolDir();
      });
    } else if (this.activeTool === 'rack') {
      const swatches = SKU_LIST.map(
        (sku) =>
          `<button data-sku="${sku}" class="sku-swatch-btn ${sku === this.activeSku ? 'active' : ''}" style="background:${SKU_HEX[sku]}" title="${SKU_LABELS[sku]}" aria-label="${SKU_LABELS[sku]}"></button>`
      ).join('');
      this.subPickerEl.innerHTML = `
        <span class="sub-picker-label">${SKU_LABELS[this.activeSku]}</span>
        <div class="sub-picker-swatches">${swatches}</div>
      `;
      this.subPickerEl.querySelectorAll<HTMLButtonElement>('[data-sku]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.activeSku = btn.dataset.sku as SkuColor;
          this.cb.onSelectSku(this.activeSku);
          this.renderSubPicker();
        });
      });
    } else if (this.activeTool === 'pan') {
      this.subPickerEl.innerHTML = `
        <span class="sub-picker-label">✋ 視角與檢視</span>
        <span class="sub-picker-desc">拖曳移動鏡頭 · 點任意車輛查運作狀態</span>
      `;
    } else if (this.activeTool === 'runner') {
      const roleTip = this.allowDirectRunnerPick
        ? '本關可直接揀貨出貨（投放後自動補單出發）'
        : '從黃框接駁站取貨衝刺綠框出貨口';
      this.subPickerEl.innerHTML = `
        <span class="sub-picker-label">頂升車</span>
        <span class="sub-picker-desc">${roleTip}</span>
      `;
    } else if (this.activeTool === 'picker') {
      this.subPickerEl.innerHTML = `
        <span class="sub-picker-label">取箱車</span>
        <span class="sub-picker-desc">從貨架揀貨送至黃框接駁站（無接駁站則直達出貨口）</span>
      `;
    } else if (this.activeTool === 'handoff') {
      this.subPickerEl.innerHTML = `
        <span class="sub-picker-label">接駁站</span>
        <span class="sub-picker-desc">取箱車↔頂升車交接緩衝（最多 3 箱，滿載會回堵）</span>
      `;
    } else if (this.activeTool === 'charger') {
      this.subPickerEl.innerHTML = `
        <span class="sub-picker-label">充電樁</span>
        <span class="sub-picker-desc">電量低於 22% 的車輛自動前來充電</span>
      `;
    } else if (this.activeTool === 'outbound') {
      this.subPickerEl.innerHTML = `
        <span class="sub-picker-label">出貨口</span>
        <span class="sub-picker-desc">貨物送達綠框出貨口即完成訂單</span>
      `;
    } else if (this.activeTool === 'inbound') {
      this.subPickerEl.innerHTML = `
        <span class="sub-picker-label">入庫口</span>
        <span class="sub-picker-desc">倉儲進貨端點標記</span>
      `;
    } else if (this.activeTool === 'erase') {
      this.subPickerEl.innerHTML = `
        <span class="sub-picker-label">清除</span>
        <span class="sub-picker-desc">點擊或拖曳移除設施、單行道箭頭或 AGV</span>
      `;
    }
  }

  setToolUI(tool: BuildTool): void {
    this.activeTool = tool;
    this.toolButtons.forEach((btn, key) => btn.classList.toggle('active', key === tool));
    this.renderSubPicker();
  }

  setDirUI(dir: Direction): void {
    this.activeDir = dir;
    if (this.activeTool === 'oneway') this.renderSubPicker();
  }

  setSpeedUI(speed: number): void {
    this.activeSpeed = speed;
    this.speedButtons.forEach((btn, key) => btn.classList.toggle('active', key === speed));
    this.mobileSpeedBtn.textContent = speed === 0 ? '⏸' : `${speed}×`;
    this.mobileSpeedBtn.classList.toggle('active', speed > 0);
  }

  getSpeed(): number {
    return this.activeSpeed;
  }

  setHeatmapUI(mode: HeatmapMode): void {
    this.activeHeatmap = mode;
    this.heatmapButtons.forEach((btn, key) => btn.classList.toggle('active', key === mode));
    this.mobileHeatBtn.classList.toggle('active', mode !== 'none');
  }

  getHeatmap(): HeatmapMode {
    return this.activeHeatmap;
  }

  syncLevelHeader(sim: SimulationEngine): void {
    this.allowDirectRunnerPick = sim.level.allowDirectRunnerPick;
    if (LEVELS.some((l) => l.id === sim.level.id)) {
      this.levelSelect.value = sim.level.id;
    }
    this.missionTitleEl.textContent = sim.level.objective.title;
    this.missionDescEl.textContent = sim.level.subtitle;
    this.renderSubPicker();
  }

  updateTelemetry(sim: SimulationEngine, fps: number): void {
    const kpi = sim.getKpiSnapshot();

    this.kpiThroughput.textContent = kpi.throughputPerMin.toFixed(1);
    this.kpiThroughput.className = `kpi-val ${kpi.throughputPerMin >= 15 ? 'good' : ''}`;

    this.kpiCompleted.textContent = `${kpi.completedOrders}/${sim.level.objective.targetCompletedOrders}`;
    this.kpiCompleted.className = `kpi-val ${kpi.objectiveCompleted ? 'good' : ''}`;

    this.kpiUtil.textContent = `${Math.round(kpi.utilizationPct)}%`;
    this.kpiWait.textContent = `${kpi.avgWaitSeconds.toFixed(1)}s`;
    this.kpiWait.className = `kpi-val ${kpi.avgWaitSeconds > 6 ? 'warn' : ''}`;

    this.kpiJam.textContent = String(kpi.congestedAgvCount);
    this.kpiJam.className = `kpi-val ${
      kpi.congestedAgvCount >= 4 ? 'danger' : kpi.congestedAgvCount > 0 ? 'warn' : 'good'
    }`;

    // Live Coach Strip update
    const tip = sim.getCoachTip();
    this.coachTextEl.textContent = tip.text;
    this.coachStripEl.className = `hud-panel coach-strip tone-${tip.tone}`;

    // Mobile drawer notification dot (emerald if mission complete, coral if surge)
    this.mobileDrawerDot.className = `drawer-dot ${
      kpi.objectiveCompleted ? 'good' : kpi.surgeActive ? 'danger' : ''
    }`;

    // Hot SKU indicator
    if (sim.level.enableHotSku) {
      this.hotSkuEl.style.display = 'inline-flex';
      this.hotSkuDot.style.background = SKU_HEX[kpi.hotSku];
      this.hotSkuText.textContent = `熱銷 ${SKU_LABELS[kpi.hotSku]}`;
    } else {
      this.hotSkuEl.style.display = 'none';
    }

    // Surge wave badge
    if (sim.level.enableSurge) {
      this.surgeBadge.style.display = 'inline-flex';
      if (kpi.surgeActive) {
        this.surgeBadge.classList.add('active');
        this.surgeBadge.textContent = `⚡ 爆單 ${Math.ceil(kpi.surgeSecondsRemaining)}s`;
      } else {
        this.surgeBadge.classList.remove('active');
        this.surgeBadge.textContent = `波次 ${Math.ceil(kpi.nextSurgeSeconds)}s`;
      }
    } else {
      this.surgeBadge.style.display = 'none';
    }

    // Mission progress
    this.missionProgressFill.style.width = `${Math.round(kpi.objectiveProgress * 100)}%`;
    this.missionCompleteEl.style.display = kpi.objectiveCompleted ? 'flex' : 'none';

    // Order queue (top 6 active orders) when drawer/panel is visible
    const shouldRenderOrders =
      (!this.isCompactViewport() && !this.rightCollapsed) || this.mobileDrawerOpen;
    if (shouldRenderOrders) {
      const activeOrders = sim.orders
        .filter((o) => o.status !== 'completed' && o.status !== 'expired')
        .slice(0, 6);

      if (activeOrders.length === 0) {
        this.orderListEl.innerHTML = `<div style="font-size:11.5px;color:var(--text-muted);padding:4px 0">目前無待處理訂單（點 ⚡ +6 來單 可立即派單）</div>`;
      } else {
        this.orderListEl.innerHTML = activeOrders
          .map((o) => {
            const total = Math.max(1, o.deadlineTick - o.createdTick);
            const remain = Math.max(0, o.deadlineTick - sim.tick);
            const pct = Math.round((remain / total) * 100);
            const barColor = pct < 25 ? '#f43f5e' : pct < 50 ? '#f59e0b' : SKU_HEX[o.sku];
            const secLeft = Math.ceil(remain / SIM_HZ);
            return `
              <div class="order-row">
                <div class="order-row-top">
                  <span class="order-id">
                    <span class="sku-dot" style="background:${SKU_HEX[o.sku]}"></span>
                    #${String(o.id).padStart(3, '0')}
                  </span>
                  <span class="order-stage">${ORDER_STATUS_TEXT[o.status]} · ${secLeft}s</span>
                </div>
                <div class="order-timer-track">
                  <div class="order-timer-fill" style="width:${pct}%;background:${barColor}"></div>
                </div>
              </div>
            `;
          })
          .join('');
      }
    }

    // Bottom performance readout
    const lowBat = sim.level.enableBattery
      ? ` · 低電 ${sim.agvs.filter((a) => a.battery < 25).length}`
      : '';
    this.perfReadoutEl.textContent = `${Math.round(fps)} FPS · ${kpi.runnerCount} 頂升 / ${kpi.pickerCount} 取箱${lowBat}`;
  }

  showToast(message: string): void {
    this.toastEl.textContent = message;
    this.toastEl.classList.add('visible');
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
    }
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.classList.remove('visible');
    }, 3400);
  }
}
