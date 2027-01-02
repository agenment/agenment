import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import {
  BUILDING_DIMS,
  LIGHTING_PRESETS,
  STATE_VISUALS,
  resolveFloorSpaceRole,
  resolveFloorTheme,
  resolveMeetingFloor,
  type BuildingMeetingScope,
  type CameraProjectionMode,
  type FloorSpaceRole,
  type FloorTheme,
  type LightingMode
} from './constants';
import {
  createCharacterFaceTexture,
  createEmployeeTagTexture,
  createEventCalloutTexture,
  createFloorPlaqueTexture,
  createFloorSurfaceTexture,
  createHoloChartTexture,
  createInteractionTagTexture,
  createMonitorScreenTexture,
  createRooftopSignTexture,
  createSkyDomeTexture,
  createSpeechBubbleTexture,
  createWallBoardTexture
} from './textures';
import {
  computeFloorDeskSlots,
  createBonsaiPlanter,
  createExteriorEnvironment,
  createFloorDecor,
  createPanoramicElevator,
  createWorkstationUnit,
  type DeskVisualHandle
} from './props3d';
import type { BuildingDesk, BuildingSnapshot } from '../Building3DView';

export type DragMode = 'orbit' | 'pan';
export type MeetingScope = BuildingMeetingScope;

export interface ActiveMeetingState {
  meetingId?: string;
  scope: MeetingScope;
  title: string;
  floorNo: number;
  floorName: string;
  attendeeIds: string[];
  attendeeNames: string[];
  currentSpeakerName: string;
  currentLine: string;
}

function shortModelBadge(modelProfile?: string): string {
  if (!modelProfile) return '';
  const map: Record<string, string> = {
    'group/moa': 'MoA',
    'group/subagent': 'SubAgent',
    'group/subfree': 'SubFree',
    'codex/gpt-6.3-astra': 'GPT-6.3',
    'codex/gpt-6.2-sol': 'GPT-6.2',
    'codex/gpt-6.1-terra': 'GPT-6.1',
    'codex/gpt-6-luna': 'GPT-6',
    'zhipu/glm-5.4': 'GLM-5.4',
    'minimax-cn/DeepSeek-Flash': 'DS-Flash',
    'human/director': '总经理'
  };
  return map[modelProfile] || (modelProfile.includes('/') ? modelProfile.split('/').pop() || modelProfile : modelProfile);
}

export interface HoverInfo {
  kind: 'desk' | 'floor';
  desk?: BuildingDesk;
  floorNo?: number;
  floorName?: string;
  screenX: number;
  screenY: number;
}

interface InteractionFlowVisual {
  fromId: string;
  toId: string;
  curve: THREE.QuadraticBezierCurve3;
  packet: THREE.Mesh;
  trail: THREE.Mesh;
  tube: THREE.Mesh;
  labelSprite: THREE.Sprite | null;
  speed: number;
  phase: number;
  color: number;
}

type ActorMotionMode =
  | 'seated'
  | 'walking'
  | 'chatting'
  | 'meeting'
  | 'returning';

interface ActorNavState {
  mode: ActorMotionMode;
  waypoints: THREE.Vector3[];
  waypointIdx: number;
  facingTarget: THREE.Vector3 | null;
  chatPartnerId: string | null;
  chatUntilSec: number;
  speechText: string | null;
  pendingVisitorLine: string | null;
  pendingHostReply: string | null;
  speechAccent: string;
  usingElevator: boolean;
}

interface ScheduledPairChat {
  visitorId: string;
  hostId: string;
  visitorFloorNo: number;
  hostFloorNo: number;
  visitorLine: string;
  hostLine: string;
  accentHex: string;
}

interface MeetingScriptLine {
  speakerId: string;
  speakerName: string;
  text: string;
  accentHex: string;
}

interface Callbacks {
  onSelectDesk: (desk: BuildingDesk) => void;
  onSelectFloor: (floorNo: number) => void;
  onClearSelection: () => void;
  onHover: (info: HoverInfo | null) => void;
  onAutoRotateInterrupted: () => void;
  onMeetingUpdate: (state: ActiveMeetingState | null) => void;
}

export class BuildingSceneController {
  private container: HTMLElement;
  private callbacks: Callbacks;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private renderer: THREE.WebGLRenderer;
  private composer: EffectComposer;
  private bloomPass: UnrealBloomPass;
  private controls: OrbitControls;
  private pmremGenerator: THREE.PMREMGenerator;
  private envRenderTarget: THREE.WebGLRenderTarget;

  private ambientLight: THREE.AmbientLight;
  private hemiLight: THREE.HemisphereLight;
  private sunLight: THREE.DirectionalLight;
  private fillLight: THREE.DirectionalLight;

  private buildingRoot = new THREE.Group();
  private actorsRoot = new THREE.Group();
  private interactionRoot = new THREE.Group();
  private meetingHalo: THREE.Mesh | null = null;
  private elevatorCab: THREE.Group | null = null;
  private elevatorShaftX = 0;
  private elevatorShaftZ = 0;

  private pickables: THREE.Object3D[] = [];
  private deskHandles = new Map<string, DeskVisualHandle>();
  private navStates = new Map<string, ActorNavState>();
  private floorPlaqueMats = new Map<
    number,
    { mat: THREE.MeshBasicMaterial; name: string; accent: string; headcount: number }
  >();
  private floorWallBoardMats = new Map<
    number,
    { mat: THREE.MeshStandardMaterial; theme: FloorTheme; key: string }
  >();
  private holoChartMats: THREE.MeshBasicMaterial[] = [];
  private holoChartKey = '';
  private rooftopSignMat: THREE.MeshStandardMaterial | null = null;
  private floorFasciaMats: Array<{ mat: THREE.MeshStandardMaterial; baseColor: number }> = [];
  private paused = false;
  private pageHidden = typeof document !== 'undefined' ? document.hidden : false;
  private contextLost = false;
  private floorStackIndex = new Map<number, number>();
  private floorMetaByNo = new Map<
    number,
    {
      floorNo: number;
      stackIdx: number;
      departmentCode: string;
      departmentName: string;
      spaceRole: FloorSpaceRole;
      theme: FloorTheme;
    }
  >();
  private floorLights: THREE.PointLight[] = [];
  private interactionFlows: InteractionFlowVisual[] = [];
  private peerLookMap = new Map<string, THREE.Vector3>();
  private chatSchedule: ScheduledPairChat[] = [];
  private lastChatCycleIdx = -1;
  private syncedInteractionIds = new Set<string>();
  private selectedProjectId: string | null = null;

  // Active meeting runtime
  private activeMeeting: {
    meetingId?: string;
    scope: MeetingScope;
    title: string;
    floorNo: number;
    floorName: string;
    attendeeIds: string[];
    attendeeNames: string[];
    centerPos: THREE.Vector3;
    script: MeetingScriptLine[];
    startedAtSec: number;
    lastLineIdx: number;
  } | null = null;

  private skyDomeMat: THREE.MeshBasicMaterial | null = null;
  private moonSprite: THREE.Sprite | null = null;
  private streetLampLights: THREE.PointLight[] = [];
  private streetLampBulbMats: THREE.MeshStandardMaterial[] = [];
  private stars: THREE.Points | null = null;
  private gateTicketMeshes: THREE.Object3D[] = [];
  private holoChartMeshes: THREE.Object3D[] = [];
  private companionRobotGroups: THREE.Object3D[] = [];

  private currentSnapshot: BuildingSnapshot | null = null;
  private currentCompanyId = '';
  private currentStructureKey = '';
  private floorCount = 6;
  private selectedFloor: number | null = null;
  private selectedDeskId: string | null = null;
  private hoveredDeskId: string | null = null;
  private showLabels = true;
  private showInteractions = true;
  private lightingMode: LightingMode = 'night';
  private projectionMode: CameraProjectionMode = 'isometric';
  private dragMode: DragMode = 'orbit';
  private reducedMotion = false;

  private cameraLerp: { pos: THREE.Vector3; look: THREE.Vector3 } | null = null;
  private rafId = 0;
  private startTime = performance.now();
  private lastFrameTime = performance.now();
  private disposed = false;

  private raycaster = new THREE.Raycaster();
  private pointer = new THREE.Vector2();
  private downX = 0;
  private downY = 0;

  constructor(container: HTMLElement, callbacks: Callbacks) {
    this.container = container;
    this.callbacks = callbacks;
    this.reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const w = container.clientWidth || 1200;
    const h = container.clientHeight || 720;

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(26, w / h, 0.2, 360);

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
      alpha: false
    });
    this.renderer.setSize(w, h);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.12;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;

    container.innerHTML = '';
    container.appendChild(this.renderer.domElement);

    // Cinema optical post-processing with half-resolution BloomPass to prevent high-DPR frame spikes
    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloomPass = new UnrealBloomPass(
      new THREE.Vector2(Math.max(1, Math.floor(w * 0.5)), Math.max(1, Math.floor(h * 0.5))),
      0.34,
      0.46,
      1.06
    );
    this.composer.addPass(this.bloomPass);
    this.composer.addPass(new OutputPass());

    this.pmremGenerator = new THREE.PMREMGenerator(this.renderer);
    this.envRenderTarget = this.pmremGenerator.fromScene(new RoomEnvironment(), 0.04);
    this.scene.environment = this.envRenderTarget.texture;
    this.scene.environmentIntensity = 0.42;

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.075;
    this.controls.enablePan = true;
    this.controls.screenSpacePanning = true;
    this.controls.panSpeed = 1.3;
    this.controls.minDistance = 10;
    this.controls.maxDistance = 115;
    this.controls.maxPolarAngle = Math.PI / 2 - 0.02;
    this.controls.minPolarAngle = 0.14;
    this.controls.autoRotate = false;
    this.controls.autoRotateSpeed = 0.6;
    this.applyDragMode('orbit');

    // Lights
    this.ambientLight = new THREE.AmbientLight(0xffffff, 0.5);
    this.scene.add(this.ambientLight);

    this.hemiLight = new THREE.HemisphereLight(0x3b4d78, 0x111521, 0.55);
    this.scene.add(this.hemiLight);

    this.sunLight = new THREE.DirectionalLight(0xbfd6ff, 0.9);
    this.sunLight.position.set(20, 40, 26);
    this.sunLight.castShadow = true;
    this.sunLight.shadow.mapSize.set(2048, 2048);
    this.sunLight.shadow.camera.near = 2;
    this.sunLight.shadow.camera.far = 110;
    this.sunLight.shadow.camera.left = -24;
    this.sunLight.shadow.camera.right = 24;
    this.sunLight.shadow.camera.top = 34;
    this.sunLight.shadow.camera.bottom = -16;
    this.sunLight.shadow.bias = -0.0005;
    this.scene.add(this.sunLight);

    this.fillLight = new THREE.DirectionalLight(0xffc68a, 0.35);
    this.fillLight.position.set(-22, 16, -20);
    this.scene.add(this.fillLight);

    const env = createExteriorEnvironment();
    this.scene.add(env.group);
    this.skyDomeMat = env.skyDomeMat;
    this.moonSprite = env.moonSprite;
    this.streetLampLights = env.streetLampLights;
    this.streetLampBulbMats = env.streetLampBulbMats;
    this.stars = env.stars;

    this.scene.add(this.buildingRoot);
    this.scene.add(this.actorsRoot);
    this.scene.add(this.interactionRoot);
    this.applyLightingMode(this.lightingMode);
    this.focusOverview(true);

    this.renderer.domElement.addEventListener('pointerdown', this.onPointerDown);
    this.renderer.domElement.addEventListener('pointerup', this.onPointerUp);
    this.renderer.domElement.addEventListener('pointermove', this.onPointerMove);
    this.renderer.domElement.addEventListener('pointerleave', this.onPointerLeave);
    this.renderer.domElement.addEventListener('webglcontextlost', this.onContextLost);
    this.renderer.domElement.addEventListener('webglcontextrestored', this.onContextRestored);
    this.controls.addEventListener('start', this.onUserOrbitStart);
    window.addEventListener('resize', this.onResize);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }

    this.animate();
  }

  private getBuildingMetrics() {
    const { slabW, slabD, floorH, baseY } = BUILDING_DIMS;
    const roofY = baseY + this.floorCount * floorH;
    const topWithSignY = roofY + 2.65;
    const totalHeight = topWithSignY + 0.7;
    const centerY = topWithSignY * 0.5;
    return { slabW, slabD, floorH, baseY, roofY, topWithSignY, totalHeight, centerY };
  }

  private getFloorStackIdx(floorNo: number): number {
    const mapped = this.floorStackIndex.get(floorNo);
    if (mapped !== undefined) return mapped;
    return Math.max(0, Math.min(this.floorCount - 1, floorNo - 1));
  }

  private getFloorSurfaceY(floorNo: number): number {
    return (
      BUILDING_DIMS.baseY +
      this.getFloorStackIdx(floorNo) * BUILDING_DIMS.floorH +
      BUILDING_DIMS.slabThickness
    );
  }

  private getFloorNoFromWorldY(worldY: number): number {
    const approxStackIdx = Math.max(
      0,
      Math.min(
        this.floorCount - 1,
        Math.round((worldY - BUILDING_DIMS.baseY) / BUILDING_DIMS.floorH)
      )
    );
    for (const [fNo, sIdx] of this.floorStackIndex.entries()) {
      if (sIdx === approxStackIdx) return fNo;
    }
    return approxStackIdx + 1;
  }

  private getFloorSpaceRole(floorNo: number): FloorSpaceRole {
    return this.floorMetaByNo.get(floorNo)?.spaceRole ?? 'general';
  }

  private getFloorAisleZ(floorNo: number): number {
    const role = this.getFloorSpaceRole(floorNo);
    if (role === 'tech' || role === 'ops') return -0.25; // open center corridor between back & front rows
    if (role === 'executive') return 0.55; // aisle between rear executive desks & front conference table
    if (role === 'qa') return 1.85; // open front aisle clear of left desks & right pipeline
    if (role === 'lobby') return 2.25; // front lobby hall
    return 1.55; // generous open front walkway on product / operations / admin / general floors
  }

  private getMeetingZone(floorNo: number): {
    centerX: number;
    centerZ: number;
    radiusX: number;
    radiusZ: number;
  } {
    const role = this.getFloorSpaceRole(floorNo);
    if (role === 'executive') {
      return { centerX: 0, centerZ: 2.15, radiusX: 2.55, radiusZ: 1.45 };
    }
    if (role === 'qa') {
      return { centerX: -1.4, centerZ: 1.85, radiusX: 2.1, radiusZ: 1.3 };
    }
    if (role === 'tech' || role === 'ops') {
      return { centerX: 0, centerZ: -0.25, radiusX: 2.1, radiusZ: 1.3 };
    }
    return { centerX: 0, centerZ: 1.65, radiusX: 2.1, radiusZ: 1.3 };
  }

  private computeFittedDistance(marginFactor = 1.15, azimuthRad = 0.26): number {
    const { totalHeight, slabW, slabD } = this.getBuildingMetrics();
    const vFov = THREE.MathUtils.degToRad(this.camera.fov);
    const aspect = Math.max(0.6, this.camera.aspect || 1.5);
    const hFov = 2 * Math.atan(Math.tan(vFov / 2) * aspect);

    const projectedWidth =
      (slabW + 1.8) * Math.abs(Math.cos(azimuthRad)) + slabD * Math.abs(Math.sin(azimuthRad)) + 4.8;

    const distH = ((totalHeight / 2) / Math.tan(vFov / 2)) * marginFactor;
    const distW = ((projectedWidth / 2) / Math.tan(hFov / 2)) * 1.1;
    return Math.max(distH, distW);
  }

  public applyDragMode(mode: DragMode) {
    this.dragMode = mode;
    if (mode === 'pan') {
      this.controls.mouseButtons = {
        LEFT: THREE.MOUSE.PAN,
        MIDDLE: THREE.MOUSE.DOLLY,
        RIGHT: THREE.MOUSE.ROTATE
      };
      this.controls.touches = {
        ONE: THREE.TOUCH.PAN,
        TWO: THREE.TOUCH.DOLLY_ROTATE
      };
      this.renderer.domElement.style.cursor = 'move';
    } else {
      this.controls.mouseButtons = {
        LEFT: THREE.MOUSE.ROTATE,
        MIDDLE: THREE.MOUSE.DOLLY,
        RIGHT: THREE.MOUSE.PAN
      };
      this.controls.touches = {
        ONE: THREE.TOUCH.ROTATE,
        TWO: THREE.TOUCH.DOLLY_PAN
      };
      this.renderer.domElement.style.cursor = 'grab';
    }
  }

  /** Smoothly slides the building camera target vertically (e.g. +1 floor up / -1 floor down) */
  public panVertical(deltaFloors: number) {
    const { topWithSignY } = this.getBuildingMetrics();
    const dy = deltaFloors * BUILDING_DIMS.floorH;
    const nextTargetY = THREE.MathUtils.clamp(
      this.controls.target.y + dy,
      1.8,
      topWithSignY - 1.2
    );
    const actualDy = nextTargetY - this.controls.target.y;
    this.cameraLerp = {
      pos: this.camera.position.clone().add(new THREE.Vector3(0, actualDy, 0)),
      look: this.controls.target.clone().add(new THREE.Vector3(0, actualDy, 0))
    };
  }

  private onUserOrbitStart = () => {
    this.cameraLerp = null;
    if (this.controls.autoRotate) {
      this.controls.autoRotate = false;
      this.callbacks.onAutoRotateInterrupted();
    }
  };

  private onResize = () => {
    if (this.disposed || this.paused) return;
    const w = this.container.clientWidth || 1200;
    const h = this.container.clientHeight || 720;
    if (w < 10 || h < 10) return;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    this.composer.setSize(w, h);
    this.bloomPass.setSize(Math.max(1, Math.floor(w * 0.5)), Math.max(1, Math.floor(h * 0.5)));
    if (this.selectedFloor === null && this.selectedDeskId === null && !this.activeMeeting) {
      this.focusOverview(true);
    }
  };

  public setPaused(paused: boolean) {
    if (this.paused === paused || this.disposed) return;
    this.paused = paused;
    if (paused) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    } else {
      this.lastFrameTime = performance.now();
      this.onResize();
      this.animate();
    }
  }

  private getRaycastHit(clientX: number, clientY: number): THREE.Intersection | null {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hits = this.raycaster.intersectObjects(this.pickables, false);
    if (hits.length === 0) return null;
    const deskHit = hits.find((h) => h.object.userData?.kind === 'desk');
    return deskHit || hits[0];
  }

  private onPointerDown = (e: PointerEvent) => {
    this.downX = e.clientX;
    this.downY = e.clientY;
  };

  private onPointerMove = (e: PointerEvent) => {
    const hit = this.getRaycastHit(e.clientX, e.clientY);
    if (!hit) {
      this.setHoveredDesk(null);
      this.renderer.domElement.style.cursor = this.dragMode === 'pan' ? 'move' : 'grab';
      this.callbacks.onHover(null);
      return;
    }

    const data = hit.object.userData;
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (data.kind === 'desk' && data.desk) {
      const desk = data.desk as BuildingDesk;
      this.setHoveredDesk(desk.employeeId);
      this.renderer.domElement.style.cursor = 'pointer';
      this.callbacks.onHover({
        kind: 'desk',
        desk,
        screenX: e.clientX - rect.left,
        screenY: e.clientY - rect.top
      });
    } else if (data.kind === 'floor') {
      this.setHoveredDesk(null);
      this.renderer.domElement.style.cursor = 'pointer';
      this.callbacks.onHover({
        kind: 'floor',
        floorNo: data.floorNo as number,
        floorName: data.floorName as string,
        screenX: e.clientX - rect.left,
        screenY: e.clientY - rect.top
      });
    }
  };

  private onPointerLeave = () => {
    this.setHoveredDesk(null);
    this.callbacks.onHover(null);
  };

  private onPointerUp = (e: PointerEvent) => {
    if (Math.hypot(e.clientX - this.downX, e.clientY - this.downY) > 6) return;
    if (e.button !== 0) return;
    const hit = this.getRaycastHit(e.clientX, e.clientY);
    if (!hit) {
      this.callbacks.onClearSelection();
      return;
    }
    const data = hit.object.userData;
    if (data.kind === 'desk' && data.desk) {
      this.callbacks.onSelectDesk(data.desk as BuildingDesk);
    } else if (data.kind === 'floor') {
      this.callbacks.onSelectFloor(data.floorNo as number);
    }
  };

  private setHoveredDesk(employeeId: string | null) {
    if (this.hoveredDeskId === employeeId) return;
    if (this.hoveredDeskId) {
      const prev = this.deskHandles.get(this.hoveredDeskId);
      if (prev) prev.hoverRing.visible = false;
    }
    this.hoveredDeskId = employeeId;
    if (employeeId) {
      const next = this.deskHandles.get(employeeId);
      if (next && employeeId !== this.selectedDeskId) {
        next.hoverRing.visible = true;
      }
    }
  }

  /** Sets or clears a live dialogue/meeting speech balloon above an employee with smart horizontal offset */
  private setActorSpeech(
    employeeId: string,
    text: string | null,
    accentHex = '#38bdf8',
    offsetX = 0
  ) {
    const h = this.deskHandles.get(employeeId);
    if (!h) return;
    const nav = this.navStates.get(employeeId);
    if (nav && nav.speechText === text) return;
    if (nav) {
      nav.speechText = text;
      nav.speechAccent = accentHex;
    }

    if (!text) {
      if (h.speechSprite) h.speechSprite.visible = false;
      return;
    }

    const tex = createSpeechBubbleTexture(h.name, text, accentHex);
    if (h.speechSprite) {
      h.speechSprite.material.map?.dispose();
      h.speechSprite.material.map = tex;
      h.speechSprite.material.needsUpdate = true;
      h.speechSprite.position.set(offsetX, 2.74, 0);
      h.speechSprite.visible = this.showLabels;
    } else {
      const sp = new THREE.Sprite(
        new THREE.SpriteMaterial({
          map: tex,
          color: 0xe8edf5,
          transparent: true,
          depthTest: false,
          depthWrite: false
        })
      );
      sp.scale.set(2.55, 0.58, 1);
      sp.position.set(offsetX, 2.74, 0);
      sp.renderOrder = 25;
      sp.visible = this.showLabels;
      h.actorRoot.add(sp);
      h.speechSprite = sp;
    }
  }

  /** Builds a collision-free waypoint path between any two spots (same-floor aisle OR via glass elevator!) */
  private buildWalkPath(
    fromPos: THREE.Vector3,
    fromFloor: number,
    toPos: THREE.Vector3,
    toFloor: number
  ): { waypoints: THREE.Vector3[]; usesElevator: boolean } {
    const fromY = this.getFloorSurfaceY(fromFloor);
    const toY = this.getFloorSurfaceY(toFloor);
    const aisleFromZ = this.getFloorAisleZ(fromFloor);
    const aisleToZ = this.getFloorAisleZ(toFloor);

    if (fromFloor === toFloor) {
      return {
        usesElevator: false,
        waypoints: [
          new THREE.Vector3(fromPos.x, fromY, aisleFromZ),
          new THREE.Vector3(toPos.x, toY, aisleFromZ),
          new THREE.Vector3(toPos.x, toY, toPos.z)
        ]
      };
    }

    // Cross-floor travel via right-side panoramic glass elevator!
    const doorX = BUILDING_DIMS.slabW / 2 - 0.55;
    const shaftX = this.elevatorShaftX;
    const shaftZ = this.elevatorShaftZ;
    return {
      usesElevator: true,
      waypoints: [
        new THREE.Vector3(fromPos.x, fromY, aisleFromZ),
        new THREE.Vector3(doorX, fromY, aisleFromZ),
        new THREE.Vector3(shaftX, fromY, shaftZ),
        new THREE.Vector3(shaftX, toY, shaftZ),
        new THREE.Vector3(doorX, toY, aisleToZ),
        new THREE.Vector3(toPos.x, toY, aisleToZ),
        new THREE.Vector3(toPos.x, toY, toPos.z)
      ]
    };
  }

  /** Launches a live 3D meeting inside the building with real staff walking / riding elevator & taking turns speaking! */
  public startMeeting(scope: MeetingScope, customTopic?: string, currentFloorNo?: number | null) {
    if (!this.currentSnapshot) return;
    // Clear any previous walk-over chats
    this.navStates.forEach((_, id) => this.setActorSpeech(id, null));

    const allDesks = this.currentSnapshot.floors.flatMap((f) => f.desks);
    const activeDesks = allDesks.filter((d) => !d.isStale);

    const targetFloorObj = resolveMeetingFloor(this.currentSnapshot.floors, scope, currentFloorNo);
    if (!targetFloorObj) return;
    const targetFloorNo = targetFloorObj.floorNo;

    let attendees: BuildingDesk[] = [];
    let defaultTopic = `${targetFloorNo}F ${targetFloorObj.departmentName} 协调会`;

    if (scope === 'executive') {
      defaultTopic = '全公司高管调度与卡点拍板会';
      const executives = activeDesks.filter(
        (d) => d.floorNo === targetFloorNo || d.roleType === 'manager' || d.roleType === 'boss'
      );
      attendees = executives.slice(0, 7);
    } else if (scope === 'workorder') {
      defaultTopic = '在办工单异岗检查联合评审会';
      const ids = new Set<string>();
      for (const d of activeDesks) {
        if (d.floorNo === targetFloorNo) ids.add(d.employeeId);
        if (d.activeWorkOrder?.assignee_id) ids.add(d.activeWorkOrder.assignee_id);
        if (d.activeWorkOrder?.reviewer_id) ids.add(d.activeWorkOrder.reviewer_id);
        if (d.visualState === 'stuck_escalated') ids.add(d.employeeId);
      }
      attendees = activeDesks.filter((d) => ids.has(d.employeeId)).slice(0, 6);
    } else {
      defaultTopic = `${targetFloorObj.floorNo}F ${targetFloorObj.departmentName} 站立碰头会`;
      attendees = activeDesks.filter((d) => d.floorNo === targetFloorNo);
    }

    if (attendees.length < 2) {
      attendees = activeDesks.slice(0, Math.min(5, activeDesks.length));
    }

    const floorName = targetFloorObj.departmentName || `${targetFloorNo}F`;
    const title = customTopic?.trim() || defaultTopic;
    const floorY = this.getFloorSurfaceY(targetFloorNo);

    const { centerX, centerZ, radiusX, radiusZ } = this.getMeetingZone(targetFloorNo);
    const centerPos = new THREE.Vector3(centerX, floorY, centerZ);

    // Show luminous meeting circle on the floor
    if (this.meetingHalo) {
      this.buildingRoot.remove(this.meetingHalo);
      this.meetingHalo.geometry.dispose();
      (this.meetingHalo.material as THREE.Material).dispose();
    }
    this.meetingHalo = new THREE.Mesh(
      new THREE.RingGeometry(Math.max(radiusX, radiusZ) - 0.15, Math.max(radiusX, radiusZ) + 0.08, 48),
      new THREE.MeshBasicMaterial({
        color: 0xfbbf24,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.45
      })
    );
    this.meetingHalo.rotation.x = -Math.PI / 2;
    this.meetingHalo.position.set(centerX, floorY + 0.03, centerZ);
    this.buildingRoot.add(this.meetingHalo);

    // Send non-attendees back to desk; dispatch attendees to circle around meeting center
    const attendeeSet = new Set(attendees.map((a) => a.employeeId));
    this.deskHandles.forEach((h, id) => {
      if (!attendeeSet.has(id)) {
        const nav = this.navStates.get(id);
        if (nav && nav.mode !== 'seated') {
          this.sendActorHome(id);
        }
      }
    });

    attendees.forEach((desk, idx) => {
      const h = this.deskHandles.get(desk.employeeId);
      const nav = this.navStates.get(desk.employeeId);
      if (!h || !nav) return;

      const angle = (idx / attendees.length) * Math.PI * 2 - Math.PI / 2;
      const dest = new THREE.Vector3(
        centerX + Math.cos(angle) * radiusX,
        floorY,
        centerZ + Math.sin(angle) * radiusZ
      );
      const currentFloor = this.getFloorNoFromWorldY(h.actorRoot.position.y);
      const { waypoints, usesElevator } = this.buildWalkPath(
        h.actorRoot.position,
        currentFloor,
        dest,
        targetFloorNo
      );
      nav.mode = 'walking';
      nav.waypoints = waypoints;
      nav.waypointIdx = 0;
      nav.facingTarget = centerPos.clone();
      nav.chatPartnerId = null;
      nav.usingElevator = usesElevator;
    });

    // Generate contextual real-data speaking lines from live company snapshot
    const themeHex = this.floorMetaByNo.get(targetFloorNo)?.theme.fasciaHex || '#f59e0b';
    const script: MeetingScriptLine[] = attendees.map((d) => {
      let text = `${d.departmentName}工位运转正常，待命接活`;
      if (d.roleType === 'boss') {
        text = `开会对齐「${title.slice(0, 8)}」，卡点优先拍板`;
      } else if (d.visualState === 'working' && d.activeWorkOrder) {
        text = `正在施工 ${d.activeWorkOrder.code}，按验收标准推进`;
      } else if (d.visualState === 'in_review' && d.activeWorkOrder) {
        text = `正在核验 ${d.activeWorkOrder.code} 交付证据`;
      } else if (d.visualState === 'stuck_escalated') {
        text = d.statusLabel.includes('permission')
          ? '资源权限已提请总监批准，盼放行'
          : '模型报错已触发回退，需主管协助确认';
      } else if (d.visualState === 'waiting_approval') {
        text = '飞书对外发信已挂批准线，请总监拍板';
      } else if (d.roleType === 'manager') {
        text = `${d.departmentName}排班无冲突，跟进交付节点`;
      } else if (d.roleType === 'reviewer') {
        text = '严格执行异岗检查，无证据绝不放行';
      }
      return {
        speakerId: d.employeeId,
        speakerName: d.name,
        text,
        accentHex: themeHex
      };
    });

    const nowSec = (performance.now() - this.startTime) / 1000;
    this.activeMeeting = {
      scope,
      title,
      floorNo: targetFloorNo,
      floorName,
      attendeeIds: attendees.map((a) => a.employeeId),
      attendeeNames: attendees.map((a) => a.name),
      centerPos,
      script,
      startedAtSec: nowSec,
      lastLineIdx: -1
    };

    // Smoothly frame the meeting floor so the user watches everyone walk in & meet!
    this.focusFloor(targetFloorNo);
    this.callbacks.onMeetingUpdate({
      scope,
      title,
      floorNo: targetFloorNo,
      floorName,
      attendeeIds: this.activeMeeting.attendeeIds,
      attendeeNames: this.activeMeeting.attendeeNames,
      currentSpeakerName: script[0]?.speakerName || '',
      currentLine: '参会同事正在前往会议区…'
    });
  }

  /** Adjourns the active meeting and walks every attendee smoothly back to their desk */
  public endMeeting() {
    if (!this.activeMeeting) return;
    const attendees = [...this.activeMeeting.attendeeIds];
    this.activeMeeting = null;

    if (this.meetingHalo) {
      this.buildingRoot.remove(this.meetingHalo);
      this.meetingHalo.geometry.dispose();
      (this.meetingHalo.material as THREE.Material).dispose();
      this.meetingHalo = null;
    }

    for (const id of attendees) {
      this.setActorSpeech(id, null);
      this.sendActorHome(id);
    }
    this.callbacks.onMeetingUpdate(null);
  }

  private sendActorHome(employeeId: string) {
    const h = this.deskHandles.get(employeeId);
    const nav = this.navStates.get(employeeId);
    if (!h || !nav) return;

    const currentFloor = this.getFloorNoFromWorldY(h.actorRoot.position.y);
    const { waypoints, usesElevator } = this.buildWalkPath(
      h.actorRoot.position,
      currentFloor,
      h.rig.baseSeatPos,
      h.floorNo
    );
    nav.mode = 'returning';
    nav.waypoints = waypoints;
    nav.waypointIdx = 0;
    nav.facingTarget = null;
    nav.chatPartnerId = null;
    nav.pendingVisitorLine = null;
    nav.pendingHostReply = null;
    nav.usingElevator = usesElevator;
  }

  /** Builds autonomous walk-over chat pairs from real projects, work orders & department reporting lines */
  private rebuildChatSchedule(snapshot: BuildingSnapshot) {
    this.chatSchedule = [];
    const allDesks = snapshot.floors.flatMap((f) => f.desks);
    const byId = new Map(allDesks.map((d) => [d.employeeId, d]));
    const projectsById = new Map((snapshot.projects || []).map((p) => [p.id, p]));

    // 1. Real work-order assignee <-> reviewer pairs (same-floor OR cross-floor via glass elevator!)
    for (const d of allDesks) {
      if (d.isStale) continue;
      if (d.activeWorkOrder?.assignee_id && d.activeWorkOrder?.reviewer_id) {
        const a = byId.get(d.activeWorkOrder.assignee_id);
        const r = byId.get(d.activeWorkOrder.reviewer_id);
        if (a && r && !a.isStale && !r.isStale) {
          const prjTag = d.activeWorkOrder.project_code ? `${d.activeWorkOrder.project_code} ` : '';
          this.chatSchedule.push({
            visitorId: a.employeeId,
            hostId: r.employeeId,
            visitorFloorNo: a.floorNo,
            hostFloorNo: r.floorNo,
            visitorLine: `来对接 ${prjTag}${d.activeWorkOrder.code} 实测证据`,
            hostLine: '收到，我按锁定标准逐项核验',
            accentHex:
              d.activeWorkOrder.project_color ||
              (d.activeWorkOrder.status === 'in_review' ? '#8b5cf6' : '#10b981')
          });
        }
      }
    }

    // 2. Real stuck escalation walk-over chat on same floor
    for (const d of allDesks) {
      if (d.isStale || d.visualState !== 'stuck_escalated') continue;
      const mgr = allDesks.find(
        (m) =>
          m.floorNo === d.floorNo &&
          m.employeeId !== d.employeeId &&
          !m.isStale &&
          (m.roleType === 'manager' || m.roleType === 'boss')
      );
      if (mgr) {
        this.chatSchedule.push({
          visitorId: d.employeeId,
          hostId: mgr.employeeId,
          visitorFloorNo: d.floorNo,
          hostFloorNo: mgr.floorNo,
          visitorLine: '工位权限与节点报错卡住了，请看下',
          hostLine: '已收到，马上提请总监批并切备用档',
          accentHex: '#f43f5e'
        });
      }
    }

    // 3. Project team syncs & natural same-floor collaboration keyed by functional spaceRole (never hardcoded floorNo!)
    for (const floor of snapshot.floors) {
      const active = floor.desks.filter((d) => !d.isStale);
      if (active.length < 2) continue;
      const spaceRole =
        floor.spaceRole ?? resolveFloorSpaceRole(floor.departmentCode, floor.departmentName);
      const floorPrj = (floor.projects || [])[0];
      const prjName = floorPrj ? floorPrj.name.slice(0, 7) : '在办项目';
      const prjHex =
        floorPrj?.color || this.floorMetaByNo.get(floor.floorNo)?.theme.fasciaHex || '#38bdf8';

      if (spaceRole === 'executive') {
        this.chatSchedule.push({
          visitorId: active[1].employeeId,
          hostId: active[0].employeeId,
          visitorFloorNo: floor.floorNo,
          hostFloorNo: floor.floorNo,
          visitorLine: `汇报「${prjName}」进度与预算占用`,
          hostLine: '盯紧四道闸门，对外动作走批准线',
          accentHex: '#f59e0b'
        });
        if (active[2]) {
          this.chatSchedule.push({
            visitorId: active[2].employeeId,
            hostId: active[0].employeeId,
            visitorFloorNo: floor.floorNo,
            hostFloorNo: floor.floorNo,
            visitorLine: '复核对外方案文档合规与审批风险',
            hostLine: '已确认风险可控，按批准线推进',
            accentHex: '#fbbf24'
          });
        }
      } else if (spaceRole === 'qa') {
        this.chatSchedule.push({
          visitorId: active[0].employeeId,
          hostId: active[1].employeeId,
          visitorFloorNo: floor.floorNo,
          hostFloorNo: floor.floorNo,
          visitorLine: `对齐「${prjName}」四道质量闸门排期`,
          hostLine: '单元测试与 Diff 复核队列已排满',
          accentHex: '#a855f7'
        });
      } else if (spaceRole === 'product' && active.length >= 2) {
        this.chatSchedule.push({
          visitorId: active[1].employeeId,
          hostId: active[0].employeeId,
          visitorFloorNo: floor.floorNo,
          hostFloorNo: floor.floorNo,
          visitorLine: '刚更新完新版交互原型与核心指标漏斗',
          hostLine: '好，锁定验收标准后同步给研发排期',
          accentHex: '#10e898'
        });
      } else if ((spaceRole === 'tech' || spaceRole === 'ops') && active.length >= 2) {
        const prj2 = projectsById.get(active[1].projects?.[0]?.id || '');
        this.chatSchedule.push({
          visitorId: active[1].employeeId,
          hostId: active[0].employeeId,
          visitorFloorNo: floor.floorNo,
          hostFloorNo: floor.floorNo,
          visitorLine:
            spaceRole === 'ops'
              ? `同步「${prj2?.name.slice(0, 7) || prjName}」算力节点巡检进展`
              : `同步「${prj2?.name.slice(0, 7) || prjName}」架构联调进展`,
          hostLine: '继续推进，提审前跑通四道质量闸门',
          accentHex: prjHex
        });
      } else if (spaceRole === 'operations' || spaceRole === 'admin') {
        this.chatSchedule.push({
          visitorId: active[1].employeeId,
          hostId: active[0].employeeId,
          visitorFloorNo: floor.floorNo,
          hostFloorNo: floor.floorNo,
          visitorLine: '核对各项目本月实采 Token 成本账',
          hostLine: '预算均在红线内，周报按项目分节',
          accentHex: '#38bdf8'
        });
      }
    }
  }

  /** Drives autonomous walk-over chats, meeting locomotion, elevator cab & anatomical character animation */
  private updateLiveSimulation(elapsedSec: number, dtSec: number) {
    if (this.reducedMotion) return;

    // 1. Trigger lively multi-floor autonomous walk-over chats (starts immediately at t>=1s so building is ALWAYS alive!)
    if (!this.activeMeeting && this.chatSchedule.length > 0 && elapsedSec >= 0.8) {
      const cycleIdx = Math.floor((elapsedSec - 0.8) / 9.5);
      if (cycleIdx !== this.lastChatCycleIdx) {
        this.lastChatCycleIdx = cycleIdx;
        const usedFloors = new Set<number>();
        let started = 0;
        for (let offset = 0; offset < this.chatSchedule.length && started < 3; offset++) {
          const pair = this.chatSchedule[(cycleIdx * 2 + offset) % this.chatSchedule.length];
          if (usedFloors.has(pair.hostFloorNo)) continue;
          const vH = this.deskHandles.get(pair.visitorId);
          const hH = this.deskHandles.get(pair.hostId);
          const vNav = this.navStates.get(pair.visitorId);
          const hNav = this.navStates.get(pair.hostId);
          if (
            vH &&
            hH &&
            vNav &&
            hNav &&
            !vH.isStale &&
            !hH.isStale &&
            !vH.rig.standingDefault &&
            vNav.mode === 'seated' &&
            hNav.mode === 'seated' &&
            this.selectedDeskId !== pair.visitorId
          ) {
            const standOffsetX = vH.homeWorldPos.x < hH.homeWorldPos.x ? -1.28 : 1.28;
            const dest = new THREE.Vector3(
              THREE.MathUtils.clamp(
                hH.homeWorldPos.x + standOffsetX,
                -BUILDING_DIMS.slabW / 2 + 1.2,
                BUILDING_DIMS.slabW / 2 - 1.2
              ),
              this.getFloorSurfaceY(pair.hostFloorNo),
              this.getFloorAisleZ(pair.hostFloorNo)
            );
            const { waypoints, usesElevator } = this.buildWalkPath(
              vH.actorRoot.position,
              pair.visitorFloorNo,
              dest,
              pair.hostFloorNo
            );
            vNav.mode = 'walking';
            vNav.waypoints = waypoints;
            vNav.waypointIdx = 0;
            vNav.facingTarget = hH.actorRoot.position.clone();
            vNav.chatPartnerId = pair.hostId;
            vNav.chatUntilSec = elapsedSec + (usesElevator ? 14 : 9.2);
            vNav.speechText = null;
            vNav.pendingVisitorLine = pair.visitorLine;
            vNav.pendingHostReply = pair.hostLine;
            vNav.speechAccent = pair.accentHex;
            vNav.usingElevator = usesElevator;
            hNav.chatPartnerId = pair.visitorId;
            usedFloors.add(pair.hostFloorNo);
            started += 1;
          }
        }
      }
    }

    // 2. Advance active meeting speaking turn & speech bubbles
    let activeMeetingSpeakerId: string | null = null;
    if (this.activeMeeting && this.activeMeeting.script.length > 0) {
      const arrivedCount = this.activeMeeting.attendeeIds.filter(
        (id) => this.navStates.get(id)?.mode === 'meeting'
      ).length;

      if (arrivedCount >= Math.min(2, this.activeMeeting.attendeeIds.length)) {
        const lineIdx =
          Math.floor((elapsedSec - this.activeMeeting.startedAtSec) / 3.8) %
          this.activeMeeting.script.length;
        const line = this.activeMeeting.script[lineIdx];
        activeMeetingSpeakerId = line.speakerId;

        if (lineIdx !== this.activeMeeting.lastLineIdx) {
          this.activeMeeting.lastLineIdx = lineIdx;
          this.activeMeeting.attendeeIds.forEach((id) => {
            if (id === line.speakerId) {
              this.setActorSpeech(id, line.text, line.accentHex, 0);
            } else {
              this.setActorSpeech(id, null);
            }
          });
          this.callbacks.onMeetingUpdate({
            meetingId: this.activeMeeting.meetingId,
            scope: this.activeMeeting.scope,
            title: this.activeMeeting.title,
            floorNo: this.activeMeeting.floorNo,
            floorName: this.activeMeeting.floorName,
            attendeeIds: this.activeMeeting.attendeeIds,
            attendeeNames: this.activeMeeting.attendeeNames,
            currentSpeakerName: line.speakerName,
            currentLine: line.text
          });
        }
      }
    }

    // 3. Move actors along waypoints & animate realistic anatomical joints
    let elevatorDesiredY: number | null = null;
    const walkSpeed = 3.1;

    this.deskHandles.forEach((h, id) => {
      const nav = this.navStates.get(id);
      if (!nav) return;
      const { rig, visualState, isStale, lampBulbMat, calloutSprite } = h;
      const t = elapsedSec + rig.phaseOffset;

      // Project spotlight ring gentle pulse when active
      if (rig.projectRing.visible) {
        const ps = 1 + Math.sin(elapsedSec * 3.4 + rig.phaseOffset) * 0.08;
        rig.projectRing.scale.set(ps, ps, 1);
      }

      // Offline / stale employee stays strictly motionless & slumped at desk
      if (isStale || visualState === 'unknown_stale') {
        rig.upperBody.position.y = (rig.standingDefault ? rig.baseUpperStandingY : rig.baseUpperSeatedY) - 0.04;
        rig.upperBody.rotation.set(0.15, 0, 0);
        rig.headGroup.rotation.set(0.24, 0, 0);
        rig.leftArmPivot.rotation.set(-0.35, 0, 0);
        rig.rightArmPivot.rotation.set(-0.35, 0, 0);
        rig.leftForearmPivot.rotation.set(-0.4, 0, 0);
        rig.rightForearmPivot.rotation.set(-0.4, 0, 0);
        rig.leftLegPivot.rotation.x = rig.standingDefault ? 0 : -1.42;
        rig.rightLegPivot.rotation.x = rig.standingDefault ? 0 : -1.42;
        rig.leftKneePivot.rotation.x = rig.standingDefault ? 0 : 1.42;
        rig.rightKneePivot.rotation.x = rig.standingDefault ? 0 : 1.42;
        rig.handTablet.visible = false;
        rig.pulseRing.visible = false;
        return;
      }

      // Locomotion step
      let isMoving = false;
      let isRidingElevator = false;
      if ((nav.mode === 'walking' || nav.mode === 'returning') && nav.waypointIdx < nav.waypoints.length) {
        const target = nav.waypoints[nav.waypointIdx];
        const pos = h.actorRoot.position;
        const delta = target.clone().sub(pos);
        const dist = delta.length();
        const isVerticalRide = Math.abs(delta.y) > 0.4 && Math.hypot(delta.x, delta.z) < 0.25;
        const speed = isVerticalRide ? 5.2 : walkSpeed;

        if (isVerticalRide) {
          isRidingElevator = true;
          elevatorDesiredY = pos.y - BUILDING_DIMS.baseY;
          h.actorRoot.rotation.y = 0; // Face cleanly out through panoramic elevator glass!
        }

        if (dist <= speed * dtSec + 0.04) {
          pos.copy(target);
          nav.waypointIdx++;
          if (nav.waypointIdx >= nav.waypoints.length) {
            if (nav.mode === 'returning') {
              nav.mode = 'seated';
              nav.usingElevator = false;
              h.actorRoot.rotation.y = rig.baseSeatRotY;
            } else if (this.activeMeeting && this.activeMeeting.attendeeIds.includes(id)) {
              nav.mode = 'meeting';
              nav.usingElevator = false;
            } else {
              nav.mode = 'chatting';
              nav.usingElevator = false;
              const partner = nav.chatPartnerId ? this.deskHandles.get(nav.chatPartnerId) : null;
              const offsetDir = partner && h.actorRoot.position.x < partner.actorRoot.position.x ? -0.45 : 0.45;
              if (nav.pendingVisitorLine) {
                this.setActorSpeech(id, nav.pendingVisitorLine, nav.speechAccent, offsetDir);
              }
            }
          }
        } else {
          delta.normalize();
          pos.addScaledVector(delta, speed * dtSec);
          if (!isVerticalRide) {
            isMoving = true;
            const desiredYaw = Math.atan2(delta.x, delta.z);
            h.actorRoot.rotation.y = desiredYaw;
          }
        }
        h.currentWorldPos.copy(h.actorRoot.position).add(new THREE.Vector3(0, 0.95, 0));
      }

      // Chatting timeout -> show partner reply in offset bubble, then walk smoothly back to desk!
      if (nav.mode === 'chatting') {
        const remaining = nav.chatUntilSec - elapsedSec;
        if (nav.chatPartnerId && nav.pendingHostReply && remaining < 4.2 && remaining > 0.1) {
          const partner = this.deskHandles.get(nav.chatPartnerId);
          const partnerOffset = partner && partner.actorRoot.position.x < h.actorRoot.position.x ? -0.45 : 0.45;
          this.setActorSpeech(id, null);
          this.setActorSpeech(nav.chatPartnerId, nav.pendingHostReply, nav.speechAccent, partnerOffset);
        }
        if (remaining <= 0) {
          this.setActorSpeech(id, null);
          if (nav.chatPartnerId) {
            this.setActorSpeech(nav.chatPartnerId, null);
            const hostNav = this.navStates.get(nav.chatPartnerId);
            if (hostNav) hostNav.chatPartnerId = null;
          }
          this.sendActorHome(id);
        }
      }

      // Anatomical Pose & Two-Segment Limb Kinematics
      if (isRidingElevator) {
        // Standing upright gracefully inside the panoramic glass elevator cab!
        rig.upperBody.position.y = rig.baseUpperStandingY + Math.sin(t * 2.0) * 0.01;
        rig.upperBody.rotation.set(0, 0, 0);
        rig.headGroup.rotation.set(0, Math.sin(t * 1.4) * 0.14, 0);
        rig.leftLegPivot.rotation.x = 0;
        rig.rightLegPivot.rotation.x = 0;
        rig.leftKneePivot.rotation.x = 0;
        rig.rightKneePivot.rotation.x = 0;
        rig.leftArmPivot.rotation.set(-0.15, 0, -0.05);
        rig.leftForearmPivot.rotation.set(-0.3, 0, 0);
        rig.rightArmPivot.rotation.set(-0.5, 0, 0.08);
        rig.rightForearmPivot.rotation.set(-0.82, 0, 0);
        rig.handTablet.visible = true;
      } else if (isMoving) {
        const stride = Math.sin(t * 9.2);
        rig.upperBody.position.y = rig.baseUpperStandingY + Math.abs(stride) * 0.045;
        rig.upperBody.rotation.set(0.05, 0, Math.sin(t * 9.2) * 0.025);
        rig.headGroup.rotation.set(0, Math.sin(t * 2.4) * 0.08, 0);

        // Realistic thigh + knee walking gait!
        rig.leftLegPivot.rotation.x = stride * 0.52;
        rig.rightLegPivot.rotation.x = -stride * 0.52;
        rig.leftKneePivot.rotation.x = Math.max(0, -stride) * 0.62;
        rig.rightKneePivot.rotation.x = Math.max(0, stride) * 0.62;

        // Left arm swings naturally; right arm carries collaboration tablet!
        rig.leftArmPivot.rotation.set(-stride * 0.42, 0, -0.05);
        rig.leftForearmPivot.rotation.set(-0.28 - Math.max(0, stride) * 0.25, 0, 0);
        rig.rightArmPivot.rotation.set(-0.52, 0, 0.08);
        rig.rightForearmPivot.rotation.set(-0.82, 0, 0);
        rig.handTablet.visible = true;
      } else if (nav.mode === 'chatting' || nav.mode === 'meeting') {
        if (nav.facingTarget) {
          const dx = nav.facingTarget.x - h.actorRoot.position.x;
          const dz = nav.facingTarget.z - h.actorRoot.position.z;
          h.actorRoot.rotation.y = Math.atan2(dx, dz);
        }
        const isSpeaking =
          (nav.mode === 'meeting' && activeMeetingSpeakerId === id) ||
          (nav.mode === 'chatting' && Boolean(nav.speechText));

        rig.upperBody.position.y = rig.baseUpperStandingY + Math.sin(t * 2.3) * 0.015;
        rig.upperBody.rotation.set(isSpeaking ? 0.04 : 0, 0, 0);
        rig.leftLegPivot.rotation.x = 0;
        rig.rightLegPivot.rotation.x = 0;
        rig.leftKneePivot.rotation.x = 0;
        rig.rightKneePivot.rotation.x = 0;
        rig.handTablet.visible = true;

        if (isSpeaking) {
          // Expressive human conversation gestures (pointing & explaining!)
          rig.headGroup.rotation.set(Math.sin(t * 4.2) * 0.07, Math.sin(t * 2.4) * 0.16, 0);
          rig.leftArmPivot.rotation.set(-0.68 + Math.sin(t * 4.8) * 0.24, 0, -0.18);
          rig.leftForearmPivot.rotation.set(-0.78 + Math.cos(t * 4.8) * 0.25, 0, 0);
          rig.rightArmPivot.rotation.set(-0.55 + Math.cos(t * 3.6) * 0.12, 0, 0.14);
          rig.rightForearmPivot.rotation.set(-0.88, 0, 0);
        } else {
          // Engaged listening & natural nodding
          rig.headGroup.rotation.set(Math.sin(t * 2.8) * 0.1, Math.sin(t * 1.2) * 0.09, 0);
          rig.leftArmPivot.rotation.set(-0.18, 0, -0.05);
          rig.leftForearmPivot.rotation.set(-0.35, 0, 0);
          rig.rightArmPivot.rotation.set(-0.46, 0, 0.08);
          rig.rightForearmPivot.rotation.set(-0.75, 0, 0);
        }
      } else if (rig.standingDefault) {
        // 1F Receptionist standing gracefully behind luminous reception counter (like video 00:22!)
        rig.upperBody.position.y = rig.baseUpperStandingY + Math.sin(t * 2.1) * 0.015;
        rig.upperBody.rotation.set(0, Math.sin(t * 0.8) * 0.08, 0);
        rig.leftLegPivot.rotation.x = 0;
        rig.rightLegPivot.rotation.x = 0;
        rig.leftKneePivot.rotation.x = 0;
        rig.rightKneePivot.rotation.x = 0;
        rig.handTablet.visible = true;

        rig.headGroup.rotation.set(Math.sin(t * 1.4) * 0.05, Math.sin(t * 1.1) * 0.22, 0);
        rig.rightArmPivot.rotation.set(-0.48, 0, 0.12);
        rig.rightForearmPivot.rotation.set(-0.82, 0, 0);

        if (visualState === 'waiting_approval' || visualState === 'stuck_escalated') {
          rig.leftArmPivot.rotation.set(-1.35 + Math.sin(t * 4.2) * 0.16, 0, -0.35);
          rig.leftForearmPivot.rotation.set(-0.65 + Math.sin(t * 4.2) * 0.18, 0, 0);
          lampBulbMat.emissiveIntensity = 1.15 + Math.sin(t * 4.8) * 0.45;
          rig.pulseRing.visible = true;
          const p = (t * 0.65) % 1;
          rig.pulseRing.scale.set(1 + p * 0.42, 1 + p * 0.42, 1);
          (rig.pulseRing.material as THREE.MeshBasicMaterial).opacity = 0.56 * (1 - p);
        } else {
          // Warm friendly welcome gesture
          rig.leftArmPivot.rotation.set(-0.42 + Math.sin(t * 2.2) * 0.14, 0, -0.18);
          rig.leftForearmPivot.rotation.set(-0.55 + Math.sin(t * 2.2) * 0.14, 0, 0);
          rig.pulseRing.visible = false;
        }
      } else {
        // Seated ergonomically at desk (bent knees, feet on floor, hands typing or responding to visiting colleague!)
        rig.leftLegPivot.rotation.x = -1.42;
        rig.rightLegPivot.rotation.x = -1.42;
        rig.leftKneePivot.rotation.x = 1.42;
        rig.rightKneePivot.rotation.x = 1.42;
        rig.handTablet.visible = false;

        const isHostingChat = Boolean(nav.chatPartnerId);
        let torsoYawBias = 0;
        let peerHeadYaw = 0;
        if (isHostingChat && nav.chatPartnerId) {
          const visitor = this.deskHandles.get(nav.chatPartnerId);
          if (visitor) {
            const dx = visitor.actorRoot.position.x - h.actorRoot.position.x;
            torsoYawBias = Math.sign(dx) * 0.34;
            peerHeadYaw = Math.sign(dx) * 0.38;
          }
        } else {
          const peerPos = this.peerLookMap.get(id);
          if (peerPos) {
            const dx = peerPos.x - h.homeWorldPos.x;
            const interactWave = Math.max(0, Math.sin(elapsedSec * 0.85 + rig.phaseOffset));
            peerHeadYaw = Math.sign(dx) * Math.min(0.4, Math.abs(dx) * 0.1) * interactWave;
          }
        }

        if (isHostingChat) {
          // Actively turned toward visiting colleague, nodding & gesturing!
          rig.upperBody.position.y = rig.baseUpperSeatedY + Math.sin(t * 2.5) * 0.015;
          rig.upperBody.rotation.set(0.03, torsoYawBias, 0);
          rig.headGroup.rotation.set(Math.sin(t * 3.4) * 0.08, peerHeadYaw, 0);
          rig.leftArmPivot.rotation.set(-0.62 + Math.sin(t * 4.0) * 0.16, 0, -0.14);
          rig.leftForearmPivot.rotation.set(-0.72 + Math.cos(t * 4.0) * 0.18, 0, 0);
          rig.rightArmPivot.rotation.set(-0.55 + Math.cos(t * 4.0) * 0.14, 0, 0.12);
          rig.rightForearmPivot.rotation.set(-0.72, 0, 0);
        } else if (visualState === 'working') {
          rig.upperBody.position.y = rig.baseUpperSeatedY + Math.sin(t * 3.2) * 0.012;
          rig.upperBody.rotation.set(0.07 + Math.sin(t * 2.0) * 0.02, 0, 0);
          rig.headGroup.rotation.set(0.06 + Math.sin(t * 3.2) * 0.035, 0.16 + Math.sin(t * 1.8) * 0.12 + peerHeadYaw * 0.35, 0);
          rig.leftArmPivot.rotation.set(-0.66 + Math.sin(t * 8.8) * 0.08, 0, -0.06);
          rig.rightArmPivot.rotation.set(-0.66 + Math.cos(t * 8.8) * 0.08, 0, 0.06);
          rig.leftForearmPivot.rotation.set(-0.82 + Math.sin(t * 8.8) * 0.16, 0, 0);
          rig.rightForearmPivot.rotation.set(-0.82 + Math.cos(t * 8.8) * 0.16, 0, 0);

          lampBulbMat.emissiveIntensity = 1.0 + Math.sin(t * 4.2) * 0.35;
          rig.pulseRing.visible = true;
          const s = 1 + ((t * 0.55) % 1) * 0.35;
          rig.pulseRing.scale.set(s, s, 1);
          (rig.pulseRing.material as THREE.MeshBasicMaterial).opacity =
            0.5 * (1 - ((t * 0.55) % 1));
        } else if (visualState === 'in_review') {
          rig.upperBody.position.y = rig.baseUpperSeatedY + Math.sin(t * 2.1) * 0.014;
          rig.upperBody.rotation.set(0.04, 0, 0);
          rig.headGroup.rotation.set(0.04 + Math.cos(t * 2.4) * 0.06, Math.sin(t * 1.6) * 0.24 + peerHeadYaw * 0.5, 0);
          rig.leftArmPivot.rotation.set(-0.58, 0, -0.04);
          rig.leftForearmPivot.rotation.set(-0.78, 0, 0);
          rig.rightArmPivot.rotation.set(-0.82 + Math.sin(t * 2.8) * 0.14, 0, 0.14);
          rig.rightForearmPivot.rotation.set(-0.92 + Math.sin(t * 2.8) * 0.15, 0, 0);

          lampBulbMat.emissiveIntensity = 0.95 + Math.sin(t * 3.2) * 0.3;
          rig.pulseRing.visible = true;
          const s = 1 + Math.sin(t * 2.8) * 0.12;
          rig.pulseRing.scale.set(s, s, 1);
          (rig.pulseRing.material as THREE.MeshBasicMaterial).opacity = 0.42;
        } else if (visualState === 'waiting_approval') {
          rig.upperBody.position.y = rig.baseUpperSeatedY + Math.sin(t * 2.6) * 0.018;
          rig.upperBody.rotation.set(-0.02, 0, 0);
          rig.headGroup.rotation.set(-0.14 + Math.sin(t * 1.8) * 0.05, Math.sin(t * 1.4) * 0.2, 0);
          rig.leftArmPivot.rotation.set(-0.52, 0, 0);
          rig.leftForearmPivot.rotation.set(-0.68, 0, 0);
          rig.rightArmPivot.rotation.set(-1.75 + Math.sin(t * 4.2) * 0.16, 0, 0.32);
          rig.rightForearmPivot.rotation.set(-0.42 + Math.sin(t * 4.2) * 0.14, 0, 0);

          lampBulbMat.emissiveIntensity = 1.15 + Math.sin(t * 4.8) * 0.45;
          rig.pulseRing.visible = true;
          const p = (t * 0.65) % 1;
          const s = 1 + p * 0.45;
          rig.pulseRing.scale.set(s, s, 1);
          (rig.pulseRing.material as THREE.MeshBasicMaterial).opacity = 0.58 * (1 - p);
        } else if (visualState === 'stuck_escalated') {
          rig.upperBody.position.y = rig.baseUpperSeatedY + Math.abs(Math.sin(t * 4.8)) * 0.03;
          rig.upperBody.rotation.set(-0.03, 0, 0);
          rig.headGroup.rotation.set(-0.1, Math.sin(t * 4.0) * 0.22, 0);
          rig.leftArmPivot.rotation.set(-1.85 + Math.sin(t * 6.0) * 0.22, 0, -0.34);
          rig.rightArmPivot.rotation.set(-1.85 + Math.cos(t * 6.0) * 0.22, 0, 0.34);
          rig.leftForearmPivot.rotation.set(-0.42, 0, 0);
          rig.rightForearmPivot.rotation.set(-0.42, 0, 0);

          lampBulbMat.emissiveIntensity = 1.2 + Math.abs(Math.sin(t * 6.5)) * 0.85;
          rig.pulseRing.visible = true;
          const p = (t * 0.95) % 1;
          const s = 1 + p * 0.55;
          rig.pulseRing.scale.set(s, s, 1);
          (rig.pulseRing.material as THREE.MeshBasicMaterial).opacity = 0.72 * (1 - p);
        } else {
          rig.upperBody.position.y = rig.baseUpperSeatedY + Math.sin(t * 1.65) * 0.014;
          rig.upperBody.rotation.set(Math.sin(t * 0.9) * 0.02, 0, 0);
          rig.headGroup.rotation.set(Math.sin(t * 1.1) * 0.04, Math.sin(t * 0.75) * 0.24 + peerHeadYaw, 0);
          rig.leftArmPivot.rotation.set(-0.6 + Math.sin(t * 1.8) * 0.04, 0, -0.04);
          rig.rightArmPivot.rotation.set(-0.6 + Math.cos(t * 1.8) * 0.04, 0, 0.04);
          rig.leftForearmPivot.rotation.set(-0.78, 0, 0);
          rig.rightForearmPivot.rotation.set(-0.78, 0, 0);
          rig.pulseRing.visible = false;
        }
      }

      if (calloutSprite) {
        const hasSpeech = Boolean(h.speechSprite?.visible);
        calloutSprite.visible =
          this.showLabels &&
          !hasSpeech &&
          !isStale &&
          visualState !== 'idle';
        if (calloutSprite.visible) {
          calloutSprite.position.y = rig.baseCalloutY + Math.sin(t * 2.6) * 0.04;
        }
      }
    });

    // Smoothly track elevator cab to active riders (or gentle standby patrol)
    if (this.elevatorCab) {
      if (elevatorDesiredY !== null) {
        this.elevatorCab.position.y = THREE.MathUtils.lerp(
          this.elevatorCab.position.y,
          elevatorDesiredY,
          0.18
        );
      } else {
        const idleY =
          ((Math.sin(elapsedSec * 0.22) + 1) * 0.5) *
            ((this.floorCount - 1) * BUILDING_DIMS.floorH) +
          BUILDING_DIMS.slabThickness;
        this.elevatorCab.position.y = THREE.MathUtils.lerp(
          this.elevatorCab.position.y,
          idleY,
          0.02
        );
      }
    }

    // Animate collaboration packets
    if (this.showInteractions) {
      for (const flow of this.interactionFlows) {
        const u = (elapsedSec * flow.speed + flow.phase) % 1;
        const uTrail = (u - 0.055 + 1) % 1;
        flow.curve.getPointAt(u, flow.packet.position);
        flow.curve.getPointAt(uTrail, flow.trail.position);
        const pulse = 1 + Math.sin(elapsedSec * 7 + flow.phase * 6) * 0.16;
        flow.packet.scale.setScalar(pulse);
      }
    }

    // Living motion on signature props across any floor role (QA 4-gate ticket, executive hologram & companion robot)
    for (const ticket of this.gateTicketMeshes) {
      const p = (elapsedSec * 0.2) % 1;
      ticket.position.x = -2.1 + p * 4.2;
      ticket.position.y = 0.62 + Math.sin(elapsedSec * 5.2) * 0.035;
      ticket.rotation.y = Math.sin(elapsedSec * 2.4) * 0.18;
    }
    for (const holo of this.holoChartMeshes) {
      holo.position.y = 1.18 + Math.sin(elapsedSec * 2.0) * 0.045;
    }
    for (const robot of this.companionRobotGroups) {
      robot.position.y = Math.sin(elapsedSec * 2.4) * 0.03;
      robot.rotation.y = -0.62 + Math.sin(elapsedSec * 1.1) * 0.16;
    }
  }

  private onVisibilityChange = () => {
    this.pageHidden = typeof document !== 'undefined' && document.hidden;
    if (!this.pageHidden && !this.paused && !this.disposed && !this.contextLost) {
      this.lastFrameTime = performance.now();
      cancelAnimationFrame(this.rafId);
      this.rafId = requestAnimationFrame(this.animate);
    } else if (this.pageHidden) {
      cancelAnimationFrame(this.rafId);
    }
  };

  private onContextLost = (e: Event) => {
    e.preventDefault();
    this.contextLost = true;
    cancelAnimationFrame(this.rafId);
  };

  private onContextRestored = () => {
    this.contextLost = false;
    if (this.currentSnapshot) {
      this.currentStructureKey = '';
      this.updateSnapshot(this.currentSnapshot);
    }
    if (!this.paused && !this.disposed && !this.pageHidden) {
      this.lastFrameTime = performance.now();
      this.rafId = requestAnimationFrame(this.animate);
    }
  };

  private animate = () => {
    if (this.disposed || this.paused || this.pageHidden || this.contextLost) return;
    this.rafId = requestAnimationFrame(this.animate);

    const now = performance.now();
    const dtSec = Math.min(0.05, (now - this.lastFrameTime) / 1000);
    this.lastFrameTime = now;
    const elapsedSec = (now - this.startTime) / 1000;

    this.updateLiveSimulation(elapsedSec, dtSec);

    if (this.cameraLerp) {
      this.camera.position.lerp(this.cameraLerp.pos, 0.085);
      this.controls.target.lerp(this.cameraLerp.look, 0.085);
      if (
        this.camera.position.distanceTo(this.cameraLerp.pos) < 0.06 &&
        this.controls.target.distanceTo(this.cameraLerp.look) < 0.04
      ) {
        this.cameraLerp = null;
      }
    }

    // Keep user vertical panning safely inside building height range so building never gets lost!
    const { topWithSignY } = this.getBuildingMetrics();
    const clampedTargetY = THREE.MathUtils.clamp(this.controls.target.y, 1.5, topWithSignY - 0.8);
    if (Math.abs(clampedTargetY - this.controls.target.y) > 0.001) {
      const shift = clampedTargetY - this.controls.target.y;
      this.controls.target.y = clampedTargetY;
      this.camera.position.y += shift;
    }

    this.controls.update();
    this.composer.render();
  };

  public updateSnapshot(snapshot: BuildingSnapshot) {
    this.currentSnapshot = snapshot;
    const structureKey = [
      snapshot.company.id,
      snapshot.company.name,
      ...snapshot.floors
        .map(
          (f) =>
            `${f.floorNo}:${f.departmentCode}:${f.spaceRole || ''}:${f.departmentName}:${f.desks.map((d) => d.employeeId).join(',')}`
        )
        .sort()
    ].join('|');

    const prevCount = this.floorCount;
    this.floorCount = Math.max(1, snapshot.floors.length);

    if (structureKey !== this.currentStructureKey) {
      const isFirstOrNewCompany =
        this.currentCompanyId === '' || this.currentCompanyId !== snapshot.company.id;
      this.currentCompanyId = snapshot.company.id;
      this.currentStructureKey = structureKey;
      this.activeMeeting = null;
      this.callbacks.onMeetingUpdate(null);
      this.rebuildBuilding(snapshot);
      this.applyProjectSpotlightVisuals();
      this.rebuildInteractions(snapshot);
      this.rebuildChatSchedule(snapshot);
      this.syncBackendActivity(snapshot);
      if (isFirstOrNewCompany || prevCount !== this.floorCount) {
        this.focusOverview(true);
      }
    } else {
      this.patchDeskStatesInPlace(snapshot);
      this.rebuildInteractions(snapshot);
      this.rebuildChatSchedule(snapshot);
      this.syncBackendActivity(snapshot);
    }
  }

  /** Synchronizes REAL backend meetings & peer interactions from /api/building/snapshot into 3D locomotion! */
  private syncBackendActivity(snapshot: BuildingSnapshot) {
    const activeMtgs = snapshot.activeMeetings || [];
    if (activeMtgs.length > 0) {
      const m = activeMtgs[0];
      if (!this.activeMeeting || this.activeMeeting.meetingId !== m.id) {
        const allDesks = snapshot.floors.flatMap((f) => f.desks);
        const pIds = Array.isArray(m.participant_ids) ? m.participant_ids : [];
        const attendees = allDesks.filter((d) => pIds.includes(d.employeeId));
        if (attendees.length >= 2) {
          this.launchBackendMeeting(m.id, m.topic, m.floor_no, attendees, m.transcript_json || []);
        }
      }
    } else if (this.activeMeeting?.meetingId) {
      this.endMeeting();
    }

    // Trigger real peer walk-over interactions returned from PostgreSQL
    const activeInters = snapshot.activeInteractions || [];
    for (const inter of activeInters) {
      if (this.syncedInteractionIds.has(inter.id)) continue;
      this.syncedInteractionIds.add(inter.id);
      if (this.activeMeeting) continue;
      const vH = this.deskHandles.get(inter.from_employee_id);
      const hH = this.deskHandles.get(inter.to_employee_id);
      const vNav = this.navStates.get(inter.from_employee_id);
      const hNav = this.navStates.get(inter.to_employee_id);
      if (!vH || !hH || !vNav || !hNav) continue;
      const standOffsetX = vH.homeWorldPos.x < hH.homeWorldPos.x ? -1.28 : 1.28;
      const dest = new THREE.Vector3(
        THREE.MathUtils.clamp(hH.homeWorldPos.x + standOffsetX, -BUILDING_DIMS.slabW / 2 + 1.2, BUILDING_DIMS.slabW / 2 - 1.2),
        this.getFloorSurfaceY(hH.floorNo),
        this.getFloorAisleZ(hH.floorNo)
      );
      const { waypoints, usesElevator } = this.buildWalkPath(vH.actorRoot.position, vH.floorNo, dest, hH.floorNo);
      vNav.mode = 'walking';
      vNav.waypoints = waypoints;
      vNav.waypointIdx = 0;
      vNav.facingTarget = hH.actorRoot.position.clone();
      vNav.chatPartnerId = inter.to_employee_id;
      vNav.chatUntilSec = (performance.now() - this.startTime) / 1000 + (usesElevator ? 15 : 10.5);
      vNav.speechText = null;
      vNav.pendingVisitorLine = inter.message.slice(0, 17);
      vNav.pendingHostReply = inter.reply ? inter.reply.slice(0, 17) : '收到，马上协同跟进';
      vNav.speechAccent = '#38bdf8';
      vNav.usingElevator = usesElevator;
      hNav.chatPartnerId = inter.from_employee_id;
    }
  }

  private launchBackendMeeting(
    meetingId: string,
    title: string,
    targetFloorNo: number,
    attendees: BuildingDesk[],
    transcript: Array<{ speakerId?: string; speakerName?: string; message?: string }>
  ) {
    if (!this.currentSnapshot) return;
    this.navStates.forEach((_, id) => this.setActorSpeech(id, null));
    const floorObj =
      this.currentSnapshot.floors.find((f) => f.floorNo === targetFloorNo) ??
      resolveMeetingFloor(this.currentSnapshot.floors, 'executive');
    const resolvedFloorNo = floorObj?.floorNo ?? targetFloorNo;
    const floorName = floorObj?.departmentName || `${resolvedFloorNo}F`;
    const floorY = this.getFloorSurfaceY(resolvedFloorNo);
    const { centerX, centerZ, radiusX, radiusZ } = this.getMeetingZone(resolvedFloorNo);
    const centerPos = new THREE.Vector3(centerX, floorY, centerZ);

    if (this.meetingHalo) {
      this.buildingRoot.remove(this.meetingHalo);
      this.meetingHalo.geometry.dispose();
      (this.meetingHalo.material as THREE.Material).dispose();
    }
    this.meetingHalo = new THREE.Mesh(
      new THREE.RingGeometry(Math.max(radiusX, radiusZ) - 0.15, Math.max(radiusX, radiusZ) + 0.08, 48),
      new THREE.MeshBasicMaterial({ color: 0xfbbf24, side: THREE.DoubleSide, transparent: true, opacity: 0.45 })
    );
    this.meetingHalo.rotation.x = -Math.PI / 2;
    this.meetingHalo.position.set(centerX, floorY + 0.03, centerZ);
    this.buildingRoot.add(this.meetingHalo);

    const attendeeSet = new Set(attendees.map((a) => a.employeeId));
    this.deskHandles.forEach((_, id) => {
      if (!attendeeSet.has(id)) {
        const nav = this.navStates.get(id);
        if (nav && nav.mode !== 'seated') this.sendActorHome(id);
      }
    });

    attendees.forEach((desk, idx) => {
      const h = this.deskHandles.get(desk.employeeId);
      const nav = this.navStates.get(desk.employeeId);
      if (!h || !nav) return;
      const angle = (idx / attendees.length) * Math.PI * 2 - Math.PI / 2;
      const dest = new THREE.Vector3(centerX + Math.cos(angle) * radiusX, floorY, centerZ + Math.sin(angle) * radiusZ);
      const currentFloor = this.getFloorNoFromWorldY(h.actorRoot.position.y);
      const { waypoints, usesElevator } = this.buildWalkPath(
        h.actorRoot.position,
        currentFloor,
        dest,
        resolvedFloorNo
      );
      nav.mode = 'walking';
      nav.waypoints = waypoints;
      nav.waypointIdx = 0;
      nav.facingTarget = centerPos.clone();
      nav.chatPartnerId = null;
      nav.usingElevator = usesElevator;
    });

    const resolvedRole = this.getFloorSpaceRole(resolvedFloorNo);
    const themeHex = this.floorMetaByNo.get(resolvedFloorNo)?.theme.fasciaHex || '#f59e0b';
    const script: MeetingScriptLine[] =
      transcript.length > 0
        ? transcript.map((t, i) => {
            const matched =
              attendees.find((a) => a.employeeId === t.speakerId || (t.speakerName && a.name === t.speakerName)) ||
              attendees[i % attendees.length];
            return {
              speakerId: matched.employeeId,
              speakerName: t.speakerName || matched.name,
              text: String(t.message || '').slice(0, 42),
              accentHex: themeHex
            };
          })
        : attendees.map((d) => ({
            speakerId: d.employeeId,
            speakerName: d.name,
            text: `参会同步：${title.slice(0, 14)}`,
            accentHex: themeHex
          }));

    const nowSec = (performance.now() - this.startTime) / 1000;
    this.activeMeeting = {
      meetingId,
      scope: resolvedRole === 'executive' ? 'executive' : resolvedRole === 'qa' ? 'workorder' : 'floor',
      title,
      floorNo: resolvedFloorNo,
      floorName,
      attendeeIds: attendees.map((a) => a.employeeId),
      attendeeNames: attendees.map((a) => a.name),
      centerPos,
      script,
      startedAtSec: nowSec,
      lastLineIdx: -1
    };

    this.callbacks.onMeetingUpdate({
      meetingId,
      scope: this.activeMeeting.scope,
      title,
      floorNo: resolvedFloorNo,
      floorName,
      attendeeIds: this.activeMeeting.attendeeIds,
      attendeeNames: this.activeMeeting.attendeeNames,
      currentSpeakerName: script[0]?.speakerName || '',
      currentLine: script[0]?.text || '参会同事正在前往会议区…'
    });
  }

  private disposeGroup(root: THREE.Group) {
    root.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        const mesh = obj as THREE.Mesh;
        mesh.geometry?.dispose();
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        mats.forEach((m) => {
          if (!m) return;
          const std = m as THREE.MeshStandardMaterial;
          std.map?.dispose();
          std.emissiveMap?.dispose();
          m.dispose();
        });
      } else if ((obj as THREE.Sprite).isSprite) {
        const sp = obj as THREE.Sprite;
        sp.material.map?.dispose();
        sp.material.dispose();
      }
    });
    root.clear();
  }

  private clearBuilding() {
    this.disposeGroup(this.buildingRoot);
    this.disposeGroup(this.actorsRoot);
    this.pickables = [];
    this.deskHandles.clear();
    this.navStates.clear();
    this.floorPlaqueMats.clear();
    this.floorWallBoardMats.clear();
    this.floorStackIndex.clear();
    this.floorMetaByNo.clear();
    this.floorLights = [];
    this.meetingHalo = null;
    this.elevatorCab = null;
    this.gateTicketMeshes = [];
    this.holoChartMeshes = [];
    this.holoChartMats = [];
    this.holoChartKey = '';
    this.rooftopSignMat = null;
    this.floorFasciaMats = [];
    this.companionRobotGroups = [];
  }

  private refreshAnnotationVisibility() {
    const isDetailView =
      this.selectedFloor !== null || this.selectedDeskId !== null || this.selectedProjectId !== null;
    this.deskHandles.forEach((h) => {
      h.tagSprite.visible = this.showLabels;
      if (h.speechSprite) {
        const nav = this.navStates.get(h.employeeId);
        h.speechSprite.visible = this.showLabels && Boolean(nav?.speechText);
      }
      if (h.calloutSprite) {
        const isCritical =
          h.visualState === 'stuck_escalated' || h.visualState === 'waiting_approval';
        const onFocusedFloor = this.selectedFloor !== null && h.floorNo === this.selectedFloor;
        const isSelected = this.selectedDeskId === h.employeeId;
        h.calloutSprite.visible =
          this.showLabels &&
          !h.speechSprite?.visible &&
          h.visualState !== 'idle' &&
          h.visualState !== 'unknown_stale' &&
          (isCritical || onFocusedFloor || isSelected);
      }
    });
    for (const flow of this.interactionFlows) {
      if (flow.labelSprite) {
        const fromH = this.deskHandles.get(flow.fromId);
        const toH = this.deskHandles.get(flow.toId);
        const matchesFloor =
          this.selectedFloor !== null &&
          (fromH?.floorNo === this.selectedFloor || toH?.floorNo === this.selectedFloor);
        const matchesDesk =
          this.selectedDeskId !== null &&
          (flow.fromId === this.selectedDeskId || flow.toId === this.selectedDeskId);
        // Hide verbose arc labels in wide Overview to eliminate 3-4 layer text piling; show on focus/spotlight!
        flow.labelSprite.visible =
          this.showLabels &&
          this.showInteractions &&
          isDetailView &&
          (Boolean(this.selectedProjectId) || matchesFloor || matchesDesk);
      }
    }
  }

  private rebuildInteractions(snapshot: BuildingSnapshot) {
    this.disposeGroup(this.interactionRoot);
    this.interactionFlows = [];
    this.peerLookMap.clear();

    const allDesks = snapshot.floors.flatMap((f) => f.desks);
    const execFloor = resolveMeetingFloor(snapshot.floors, 'executive');
    const boss =
      allDesks.find((d) => d.roleType === 'boss') ||
      (execFloor ? allDesks.find((d) => d.floorNo === execFloor.floorNo) : undefined);
    const managerByDept = new Map<string, BuildingDesk>();
    for (const d of allDesks) {
      if (d.roleType === 'manager' && !managerByDept.has(d.departmentId)) {
        managerByDept.set(d.departmentId, d);
      }
    }

    const seenPairs = new Set<string>();
    const addFlow = (
      fromId: string,
      toId: string,
      color: number,
      hex: string,
      label: string | null,
      speed: number,
      arcLift: number
    ) => {
      if (fromId === toId) return;
      const key = `${fromId}->${toId}:${label || ''}`;
      if (seenPairs.has(key)) return;
      seenPairs.add(key);

      const fromH = this.deskHandles.get(fromId);
      const toH = this.deskHandles.get(toId);
      if (!fromH || !toH) return;

      const start = fromH.homeWorldPos.clone().add(new THREE.Vector3(0, 0.58, 0.15));
      const end = toH.homeWorldPos.clone().add(new THREE.Vector3(0, 0.58, 0.15));

      if (fromH.floorNo === toH.floorNo) {
        this.peerLookMap.set(fromId, toH.homeWorldPos);
        this.peerLookMap.set(toId, fromH.homeWorldPos);
      }

      const mid = start.clone().lerp(end, 0.5);
      const crossFloor = fromH.floorNo !== toH.floorNo;
      if (crossFloor) {
        mid.z = Math.max(start.z, end.z) + BUILDING_DIMS.slabD * 0.42 + arcLift * 0.45;
        mid.x += (fromH.homeWorldPos.x >= 0 ? 1 : -1) * 0.85;
      } else {
        mid.y += 1.25 + arcLift;
        mid.z += 0.35;
      }

      const curve = new THREE.QuadraticBezierCurve3(start, mid, end);
      const tubeGeo = new THREE.TubeGeometry(curve, 36, crossFloor ? 0.036 : 0.03, 8, false);
      const tubeMat = new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: crossFloor ? 0.52 : 0.6,
        depthWrite: false
      });
      const tube = new THREE.Mesh(tubeGeo, tubeMat);
      this.interactionRoot.add(tube);

      const packet = new THREE.Mesh(
        new THREE.SphereGeometry(crossFloor ? 0.14 : 0.115, 14, 14),
        new THREE.MeshBasicMaterial({ color: 0xffffff })
      );
      const halo = new THREE.Mesh(
        new THREE.SphereGeometry(crossFloor ? 0.22 : 0.18, 12, 12),
        new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.55, depthWrite: false })
      );
      packet.add(halo);
      this.interactionRoot.add(packet);

      const trail = new THREE.Mesh(
        new THREE.SphereGeometry(crossFloor ? 0.095 : 0.08, 10, 10),
        new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.72, depthWrite: false })
      );
      this.interactionRoot.add(trail);

      let labelSprite: THREE.Sprite | null = null;
      if (label) {
        const tex = createInteractionTagTexture(label, hex);
        labelSprite = new THREE.Sprite(
          new THREE.SpriteMaterial({
            map: tex,
            transparent: true,
            depthTest: true,
            depthWrite: false
          })
        );
        labelSprite.scale.set(2.2, 0.34, 1);
        const apex = curve.getPointAt(0.5);
        labelSprite.position.copy(apex).add(new THREE.Vector3(0, 0.42, 0));
        labelSprite.renderOrder = 14;
        labelSprite.visible = false;
        this.interactionRoot.add(labelSprite);
      }

      this.interactionFlows.push({
        fromId,
        toId,
        curve,
        packet,
        trail,
        tube,
        labelSprite,
        speed,
        phase: this.interactionFlows.length * 0.23,
        color
      });
    };

    const spotlightProject = this.selectedProjectId
      ? (snapshot.projects || []).find((p) => p.id === this.selectedProjectId) || null
      : null;

    if (spotlightProject) {
      // Project Spotlight Mode: highlight all cross-floor collaboration arcs for this project!
      const colorHex = spotlightProject.accent_color || '#38bdf8';
      const colorNum = new THREE.Color(colorHex).getHex();
      const leadId = spotlightProject.lead_employee_id || spotlightProject.member_ids[0];
      for (const mId of spotlightProject.member_ids) {
        if (leadId && mId !== leadId) {
          addFlow(
            mId,
            leadId,
            colorNum,
            colorHex,
            `${spotlightProject.code} 协同`,
            0.3,
            0.35
          );
        }
      }
      for (const desk of allDesks) {
        if (
          desk.activeWorkOrder?.project_id === spotlightProject.id &&
          desk.activeWorkOrder.assignee_id &&
          desk.activeWorkOrder.reviewer_id
        ) {
          addFlow(
            desk.activeWorkOrder.assignee_id,
            desk.activeWorkOrder.reviewer_id,
            colorNum,
            colorHex,
            `${desk.activeWorkOrder.code} 交付核验`,
            0.34,
            0.2
          );
        }
      }
      this.interactionRoot.visible = this.showInteractions;
      this.refreshAnnotationVisibility();
      return;
    }

    for (const desk of allDesks) {
      if (desk.activeWorkOrder?.assignee_id && desk.activeWorkOrder?.reviewer_id) {
        const isReview = desk.activeWorkOrder.status === 'in_review';
        const prjColorHex = desk.activeWorkOrder.project_color || (isReview ? '#a78bfa' : '#34d399');
        const prjColorNum = new THREE.Color(prjColorHex).getHex();
        const prjPrefix = desk.activeWorkOrder.project_code ? `${desk.activeWorkOrder.project_code} · ` : '';
        addFlow(
          desk.activeWorkOrder.assignee_id,
          desk.activeWorkOrder.reviewer_id,
          prjColorNum,
          prjColorHex,
          isReview
            ? `${prjPrefix}${desk.activeWorkOrder.code} 送检`
            : `${prjPrefix}${desk.activeWorkOrder.code} 施工→检查`,
          isReview ? 0.34 : 0.28,
          0.25
        );
      }
    }

    for (const desk of allDesks) {
      if (desk.visualState === 'waiting_approval' && boss && boss.employeeId !== desk.employeeId) {
        addFlow(desk.employeeId, boss.employeeId, 0xf59e0b, '#fbbf24', '对外审批 → 总监', 0.24, 0.55);
      }
    }

    for (const desk of allDesks) {
      if (desk.visualState === 'stuck_escalated') {
        const needsBoss = desk.statusLabel.includes('permission') || desk.roleType === 'boss';
        const target = needsBoss
          ? desk.roleType === 'boss'
            ? allDesks.find(
                (d) =>
                  d.employeeId !== desk.employeeId &&
                  d.floorNo === desk.floorNo &&
                  d.roleType === 'manager'
              )
            : boss
          : managerByDept.get(desk.departmentId) || boss;

        if (target && target.employeeId !== desk.employeeId) {
          addFlow(
            desk.employeeId,
            target.employeeId,
            0xf43f5e,
            '#fb7185',
            desk.statusLabel.includes('permission')
              ? '权限申请 → 总监'
              : desk.roleType === 'boss'
                ? '异常处理 → 统筹'
                : '卡住求助 → 主管',
            0.38,
            0.35
          );
        }
      }
    }

    for (const floor of snapshot.floors) {
      const spaceRole =
        floor.spaceRole ?? resolveFloorSpaceRole(floor.departmentCode, floor.departmentName);
      const mgr = floor.desks.find((d) => d.roleType === 'manager' && !d.isStale);
      const mate = floor.desks.find(
        (d) => d.employeeId !== mgr?.employeeId && !d.isStale && d.visualState === 'idle'
      );
      if (mgr && mate && (spaceRole === 'qa' || spaceRole === 'operations' || spaceRole === 'admin')) {
        addFlow(mgr.employeeId, mate.employeeId, 0x38bdf8, '#38bdf8', null, 0.18, 0.05);
      }
    }

    this.interactionRoot.visible = this.showInteractions;
    this.refreshAnnotationVisibility();
  }

  private formatCalloutText(desk: BuildingDesk): string | null {
    if (desk.isStale || desk.visualState === 'idle') return null;
    if (desk.visualState === 'stuck_escalated') {
      if (desk.statusLabel.includes('permission')) return '卡住：需审批权限';
      if (desk.statusLabel.includes('model_error')) return '卡住：模型报错';
      return desk.statusLabel;
    }
    if (desk.visualState === 'waiting_approval') return '待总监批准';
    if (desk.visualState === 'working' && desk.activeWorkOrder) {
      return `施工中 · ${desk.activeWorkOrder.code}`;
    }
    if (desk.visualState === 'in_review' && desk.activeWorkOrder) {
      return `检查中 · ${desk.activeWorkOrder.code}`;
    }
    return desk.statusLabel;
  }

  private rebuildBuilding(snapshot: BuildingSnapshot) {
    this.clearBuilding();

    const { slabW, slabD, floorH, slabThickness, baseY } = BUILDING_DIMS;
    const sortedFloors = [...snapshot.floors].sort((a, b) => a.floorNo - b.floorNo);
    const floorCount = Math.max(1, sortedFloors.length);
    const totalH = floorCount * floorH + 0.35;

    const steelMat = new THREE.MeshStandardMaterial({
      color: 0x9aa5b4,
      roughness: 0.32,
      metalness: 0.72
    });
    const darkMullionMat = new THREE.MeshStandardMaterial({
      color: 0x334155,
      roughness: 0.38,
      metalness: 0.65
    });

    // Main 4 corner columns
    for (const [cx, cz] of [
      [-slabW / 2 + 0.14, -slabD / 2 + 0.14],
      [slabW / 2 - 0.14, -slabD / 2 + 0.14],
      [-slabW / 2 + 0.14, slabD / 2 - 0.14],
      [slabW / 2 - 0.14, slabD / 2 - 0.14]
    ]) {
      const col = new THREE.Mesh(new THREE.BoxGeometry(0.26, totalH, 0.26), steelMat);
      col.position.set(cx, baseY + totalH / 2, cz);
      col.castShadow = true;
      this.buildingRoot.add(col);
    }

    // Slim curtain-wall mullions shifted outward to +-0.445*slabW so outer employee nameplates are 100% unobstructed!
    for (const mx of [-slabW * 0.445, slabW * 0.445]) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(0.06, totalH, 0.06), steelMat);
      m.position.set(mx, baseY + totalH / 2, slabD / 2 - 0.06);
      this.buildingRoot.add(m);
    }

    // Panoramic glass elevator shaft on the right side (multi-floor buildings only)
    if (floorCount > 1) {
      const elev = createPanoramicElevator(totalH, baseY);
      this.buildingRoot.add(elev.group);
      this.elevatorCab = elev.cab;
      this.elevatorShaftX = elev.shaftX;
      this.elevatorShaftZ = elev.shaftZ;
    }

    // Sleek, thin, high-clearance 1F glass entrance awning (only on lobby floor; never washes out 1F wallboard!)
    const groundFloor = sortedFloors[0];
    const groundSpaceRole = groundFloor
      ? (groundFloor.spaceRole ??
          resolveFloorSpaceRole(groundFloor.departmentCode, groundFloor.departmentName))
      : 'general';
    if (groundSpaceRole === 'lobby') {
      const canopy = new THREE.Mesh(
        new THREE.BoxGeometry(4.1, 0.045, 0.82),
        new THREE.MeshPhysicalMaterial({
          color: 0xdbeafe,
          transparent: true,
          opacity: 0.2,
          roughness: 0.12,
          metalness: 0.25,
          depthWrite: false
        })
      );
      canopy.position.set(0, baseY + floorH - 0.12, slabD / 2 + 0.42);
      this.buildingRoot.add(canopy);
    }

    // Subtle reflective glass facade panels
    const glassMat = new THREE.MeshPhysicalMaterial({
      color: 0xcbe3ff,
      transparent: true,
      opacity: 0.095,
      roughness: 0.08,
      metalness: 0.08,
      reflectivity: 0.75,
      depthWrite: false
    });
    const frontGlass = new THREE.Mesh(new THREE.PlaneGeometry(slabW - 0.26, totalH - 0.2), glassMat);
    frontGlass.position.set(0, baseY + totalH / 2, slabD / 2 - 0.02);
    this.buildingRoot.add(frontGlass);

    for (const sx of [-1, 1]) {
      const sideGlass = new THREE.Mesh(new THREE.PlaneGeometry(slabD - 0.26, totalH - 0.2), glassMat);
      sideGlass.rotation.y = sx * (Math.PI / 2);
      sideGlass.position.set(sx * (slabW / 2 - 0.02), baseY + totalH / 2, 0);
      this.buildingRoot.add(sideGlass);
    }

    let globalOutfitIdx = 0;

    sortedFloors.forEach((floor, idx) => {
      const theme = resolveFloorTheme(floor, snapshot.company.name);
      const spaceRole = theme.spaceRole;
      this.floorStackIndex.set(floor.floorNo, idx);
      this.floorMetaByNo.set(floor.floorNo, {
        floorNo: floor.floorNo,
        stackIdx: idx,
        departmentCode: floor.departmentCode,
        departmentName: floor.departmentName,
        spaceRole,
        theme
      });

      const yBase = baseY + idx * floorH;
      const floorGroup = new THREE.Group();
      floorGroup.position.y = yBase;
      this.buildingRoot.add(floorGroup);

      const floorTex = createFloorSurfaceTexture(theme);
      const slabEdgeMat = new THREE.MeshStandardMaterial({
        color: 0xcbd5e1,
        roughness: 0.45,
        metalness: 0.28
      });
      const slabTopMat = new THREE.MeshStandardMaterial({
        map: floorTex,
        roughness: theme.floorType === 'marble' ? 0.35 : 0.78,
        metalness: theme.floorType === 'marble' ? 0.1 : 0.04
      });
      const ceilingMat = new THREE.MeshStandardMaterial({ color: 0x1e2433, roughness: 0.85 });

      const slab = new THREE.Mesh(
        new THREE.BoxGeometry(slabW, slabThickness, slabD),
        [slabEdgeMat, slabEdgeMat, slabTopMat, ceilingMat, slabEdgeMat, slabEdgeMat]
      );
      slab.position.set(0, slabThickness / 2, 0);
      slab.receiveShadow = true;
      slab.castShadow = true;
      slab.userData = {
        kind: 'floor',
        floorNo: floor.floorNo,
        floorName: floor.departmentName
      };
      floorGroup.add(slab);
      this.pickables.push(slab);

      // Crisp luminous architectural neon LED edge strip wrapping each floor (calibrated for day & night contrast!)
      const isDayNow = this.lightingMode === 'day';
      const fasciaColorObj = new THREE.Color(theme.fasciaColor);
      if (isDayNow) fasciaColorObj.multiplyScalar(0.72);
      const fasciaMat = new THREE.MeshStandardMaterial({
        color: fasciaColorObj,
        emissive: new THREE.Color(theme.fasciaColor),
        emissiveIntensity: isDayNow ? 0.55 : 1.85,
        roughness: isDayNow ? 0.35 : 0.2,
        metalness: 0.15
      });
      this.floorFasciaMats.push({ mat: fasciaMat, baseColor: theme.fasciaColor });
      const frontFascia = new THREE.Mesh(new THREE.BoxGeometry(slabW + 0.2, 0.11, 0.09), fasciaMat);
      frontFascia.position.set(0, 0.11, slabD / 2 + 0.04);
      floorGroup.add(frontFascia);

      for (const sx of [-1, 1]) {
        const sideFascia = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.11, slabD + 0.16), fasciaMat);
        sideFascia.position.set(sx * (slabW / 2 + 0.04), 0.11, 0);
        floorGroup.add(sideFascia);
      }

      const backWall = new THREE.Mesh(
        new THREE.BoxGeometry(slabW - 0.12, floorH - slabThickness, 0.16),
        new THREE.MeshStandardMaterial({ color: theme.wallHex, roughness: 0.78 })
      );
      backWall.position.set(0, slabThickness + (floorH - slabThickness) / 2, -slabD / 2 + 0.08);
      backWall.receiveShadow = true;
      floorGroup.add(backWall);

      const floorStats = floor.workOrderStats ?? snapshot.summary.workOrderStats ?? null;
      const { group: decor, wallBoardMat, holoChartMat } = createFloorDecor(
        theme,
        floor.projects || [],
        floorStats
      );
      decor.position.y = slabThickness;
      floorGroup.add(decor);
      this.floorWallBoardMats.set(floor.floorNo, {
        mat: wallBoardMat,
        theme,
        key: JSON.stringify({ projects: floor.projects || [], stats: floorStats })
      });
      if (holoChartMat) {
        this.holoChartMats.push(holoChartMat);
        this.holoChartKey = JSON.stringify(snapshot.summary.workOrderStats ?? null);
      }
      const gateTicket = decor.getObjectByName('gate-pipeline-ticket');
      if (gateTicket) this.gateTicketMeshes.push(gateTicket);
      const holoChart = decor.getObjectByName('holo-chart-panel');
      if (holoChart) this.holoChartMeshes.push(holoChart);
      const companionRobot = decor.getObjectByName('companion-robot');
      if (companionRobot) this.companionRobotGroups.push(companionRobot);

      // Dual warm golden tungsten interior point lights per floor
      const pLightBase = LIGHTING_PRESETS[this.lightingMode].interiorLightIntensity;
      for (const lx of [-3.2, 3.2]) {
        const interiorLight = new THREE.PointLight(theme.accentLightHex, pLightBase, 16, 1.55);
        interiorLight.position.set(lx, floorH - 0.56, 0.65);
        floorGroup.add(interiorLight);
        this.floorLights.push(interiorLight);
      }

      const plaqueTex = createFloorPlaqueTexture(
        floor.floorNo,
        floor.departmentName,
        theme.fasciaHex,
        this.selectedFloor === floor.floorNo,
        floor.desks.length
      );
      const plaqueMat = new THREE.MeshBasicMaterial({ map: plaqueTex });
      this.floorPlaqueMats.set(floor.floorNo, {
        mat: plaqueMat,
        name: floor.departmentName,
        accent: theme.fasciaHex,
        headcount: floor.desks.length
      });
      const plaque = new THREE.Mesh(new THREE.PlaneGeometry(3.12, 0.62), plaqueMat);
      plaque.position.set(-slabW / 2 + 1.72, slabThickness + 0.44, slabD / 2 + 0.12);
      plaque.userData = {
        kind: 'floor',
        floorNo: floor.floorNo,
        floorName: floor.departmentName
      };
      floorGroup.add(plaque);
      this.pickables.push(plaque);

      // Workstations + independent walking/seated actors
      const slots = computeFloorDeskSlots(spaceRole, floor.desks.length);
      floor.desks.forEach((desk, dIdx) => {
        const slot = slots[dIdx] || { x: 0, z: 0.5, rotY: 0 };
        const isReception = spaceRole === 'lobby' && dIdx === 0;
        const seatWorldPos = new THREE.Vector3(slot.x - 0.08, yBase + slabThickness, slot.z - 0.28);

        const unit = createWorkstationUnit({
          employeeId: desk.employeeId,
          code: desk.code,
          name: desk.name,
          title: desk.title,
          floorNo: floor.floorNo,
          spaceRole,
          roleType: desk.roleType,
          isHuman: desk.isHuman,
          sensitiveIsolated: desk.sensitiveIsolated,
          visualState: desk.visualState,
          isStale: desk.isStale,
          isReception,
          companyName: snapshot.company.name,
          outfitIndex: globalOutfitIdx++,
          seatWorldPos,
          userDataPayload: { kind: 'desk', desk }
        });

        unit.deskGroup.position.set(slot.x, slabThickness, slot.z);
        unit.deskGroup.rotation.y = slot.rotY;
        floorGroup.add(unit.deskGroup);
        this.actorsRoot.add(unit.actorRoot);
        this.pickables.push(...unit.pickables);

        const isSelected = this.selectedDeskId === desk.employeeId;
        unit.selectionRing.visible = isSelected;

        const primaryPrj =
          (desk.activeWorkOrder?.project_code && desk.activeWorkOrder?.project_color
            ? { code: desk.activeWorkOrder.project_code, color: desk.activeWorkOrder.project_color }
            : null) ||
          (desk.projects && desk.projects.length > 0
            ? { code: desk.projects[0].code, color: desk.projects[0].color }
            : null);

        // Floating nameplate with role, project pill & Magpie model badge follows actor everywhere!
        const tagTex = createEmployeeTagTexture(
          desk.name,
          desk.title,
          desk.visualState,
          isSelected,
          desk.isHuman,
          shortModelBadge(desk.modelProfile),
          primaryPrj
        );
        const tagSprite = new THREE.Sprite(
          new THREE.SpriteMaterial({
            map: tagTex,
            transparent: true,
            depthTest: true,
            depthWrite: false
          })
        );
        tagSprite.scale.set(1.74, 0.435, 1);
        tagSprite.position.set(0, unit.rig.standingDefault ? 1.88 : 1.66, 0);
        tagSprite.renderOrder = 10;
        tagSprite.visible = this.showLabels;
        unit.actorRoot.add(tagSprite);

        let calloutSprite: THREE.Sprite | null = null;
        const calloutText = this.formatCalloutText(desk);
        if (calloutText) {
          const calloutTex = createEventCalloutTexture(calloutText, desk.visualState);
          calloutSprite = new THREE.Sprite(
            new THREE.SpriteMaterial({
              map: calloutTex,
              color: 0xe8edf5,
              transparent: true,
              depthTest: true,
              depthWrite: false
            })
          );
          calloutSprite.scale.set(2.04, 0.47, 1);
          calloutSprite.position.set(0, unit.rig.standingDefault ? 2.34 : 2.12, 0);
          calloutSprite.renderOrder = 12;
          calloutSprite.visible = false;
          unit.actorRoot.add(calloutSprite);
        }

        const homeWorldPos = seatWorldPos.clone().add(new THREE.Vector3(0, 0.95, 0));
        this.deskHandles.set(desk.employeeId, {
          employeeId: desk.employeeId,
          code: desk.code,
          name: desk.name,
          title: desk.title,
          roleType: desk.roleType,
          departmentId: desk.departmentId,
          departmentName: desk.departmentName,
          floorNo: floor.floorNo,
          persona: unit.persona,
          deskGroup: unit.deskGroup,
          actorRoot: unit.actorRoot,
          homeWorldPos,
          currentWorldPos: homeWorldPos.clone(),
          monitorScreenMat: unit.monitorScreenMat,
          lampBulbMat: unit.lampBulbMat,
          headFaceMat: unit.headFaceMat,
          selectionRing: unit.selectionRing,
          hoverRing: unit.hoverRing,
          tagSprite,
          calloutSprite,
          speechSprite: null,
          characterMeshes: unit.characterMeshes,
          rig: unit.rig,
          visualState: desk.visualState,
          isStale: desk.isStale,
          projectIds: (desk.projects || []).map((p) => p.id)
        });

        this.navStates.set(desk.employeeId, {
          mode: 'seated',
          waypoints: [],
          waypointIdx: 0,
          facingTarget: null,
          chatPartnerId: null,
          chatUntilSec: 0,
          speechText: null,
          pendingVisitorLine: null,
          pendingHostReply: null,
          speechAccent: '#38bdf8',
          usingElevator: false
        });
      });
    });

    // Rooftop Bonsai Garden Terrace + Open Glowing Warm-Gold Neon Signboard
    const roofY = baseY + floorCount * floorH;
    const roofSlab = new THREE.Mesh(
      new THREE.BoxGeometry(slabW + 0.65, 0.34, slabD + 0.65),
      new THREE.MeshStandardMaterial({ color: 0x3b2c22, roughness: 0.62, metalness: 0.15 })
    );
    roofSlab.position.set(0, roofY + 0.17, 0);
    roofSlab.castShadow = true;
    roofSlab.receiveShadow = true;
    this.buildingRoot.add(roofSlab);

    // Top warm amber neon rim wrapping roof edge
    const roofNeonMat = new THREE.MeshStandardMaterial({
      color: 0xffb347,
      emissive: 0xff9f2e,
      emissiveIntensity: 1.9
    });
    const roofFrontRim = new THREE.Mesh(new THREE.BoxGeometry(slabW + 0.7, 0.1, 0.1), roofNeonMat);
    roofFrontRim.position.set(0, roofY + 0.24, slabD / 2 + 0.32);
    this.buildingRoot.add(roofFrontRim);

    // Perimeter rooftop glass terrace balustrade
    const roofRailGlass = new THREE.Mesh(
      new THREE.BoxGeometry(slabW + 0.2, 0.56, slabD + 0.2),
      new THREE.MeshPhysicalMaterial({
        color: 0xdbeafe,
        transparent: true,
        opacity: 0.16,
        roughness: 0.1,
        depthWrite: false
      })
    );
    roofRailGlass.position.set(0, roofY + 0.62, 0);
    this.buildingRoot.add(roofRailGlass);

    // Sculpted Rooftop Bonsai Trees & Warm Terrace Uplights flanking the glowing neon signboard!
    for (const [bx, bz, sc] of [
      [-5.6, 2.8, 1.35],
      [5.6, 2.8, 1.35],
      [-5.2, -2.5, 1.15],
      [5.2, -2.5, 1.15]
    ]) {
      const bonsai = createBonsaiPlanter(sc);
      bonsai.position.set(bx, roofY + 0.34, bz);
      this.buildingRoot.add(bonsai);
    }

    const roofLampBulbMat = new THREE.MeshStandardMaterial({
      color: 0xfff5d6,
      emissive: 0xffbe5c,
      emissiveIntensity: 2.2
    });
    for (const lx of [-4.2, -1.6, 1.6, 4.2]) {
      const post = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.05, 0.42, 8), darkMullionMat);
      post.position.set(lx, roofY + 0.55, slabD / 2 - 0.35);
      this.buildingRoot.add(post);
      const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.08, 10, 10), roofLampBulbMat);
      bulb.position.set(lx, roofY + 0.8, slabD / 2 - 0.35);
      this.buildingRoot.add(bulb);
    }

    // Open-frame glowing rooftop signboard calibrated per lighting mode (high-contrast slate-metal in Day mode!)
    const signW = 7.8;
    const signH = 1.68;
    const signTex = createRooftopSignTexture(snapshot.company.name, this.lightingMode);
    const signFaceMat = new THREE.MeshStandardMaterial({
      map: signTex,
      emissive: new THREE.Color(this.lightingMode === 'day' ? 0xf59e0b : 0xffe0a3),
      emissiveMap: signTex,
      emissiveIntensity: this.lightingMode === 'day' ? 0.32 : 1.55,
      transparent: true,
      side: THREE.DoubleSide,
      roughness: this.lightingMode === 'day' ? 0.38 : 0.2
    });
    this.rooftopSignMat = signFaceMat;
    const signMesh = new THREE.Mesh(new THREE.PlaneGeometry(signW, signH), signFaceMat);
    signMesh.position.set(0, roofY + 1.62, slabD / 2 - 1.45);
    this.buildingRoot.add(signMesh);

    for (const sx of [-2.8, 2.8]) {
      const strut = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.9, 0.12), darkMullionMat);
      strut.position.set(sx, roofY + 0.72, slabD / 2 - 1.45);
      this.buildingRoot.add(strut);
    }
  }

  private patchDeskStatesInPlace(snapshot: BuildingSnapshot) {
    const nextHoloKey = JSON.stringify(snapshot.summary.workOrderStats ?? null);
    if (this.holoChartMats.length > 0 && nextHoloKey !== this.holoChartKey) {
      this.holoChartKey = nextHoloKey;
      for (const hMat of this.holoChartMats) {
        const oldMap = hMat.map;
        hMat.map = createHoloChartTexture(snapshot.summary.workOrderStats ?? null);
        hMat.needsUpdate = true;
        oldMap?.dispose();
      }
    }

    for (const floor of snapshot.floors) {
      // Refresh dynamic back-wall project & real work-order board if data changed
      const wb = this.floorWallBoardMats.get(floor.floorNo);
      const floorStats = floor.workOrderStats ?? snapshot.summary.workOrderStats ?? null;
      const nextKey = JSON.stringify({ projects: floor.projects || [], stats: floorStats });
      if (wb && wb.key !== nextKey) {
        wb.key = nextKey;
        const oldWb = wb.mat.map;
        const newWb = createWallBoardTexture(wb.theme, floor.projects || [], floorStats);
        wb.mat.map = newWb;
        wb.mat.emissiveMap = newWb;
        wb.mat.needsUpdate = true;
        oldWb?.dispose();
      }

      for (const desk of floor.desks) {
        const handle = this.deskHandles.get(desk.employeeId);
        if (!handle) continue;

        [handle.deskGroup, handle.actorRoot].forEach((grp) => {
          grp.traverse((obj) => {
            if (obj.userData?.kind === 'desk') {
              obj.userData = { kind: 'desk', desk };
            }
          });
        });

        const stateStyle = STATE_VISUALS[desk.visualState] || STATE_VISUALS.unknown_stale;

        const oldMap = handle.monitorScreenMat.map;
        const newMap = createMonitorScreenTexture(desk.visualState);
        handle.monitorScreenMat.map = newMap;
        handle.monitorScreenMat.emissiveMap = newMap;
        handle.monitorScreenMat.emissive.setHex(stateStyle.color);
        handle.monitorScreenMat.emissiveIntensity = desk.isStale ? 0 : stateStyle.emissiveIntensity;
        handle.monitorScreenMat.needsUpdate = true;
        oldMap?.dispose();

        handle.lampBulbMat.color.setHex(stateStyle.color);
        handle.lampBulbMat.emissive.setHex(stateStyle.color);
        handle.lampBulbMat.emissiveIntensity = desk.isStale
          ? 0
          : Math.max(0.4, stateStyle.emissiveIntensity * 1.45);

        (handle.rig.pulseRing.material as THREE.MeshBasicMaterial).color.setHex(stateStyle.color);
        handle.rig.pulseRing.visible = !desk.isStale && desk.visualState !== 'idle';

        for (const item of handle.characterMeshes) {
          const mat = item.mesh.material as THREE.MeshStandardMaterial;
          mat.color.setHex(desk.isStale ? 0x6b7280 : item.activeColor);
        }

        if (handle.isStale !== desk.isStale) {
          const oldFace = handle.headFaceMat.map;
          handle.headFaceMat.map = createCharacterFaceTexture(handle.persona, desk.isStale);
          handle.headFaceMat.needsUpdate = true;
          oldFace?.dispose();
        }

        const primaryPrj =
          (desk.activeWorkOrder?.project_code && desk.activeWorkOrder?.project_color
            ? { code: desk.activeWorkOrder.project_code, color: desk.activeWorkOrder.project_color }
            : null) ||
          (desk.projects && desk.projects.length > 0
            ? { code: desk.projects[0].code, color: desk.projects[0].color }
            : null);

        const oldTag = handle.tagSprite.material.map;
        handle.tagSprite.material.map = createEmployeeTagTexture(
          desk.name,
          desk.title,
          desk.visualState,
          this.selectedDeskId === desk.employeeId,
          desk.isHuman,
          shortModelBadge(desk.modelProfile),
          primaryPrj
        );
        handle.tagSprite.material.needsUpdate = true;
        oldTag?.dispose();

        const calloutText = this.formatCalloutText(desk);
        if (calloutText) {
          const tex = createEventCalloutTexture(calloutText, desk.visualState);
          if (handle.calloutSprite) {
            handle.calloutSprite.material.map?.dispose();
            handle.calloutSprite.material.map = tex;
            handle.calloutSprite.material.needsUpdate = true;
          } else {
            const sp = new THREE.Sprite(
              new THREE.SpriteMaterial({
                map: tex,
                color: 0xe8edf5,
                transparent: true,
                depthTest: true,
                depthWrite: false
              })
            );
            sp.scale.set(2.16, 0.5, 1);
            sp.position.set(0, handle.rig.baseCalloutY, 0);
            sp.renderOrder = 12;
            sp.visible = this.showLabels;
            handle.actorRoot.add(sp);
            handle.calloutSprite = sp;
          }
        } else if (handle.calloutSprite) {
          handle.calloutSprite.visible = false;
        }

        handle.visualState = desk.visualState;
        handle.isStale = desk.isStale;
        handle.projectIds = (desk.projects || []).map((p) => p.id);
      }
    }
    this.applyProjectSpotlightVisuals();
    this.refreshAnnotationVisibility();
  }

  public setSelectedProject(projectId: string | null) {
    if (this.selectedProjectId === projectId) return;
    this.selectedProjectId = projectId;
    this.applyProjectSpotlightVisuals();
    if (this.currentSnapshot) {
      this.rebuildInteractions(this.currentSnapshot);
    }
  }

  private applyProjectSpotlightVisuals() {
    const proj =
      this.selectedProjectId && this.currentSnapshot?.projects
        ? this.currentSnapshot.projects.find((p) => p.id === this.selectedProjectId) || null
        : null;
    const memberSet = new Set(proj?.member_ids || []);
    const ringColor = proj ? new THREE.Color(proj.accent_color || '#38bdf8') : null;

    this.deskHandles.forEach((h, id) => {
      if (!proj) {
        h.rig.projectRing.visible = false;
        h.tagSprite.material.opacity = 1;
        h.tagSprite.scale.set(1.82, 0.455, 1);
      } else {
        const isMember = memberSet.has(id);
        h.rig.projectRing.visible = isMember;
        if (isMember && ringColor) {
          (h.rig.projectRing.material as THREE.MeshBasicMaterial).color.copy(ringColor);
        }
        h.tagSprite.material.opacity = isMember ? 1 : 0.36;
        h.tagSprite.scale.set(isMember ? 2.02 : 1.62, isMember ? 0.505 : 0.405, 1);
      }
    });
  }

  public setSelection(floorNo: number | null, deskId: string | null) {
    const prevFloor = this.selectedFloor;
    const prevDeskId = this.selectedDeskId;
    this.selectedFloor = floorNo;
    this.selectedDeskId = deskId;

    if (prevFloor !== floorNo) {
      [prevFloor, floorNo].forEach((fNo) => {
        if (fNo === null) return;
        const entry = this.floorPlaqueMats.get(fNo);
        if (!entry) return;
        entry.mat.map?.dispose();
        entry.mat.map = createFloorPlaqueTexture(
          fNo,
          entry.name,
          entry.accent,
          fNo === floorNo,
          entry.headcount
        );
        entry.mat.needsUpdate = true;
      });
    }

    if (prevDeskId && prevDeskId !== deskId) {
      const prev = this.deskHandles.get(prevDeskId);
      if (prev) prev.selectionRing.visible = false;
    }
    if (deskId) {
      const next = this.deskHandles.get(deskId);
      if (next) {
        next.selectionRing.visible = true;
        next.hoverRing.visible = false;
      }
    }
    this.refreshAnnotationVisibility();
  }

  public applyLightingMode(mode: LightingMode) {
    this.lightingMode = mode;
    const p = LIGHTING_PRESETS[mode];

    this.scene.background = new THREE.Color(p.bgColor);
    this.scene.fog = new THREE.FogExp2(p.fogColor, p.fogDensity);
    this.ambientLight.color.setHex(p.ambientColor);
    this.ambientLight.intensity = p.ambientIntensity;
    this.hemiLight.color.setHex(p.hemiSky);
    this.hemiLight.groundColor.setHex(p.hemiGround);
    this.hemiLight.intensity = p.hemiIntensity;
    this.sunLight.color.setHex(p.sunColor);
    this.sunLight.intensity = p.sunIntensity;
    this.sunLight.position.set(...p.sunPos);
    this.fillLight.color.setHex(p.fillColor);
    this.fillLight.intensity = p.fillIntensity;
    this.renderer.toneMappingExposure = p.exposure;
    this.scene.environmentIntensity = mode === 'day' ? 0.68 : 0.48;

    // Calibrate cinema UnrealBloomPass strength & threshold per lighting mood
    this.bloomPass.strength = p.bloomStrength;
    this.bloomPass.radius = p.bloomRadius;
    this.bloomPass.threshold = p.bloomThreshold;

    if (this.skyDomeMat) {
      this.skyDomeMat.map?.dispose();
      this.skyDomeMat.map = createSkyDomeTexture(mode);
      this.skyDomeMat.needsUpdate = true;
    }
    if (this.moonSprite) {
      this.moonSprite.visible = p.moonVisible;
    }
    this.floorLights.forEach((l) => {
      l.intensity = p.interiorLightIntensity;
    });
    this.streetLampLights.forEach((l) => {
      l.intensity = p.streetLampIntensity;
    });
    this.streetLampBulbMats.forEach((m) => {
      m.emissiveIntensity = p.streetLampIntensity;
    });
    if (this.stars) {
      this.stars.visible = p.starsVisible;
    }

    // Re-calibrate rooftop sign & floor neon fascia contrast for Day vs Night/Dusk!
    const isDay = mode === 'day';
    if (this.rooftopSignMat && this.currentSnapshot) {
      const oldSign = this.rooftopSignMat.map;
      const nextSign = createRooftopSignTexture(this.currentSnapshot.company.name, mode);
      this.rooftopSignMat.map = nextSign;
      this.rooftopSignMat.emissiveMap = nextSign;
      this.rooftopSignMat.emissive.setHex(isDay ? 0xf59e0b : 0xffe0a3);
      this.rooftopSignMat.emissiveIntensity = isDay ? 0.32 : 1.55;
      this.rooftopSignMat.roughness = isDay ? 0.38 : 0.2;
      this.rooftopSignMat.needsUpdate = true;
      oldSign?.dispose();
    }
    for (const entry of this.floorFasciaMats) {
      const c = new THREE.Color(entry.baseColor);
      if (isDay) c.multiplyScalar(0.68);
      entry.mat.color.copy(c);
      entry.mat.emissive.setHex(entry.baseColor);
      entry.mat.emissiveIntensity = isDay ? 0.55 : 1.85;
      entry.mat.roughness = isDay ? 0.35 : 0.2;
      entry.mat.needsUpdate = true;
    }
  }

  public setProjectionMode(mode: CameraProjectionMode) {
    this.projectionMode = mode;
    const targetFov = mode === 'isometric' ? 26 : 40;
    if (Math.abs(this.camera.fov - targetFov) > 1) {
      this.camera.fov = targetFov;
      this.camera.updateProjectionMatrix();
      if (this.selectedDeskId) {
        this.focusDesk(this.selectedDeskId);
      } else if (this.selectedFloor !== null) {
        this.focusFloor(this.selectedFloor);
      } else {
        this.focusOverview(false);
      }
    }
  }

  public setAutoRotate(enabled: boolean) {
    this.controls.autoRotate = enabled;
  }

  public setShowLabels(show: boolean) {
    this.showLabels = show;
    this.refreshAnnotationVisibility();
  }

  public setShowInteractions(show: boolean) {
    this.showInteractions = show;
    this.interactionRoot.visible = show;
    this.refreshAnnotationVisibility();
  }

  public focusOverview(immediate = false) {
    const { centerY } = this.getBuildingMetrics();
    const azimuth = 0.26;
    const elevation = 0.14;
    const dist = this.computeFittedDistance(1.15, azimuth);

    const horiz = dist * Math.cos(elevation);
    const pos = new THREE.Vector3(
      Math.sin(azimuth) * horiz,
      centerY + dist * Math.sin(elevation),
      Math.cos(azimuth) * horiz
    );
    const look = new THREE.Vector3(0, centerY, 0);

    if (immediate) {
      this.camera.position.copy(pos);
      this.controls.target.copy(look);
      this.controls.update();
      this.cameraLerp = null;
    } else {
      this.cameraLerp = { pos, look };
    }
  }

  public focusFrontElevation() {
    const { centerY } = this.getBuildingMetrics();
    const dist = this.computeFittedDistance(1.13, 0);
    const pos = new THREE.Vector3(0, centerY + 1.2, dist);
    const look = new THREE.Vector3(0, centerY, 0);
    this.cameraLerp = { pos, look };
  }

  public focusFloor(floorNo: number) {
    const { baseY, floorH, topWithSignY } = this.getBuildingMetrics();
    const stackIdx = this.getFloorStackIdx(floorNo);
    const rawFloorY = baseY + stackIdx * floorH + floorH * 0.48;
    // Correct lower <= upper clamp so 1F and 2F subsidiary floors center accurately in frame!
    const minLookY = baseY + 1.0;
    const maxLookY = Math.max(minLookY, topWithSignY - 1.2);
    const lookY = THREE.MathUtils.clamp(rawFloorY, minLookY, maxLookY);

    const vFov = THREE.MathUtils.degToRad(this.camera.fov);
    const aspect = Math.max(0.6, this.camera.aspect || 1.5);
    const hFov = 2 * Math.atan(Math.tan(vFov / 2) * aspect);
    const distForWidth = (BUILDING_DIMS.slabW * 0.68) / Math.tan(hFov / 2);
    const distForHeight = (floorH * 1.48) / Math.tan(vFov / 2);
    const dist = Math.max(17.5, Math.min(40, Math.max(distForWidth, distForHeight)));

    this.cameraLerp = {
      pos: new THREE.Vector3(dist * 0.2, lookY + dist * 0.14, dist * 0.96),
      look: new THREE.Vector3(0, lookY, 0)
    };
  }

  public focusDesk(employeeId: string) {
    const handle = this.deskHandles.get(employeeId);
    if (!handle) return;
    const p = handle.currentWorldPos;
    const distFactor = this.projectionMode === 'isometric' ? 1.42 : 0.96;
    this.cameraLerp = {
      pos: new THREE.Vector3(p.x + 2.2 * distFactor, p.y + 1.9 * distFactor, p.z + 11.4 * distFactor),
      look: new THREE.Vector3(p.x + 1.4, p.y + 0.3, p.z)
    };
  }

  public zoomBy(factor: number) {
    const offset = this.camera.position.clone().sub(this.controls.target);
    const nextLen = THREE.MathUtils.clamp(
      offset.length() * factor,
      this.controls.minDistance,
      this.controls.maxDistance
    );
    offset.setLength(nextLen);
    this.cameraLerp = {
      pos: this.controls.target.clone().add(offset),
      look: this.controls.target.clone()
    };
  }

  public dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.rafId);
    window.removeEventListener('resize', this.onResize);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
    }
    this.renderer.domElement.removeEventListener('pointerdown', this.onPointerDown);
    this.renderer.domElement.removeEventListener('pointerup', this.onPointerUp);
    this.renderer.domElement.removeEventListener('pointermove', this.onPointerMove);
    this.renderer.domElement.removeEventListener('pointerleave', this.onPointerLeave);
    this.renderer.domElement.removeEventListener('webglcontextlost', this.onContextLost);
    this.renderer.domElement.removeEventListener('webglcontextrestored', this.onContextRestored);
    this.controls.removeEventListener('start', this.onUserOrbitStart);
    this.clearBuilding();
    this.disposeGroup(this.interactionRoot);
    this.controls.dispose();
    this.composer.dispose();
    this.envRenderTarget.dispose();
    this.pmremGenerator.dispose();
    this.renderer.dispose();
  }
}
