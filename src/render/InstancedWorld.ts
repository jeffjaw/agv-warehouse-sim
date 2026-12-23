import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { SimulationEngine } from '../sim/engine.ts';
import { DIR_ANGLES, SKU_HEX, type Direction, type SkuColor } from '../sim/types.ts';

export type HeatmapMode = 'none' | 'congestion' | 'access';

const MAX_CELLS = 1600; // supports up to 40x40 grids
const MAX_CRATES = 2400; // rack stock + handoff buffer + AGV cargo crates
const MAX_AGVS = 260;

const SKU_THREE_COLORS: Record<SkuColor, THREE.Color> = {
  amber: new THREE.Color(SKU_HEX.amber),
  cyan: new THREE.Color(SKU_HEX.cyan),
  coral: new THREE.Color(SKU_HEX.coral),
  emerald: new THREE.Color(SKU_HEX.emerald),
};

const FLOOR_A = new THREE.Color('#1c222b');
const FLOOR_B = new THREE.Color('#202732');
const HEAT_LOW = new THREE.Color('#0f293a');
const HEAT_MID = new THREE.Color('#f59e0b');
const HEAT_HIGH = new THREE.Color('#ef4444');
const ACCESS_LOW = new THREE.Color('#162436');
const ACCESS_HIGH = new THREE.Color('#38bdf8');
const ACCESS_PEAK = new THREE.Color('#fde047');

const LED_RUNNER_IDLE = new THREE.Color('#94d2ff');
const LED_PICKER_IDLE = new THREE.Color('#7dd3fc');
const LED_CARRY = new THREE.Color('#4ade80');
const LED_CHARGE = new THREE.Color('#2dd4bf');
const LED_WARN = new THREE.Color('#fbbf24');
const LED_JAM = new THREE.Color('#ff3b3b');

/**
 * Pure InstancedMesh 3D Warehouse Renderer.
 * Renders floors, directional guide arrows, multi-tier steel racks, handoff docks,
 * chargers, inbound/outbound stations, SKU crates, Runner AGVs, and Picker/CTU AGVs
 * in minimal draw calls so 500+ racks and 150+ AGVs stay silky at 60 FPS.
 */
export class InstancedWorld {
  readonly root = new THREE.Group();

  private floorMesh: THREE.InstancedMesh;
  private wallMesh: THREE.InstancedMesh;
  private arrowMesh: THREE.InstancedMesh;
  private rackFrameMesh: THREE.InstancedMesh;
  private handoffDeckMesh: THREE.InstancedMesh;
  private handoffTrimMesh: THREE.InstancedMesh;
  private dockDeckMesh: THREE.InstancedMesh;
  private dockStripMesh: THREE.InstancedMesh;
  private chargerRingMesh: THREE.InstancedMesh;
  private crateMesh: THREE.InstancedMesh;

  // Runner AGV parts (fast low-profile scissor-lift carrier)
  private runnerBodyMesh: THREE.InstancedMesh;
  private runnerLiftMesh: THREE.InstancedMesh;
  private runnerLedMesh: THREE.InstancedMesh;

  // Picker / CTU AGV parts (tall mast + telescoping fork carriage)
  private pickerBodyMesh: THREE.InstancedMesh;
  private pickerForkMesh: THREE.InstancedMesh;
  private pickerLedMesh: THREE.InstancedMesh;

  // Baseplate / architectural slab under the grid
  private slabMesh: THREE.Mesh;

  // Hover & placement reticle
  private hoverGroup = new THREE.Group();
  private hoverRing: THREE.Mesh;
  private hoverArrow: THREE.Mesh;

  // Scratch math objects (zero allocations per frame)
  private dummy = new THREE.Object3D();
  private tmpColor = new THREE.Color();
  private lastGridW = 0;
  private lastGridH = 0;

  constructor(scene: THREE.Scene) {
    scene.add(this.root);

    // Architectural base slab underneath warehouse floor
    this.slabMesh = new THREE.Mesh(
      new THREE.BoxGeometry(1, 0.35, 1),
      new THREE.MeshStandardMaterial({
        color: '#11161e',
        roughness: 0.92,
        metalness: 0.12,
      })
    );
    this.slabMesh.receiveShadow = true;
    this.root.add(this.slabMesh);

    // 1. Floor Tiles (matte slate with recessed joint seams)
    const floorGeo = new THREE.BoxGeometry(0.955, 0.12, 0.955);
    const floorMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      roughness: 0.88,
      metalness: 0.08,
    });
    this.floorMesh = this.createInstanced(floorGeo, floorMat, MAX_CELLS, false, true);

    // 2. Walls / Industrial Partitions
    const wallGeo = new THREE.BoxGeometry(0.94, 1.05, 0.94);
    const wallMat = new THREE.MeshStandardMaterial({
      color: '#252d39',
      roughness: 0.78,
      metalness: 0.25,
    });
    this.wallMesh = this.createInstanced(wallGeo, wallMat, MAX_CELLS, true, true);

    // 3. One-way Guide Arrows (emissive cyan chevron on floor)
    const arrowGeo = this.buildChevronGeometry();
    const arrowMat = new THREE.MeshBasicMaterial({
      color: '#4fc3ff',
      transparent: true,
      opacity: 0.92,
    });
    this.arrowMesh = this.createInstanced(arrowGeo, arrowMat, MAX_CELLS, false, false);

    // 4. Multi-tier Steel Racks (4 corner uprights + 2 horizontal decks)
    const rackGeo = this.buildRackGeometry();
    const rackMat = new THREE.MeshStandardMaterial({
      color: '#344052',
      roughness: 0.62,
      metalness: 0.45,
    });
    this.rackFrameMesh = this.createInstanced(rackGeo, rackMat, MAX_CELLS, true, true);

    // 5. Handoff Buffer Stations (steel transfer table + emissive amber trim)
    const handoffDeckGeo = new THREE.BoxGeometry(0.88, 0.14, 0.88);
    const handoffDeckMat = new THREE.MeshStandardMaterial({
      color: '#2a3342',
      roughness: 0.68,
      metalness: 0.35,
    });
    this.handoffDeckMesh = this.createInstanced(handoffDeckGeo, handoffDeckMat, MAX_CELLS, true, true);

    const handoffTrimGeo = this.buildBorderFrameGeometry(0.9, 0.04, 0.07);
    const handoffTrimMat = new THREE.MeshBasicMaterial({ color: '#ffffff' });
    this.handoffTrimMesh = this.createInstanced(handoffTrimGeo, handoffTrimMat, MAX_CELLS, false, false);

    // 6. Inbound & Outbound Docks
    const dockDeckGeo = new THREE.BoxGeometry(0.92, 0.1, 0.92);
    const dockDeckMat = new THREE.MeshStandardMaterial({
      color: '#1b2633',
      roughness: 0.72,
      metalness: 0.3,
    });
    this.dockDeckMesh = this.createInstanced(dockDeckGeo, dockDeckMat, MAX_CELLS, false, true);

    const dockStripGeo = this.buildBorderFrameGeometry(0.86, 0.05, 0.09);
    const dockStripMat = new THREE.MeshBasicMaterial({ color: '#ffffff' });
    this.dockStripMesh = this.createInstanced(dockStripGeo, dockStripMat, MAX_CELLS, false, false);

    // 7. Charging Pads (inductive glowing teal ring)
    const chargerRingGeo = new THREE.RingGeometry(0.24, 0.37, 24);
    chargerRingGeo.rotateX(-Math.PI / 2);
    const chargerRingMat = new THREE.MeshBasicMaterial({
      color: '#2dd4bf',
      side: THREE.DoubleSide,
    });
    this.chargerRingMesh = this.createInstanced(chargerRingGeo, chargerRingMat, MAX_CELLS, false, false);

    // 8. SKU Crates (shared across Racks, Handoff Buffers, and AGV Cargo!)
    const crateGeo = new THREE.BoxGeometry(0.32, 0.28, 0.32);
    const crateMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      roughness: 0.48,
      metalness: 0.12,
    });
    this.crateMesh = this.createInstanced(crateGeo, crateMat, MAX_CRATES, true, true);

    // 9. Runner AGVs (low-profile wide chassis + lifting deck + emissive lightbar)
    const runnerBodyGeo = this.buildRunnerBodyGeometry();
    const runnerBodyMat = new THREE.MeshStandardMaterial({
      color: '#303947',
      roughness: 0.45,
      metalness: 0.42,
    });
    this.runnerBodyMesh = this.createInstanced(runnerBodyGeo, runnerBodyMat, MAX_AGVS, true, true);

    const runnerLiftGeo = new THREE.BoxGeometry(0.54, 0.06, 0.46);
    const runnerLiftMat = new THREE.MeshStandardMaterial({
      color: '#64748b',
      roughness: 0.4,
      metalness: 0.55,
    });
    this.runnerLiftMesh = this.createInstanced(runnerLiftGeo, runnerLiftMat, MAX_AGVS, true, true);

    const runnerLedGeo = new THREE.BoxGeometry(0.08, 0.07, 0.44);
    const runnerLedMat = new THREE.MeshBasicMaterial({ color: '#ffffff' });
    this.runnerLedMesh = this.createInstanced(runnerLedGeo, runnerLedMat, MAX_AGVS, false, false);

    // 10. Picker / CTU AGVs (compact base + tall vertical mast + telescoping fork + top beacon)
    const pickerBodyGeo = this.buildPickerBodyGeometry();
    const pickerBodyMat = new THREE.MeshStandardMaterial({
      color: '#394659',
      roughness: 0.42,
      metalness: 0.5,
    });
    this.pickerBodyMesh = this.createInstanced(pickerBodyGeo, pickerBodyMat, MAX_AGVS, true, true);

    const pickerForkGeo = new THREE.BoxGeometry(0.48, 0.07, 0.42);
    const pickerForkMat = new THREE.MeshStandardMaterial({
      color: '#cbd5e1',
      roughness: 0.35,
      metalness: 0.6,
    });
    this.pickerForkMesh = this.createInstanced(pickerForkGeo, pickerForkMat, MAX_AGVS, true, true);

    const pickerLedGeo = new THREE.BoxGeometry(0.26, 0.09, 0.26);
    const pickerLedMat = new THREE.MeshBasicMaterial({ color: '#ffffff' });
    this.pickerLedMesh = this.createInstanced(pickerLedGeo, pickerLedMat, MAX_AGVS, false, false);

    // 11. Hover Reticle & Preview Arrow
    const hoverRingGeo = this.buildBorderFrameGeometry(0.96, 0.04, 0.06);
    this.hoverRing = new THREE.Mesh(
      hoverRingGeo,
      new THREE.MeshBasicMaterial({ color: '#38bdf8', transparent: true, opacity: 0.9 })
    );
    this.hoverRing.position.y = 0.09;
    this.hoverGroup.add(this.hoverRing);

    this.hoverArrow = new THREE.Mesh(
      this.buildChevronGeometry(),
      new THREE.MeshBasicMaterial({ color: '#f8fafc', transparent: true, opacity: 0.95 })
    );
    this.hoverArrow.position.y = 0.13;
    this.hoverArrow.visible = false;
    this.hoverGroup.add(this.hoverArrow);

    this.hoverGroup.visible = false;
    this.root.add(this.hoverGroup);
  }

  private createInstanced(
    geo: THREE.BufferGeometry,
    mat: THREE.Material,
    maxCount: number,
    castShadow: boolean,
    receiveShadow: boolean
  ): THREE.InstancedMesh {
    const mesh = new THREE.InstancedMesh(geo, mat, maxCount);
    mesh.count = 0;
    mesh.castShadow = castShadow;
    mesh.receiveShadow = receiveShadow;
    mesh.frustumCulled = false;
    this.root.add(mesh);
    return mesh;
  }

  private buildChevronGeometry(): THREE.BufferGeometry {
    const shape = new THREE.Shape();
    // Pointing along +X (East, angle 0)
    shape.moveTo(0.28, 0);
    shape.lineTo(-0.08, 0.22);
    shape.lineTo(-0.18, 0.13);
    shape.lineTo(0.05, 0);
    shape.lineTo(-0.18, -0.13);
    shape.lineTo(-0.08, -0.22);
    shape.closePath();

    const geo = new THREE.ShapeGeometry(shape);
    geo.rotateX(-Math.PI / 2);
    return geo;
  }

  private buildBorderFrameGeometry(size: number, height: number, thickness: number): THREE.BufferGeometry {
    const half = size / 2 - thickness / 2;
    const parts: THREE.BufferGeometry[] = [];
    const north = new THREE.BoxGeometry(size, height, thickness);
    north.translate(0, 0, -half);
    const south = new THREE.BoxGeometry(size, height, thickness);
    south.translate(0, 0, half);
    const east = new THREE.BoxGeometry(thickness, height, size - thickness * 2);
    east.translate(half, 0, 0);
    const west = new THREE.BoxGeometry(thickness, height, size - thickness * 2);
    west.translate(-half, 0, 0);
    parts.push(north, south, east, west);
    return mergeGeometries(parts);
  }

  private buildRackGeometry(): THREE.BufferGeometry {
    const parts: THREE.BufferGeometry[] = [];
    const postH = 1.48;
    const postSize = 0.065;
    const offsets = [-0.38, 0.38];
    for (const ox of offsets) {
      for (const oz of offsets) {
        const post = new THREE.BoxGeometry(postSize, postH, postSize);
        post.translate(ox, postH / 2, oz);
        parts.push(post);
      }
    }
    // 3 shelf beams (bottom, mid, top)
    for (const sy of [0.16, 0.72, 1.32]) {
      const shelf = new THREE.BoxGeometry(0.82, 0.055, 0.82);
      shelf.translate(0, sy, 0);
      parts.push(shelf);
    }
    return mergeGeometries(parts);
  }

  private buildRunnerBodyGeometry(): THREE.BufferGeometry {
    const parts: THREE.BufferGeometry[] = [];
    const chassis = new THREE.BoxGeometry(0.72, 0.2, 0.6);
    chassis.translate(0, 0.14, 0);
    const bumper = new THREE.BoxGeometry(0.76, 0.09, 0.64);
    bumper.translate(0, 0.08, 0);
    parts.push(chassis, bumper);
    return mergeGeometries(parts);
  }

  private buildPickerBodyGeometry(): THREE.BufferGeometry {
    const parts: THREE.BufferGeometry[] = [];
    const base = new THREE.BoxGeometry(0.62, 0.24, 0.56);
    base.translate(0, 0.15, 0);
    // Vertical CTU mast rails at rear (-X)
    const mastL = new THREE.BoxGeometry(0.11, 1.28, 0.09);
    mastL.translate(-0.18, 0.74, -0.18);
    const mastR = new THREE.BoxGeometry(0.11, 1.28, 0.09);
    mastR.translate(-0.18, 0.74, 0.18);
    const crown = new THREE.BoxGeometry(0.15, 0.08, 0.46);
    crown.translate(-0.18, 1.38, 0);
    parts.push(base, mastL, mastR, crown);
    return mergeGeometries(parts);
  }

  setHover(
    gridPos: { x: number; y: number } | null,
    gridW: number,
    gridH: number,
    colorHex: string,
    arrowDir: Direction | null
  ): void {
    if (
      !gridPos ||
      gridPos.x < 0 ||
      gridPos.y < 0 ||
      gridPos.x >= gridW ||
      gridPos.y >= gridH
    ) {
      this.hoverGroup.visible = false;
      return;
    }

    this.hoverGroup.visible = true;
    this.hoverGroup.position.set(gridPos.x, 0, gridPos.y);
    (this.hoverRing.material as THREE.MeshBasicMaterial).color.set(colorHex);

    if (arrowDir) {
      this.hoverArrow.visible = true;
      this.hoverArrow.rotation.y = -DIR_ANGLES[arrowDir];
    } else {
      this.hoverArrow.visible = false;
    }
  }

  /**
   * Synchronizes all InstancedMeshes with simulation state using smooth interpolation alpha (0..1).
   */
  sync(sim: SimulationEngine, alpha: number, heatmapMode: HeatmapMode, elapsedSec: number): void {
    const grid = sim.grid;

    // Resize base architectural slab when map dimensions change
    if (grid.width !== this.lastGridW || grid.height !== this.lastGridH) {
      this.lastGridW = grid.width;
      this.lastGridH = grid.height;
      this.slabMesh.scale.set(grid.width + 0.7, 1, grid.height + 0.7);
      this.slabMesh.position.set((grid.width - 1) / 2, -0.23, (grid.height - 1) / 2);
    }

    let floorCount = 0;
    let wallCount = 0;
    let arrowCount = 0;
    let rackCount = 0;
    let handoffCount = 0;
    let dockCount = 0;
    let chargerCount = 0;
    let crateCount = 0;

    const pulse = 0.65 + 0.35 * Math.sin(elapsedSec * 4.2);

    // 1. Sync Static & Dynamic Grid Cells
    for (let i = 0; i < grid.cells.length; i++) {
      const cell = grid.cells[i];
      const cx = cell.x;
      const cz = cell.y;

      // Floor tile underneath every cell
      this.dummy.position.set(cx, 0, cz);
      this.dummy.rotation.set(0, 0, 0);
      this.dummy.scale.set(1, 1, 1);
      this.dummy.updateMatrix();
      this.floorMesh.setMatrixAt(floorCount, this.dummy.matrix);

      // Compute floor tile tint (normal subtle checker vs heatmap overlays)
      const baseFloor = (cx + cz) % 2 === 0 ? FLOOR_A : FLOOR_B;
      if (heatmapMode === 'congestion') {
        const h = Math.min(1, cell.congestionHeat / 5.5);
        if (h < 0.04) {
          this.tmpColor.copy(baseFloor).multiplyScalar(0.8);
        } else if (h < 0.5) {
          this.tmpColor.copy(HEAT_LOW).lerp(HEAT_MID, h * 2);
        } else {
          this.tmpColor.copy(HEAT_MID).lerp(HEAT_HIGH, (h - 0.5) * 2);
        }
      } else if (heatmapMode === 'access') {
        const h = Math.min(1, cell.accessHeat / 6.0);
        if (h < 0.04) {
          this.tmpColor.copy(baseFloor).multiplyScalar(0.8);
        } else if (h < 0.55) {
          this.tmpColor.copy(ACCESS_LOW).lerp(ACCESS_HIGH, h / 0.55);
        } else {
          this.tmpColor.copy(ACCESS_HIGH).lerp(ACCESS_PEAK, (h - 0.55) / 0.45);
        }
      } else {
        this.tmpColor.copy(baseFloor);
      }
      this.floorMesh.setColorAt(floorCount, this.tmpColor);
      floorCount++;

      // One-way lane chevron
      if (cell.kind === 'floor' && cell.oneWay) {
        this.dummy.position.set(cx, 0.072, cz);
        this.dummy.rotation.set(0, -DIR_ANGLES[cell.oneWay], 0);
        this.dummy.scale.set(1, 1, 1);
        this.dummy.updateMatrix();
        this.arrowMesh.setMatrixAt(arrowCount++, this.dummy.matrix);
      }

      // Cell structure by kind
      if (cell.kind === 'wall') {
        this.dummy.position.set(cx, 0.58, cz);
        this.dummy.rotation.set(0, 0, 0);
        this.dummy.scale.set(1, 1, 1);
        this.dummy.updateMatrix();
        this.wallMesh.setMatrixAt(wallCount++, this.dummy.matrix);
      } else if (cell.kind === 'rack') {
        this.dummy.position.set(cx, 0.06, cz);
        this.dummy.rotation.set(0, 0, 0);
        this.dummy.scale.set(1, 1, 1);
        this.dummy.updateMatrix();
        this.rackFrameMesh.setMatrixAt(rackCount++, this.dummy.matrix);

        // Render stock crates neatly on the 2 shelf levels
        if (cell.sku && cell.stock > 0) {
          const skuColor = SKU_THREE_COLORS[cell.sku];
          const isHot = sim.level.enableHotSku && cell.sku === sim.hotSku;
          const visibleBoxes = Math.min(4, Math.ceil((cell.stock / cell.maxStock) * 4));
          const offsets = [
            [-0.19, 0.36, -0.17],
            [0.19, 0.36, 0.17],
            [-0.19, 0.92, 0.17],
            [0.19, 0.92, -0.17],
          ];
          for (let b = 0; b < visibleBoxes && crateCount < MAX_CRATES; b++) {
            const [ox, oy, oz] = offsets[b];
            this.dummy.position.set(cx + ox, oy, cz + oz);
            this.dummy.rotation.set(0, 0, 0);
            this.dummy.scale.set(1, 1, 1);
            this.dummy.updateMatrix();
            this.crateMesh.setMatrixAt(crateCount, this.dummy.matrix);
            this.tmpColor.copy(skuColor);
            if (isHot) {
              this.tmpColor.multiplyScalar(1.1 + 0.18 * pulse);
            }
            this.crateMesh.setColorAt(crateCount, this.tmpColor);
            crateCount++;
          }
        }
      } else if (cell.kind === 'handoff') {
        this.dummy.position.set(cx, 0.11, cz);
        this.dummy.rotation.set(0, 0, 0);
        this.dummy.scale.set(1, 1, 1);
        this.dummy.updateMatrix();
        this.handoffDeckMesh.setMatrixAt(handoffCount, this.dummy.matrix);

        this.dummy.position.set(cx, 0.19, cz);
        this.dummy.updateMatrix();
        this.handoffTrimMesh.setMatrixAt(handoffCount, this.dummy.matrix);
        const isFull = cell.buffer.length >= cell.bufferCapacity;
        if (isFull) {
          this.tmpColor.set('#ff4d4d').multiplyScalar(0.9 + 0.4 * pulse);
        } else {
          this.tmpColor.set('#f59e0b');
        }
        this.handoffTrimMesh.setColorAt(handoffCount, this.tmpColor);
        handoffCount++;

        // Render buffered crates waiting on the Handoff Station (up to 3 slots)
        const slotOffsets = [
          [-0.22, 0.31, -0.18],
          [0.22, 0.31, -0.18],
          [0.0, 0.31, 0.2],
        ];
        for (let b = 0; b < cell.buffer.length && b < 3 && crateCount < MAX_CRATES; b++) {
          const [ox, oy, oz] = slotOffsets[b];
          this.dummy.position.set(cx + ox, oy, cz + oz);
          this.dummy.rotation.set(0, 0, 0);
          this.dummy.scale.set(0.88, 0.88, 0.88);
          this.dummy.updateMatrix();
          this.crateMesh.setMatrixAt(crateCount, this.dummy.matrix);
          this.crateMesh.setColorAt(crateCount, SKU_THREE_COLORS[cell.buffer[b].sku]);
          crateCount++;
        }
      } else if (cell.kind === 'inbound' || cell.kind === 'outbound') {
        this.dummy.position.set(cx, 0.08, cz);
        this.dummy.rotation.set(0, 0, 0);
        this.dummy.scale.set(1, 1, 1);
        this.dummy.updateMatrix();
        this.dockDeckMesh.setMatrixAt(dockCount, this.dummy.matrix);

        this.dummy.position.set(cx, 0.145, cz);
        this.dummy.updateMatrix();
        this.dockStripMesh.setMatrixAt(dockCount, this.dummy.matrix);
        this.tmpColor.set(cell.kind === 'outbound' ? '#22c55e' : '#0ea5e9');
        this.dockStripMesh.setColorAt(dockCount, this.tmpColor);
        dockCount++;
      } else if (cell.kind === 'charger') {
        this.dummy.position.set(cx, 0.075, cz);
        this.dummy.rotation.set(0, 0, 0);
        const s = 0.94 + 0.08 * pulse;
        this.dummy.scale.set(s, 1, s);
        this.dummy.updateMatrix();
        this.chargerRingMesh.setMatrixAt(chargerCount++, this.dummy.matrix);
      }
    }

    // 2. Sync AGVs with smooth fixed-timestep interpolation
    let runnerCount = 0;
    let pickerCount = 0;

    // Slight smoothstep easing for organic acceleration feel
    const easedAlpha = alpha * alpha * (3 - 2 * alpha);

    for (let i = 0; i < sim.agvs.length; i++) {
      const agv = sim.agvs[i];
      const wx = THREE.MathUtils.lerp(agv.prevX, agv.x, easedAlpha);
      const wz = THREE.MathUtils.lerp(agv.prevY, agv.y, easedAlpha);

      // Shortest-angle interpolation for smooth turning
      let dAngle = agv.facing - agv.prevFacing;
      while (dAngle > Math.PI) dAngle -= Math.PI * 2;
      while (dAngle < -Math.PI) dAngle += Math.PI * 2;
      const facing = agv.prevFacing + dAngle * easedAlpha;
      const rotY = -facing; // +X East = 0, +Z South = -PI/2 in Three.js Y-up right-handed coords

      const lift = THREE.MathUtils.lerp(agv.prevLiftHeight, agv.liftHeight, easedAlpha);

      // Status LED color (emissive with bloom!)
      let ledColor: THREE.Color;
      if (agv.waitTicks >= 10) {
        ledColor = LED_JAM;
      } else if (agv.waitTicks >= 4) {
        ledColor = LED_WARN;
      } else if (agv.state === 'charging') {
        ledColor = LED_CHARGE;
      } else if (agv.state === 'idle') {
        this.tmpColor.set('#475569');
        ledColor = this.tmpColor;
      } else if (agv.cargoSku) {
        ledColor = LED_CARRY;
      } else {
        ledColor = agv.type === 'runner' ? LED_RUNNER_IDLE : LED_PICKER_IDLE;
      }

      if (agv.type === 'runner' && runnerCount < MAX_AGVS) {
        // Chassis
        this.dummy.position.set(wx, 0.06, wz);
        this.dummy.rotation.set(0, rotY, 0);
        this.dummy.scale.set(1, 1, 1);
        this.dummy.updateMatrix();
        this.runnerBodyMesh.setMatrixAt(runnerCount, this.dummy.matrix);

        // Lifting scissor deck
        const liftY = 0.29 + lift * 0.14;
        this.dummy.position.set(wx, liftY, wz);
        this.dummy.rotation.set(0, rotY, 0);
        this.dummy.scale.set(1, 1, 1);
        this.dummy.updateMatrix();
        this.runnerLiftMesh.setMatrixAt(runnerCount, this.dummy.matrix);

        // Front status lightbar
        const cos = Math.cos(rotY);
        const sin = Math.sin(rotY);
        this.dummy.position.set(wx + cos * 0.35, 0.22, wz - sin * 0.35);
        this.dummy.rotation.set(0, rotY, 0);
        this.dummy.scale.set(1, 1, 1);
        this.dummy.updateMatrix();
        this.runnerLedMesh.setMatrixAt(runnerCount, this.dummy.matrix);
        this.runnerLedMesh.setColorAt(runnerCount, ledColor);
        runnerCount++;

        // Carried cargo crate
        if (agv.cargoSku && crateCount < MAX_CRATES) {
          this.dummy.position.set(wx, liftY + 0.18, wz);
          this.dummy.rotation.set(0, rotY, 0);
          this.dummy.scale.set(1.15, 1.05, 1.15);
          this.dummy.updateMatrix();
          this.crateMesh.setMatrixAt(crateCount, this.dummy.matrix);
          this.crateMesh.setColorAt(crateCount, SKU_THREE_COLORS[agv.cargoSku]);
          crateCount++;
        }
      } else if (agv.type === 'picker' && pickerCount < MAX_AGVS) {
        // Tall CTU chassis + mast
        this.dummy.position.set(wx, 0.06, wz);
        this.dummy.rotation.set(0, rotY, 0);
        this.dummy.scale.set(1, 1, 1);
        this.dummy.updateMatrix();
        this.pickerBodyMesh.setMatrixAt(pickerCount, this.dummy.matrix);

        // Telescoping fork carriage
        const forkY = 0.32 + lift * 0.56;
        const cos = Math.cos(rotY);
        const sin = Math.sin(rotY);
        this.dummy.position.set(wx + cos * 0.1, forkY, wz - sin * 0.1);
        this.dummy.rotation.set(0, rotY, 0);
        this.dummy.scale.set(1, 1, 1);
        this.dummy.updateMatrix();
        this.pickerForkMesh.setMatrixAt(pickerCount, this.dummy.matrix);

        // Top mast status beacon
        this.dummy.position.set(wx - cos * 0.18, 1.5, wz + sin * 0.18);
        this.dummy.rotation.set(0, rotY, 0);
        this.dummy.scale.set(1, 1, 1);
        this.dummy.updateMatrix();
        this.pickerLedMesh.setMatrixAt(pickerCount, this.dummy.matrix);
        this.pickerLedMesh.setColorAt(pickerCount, ledColor);
        pickerCount++;

        // Carried crate on forks
        if (agv.cargoSku && crateCount < MAX_CRATES) {
          this.dummy.position.set(wx + cos * 0.12, forkY + 0.18, wz - sin * 0.12);
          this.dummy.rotation.set(0, rotY, 0);
          this.dummy.scale.set(1.05, 1.05, 1.05);
          this.dummy.updateMatrix();
          this.crateMesh.setMatrixAt(crateCount, this.dummy.matrix);
          this.crateMesh.setColorAt(crateCount, SKU_THREE_COLORS[agv.cargoSku]);
          crateCount++;
        }
      }
    }

    // Commit counts & dirty flags
    this.commitMesh(this.floorMesh, floorCount, true);
    this.commitMesh(this.wallMesh, wallCount, false);
    this.commitMesh(this.arrowMesh, arrowCount, false);
    this.commitMesh(this.rackFrameMesh, rackCount, false);
    this.commitMesh(this.handoffDeckMesh, handoffCount, false);
    this.commitMesh(this.handoffTrimMesh, handoffCount, true);
    this.commitMesh(this.dockDeckMesh, dockCount, false);
    this.commitMesh(this.dockStripMesh, dockCount, true);
    this.commitMesh(this.chargerRingMesh, chargerCount, false);
    this.commitMesh(this.crateMesh, crateCount, true);

    this.commitMesh(this.runnerBodyMesh, runnerCount, false);
    this.commitMesh(this.runnerLiftMesh, runnerCount, false);
    this.commitMesh(this.runnerLedMesh, runnerCount, true);

    this.commitMesh(this.pickerBodyMesh, pickerCount, false);
    this.commitMesh(this.pickerForkMesh, pickerCount, false);
    this.commitMesh(this.pickerLedMesh, pickerCount, true);
  }

  private commitMesh(mesh: THREE.InstancedMesh, count: number, hasColor: boolean): void {
    mesh.count = count;
    mesh.instanceMatrix.needsUpdate = true;
    if (hasColor && mesh.instanceColor) {
      mesh.instanceColor.needsUpdate = true;
    }
  }
}
