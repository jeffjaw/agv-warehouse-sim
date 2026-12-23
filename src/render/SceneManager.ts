import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';

export class SceneManager {
  readonly scene: THREE.Scene;
  readonly camera: THREE.OrthographicCamera;
  readonly renderer: THREE.WebGLRenderer;
  readonly composer: EffectComposer;
  readonly bloomPass: UnrealBloomPass;

  // Isometric camera orbit / pan state (damped smoothly every frame)
  private target = new THREE.Vector3(8, 0, 6);
  private desiredTarget = new THREE.Vector3(8, 0, 6);
  private yaw = Math.PI / 4; // 45 deg isometric view
  private desiredYaw = Math.PI / 4;
  private zoom = 1.0;
  private desiredZoom = 1.0;
  private frustumSize = 18;
  private readonly elevationAngle = Math.atan(Math.sin(Math.PI / 4)); // true isometric ~35.26°
  private readonly orbitRadius = 42;

  private raycaster = new THREE.Raycaster();
  private groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  private ndc = new THREE.Vector2();
  private intersectOut = new THREE.Vector3();

  private container: HTMLElement;
  private keysDown = new Set<string>();

  constructor(container: HTMLElement) {
    this.container = container;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color('#0c1016');

    const w = Math.max(1, container.clientWidth);
    const h = Math.max(1, container.clientHeight);
    const aspect = w / h;

    this.camera = new THREE.OrthographicCamera(
      (-this.frustumSize * aspect) / 2,
      (this.frustumSize * aspect) / 2,
      this.frustumSize / 2,
      -this.frustumSize / 2,
      0.1,
      200
    );

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
    });
    const isCoarsePointer = window.matchMedia?.('(pointer: coarse)').matches ?? false;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, isCoarsePointer ? 1.5 : 2));
    this.renderer.setSize(w, h);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;
    container.appendChild(this.renderer.domElement);

    // Subtle Bloom postprocessing so emissive status lightbars & road arrows glow crisply
    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloomPass = new UnrealBloomPass(new THREE.Vector2(w, h), 0.38, 0.35, 0.82);
    this.composer.addPass(this.bloomPass);
    this.composer.addPass(new OutputPass());

    this.setupLighting(isCoarsePointer ? 1024 : 2048);
    this.handleResize();
    this.updateCameraTransform(1);

    window.addEventListener('resize', this.handleResize);
    window.addEventListener('keydown', this.handleKeyDown);
    window.addEventListener('keyup', this.handleKeyUp);
  }

  private setupLighting(shadowSize: number): void {
    // Soft ambient architectural hemisphere light
    const hemi = new THREE.HemisphereLight('#c8d8ee', '#161b24', 0.95);
    this.scene.add(hemi);

    // Primary overhead-isometric key light with crisp contact shadows
    const keyLight = new THREE.DirectionalLight('#fff4e6', 1.65);
    keyLight.position.set(18, 32, 16);
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.width = shadowSize;
    keyLight.shadow.mapSize.height = shadowSize;
    keyLight.shadow.camera.near = 4;
    keyLight.shadow.camera.far = 90;
    const d = 24;
    keyLight.shadow.camera.left = -d;
    keyLight.shadow.camera.right = d;
    keyLight.shadow.camera.top = d;
    keyLight.shadow.camera.bottom = -d;
    keyLight.shadow.bias = -0.0006;
    keyLight.shadow.normalBias = 0.025;
    this.scene.add(keyLight);

    // Cool rim fill light to give matte steel racks sculpted edge contrast
    const rimLight = new THREE.DirectionalLight('#60a5fa', 0.45);
    rimLight.position.set(-20, 14, -18);
    this.scene.add(rimLight);
  }

  private lastFocusW = 16;
  private lastFocusH = 12;
  private effectiveFrustumSize = 18;

  focusGrid(width: number, height: number): void {
    this.lastFocusW = width;
    this.lastFocusH = height;
    const cx = (width - 1) / 2;
    const cz = (height - 1) / 2;
    this.desiredTarget.set(cx, 0, cz);
    this.target.set(cx, 0, cz);
    const maxDim = Math.max(width, height * 1.25);
    this.frustumSize = Math.max(13, maxDim * 0.92);
    this.desiredZoom = 1.0;
    this.zoom = 1.0;
    this.handleResize();
    this.updateCameraTransform(1);
  }

  recenter(): void {
    const cx = (this.lastFocusW - 1) / 2;
    const cz = (this.lastFocusH - 1) / 2;
    this.desiredTarget.set(cx, 0, cz);
    this.desiredZoom = 1.0;
  }

  rotate90(direction: 1 | -1): void {
    this.desiredYaw += (Math.PI / 2) * direction;
  }

  zoomBy(deltaFactor: number): void {
    this.desiredZoom = THREE.MathUtils.clamp(this.desiredZoom * deltaFactor, 0.48, 3.2);
  }

  panByScreenDelta(dxPx: number, dyPx: number): void {
    const h = Math.max(1, this.container.clientHeight);
    const worldPerPixel = (this.effectiveFrustumSize / this.zoom) / h;

    // Camera right & forward projected on XZ ground plane
    const right = new THREE.Vector3(Math.cos(this.yaw), 0, -Math.sin(this.yaw));
    const forward = new THREE.Vector3(-Math.sin(this.yaw), 0, -Math.cos(this.yaw));

    // Compensate vertical isometric foreshortening
    const forwardScale = 1 / Math.sin(this.elevationAngle);
    this.desiredTarget.addScaledVector(right, -dxPx * worldPerPixel);
    this.desiredTarget.addScaledVector(forward, dyPx * worldPerPixel * forwardScale * 0.72);
  }

  screenToGrid(clientX: number, clientY: number): { x: number; y: number } | null {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this.ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.ndc, this.camera);
    if (!this.raycaster.ray.intersectPlane(this.groundPlane, this.intersectOut)) {
      return null;
    }
    return {
      x: Math.round(this.intersectOut.x),
      y: Math.round(this.intersectOut.z),
    };
  }

  update(dt: number): void {
    // Keyboard WASD / Arrow panning
    const panSpeed = (14 / this.zoom) * dt;
    const right = new THREE.Vector3(Math.cos(this.yaw), 0, -Math.sin(this.yaw));
    const forward = new THREE.Vector3(-Math.sin(this.yaw), 0, -Math.cos(this.yaw));

    if (this.keysDown.has('KeyW') || this.keysDown.has('ArrowUp')) {
      this.desiredTarget.addScaledVector(forward, panSpeed);
    }
    if (this.keysDown.has('KeyS') || this.keysDown.has('ArrowDown')) {
      this.desiredTarget.addScaledVector(forward, -panSpeed);
    }
    if (this.keysDown.has('KeyD') || this.keysDown.has('ArrowRight')) {
      this.desiredTarget.addScaledVector(right, panSpeed);
    }
    if (this.keysDown.has('KeyA') || this.keysDown.has('ArrowLeft')) {
      this.desiredTarget.addScaledVector(right, -panSpeed);
    }

    const damp = 1 - Math.exp(-12 * dt);
    this.updateCameraTransform(damp);
  }

  private updateCameraTransform(damp: number): void {
    this.target.lerp(this.desiredTarget, damp);
    this.yaw += (this.desiredYaw - this.yaw) * damp;
    this.zoom += (this.desiredZoom - this.zoom) * damp;

    const horizDist = this.orbitRadius * Math.cos(this.elevationAngle);
    const vertDist = this.orbitRadius * Math.sin(this.elevationAngle);

    this.camera.position.set(
      this.target.x + Math.sin(this.yaw) * horizDist,
      this.target.y + vertDist,
      this.target.z + Math.cos(this.yaw) * horizDist
    );
    this.camera.lookAt(this.target);
    this.camera.zoom = this.zoom;
    this.camera.updateProjectionMatrix();
  }

  render(): void {
    this.composer.render();
  }

  private handleResize = (): void => {
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    const aspect = w / h;

    // On portrait phones, widen the orthographic frustum so the full isometric diamond fits with side margins
    this.effectiveFrustumSize =
      aspect < 1 ? (this.frustumSize * 1.24) / Math.max(0.42, aspect) : this.frustumSize;

    this.camera.left = (-this.effectiveFrustumSize * aspect) / 2;
    this.camera.right = (this.effectiveFrustumSize * aspect) / 2;
    this.camera.top = this.effectiveFrustumSize / 2;
    this.camera.bottom = -this.effectiveFrustumSize / 2;
    this.camera.updateProjectionMatrix();

    this.renderer.setSize(w, h);
    this.composer.setSize(w, h);
    this.bloomPass.setSize(w, h);
  };

  private handleKeyDown = (e: KeyboardEvent): void => {
    // Ignore typing in textareas/inputs (e.g. JSON import modal)
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'TEXTAREA' || tag === 'INPUT') return;
    this.keysDown.add(e.code);
  };

  private handleKeyUp = (e: KeyboardEvent): void => {
    this.keysDown.delete(e.code);
  };

  dispose(): void {
    window.removeEventListener('resize', this.handleResize);
    window.removeEventListener('keydown', this.handleKeyDown);
    window.removeEventListener('keyup', this.handleKeyUp);
    this.renderer.dispose();
  }
}
