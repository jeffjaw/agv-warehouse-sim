# GRIDFLOW // AGV 智慧倉儲模擬 MVP

3D 等角視角 AGV 智慧倉儲動線模擬器，核心原則採 **「純邏輯模擬層與 3D 渲染徹底解耦」** 設計。

- **線上試玩（GitHub Pages）**：https://jeffjaw.github.io/agv-warehouse-sim/

## 技術架構

- **模擬核心 (`src/sim/`)**：零 Three.js / DOM 依賴，固定時間步 **10 Hz** 運行，內建 Vitest 單元測試與百車無死鎖壓測，後期可直接移入 Web Worker。
  - `types.ts`：格點型別（空地、單行道、貨架、接駁緩衝站、充電樁、入／出貨口）、雙車種 AGV、SKU 與訂單資料模型。
  - `grid.ts`：單行道方向權重與塞車／儲位熱力圖衰減計算。
  - `pathfinding.ts`：輕量 MAPF（加權格點 A* ＋ 時空預約表 `ReservationTable`），支援動態塞車改道、讓道與防對撞死鎖機制。
  - `engine.ts`：任務派發狀態機（`Idle → MovingToPickup → Loading → MovingToHandoff / Outbound → Unloading → Charging`）、動態熱銷 SKU、爆單尖峰波次、電量管理與 JSON 匯入／匯出。
  - `levels.ts`：3 個由淺入深的引導關卡 + 1 個 24×18 無盡沙盒壓測場。
- **3D 渲染層 (`src/render/`)**：純 Three.js 正交等角攝影機（支援平滑平移、縮放、90° 旋轉），所有地板、單行道導引箭頭、多層貨架、紙箱與雙車種 AGV 皆採 `InstancedMesh` 批次渲染，並搭配 `UnrealBloomPass` 微輝光後處理與程序化 Web Audio 音效。
- **操作介面 (`src/ui/`)**：工程師風格極簡 HUD，包含即時 KPI（出貨/分、稼動率、平均等待、塞車警示）、拖曳自動轉向單行道工具、熱力圖切換、訂單倒數佇列與 JSON 地圖存檔。

## 本機開發與測試

```bash
npm install
npm test        # 執行純邏輯層測試（含 100 台 AGV 連續運行壓測）
npm run dev     # 啟動本機開發伺服器
npm run build   # TypeScript 檢查並產出 dist/
```

## 操作快捷鍵

| 操作 | 功能 |
|---|---|
| `左鍵拖曳` | 建造設施／沿拖曳方向自動鋪設單行道 |
| `右鍵拖曳` 或 `WASD` | 平移攝影機 |
| `滑鼠滾輪` | 縮放視角 |
| `Q` / `E` | 90° 平滑旋轉等角視角 |
| `R` | 旋轉單行道方向 |
| `1` – `9` | 快速切換建造與車隊工具 |
| `Space` | 暫停 / 繼續模擬 |
