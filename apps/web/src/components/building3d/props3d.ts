import * as THREE from 'three';
import {
  BUILDING_DIMS,
  STATE_VISUALS,
  resolveCharacterPersona,
  type CharacterPersona,
  type FloorSpaceRole,
  type FloorTheme
} from './constants';
import {
  createCharacterFaceTexture,
  createCourtyardStoneTexture,
  createCrescentMoonTexture,
  createGateArchLabelTexture,
  createHoloChartTexture,
  createMonitorScreenTexture,
  createReceptionPlaqueTexture,
  createSkyDomeTexture,
  createWallBoardTexture,
  type FloorWallProjectInfo,
  type FloorWorkOrderStats
} from './textures';

export interface CharacterRig {
  actorRoot: THREE.Group;
  upperBody: THREE.Group;
  headGroup: THREE.Group;
  leftArmPivot: THREE.Group;
  rightArmPivot: THREE.Group;
  leftForearmPivot: THREE.Group;
  rightForearmPivot: THREE.Group;
  leftLegPivot: THREE.Group;
  rightLegPivot: THREE.Group;
  leftKneePivot: THREE.Group;
  rightKneePivot: THREE.Group;
  handTablet: THREE.Mesh;
  pulseRing: THREE.Mesh;
  projectRing: THREE.Mesh;
  phaseOffset: number;
  baseSeatPos: THREE.Vector3;
  baseSeatRotY: number;
  baseUpperSeatedY: number;
  baseUpperStandingY: number;
  baseCalloutY: number;
  standingDefault: boolean;
}

export interface DeskVisualHandle {
  employeeId: string;
  code: string;
  name: string;
  title: string;
  roleType: string;
  departmentId: string;
  departmentName: string;
  floorNo: number;
  persona: CharacterPersona;
  deskGroup: THREE.Group;
  actorRoot: THREE.Group;
  homeWorldPos: THREE.Vector3;
  currentWorldPos: THREE.Vector3;
  monitorScreenMat: THREE.MeshStandardMaterial;
  lampBulbMat: THREE.MeshStandardMaterial;
  headFaceMat: THREE.MeshStandardMaterial;
  selectionRing: THREE.Mesh;
  hoverRing: THREE.Mesh;
  tagSprite: THREE.Sprite;
  calloutSprite: THREE.Sprite | null;
  speechSprite: THREE.Sprite | null;
  characterMeshes: Array<{ mesh: THREE.Mesh; activeColor: number }>;
  rig: CharacterRig;
  visualState: string;
  isStale: boolean;
  projectIds: string[];
}

export interface DeskLayoutSlot {
  x: number;
  z: number;
  rotY: number;
}

/**
 * Computes 100% unobstructed desk slots based on a floor's functional spaceRole (never hardcoded floorNo),
 * so every company layout (1F, 2F, 6F, or custom N floors) aligns desks with its real room furnishings.
 */
export function computeFloorDeskSlots(spaceRole: FloorSpaceRole, count: number): DeskLayoutSlot[] {
  const { slabW } = BUILDING_DIMS;
  if (count <= 0) return [];

  // Lobby: centered slightly left behind reception counter, standing gracefully
  if (spaceRole === 'lobby') {
    if (count === 1) return [{ x: -1.25, z: 0.35, rotY: 0 }];
    return Array.from({ length: count }, (_, i) => {
      const span = Math.min(slabW - 4.0, (count - 1) * 3.0);
      const x = count === 1 ? 0 : -span / 2 + (span * i) / (count - 1);
      return { x, z: 0.35, rotY: 0 };
    });
  }

  // Executive suite: wide spacious row clear of front conference table, hologram & companion robot
  if (spaceRole === 'executive' && count <= 3) {
    const xs = count === 1 ? [0] : count === 2 ? [-3.6, 3.6] : [0, -4.25, 4.25];
    const zs = count === 3 ? [-1.15, -1.05, -1.05] : [-1.1, -1.1];
    return xs.map((x, i) => ({ x, z: zs[i] ?? -1.1, rotY: 0 }));
  }

  // QA floor: open left half, completely unobstructed by right-side 4-gate pipeline
  if (spaceRole === 'qa' && count <= 3) {
    const xs = count === 1 ? [-3.2] : count === 2 ? [-4.65, -1.9] : [-4.7, -2.1, 0.5];
    return xs.map((x) => ({ x, z: 0.35, rotY: 0 }));
  }

  // Small-to-medium floors (Product, Operations, Admin, Ops, General, <=4 staff): generous single panoramic row
  if (count <= 4) {
    const usableW = slabW - 2.4;
    const step = usableW / count;
    return Array.from({ length: count }, (_, i) => ({
      x: -usableW / 2 + step * (i + 0.5),
      z: -0.32,
      rotY: 0
    }));
  }

  // 6-person engineering studio: mathematically staggered two-row theater layout
  if (count === 6) {
    return [
      { x: -3.55, z: -2.15, rotY: 0 },
      { x: 0.65, z: -2.15, rotY: 0 },
      { x: 4.75, z: -2.15, rotY: 0 },
      { x: -4.85, z: 1.55, rotY: 0 },
      { x: -0.75, z: 1.55, rotY: 0 },
      { x: 3.35, z: 1.55, rotY: 0 }
    ];
  }

  const backCount = Math.floor(count / 2);
  const frontCount = count - backCount;
  const slots: DeskLayoutSlot[] = [];
  const backW = slabW - 3.0;
  for (let i = 0; i < backCount; i++) {
    slots.push({
      x: -backW / 2 + (backW / Math.max(1, backCount)) * (i + 0.5) + 0.6,
      z: -2.15,
      rotY: 0
    });
  }
  const frontW = slabW - 3.0;
  for (let i = 0; i < frontCount; i++) {
    slots.push({
      x: -frontW / 2 + (frontW / Math.max(1, frontCount)) * (i + 0.5) - 0.6,
      z: 1.55,
      rotY: 0
    });
  }
  return slots;
}

/**
 * Builds sculpted, forehead-clear Pixar hairstyles positioned cleanly above hairline (y >= 0.085 in front)
 * so every character's painted face, eyebrows, and eyes remain 100% open & expressive!
 */
function addHairStyle(
  headGroup: THREE.Group,
  persona: CharacterPersona,
  hairMat: THREE.MeshStandardMaterial,
  characterMeshes: Array<{ mesh: THREE.Mesh; activeColor: number }>
) {
  const activeColor = persona.hairColor;
  const push = (mesh: THREE.Mesh) => {
    mesh.castShadow = true;
    headGroup.add(mesh);
    characterMeshes.push({ mesh, activeColor });
  };

  // Base rear/top skull cap tilted cleanly back off the forehead
  const baseCap = new THREE.Mesh(
    new THREE.SphereGeometry(0.194, 18, 14, 0, Math.PI * 2, 0, Math.PI * 0.56),
    hairMat
  );
  baseCap.scale.set(0.95, 1.04, 1.0);
  baseCap.position.set(0, 0.025, -0.026);
  baseCap.rotation.x = -0.34;
  push(baseCap);

  const style = persona.hairStyle;

  if (style === 'executive') {
    // Sleek swept-back executive silver/dark wave above forehead (like Director in video 00:11!)
    const pompadour = new THREE.Mesh(new THREE.CapsuleGeometry(0.068, 0.14, 6, 10), hairMat);
    pompadour.rotation.z = Math.PI / 2 - 0.14;
    pompadour.rotation.y = 0.12;
    pompadour.position.set(0.015, 0.175, 0.04);
    push(pompadour);

    for (const sx of [-1, 1]) {
      const side = new THREE.Mesh(new THREE.CapsuleGeometry(0.036, 0.11, 5, 8), hairMat);
      side.position.set(sx * 0.162, 0.04, -0.02);
      push(side);
    }
  } else if (style === 'curly') {
    // Rich voluminous curly crown above forehead (like Algorithm in video 00:25!)
    const curls: Array<[number, number, number, number]> = [
      [0, 0.215, 0.02, 0.088],
      [-0.1, 0.195, 0.045, 0.075],
      [0.1, 0.195, 0.045, 0.075],
      [-0.155, 0.115, -0.01, 0.072],
      [0.155, 0.115, -0.01, 0.072],
      [-0.12, 0.165, -0.095, 0.078],
      [0.12, 0.165, -0.095, 0.078],
      [0, 0.18, -0.125, 0.082]
    ];
    for (const [cx, cy, cz, r] of curls) {
      const puff = new THREE.Mesh(new THREE.SphereGeometry(r, 10, 10), hairMat);
      puff.position.set(cx, cy, cz);
      push(puff);
    }
  } else if (style === 'long_wave') {
    // Flowing layered waves cascading over shoulders (like Scholar 00:31 & Receptionist 00:22!)
    const topSweepL = new THREE.Mesh(new THREE.CapsuleGeometry(0.055, 0.12, 6, 10), hairMat);
    topSweepL.position.set(-0.085, 0.155, 0.045);
    topSweepL.rotation.z = 0.52;
    push(topSweepL);

    const topSweepR = new THREE.Mesh(new THREE.CapsuleGeometry(0.055, 0.12, 6, 10), hairMat);
    topSweepR.position.set(0.085, 0.155, 0.045);
    topSweepR.rotation.z = -0.52;
    push(topSweepR);

    for (const sx of [-1, 1]) {
      const wave = new THREE.Mesh(new THREE.CapsuleGeometry(0.062, 0.28, 6, 10), hairMat);
      wave.position.set(sx * 0.175, -0.09, -0.045);
      wave.rotation.z = sx * 0.12;
      push(wave);
    }
    const backCascade = new THREE.Mesh(new THREE.CapsuleGeometry(0.145, 0.28, 6, 10), hairMat);
    backCascade.position.set(0, -0.11, -0.125);
    push(backCascade);
  } else if (style === 'ponytail') {
    // Smooth side-part crown + high sculpted ponytail bun at back
    const tieMat = new THREE.MeshStandardMaterial({ color: persona.accentColor, roughness: 0.4 });
    const tie = new THREE.Mesh(new THREE.TorusGeometry(0.052, 0.014, 8, 14), tieMat);
    tie.position.set(0, 0.09, -0.195);
    headGroup.add(tie);

    const tail = new THREE.Mesh(new THREE.CapsuleGeometry(0.068, 0.2, 6, 10), hairMat);
    tail.position.set(0, -0.02, -0.235);
    tail.rotation.x = 0.28;
    push(tail);

    for (const sx of [-1, 1]) {
      const strand = new THREE.Mesh(new THREE.CapsuleGeometry(0.035, 0.12, 5, 8), hairMat);
      strand.position.set(sx * 0.155, 0.04, 0.02);
      push(strand);
    }
  } else if (style === 'bob') {
    // Modern chin-length sleek bob framing cheeks without covering face
    for (const sx of [-1, 1]) {
      const cheekLock = new THREE.Mesh(new THREE.CapsuleGeometry(0.056, 0.18, 6, 10), hairMat);
      cheekLock.position.set(sx * 0.168, -0.025, -0.02);
      cheekLock.rotation.z = sx * 0.08;
      push(cheekLock);
    }
    const backBob = new THREE.Mesh(new THREE.CapsuleGeometry(0.14, 0.14, 6, 10), hairMat);
    backBob.position.set(0, -0.035, -0.115);
    push(backBob);
    const sideBang = new THREE.Mesh(new THREE.CapsuleGeometry(0.046, 0.12, 6, 10), hairMat);
    sideBang.position.set(-0.04, 0.162, 0.055);
    sideBang.rotation.z = 1.25;
    push(sideBang);
  } else if (style === 'taper') {
    // Crisp textured studio taper cut
    const crown = new THREE.Mesh(new THREE.CapsuleGeometry(0.065, 0.13, 6, 10), hairMat);
    crown.rotation.z = Math.PI / 2;
    crown.position.set(0, 0.175, 0.015);
    push(crown);
    const frontLift = new THREE.Mesh(new THREE.ConeGeometry(0.075, 0.09, 7), hairMat);
    frontLift.position.set(0.03, 0.21, 0.05);
    frontLift.rotation.z = -0.35;
    push(frontLift);
  } else {
    // Classic neat side-part
    const ridge = new THREE.Mesh(new THREE.CapsuleGeometry(0.056, 0.14, 6, 10), hairMat);
    ridge.rotation.z = Math.PI / 2 - 0.18;
    ridge.position.set(0.02, 0.17, 0.032);
    push(ridge);
  }
}

/** Builds a detailed Pixar-inspired workstation + realistic anatomical articulated human employee */
export function createWorkstationUnit(params: {
  employeeId: string;
  code: string;
  name: string;
  title: string;
  floorNo: number;
  spaceRole: FloorSpaceRole;
  roleType: string;
  isHuman: boolean;
  sensitiveIsolated: boolean;
  visualState: string;
  isStale: boolean;
  isReception: boolean;
  companyName: string;
  outfitIndex: number;
  seatWorldPos: THREE.Vector3;
  userDataPayload: Record<string, unknown>;
}): {
  deskGroup: THREE.Group;
  actorRoot: THREE.Group;
  pickables: THREE.Object3D[];
  monitorScreenMat: THREE.MeshStandardMaterial;
  lampBulbMat: THREE.MeshStandardMaterial;
  headFaceMat: THREE.MeshStandardMaterial;
  selectionRing: THREE.Mesh;
  hoverRing: THREE.Mesh;
  characterMeshes: Array<{ mesh: THREE.Mesh; activeColor: number }>;
  persona: CharacterPersona;
  rig: CharacterRig;
} {
  const {
    code,
    spaceRole,
    isHuman,
    sensitiveIsolated,
    visualState,
    isStale,
    isReception,
    companyName,
    outfitIndex,
    seatWorldPos,
    userDataPayload
  } = params;

  const deskGroup = new THREE.Group();
  const actorRoot = new THREE.Group();
  const pickables: THREE.Object3D[] = [];
  const characterMeshes: Array<{ mesh: THREE.Mesh; activeColor: number }> = [];
  const persona = resolveCharacterPersona(code, outfitIndex, isHuman);
  const stateStyle = STATE_VISUALS[visualState] || STATE_VISUALS.unknown_stale;

  const tagPickable = (mesh: THREE.Object3D) => {
    mesh.userData = userDataPayload;
    pickables.push(mesh);
  };

  // --- Stationary Desk / Luminous 1F Reception Counter ---
  const deskW = isReception ? 3.2 : 1.88;
  const deskD = isReception ? 0.98 : 0.84;
  const deskH = isReception ? 0.72 : 0.56;

  const woodColor = isStale ? 0x6b7280 : isHuman ? 0x8a5432 : 0xc69563;
  const deskTopMat = new THREE.MeshStandardMaterial({
    color: woodColor,
    roughness: 0.4,
    metalness: 0.08
  });
  const metalMat = new THREE.MeshStandardMaterial({
    color: 0x232938,
    roughness: 0.3,
    metalness: 0.72
  });

  if (isReception) {
    const whiteMat = new THREE.MeshStandardMaterial({
      color: 0xeaf1f8,
      roughness: 0.22,
      metalness: 0.12
    });
    const body = new THREE.Mesh(new THREE.BoxGeometry(deskW, deskH, deskD), whiteMat);
    body.position.set(0, deskH / 2, 0.32);
    body.castShadow = true;
    body.receiveShadow = true;
    tagPickable(body);
    deskGroup.add(body);

    const counterTop = new THREE.Mesh(
      new THREE.BoxGeometry(deskW + 0.18, 0.08, deskD + 0.16),
      new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.18, metalness: 0.15 })
    );
    counterTop.position.set(0, deskH + 0.04, 0.32);
    counterTop.castShadow = true;
    tagPickable(counterTop);
    deskGroup.add(counterTop);

    const cyanNeonMat = new THREE.MeshStandardMaterial({
      color: 0x22f3e6,
      emissive: 0x14e8d8,
      emissiveIntensity: 1.9,
      roughness: 0.2
    });
    const underStrip = new THREE.Mesh(new THREE.BoxGeometry(deskW + 0.06, 0.06, 0.06), cyanNeonMat);
    underStrip.position.set(0, 0.06, 0.32 + deskD / 2 + 0.02);
    deskGroup.add(underStrip);

    const topStrip = new THREE.Mesh(new THREE.BoxGeometry(deskW + 0.06, 0.04, 0.05), cyanNeonMat);
    topStrip.position.set(0, deskH - 0.02, 0.32 + deskD / 2 + 0.02);
    deskGroup.add(topStrip);

    const plaqueTex = createReceptionPlaqueTexture(companyName);
    const plaque = new THREE.Mesh(
      new THREE.PlaneGeometry(1.75, 0.48),
      new THREE.MeshStandardMaterial({
        map: plaqueTex,
        emissive: 0xffffff,
        emissiveMap: plaqueTex,
        emissiveIntensity: 0.45,
        roughness: 0.25
      })
    );
    plaque.position.set(0, deskH * 0.52, 0.32 + deskD / 2 + 0.025);
    tagPickable(plaque);
    deskGroup.add(plaque);
  } else {
    const top = new THREE.Mesh(new THREE.BoxGeometry(deskW, 0.07, deskD), deskTopMat);
    top.position.set(0, deskH, 0.26);
    top.castShadow = true;
    top.receiveShadow = true;
    tagPickable(top);
    deskGroup.add(top);

    const modesty = new THREE.Mesh(
      new THREE.BoxGeometry(deskW - 0.14, deskH * 0.58, 0.04),
      new THREE.MeshStandardMaterial({ color: 0x2c3445, roughness: 0.6 })
    );
    modesty.position.set(0, deskH * 0.54, 0.26 + deskD / 2 - 0.04);
    tagPickable(modesty);
    deskGroup.add(modesty);

    const legGeo = new THREE.BoxGeometry(0.055, deskH, 0.055);
    for (const lx of [-deskW / 2 + 0.08, deskW / 2 - 0.08]) {
      for (const lz of [0.26 - deskD / 2 + 0.08, 0.26 + deskD / 2 - 0.08]) {
        const leg = new THREE.Mesh(legGeo, metalMat);
        leg.position.set(lx, deskH / 2, lz);
        deskGroup.add(leg);
      }
    }
  }

  // --- Offset Glowing Monitors (placed cleanly on outer-right so faces stay 100% unobstructed!) ---
  const monitorX = isReception ? 0.96 : 0.56;
  const monitorBaseY = isReception ? deskH + 0.08 : deskH + 0.036;
  const screenTex = createMonitorScreenTexture(visualState);
  const monitorScreenMat = new THREE.MeshStandardMaterial({
    map: screenTex,
    emissive: new THREE.Color(stateStyle.color),
    emissiveMap: screenTex,
    emissiveIntensity: isStale ? 0 : stateStyle.emissiveIntensity,
    roughness: 0.2,
    metalness: 0.1
  });

  const addMonitor = (mx: number, mz: number, rotY: number, w = 0.5, h = 0.3) => {
    const post = new THREE.Mesh(new THREE.BoxGeometry(0.045, 0.11, 0.038), metalMat);
    post.position.set(mx, monitorBaseY + 0.055, mz);
    deskGroup.add(post);

    const bezel = new THREE.Mesh(new THREE.BoxGeometry(w, h, 0.034), metalMat);
    bezel.position.set(mx, monitorBaseY + 0.21, mz);
    bezel.rotation.y = rotY;
    bezel.castShadow = true;
    tagPickable(bezel);
    deskGroup.add(bezel);

    const sFront = new THREE.Mesh(new THREE.PlaneGeometry(w - 0.045, h - 0.045), monitorScreenMat);
    sFront.position.set(mx, monitorBaseY + 0.21, mz);
    sFront.rotation.y = rotY;
    sFront.translateZ(0.019);
    deskGroup.add(sFront);

    const sBack = new THREE.Mesh(new THREE.PlaneGeometry(w - 0.045, h - 0.045), monitorScreenMat);
    sBack.position.set(mx, monitorBaseY + 0.21, mz);
    sBack.rotation.y = rotY + Math.PI;
    sBack.translateZ(0.019);
    deskGroup.add(sBack);
  };

  addMonitor(monitorX, 0.36, -0.34, 0.52, 0.31);
  if ((spaceRole === 'tech' || spaceRole === 'ops' || spaceRole === 'product' || spaceRole === 'qa') && !isReception) {
    addMonitor(monitorX + 0.36, 0.14, -0.92, 0.38, 0.26);
  }

  // Sleek keyboard + notebook + warm coffee mug
  const kb = new THREE.Mesh(
    new THREE.BoxGeometry(0.42, 0.02, 0.14),
    new THREE.MeshStandardMaterial({ color: 0x1b2130, roughness: 0.45 })
  );
  kb.position.set(-0.08, monitorBaseY + 0.01, 0.22);
  deskGroup.add(kb);

  const mug = new THREE.Mesh(
    new THREE.CylinderGeometry(0.042, 0.038, 0.085, 12),
    new THREE.MeshStandardMaterial({ color: isHuman ? 0xfbbf24 : 0x1e293b, roughness: 0.3 })
  );
  mug.position.set(-0.56, monitorBaseY + 0.043, 0.34);
  deskGroup.add(mug);

  // Warm articulated architect desk lamp
  const lampBase = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.09, 0.028, 12), metalMat);
  lampBase.position.set(-0.74, monitorBaseY + 0.014, 0.18);
  deskGroup.add(lampBase);

  const lampArm1 = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.017, 0.24, 8), metalMat);
  lampArm1.position.set(-0.76, monitorBaseY + 0.13, 0.16);
  lampArm1.rotation.z = 0.22;
  deskGroup.add(lampArm1);

  const lampShade = new THREE.Mesh(new THREE.ConeGeometry(0.09, 0.11, 14), metalMat);
  lampShade.position.set(-0.69, monitorBaseY + 0.26, 0.2);
  lampShade.rotation.z = -0.55;
  deskGroup.add(lampShade);

  const lampBulbMat = new THREE.MeshStandardMaterial({
    color: stateStyle.color,
    emissive: new THREE.Color(visualState === 'idle' ? 0xffcf77 : stateStyle.color),
    emissiveIntensity: isStale ? 0 : Math.max(0.85, stateStyle.emissiveIntensity * 1.6),
    roughness: 0.18
  });
  const lampOrb = new THREE.Mesh(new THREE.SphereGeometry(0.062, 14, 14), lampBulbMat);
  lampOrb.position.set(-0.66, monitorBaseY + 0.22, 0.21);
  tagPickable(lampOrb);
  deskGroup.add(lampOrb);

  if (sensitiveIsolated && !isReception) {
    const shield = new THREE.Mesh(
      new THREE.BoxGeometry(0.028, 0.48, deskD + 0.04),
      new THREE.MeshPhysicalMaterial({
        color: 0xfde68a,
        transparent: true,
        opacity: 0.2,
        roughness: 0.1,
        metalness: 0.2
      })
    );
    shield.position.set(-deskW / 2 - 0.02, deskH + 0.22, 0.26);
    deskGroup.add(shield);
  }

  // Ergonomic Office Chair (positioned cleanly behind seated staff, tucked slightly back for standing receptionist)
  const chairZ = isReception ? -0.52 : -0.34;
  const chairMat = new THREE.MeshStandardMaterial({
    color: isStale ? 0x52525b : persona.chairColor,
    roughness: 0.48
  });
  const chairSeat = new THREE.Mesh(new THREE.BoxGeometry(0.54, 0.075, 0.5), chairMat);
  chairSeat.position.set(-0.08, 0.37, chairZ);
  chairSeat.castShadow = true;
  tagPickable(chairSeat);
  deskGroup.add(chairSeat);
  characterMeshes.push({ mesh: chairSeat, activeColor: persona.chairColor });

  const chairBack = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.6, 0.075), chairMat);
  chairBack.position.set(-0.08, 0.7, chairZ - 0.21);
  chairBack.castShadow = true;
  tagPickable(chairBack);
  deskGroup.add(chairBack);
  characterMeshes.push({ mesh: chairBack, activeColor: persona.chairColor });

  const chairPedestal = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.05, 0.35, 10), metalMat);
  chairPedestal.position.set(-0.08, 0.18, chairZ);
  deskGroup.add(chairPedestal);

  const chairBase = new THREE.Mesh(new THREE.CylinderGeometry(0.25, 0.27, 0.038, 6), metalMat);
  chairBase.position.set(-0.08, 0.02, chairZ);
  deskGroup.add(chairBase);

  const deskHitBox = new THREE.Mesh(
    new THREE.BoxGeometry(deskW + 0.2, 0.95, 1.3),
    new THREE.MeshBasicMaterial({ visible: false })
  );
  deskHitBox.position.set(0, 0.48, 0.15);
  tagPickable(deskHitBox);
  deskGroup.add(deskHitBox);

  // =========================================================================
  // ANATOMICAL PIXAR-STYLE ARTICULATED HUMAN EMPLOYEE FIGURE
  // =========================================================================
  actorRoot.position.copy(seatWorldPos);

  const standingDefault = Boolean(isReception && persona.standingDefault);
  const baseUpperSeatedY = 0.78;   // Pelvis/waist sits comfortably on chair, chest & head high above 0.56 desk!
  const baseUpperStandingY = 0.98; // Full graceful 1.68m standing stature!
  const upperBody = new THREE.Group();
  upperBody.position.set(0, standingDefault ? baseUpperStandingY : baseUpperSeatedY, 0);
  actorRoot.add(upperBody);

  const primaryMat = new THREE.MeshStandardMaterial({
    color: isStale ? 0x64748b : persona.primaryColor,
    roughness: 0.46
  });
  const innerMat = new THREE.MeshStandardMaterial({
    color: isStale ? 0x7b8594 : persona.innerColor,
    roughness: 0.44
  });
  const pantsMat = new THREE.MeshStandardMaterial({
    color: isStale ? 0x475569 : persona.pantsColor,
    roughness: 0.62
  });
  const skinSolidMat = new THREE.MeshStandardMaterial({
    color: isStale ? 0x9aa3b0 : persona.skinColor,
    roughness: 0.5
  });
  const shoeMat = new THREE.MeshStandardMaterial({
    color: isStale ? 0x3f4652 : 0x161922,
    roughness: 0.35,
    metalness: 0.2
  });

  // 1. Sculpted Pelvis & Hips
  const hips = new THREE.Mesh(
    new THREE.CylinderGeometry(persona.gender === 'female' ? 0.14 : 0.155, 0.16, 0.14, 16),
    pantsMat
  );
  hips.scale.set(1.12, 1, 0.78);
  hips.position.set(0, -0.22, 0);
  hips.castShadow = true;
  tagPickable(hips);
  upperBody.add(hips);
  characterMeshes.push({ mesh: hips, activeColor: persona.pantsColor });

  // 2. Tailored Tapered Chest/Waist Torso + Broad Sculpted Shoulders
  const shoulderW = persona.gender === 'female' ? 0.175 : 0.205;
  const waistW = persona.gender === 'female' ? 0.125 : 0.15;
  const chest = new THREE.Mesh(
    new THREE.CylinderGeometry(shoulderW, waistW, 0.44, 18),
    primaryMat
  );
  chest.scale.set(1.1, 1, 0.72);
  chest.position.set(0, 0.04, 0);
  chest.castShadow = true;
  tagPickable(chest);
  upperBody.add(chest);
  characterMeshes.push({ mesh: chest, activeColor: persona.primaryColor });

  // Rounded Shoulder Caps (eliminates boxy peg look!)
  const shoulderCapGeo = new THREE.SphereGeometry(0.088, 12, 10);
  for (const sx of [-1, 1]) {
    const cap = new THREE.Mesh(shoulderCapGeo, primaryMat);
    cap.position.set(sx * (shoulderW + 0.015), 0.21, 0);
    cap.castShadow = true;
    upperBody.add(cap);
    characterMeshes.push({ mesh: cap, activeColor: persona.primaryColor });
  }

  // 3. Role-Authentic Tailored Clothing Details (Lapels, Collars, Lab Coats, Hoodies, Ties, Lanyards)
  if (persona.outfitStyle === 'exec_suit' || persona.outfitStyle === 'blazer' || persona.outfitStyle === 'reception_blazer') {
    // Crisp inner V-neck blouse/shirt
    const innerFront = new THREE.Mesh(new THREE.BoxGeometry(0.115, 0.26, 0.04), innerMat);
    innerFront.position.set(0, 0.11, 0.125);
    upperBody.add(innerFront);
    characterMeshes.push({ mesh: innerFront, activeColor: persona.innerColor });

    // Sculpted left & right jacket lapels
    for (const sx of [-1, 1]) {
      const lapel = new THREE.Mesh(new THREE.BoxGeometry(0.068, 0.25, 0.032), primaryMat);
      lapel.position.set(sx * 0.068, 0.11, 0.135);
      lapel.rotation.z = sx * -0.18;
      upperBody.add(lapel);
      characterMeshes.push({ mesh: lapel, activeColor: persona.primaryColor });
    }

    if (persona.outfitStyle === 'exec_suit') {
      // Gold executive silk tie + pocket square
      const tieMat = new THREE.MeshStandardMaterial({
        color: isStale ? 0x64748b : persona.accentColor,
        roughness: 0.3,
        metalness: 0.35
      });
      const tie = new THREE.Mesh(new THREE.BoxGeometry(0.044, 0.23, 0.035), tieMat);
      tie.position.set(0, 0.08, 0.145);
      upperBody.add(tie);
      characterMeshes.push({ mesh: tie, activeColor: persona.accentColor });
    } else if (persona.outfitStyle === 'reception_blazer' && !isStale) {
      // Delicate gold pendant necklace on 1F Receptionist
      const neckArc = new THREE.Mesh(
        new THREE.TorusGeometry(0.056, 0.008, 8, 16, Math.PI),
        new THREE.MeshStandardMaterial({ color: 0xfde047, metalness: 0.7, roughness: 0.2 })
      );
      neckArc.rotation.z = Math.PI;
      neckArc.position.set(0, 0.24, 0.115);
      upperBody.add(neckArc);
    }
  } else if (persona.outfitStyle === 'design_jacket') {
    // Modern studio open cardigan/jacket with bright accent tee and lanyard badge
    const innerTop = new THREE.Mesh(new THREE.BoxGeometry(0.135, 0.36, 0.045), innerMat);
    innerTop.position.set(0, 0.05, 0.125);
    upperBody.add(innerTop);
    characterMeshes.push({ mesh: innerTop, activeColor: persona.innerColor });

    for (const sx of [-1, 1]) {
      const lapel = new THREE.Mesh(new THREE.BoxGeometry(0.075, 0.34, 0.032), primaryMat);
      lapel.position.set(sx * 0.088, 0.04, 0.138);
      upperBody.add(lapel);
      characterMeshes.push({ mesh: lapel, activeColor: persona.primaryColor });
    }

    if (!isStale) {
      const badge = new THREE.Mesh(
        new THREE.BoxGeometry(0.052, 0.074, 0.018),
        new THREE.MeshStandardMaterial({ color: persona.accentColor, roughness: 0.3 })
      );
      badge.position.set(0.015, 0.01, 0.155);
      upperBody.add(badge);
      for (const sx of [-1, 1]) {
        const strap = new THREE.Mesh(
          new THREE.BoxGeometry(0.012, 0.2, 0.015),
          new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.4 })
        );
        strap.position.set(sx * 0.032, 0.14, 0.15);
        strap.rotation.z = sx * 0.16;
        upperBody.add(strap);
      }
    }
  } else if (persona.outfitStyle === 'tech_hoodie') {
    // Cozy sculpted hoodie collar behind neck + glowing </> chest emblem (matching Algorithm 00:25!)
    const hoodRing = new THREE.Mesh(new THREE.TorusGeometry(0.11, 0.042, 10, 18), primaryMat);
    hoodRing.rotation.x = Math.PI / 2 + 0.25;
    hoodRing.position.set(0, 0.255, -0.025);
    upperBody.add(hoodRing);
    characterMeshes.push({ mesh: hoodRing, activeColor: persona.primaryColor });

    if (!isStale) {
      const emblem = new THREE.Mesh(
        new THREE.BoxGeometry(0.125, 0.068, 0.026),
        new THREE.MeshStandardMaterial({
          color: persona.accentColor,
          emissive: persona.accentColor,
          emissiveIntensity: 1.35,
          roughness: 0.25
        })
      );
      emblem.position.set(0, 0.07, 0.148);
      upperBody.add(emblem);
    }
  } else {
    // Smart collared office shirt + tie/cardigan trim
    const collar = new THREE.Mesh(new THREE.CylinderGeometry(0.088, 0.095, 0.055, 14), innerMat);
    collar.position.set(0, 0.255, 0.01);
    upperBody.add(collar);
    characterMeshes.push({ mesh: collar, activeColor: persona.innerColor });

    if (persona.gender === 'male' && !isStale) {
      const tie = new THREE.Mesh(
        new THREE.BoxGeometry(0.042, 0.22, 0.028),
        new THREE.MeshStandardMaterial({ color: persona.accentColor, roughness: 0.4 })
      );
      tie.position.set(0, 0.09, 0.142);
      upperBody.add(tie);
    }
  }

  // 4. Anatomical Neck
  const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.054, 0.062, 0.12, 12), skinSolidMat);
  neck.position.set(0, 0.305, 0.005);
  upperBody.add(neck);
  characterMeshes.push({ mesh: neck, activeColor: persona.skinColor });

  // 5. Expressive Pixar Sculpted Head with Painted Portrait Face Texture!
  const headGroup = new THREE.Group();
  headGroup.position.set(0, 0.485, 0.015);
  upperBody.add(headGroup);

  const faceTex = createCharacterFaceTexture(persona, isStale);
  const headFaceMat = new THREE.MeshStandardMaterial({
    map: faceTex,
    emissive: new THREE.Color(0x2a1c14),
    emissiveIntensity: isStale ? 0 : 0.1,
    roughness: 0.48,
    metalness: 0.02
  });
  const headMesh = new THREE.Mesh(new THREE.SphereGeometry(0.188, 28, 22), headFaceMat);
  headMesh.scale.set(0.92, 1.07, 0.96);
  headMesh.castShadow = true;
  tagPickable(headMesh);
  headGroup.add(headMesh);

  // Subtle 3D sculpted ears + tiny 3D nose nub for true 3D depth at side angles!
  const earGeo = new THREE.SphereGeometry(0.036, 10, 8);
  for (const sx of [-1, 1]) {
    const ear = new THREE.Mesh(earGeo, skinSolidMat);
    ear.scale.set(0.55, 1.15, 0.8);
    ear.position.set(sx * 0.168, -0.005, 0.0);
    headGroup.add(ear);
    characterMeshes.push({ mesh: ear, activeColor: persona.skinColor });
  }
  const nose = new THREE.Mesh(new THREE.SphereGeometry(0.022, 10, 8), skinSolidMat);
  nose.scale.set(0.85, 0.95, 1.1);
  nose.position.set(0, -0.016, 0.178);
  headGroup.add(nose);
  characterMeshes.push({ mesh: nose, activeColor: persona.skinColor });

  // Eyeglasses (positioned crisply over painted eyes!)
  if (persona.glasses !== 'none' && !isStale) {
    const frameColor =
      persona.glasses === 'gold'
        ? 0xd9a74a
        : persona.glasses === 'tortoise'
          ? 0x5c361d
          : 0x1e2432;
    const frameMat = new THREE.MeshStandardMaterial({
      color: frameColor,
      roughness: 0.25,
      metalness: persona.glasses === 'gold' ? 0.78 : 0.45
    });
    for (const gx of [-0.062, 0.062]) {
      const ring = new THREE.Mesh(new THREE.TorusGeometry(0.044, 0.007, 8, 20), frameMat);
      ring.position.set(gx, 0.008, 0.184);
      headGroup.add(ring);
    }
    const bridge = new THREE.Mesh(new THREE.BoxGeometry(0.038, 0.008, 0.008), frameMat);
    bridge.position.set(0, 0.014, 0.188);
    headGroup.add(bridge);
  }

  // Sculpted Forehead-Clear Hair
  const hairMat = new THREE.MeshStandardMaterial({
    color: isStale ? 0x52525b : persona.hairColor,
    roughness: 0.65
  });
  addHairStyle(headGroup, persona, hairMat, characterMeshes);

  // 6. Two-Segment Articulated Arms (Upper Arm + Elbow Forearm + Skin-Toned Hands!)
  const createArticulatedArm = (side: -1 | 1) => {
    const shoulderPivot = new THREE.Group();
    shoulderPivot.position.set(side * (shoulderW + 0.045), 0.205, 0.01);

    const upperArm = new THREE.Mesh(new THREE.CapsuleGeometry(0.048, 0.18, 6, 10), primaryMat);
    upperArm.position.set(0, -0.11, 0);
    upperArm.castShadow = true;
    shoulderPivot.add(upperArm);
    characterMeshes.push({ mesh: upperArm, activeColor: persona.primaryColor });

    const forearmPivot = new THREE.Group();
    forearmPivot.position.set(0, -0.22, 0);
    shoulderPivot.add(forearmPivot);

    const forearm = new THREE.Mesh(new THREE.CapsuleGeometry(0.042, 0.17, 6, 10), primaryMat);
    forearm.position.set(0, -0.1, 0);
    forearm.castShadow = true;
    forearmPivot.add(forearm);
    characterMeshes.push({ mesh: forearm, activeColor: persona.primaryColor });

    const hand = new THREE.Mesh(new THREE.SphereGeometry(0.044, 10, 10), skinSolidMat);
    hand.scale.set(0.92, 1.08, 0.78);
    hand.position.set(0, -0.22, 0.01);
    forearmPivot.add(hand);
    characterMeshes.push({ mesh: hand, activeColor: persona.skinColor });

    upperBody.add(shoulderPivot);
    return { shoulderPivot, forearmPivot };
  };

  const leftArm = createArticulatedArm(-1);
  const rightArm = createArticulatedArm(1);

  // Sleek illuminated handheld tablet / clipboard (visible when standing to collaborate or present!)
  const handTablet = new THREE.Mesh(
    new THREE.BoxGeometry(0.22, 0.16, 0.018),
    new THREE.MeshStandardMaterial({
      color: 0x0f172a,
      emissive: 0x38bdf8,
      emissiveIntensity: 0.45,
      roughness: 0.25,
      metalness: 0.6
    })
  );
  handTablet.position.set(0, -0.24, 0.06);
  handTablet.rotation.x = -0.7;
  handTablet.visible = standingDefault;
  rightArm.forearmPivot.add(handTablet);

  // 7. Two-Segment Articulated Legs (Thigh + Knee Pivot + Calf + Shoes!)
  const createArticulatedLeg = (side: -1 | 1) => {
    const hipPivot = new THREE.Group();
    hipPivot.position.set(side * 0.088, -0.28, 0);

    const thigh = new THREE.Mesh(new THREE.CapsuleGeometry(0.056, 0.22, 6, 10), pantsMat);
    thigh.position.set(0, -0.14, 0);
    thigh.castShadow = true;
    hipPivot.add(thigh);
    characterMeshes.push({ mesh: thigh, activeColor: persona.pantsColor });

    const kneePivot = new THREE.Group();
    kneePivot.position.set(0, -0.29, 0);
    hipPivot.add(kneePivot);

    const calf = new THREE.Mesh(new THREE.CapsuleGeometry(0.048, 0.24, 6, 10), pantsMat);
    calf.position.set(0, -0.15, 0);
    calf.castShadow = true;
    kneePivot.add(calf);
    characterMeshes.push({ mesh: calf, activeColor: persona.pantsColor });

    const shoe = new THREE.Mesh(new THREE.BoxGeometry(0.095, 0.068, 0.175), shoeMat);
    shoe.position.set(0, -0.32, 0.04);
    shoe.castShadow = true;
    kneePivot.add(shoe);

    upperBody.add(hipPivot);
    return { hipPivot, kneePivot };
  };

  const leftLeg = createArticulatedLeg(-1);
  const rightLeg = createArticulatedLeg(1);

  // Generous clickable actor hitbox
  const actorHitBox = new THREE.Mesh(
    new THREE.BoxGeometry(0.84, 1.85, 0.84),
    new THREE.MeshBasicMaterial({ visible: false })
  );
  actorHitBox.position.set(0, 0.94, 0);
  tagPickable(actorHitBox);
  actorRoot.add(actorHitBox);

  // Floor status pulse ring
  const pulseRing = new THREE.Mesh(
    new THREE.RingGeometry(0.46, 0.56, 32),
    new THREE.MeshBasicMaterial({
      color: stateStyle.color,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.5
    })
  );
  pulseRing.rotation.x = -Math.PI / 2;
  pulseRing.position.set(0, 0.025, 0);
  pulseRing.visible = !isStale && visualState !== 'idle';
  actorRoot.add(pulseRing);

  // Dedicated Project Spotlight Ring (lights up vibrantly when user filters by a Project!)
  const projectRing = new THREE.Mesh(
    new THREE.RingGeometry(0.62, 0.82, 36),
    new THREE.MeshBasicMaterial({
      color: 0x10e898,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.88
    })
  );
  projectRing.rotation.x = -Math.PI / 2;
  projectRing.position.set(0, 0.036, 0);
  projectRing.visible = false;
  actorRoot.add(projectRing);

  const selectionRing = new THREE.Mesh(
    new THREE.RingGeometry(0.56, 0.68, 32),
    new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.94
    })
  );
  selectionRing.rotation.x = -Math.PI / 2;
  selectionRing.position.set(0, 0.032, 0);
  selectionRing.visible = false;
  actorRoot.add(selectionRing);

  const hoverRing = new THREE.Mesh(
    new THREE.RingGeometry(0.52, 0.62, 32),
    new THREE.MeshBasicMaterial({
      color: 0xf8fafc,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.55
    })
  );
  hoverRing.rotation.x = -Math.PI / 2;
  hoverRing.position.set(0, 0.028, 0);
  hoverRing.visible = false;
  actorRoot.add(hoverRing);

  const rig: CharacterRig = {
    actorRoot,
    upperBody,
    headGroup,
    leftArmPivot: leftArm.shoulderPivot,
    rightArmPivot: rightArm.shoulderPivot,
    leftForearmPivot: leftArm.forearmPivot,
    rightForearmPivot: rightArm.forearmPivot,
    leftLegPivot: leftLeg.hipPivot,
    rightLegPivot: rightLeg.hipPivot,
    leftKneePivot: leftLeg.kneePivot,
    rightKneePivot: rightLeg.kneePivot,
    handTablet,
    pulseRing,
    projectRing,
    phaseOffset: outfitIndex * 1.37,
    baseSeatPos: seatWorldPos.clone(),
    baseSeatRotY: 0,
    baseUpperSeatedY,
    baseUpperStandingY,
    baseCalloutY: standingDefault ? 2.66 : 2.52,
    standingDefault
  };

  return {
    deskGroup,
    actorRoot,
    pickables,
    monitorScreenMat,
    lampBulbMat,
    headFaceMat,
    selectionRing,
    hoverRing,
    characterMeshes,
    persona,
    rig
  };
}

/** Cute white-and-cyan 3D AI Companion Robot */
function createCompanionRobot(): THREE.Group {
  const g = new THREE.Group();
  const shellMat = new THREE.MeshStandardMaterial({
    color: 0xf1f5f9,
    roughness: 0.22,
    metalness: 0.35
  });
  const darkJointMat = new THREE.MeshStandardMaterial({
    color: 0x1e293b,
    roughness: 0.35,
    metalness: 0.6
  });
  const cyanGlowMat = new THREE.MeshStandardMaterial({
    color: 0x38bdf8,
    emissive: 0x22f3e6,
    emissiveIntensity: 1.8
  });

  const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.18, 0.28, 8, 14), shellMat);
  body.position.y = 0.72;
  body.castShadow = true;
  g.add(body);

  const chestCore = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.04, 16), cyanGlowMat);
  chestCore.rotation.x = Math.PI / 2;
  chestCore.position.set(0, 0.76, 0.17);
  g.add(chestCore);

  const head = new THREE.Mesh(new THREE.SphereGeometry(0.2, 18, 16), shellMat);
  head.scale.set(1.1, 0.94, 0.95);
  head.position.y = 1.14;
  head.castShadow = true;
  g.add(head);

  const visor = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.14, 0.06), darkJointMat);
  visor.position.set(0, 1.14, 0.16);
  g.add(visor);

  for (const ex of [-0.065, 0.065]) {
    const eye = new THREE.Mesh(new THREE.SphereGeometry(0.032, 10, 10), cyanGlowMat);
    eye.position.set(ex, 1.15, 0.19);
    g.add(eye);
  }

  for (const sx of [-1, 1]) {
    const arm = new THREE.Mesh(new THREE.CapsuleGeometry(0.045, 0.22, 6, 10), shellMat);
    arm.position.set(sx * 0.24, 0.74, 0.05);
    arm.rotation.z = sx * 0.3;
    arm.rotation.x = sx === 1 ? -0.65 : -0.15;
    g.add(arm);

    const leg = new THREE.Mesh(new THREE.CapsuleGeometry(0.052, 0.28, 6, 10), darkJointMat);
    leg.position.set(sx * 0.09, 0.28, 0);
    g.add(leg);
  }
  return g;
}

/** 5F Illuminated 4-Gate Automated Quality Pipeline (compact & sleek on right-center so 5F staff stay 100% unobstructed!) */
function createFourGatePipeline(): THREE.Group {
  const g = new THREE.Group();
  const trackMat = new THREE.MeshStandardMaterial({
    color: 0x1e293b,
    roughness: 0.38,
    metalness: 0.7
  });
  const base = new THREE.Mesh(new THREE.BoxGeometry(5.1, 0.34, 0.84), trackMat);
  base.position.set(0, 0.17, 0);
  base.castShadow = true;
  g.add(base);

  const belt = new THREE.Mesh(
    new THREE.BoxGeometry(4.9, 0.04, 0.56),
    new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.65 })
  );
  belt.position.set(0, 0.36, 0);
  g.add(belt);

  const gates = [
    { label: '单元测试', color: 0x10e898, hex: '#10e898', x: -1.8 },
    { label: 'Lint', color: 0x22d3ee, hex: '#22d3ee', x: -0.6 },
    { label: '类型检查', color: 0x38bdf8, hex: '#38bdf8', x: 0.6 },
    { label: 'Diff审查', color: 0xa855f7, hex: '#a855f7', x: 1.8 }
  ];

  for (const gate of gates) {
    const archGroup = new THREE.Group();
    archGroup.position.set(gate.x, 0.36, 0);

    const glowMat = new THREE.MeshStandardMaterial({
      color: gate.color,
      emissive: gate.color,
      emissiveIntensity: 1.85,
      roughness: 0.2
    });
    const frameMat = new THREE.MeshStandardMaterial({
      color: 0x1e293b,
      roughness: 0.3,
      metalness: 0.75
    });

    for (const sz of [-0.36, 0.36]) {
      const pillar = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.86, 0.12), frameMat);
      pillar.position.set(0, 0.43, sz);
      archGroup.add(pillar);
      const neonStrip = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.78, 0.045), glowMat);
      neonStrip.position.set(0, 0.43, sz > 0 ? sz - 0.05 : sz + 0.05);
      archGroup.add(neonStrip);
    }
    const topBar = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.12, 0.84), frameMat);
    topBar.position.set(0, 0.88, 0);
    archGroup.add(topBar);
    const topNeon = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.045, 0.78), glowMat);
    topNeon.position.set(0, 0.81, 0);
    archGroup.add(topNeon);

    const checkOrb = new THREE.Mesh(new THREE.SphereGeometry(0.1, 12, 12), glowMat);
    checkOrb.position.set(0, 1.15, 0);
    archGroup.add(checkOrb);

    const labelSp = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: createGateArchLabelTexture(gate.label, gate.hex),
        transparent: true,
        depthWrite: false
      })
    );
    labelSp.scale.set(0.96, 0.27, 1);
    labelSp.position.set(0, 1.24, 0);
    archGroup.add(labelSp);

    g.add(archGroup);
  }

  const ticket = new THREE.Mesh(
    new THREE.BoxGeometry(0.34, 0.22, 0.04),
    new THREE.MeshStandardMaterial({
      color: 0xfef08a,
      emissive: 0xfbbf24,
      emissiveIntensity: 1.9
    })
  );
  ticket.name = 'gate-pipeline-ticket';
  ticket.position.set(0, 0.62, 0);
  g.add(ticket);

  return g;
}

/** 5F Plush Beanbag Poufs + Yoga Break Zone */
function createBeanbagLounge(): THREE.Group {
  const g = new THREE.Group();
  const poufs: Array<[number, number, number]> = [
    [-0.58, 0.05, 0xf472b6],
    [0.58, -0.05, 0x2dd4bf]
  ];
  for (const [px, pz, col] of poufs) {
    const pouf = new THREE.Mesh(
      new THREE.SphereGeometry(0.5, 18, 14),
      new THREE.MeshStandardMaterial({ color: col, roughness: 0.82 })
    );
    pouf.scale.set(1.15, 0.66, 1.05);
    pouf.position.set(px, 0.32, pz);
    pouf.castShadow = true;
    g.add(pouf);
  }

  const matMesh = new THREE.Mesh(
    new THREE.BoxGeometry(1.38, 0.025, 0.56),
    new THREE.MeshStandardMaterial({ color: 0xa855f7, roughness: 0.85 })
  );
  matMesh.position.set(0, 0.02, 0.85);
  g.add(matMesh);
  return g;
}

/** Product & Design Studio: UX Prototype Display Stand & Sticky-Note Color Board */
function createProductDesignStudio(): THREE.Group {
  const g = new THREE.Group();
  const standMat = new THREE.MeshStandardMaterial({ color: 0x334155, metalness: 0.5, roughness: 0.35 });
  const desk = new THREE.Mesh(
    new THREE.BoxGeometry(1.5, 0.58, 0.62),
    new THREE.MeshStandardMaterial({ color: 0xe7dfd5, roughness: 0.45 })
  );
  desk.position.y = 0.29;
  desk.castShadow = true;
  g.add(desk);

  // Angled wireframe prototype display board
  const frame = new THREE.Mesh(new THREE.BoxGeometry(0.92, 0.62, 0.05), standMat);
  frame.position.set(-0.18, 0.94, -0.06);
  frame.rotation.x = -0.14;
  g.add(frame);

  const canvasBoard = new THREE.Mesh(
    new THREE.PlaneGeometry(0.84, 0.54),
    new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.25 })
  );
  canvasBoard.position.set(-0.18, 0.94, -0.03);
  canvasBoard.rotation.x = -0.14;
  g.add(canvasBoard);

  // Colorful UI sticky cards on board
  const noteColors = [0x10e898, 0x38bdf8, 0xfbbf24, 0xf472b6];
  noteColors.forEach((col, i) => {
    const note = new THREE.Mesh(
      new THREE.BoxGeometry(0.15, 0.14, 0.014),
      new THREE.MeshStandardMaterial({
        color: col,
        emissive: col,
        emissiveIntensity: 0.45,
        roughness: 0.3
      })
    );
    note.position.set(-0.44 + i * 0.18, 0.98 - (i % 2) * 0.12, -0.015);
    note.rotation.x = -0.14;
    g.add(note);
  });

  // Design tablet on the right side of the studio desk
  const tablet = new THREE.Mesh(
    new THREE.BoxGeometry(0.36, 0.025, 0.26),
    new THREE.MeshStandardMaterial({ color: 0x1e293b, metalness: 0.4, roughness: 0.3 })
  );
  tablet.position.set(0.46, 0.6, 0.06);
  tablet.rotation.y = -0.22;
  g.add(tablet);

  return g;
}

/** Lush sculpted indoor / rooftop bonsai tree */
export function createBonsaiPlanter(scale = 1): THREE.Group {
  const g = new THREE.Group();
  const pot = new THREE.Mesh(
    new THREE.CylinderGeometry(0.28 * scale, 0.2 * scale, 0.34 * scale, 14),
    new THREE.MeshStandardMaterial({ color: 0x6b4228, roughness: 0.65 })
  );
  pot.position.y = 0.17 * scale;
  pot.castShadow = true;
  g.add(pot);

  const trunk = new THREE.Mesh(
    new THREE.CylinderGeometry(0.055 * scale, 0.085 * scale, 0.55 * scale, 8),
    new THREE.MeshStandardMaterial({ color: 0x4a2e1a, roughness: 0.85 })
  );
  trunk.position.set(0, 0.52 * scale, 0);
  trunk.rotation.z = 0.12;
  g.add(trunk);

  const leafColors = [0x15803d, 0x16a34a, 0x22c55e];
  const clusters: Array<[number, number, number, number]> = [
    [0, 0.88, 0, 0.32],
    [-0.22, 0.78, 0.1, 0.24],
    [0.24, 0.82, -0.08, 0.25],
    [0.05, 1.06, -0.04, 0.22]
  ];
  clusters.forEach(([x, y, z, r], i) => {
    const puff = new THREE.Mesh(
      new THREE.SphereGeometry(r * scale, 14, 12),
      new THREE.MeshStandardMaterial({ color: leafColors[i % leafColors.length], roughness: 0.72 })
    );
    puff.scale.set(1.15, 0.82, 1.1);
    puff.position.set(x * scale, y * scale, z * scale);
    puff.castShadow = true;
    g.add(puff);
  });
  return g;
}

function createBookshelf(): THREE.Group {
  const g = new THREE.Group();
  const wood = new THREE.MeshStandardMaterial({ color: 0x7c4e2d, roughness: 0.55 });
  const frame = new THREE.Mesh(new THREE.BoxGeometry(1.5, 2.05, 0.38), wood);
  frame.position.y = 1.03;
  frame.castShadow = true;
  g.add(frame);

  const colors = [0xef4444, 0x3b82f6, 0x10e898, 0xfbbf24, 0xa855f7, 0xff3b8d, 0x22d3ee];
  for (let shelf = 0; shelf < 4; shelf++) {
    const sy = 0.24 + shelf * 0.46;
    for (let b = 0; b < 7; b++) {
      const bh = 0.24 + ((shelf * 7 + b) % 3) * 0.05;
      const book = new THREE.Mesh(
        new THREE.BoxGeometry(0.13, bh, 0.25),
        new THREE.MeshStandardMaterial({
          color: colors[(shelf * 3 + b) % colors.length],
          roughness: 0.5
        })
      );
      book.position.set(-0.52 + b * 0.175, sy + bh / 2, 0.08);
      g.add(book);
    }
  }
  return g;
}

function createServerRack(): THREE.Group {
  const g = new THREE.Group();
  const rack = new THREE.Mesh(
    new THREE.BoxGeometry(0.95, 2.2, 0.75),
    new THREE.MeshStandardMaterial({ color: 0x111827, roughness: 0.35, metalness: 0.65 })
  );
  rack.position.y = 1.1;
  rack.castShadow = true;
  g.add(rack);

  for (let i = 0; i < 8; i++) {
    const y = 0.26 + i * 0.24;
    const led = new THREE.Mesh(
      new THREE.BoxGeometry(0.62, 0.044, 0.03),
      new THREE.MeshStandardMaterial({
        color: i % 2 === 0 ? 0x10e898 : 0x38bdf8,
        emissive: i % 2 === 0 ? 0x10e898 : 0x38bdf8,
        emissiveIntensity: 1.5
      })
    );
    led.position.set(0, y, 0.39);
    g.add(led);
  }
  return g;
}

function createExecutiveConferenceTable(): THREE.Group {
  const g = new THREE.Group();
  const wood = new THREE.MeshStandardMaterial({ color: 0x6e4226, roughness: 0.32, metalness: 0.12 });
  const baseMat = new THREE.MeshStandardMaterial({ color: 0x1f2430, roughness: 0.35, metalness: 0.68 });

  const top = new THREE.Mesh(new THREE.CylinderGeometry(1.32, 1.32, 0.08, 32), wood);
  top.scale.set(1.5, 1, 0.78);
  top.position.y = 0.54;
  top.castShadow = true;
  top.receiveShadow = true;
  g.add(top);

  const inlay = new THREE.Mesh(
    new THREE.RingGeometry(0.34, 0.42, 32),
    new THREE.MeshStandardMaterial({
      color: 0xffd67d,
      emissive: 0xff9f2e,
      emissiveIntensity: 1.4,
      side: THREE.DoubleSide
    })
  );
  inlay.rotation.x = -Math.PI / 2;
  inlay.position.y = 0.586;
  g.add(inlay);

  for (const px of [-0.88, 0.88]) {
    const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.21, 0.52, 16), baseMat);
    leg.position.set(px, 0.26, 0);
    g.add(leg);
  }
  return g;
}

/**
 * Populates floor-specific cinematic decor with 100% clear foreground sightlines for all active staff,
 * plus live PostgreSQL project progress rendered directly onto every floor's glowing back wallboard!
 */
export function createFloorDecor(
  theme: FloorTheme,
  floorProjects: FloorWallProjectInfo[] = [],
  workOrderStats?: FloorWorkOrderStats | null
): { group: THREE.Group; wallBoardMat: THREE.MeshStandardMaterial; holoChartMat?: THREE.MeshBasicMaterial } {
  const g = new THREE.Group();
  const { slabW, slabD, floorH } = BUILDING_DIMS;
  const backZ = -slabD / 2 + 0.2;

  const isLobby = theme.spaceRole === 'lobby';
  const rugW = isLobby ? 4.4 : slabW - 2.2;
  const rugD = isLobby ? slabD - 0.8 : slabD - 2.2;
  const rug = new THREE.Mesh(
    new THREE.BoxGeometry(rugW, 0.025, rugD),
    new THREE.MeshStandardMaterial({ color: theme.rugHex, roughness: 0.85 })
  );
  rug.position.set(0, 0.014, isLobby ? 0.55 : 0.15);
  rug.receiveShadow = true;
  g.add(rug);

  // Luminous back wall display elevated into upper open wall zone ABOVE employee nameplates!
  const boardTex = createWallBoardTexture(theme, floorProjects, workOrderStats);
  const wallBoardMat = new THREE.MeshStandardMaterial({
    map: boardTex,
    emissive: new THREE.Color(0xffffff),
    emissiveMap: boardTex,
    emissiveIntensity: 0.52,
    roughness: 0.28
  });
  const board = new THREE.Mesh(new THREE.PlaneGeometry(4.45, 1.38), wallBoardMat);
  board.position.set(0, 2.18, backZ + 0.05);
  g.add(board);

  let holoChartMat: THREE.MeshBasicMaterial | undefined;

  // Warm tungsten ceiling light bars
  const ceilingY = floorH - 0.32;
  const stripMat = new THREE.MeshStandardMaterial({
    color: 0xfff3d6,
    emissive: 0xffd28a,
    emissiveIntensity: 1.65
  });
  for (const lx of [-3.6, 0, 3.6]) {
    const strip = new THREE.Mesh(new THREE.BoxGeometry(2.2, 0.055, 0.24), stripMat);
    strip.position.set(lx, ceilingY, 0.45);
    g.add(strip);
  }

  const pLeft = createBonsaiPlanter(isLobby ? 1.15 : 0.88);
  pLeft.position.set(-slabW / 2 + 0.85, 0, -slabD / 2 + 0.85);
  g.add(pLeft);

  const pRight = createBonsaiPlanter(isLobby ? 1.15 : 0.88);
  pRight.position.set(slabW / 2 - 0.85, 0, -slabD / 2 + 0.85);
  g.add(pRight);

  if (theme.spaceRole === 'executive') {
    // Executive suite: low conference table + hologram & companion robot placed gracefully to right-front
    const confTable = createExecutiveConferenceTable();
    confTable.position.set(-0.2, 0, 2.15);
    g.add(confTable);

    const holoTex = createHoloChartTexture(workOrderStats);
    holoChartMat = new THREE.MeshBasicMaterial({
      map: holoTex,
      transparent: true,
      side: THREE.DoubleSide,
      depthWrite: false
    });
    const holoPanel = new THREE.Mesh(new THREE.PlaneGeometry(1.16, 0.72), holoChartMat);
    // Shifted right-front cleanly clear of the central executive back wallboard
    holoPanel.position.set(4.55, 1.08, 2.05);
    holoPanel.rotation.y = -0.38;
    holoPanel.name = 'holo-chart-panel';
    g.add(holoPanel);

    const robot = createCompanionRobot();
    robot.position.set(3.35, 0, 2.0);
    robot.rotation.y = -0.62;
    robot.name = 'companion-robot';
    g.add(robot);

    // Flanking warm executive pendant lamps (avoiding x=0 so central back wallboard stays 100% unobstructed)
    for (const px of [-2.9, 2.9]) {
      const cord = new THREE.Mesh(
        new THREE.CylinderGeometry(0.016, 0.016, 0.44, 6),
        new THREE.MeshStandardMaterial({ color: 0x18181b })
      );
      cord.position.set(px, ceilingY - 0.22, 1.7);
      g.add(cord);
      const dome = new THREE.Mesh(
        new THREE.ConeGeometry(0.28, 0.2, 16),
        new THREE.MeshStandardMaterial({
          color: 0xd97706,
          emissive: 0xffb347,
          emissiveIntensity: 1.25,
          metalness: 0.5,
          roughness: 0.25
        })
      );
      dome.position.set(px, ceilingY - 0.46, 1.7);
      g.add(dome);
    }
    const shelf = createBookshelf();
    shelf.position.set(4.9, 0, backZ + 0.26);
    g.add(shelf);
  } else if (theme.spaceRole === 'qa') {
    // QA: 4-Gate Quality Pipeline shifted right & forward clear of the central back wallboard
    const pipeline = createFourGatePipeline();
    pipeline.position.set(3.55, 0, 0.72);
    pipeline.scale.set(0.86, 0.86, 0.86);
    g.add(pipeline);

    const lounge = createBeanbagLounge();
    lounge.position.set(4.65, 0, 2.45);
    g.add(lounge);
  } else if (theme.spaceRole === 'product') {
    // Product & Design: dual bookshelves + UX prototype studio table tucked to front-right corner
    const s1 = createBookshelf();
    s1.position.set(-4.65, 0, backZ + 0.26);
    g.add(s1);
    const s2 = createBookshelf();
    s2.position.set(4.65, 0, backZ + 0.26);
    g.add(s2);

    const studio = createProductDesignStudio();
    studio.position.set(5.1, 0, 2.35);
    studio.rotation.y = -0.45;
    g.add(studio);
  } else if (theme.spaceRole === 'tech' || theme.spaceRole === 'ops') {
    const r1 = createServerRack();
    r1.position.set(-5.35, 0, backZ + 0.46);
    g.add(r1);
    const r2 = createServerRack();
    r2.position.set(5.35, 0, backZ + 0.46);
    g.add(r2);
  } else if (theme.spaceRole === 'operations' || theme.spaceRole === 'admin') {
    const s1 = createBookshelf();
    s1.position.set(-4.55, 0, backZ + 0.26);
    g.add(s1);
    const cabMat = new THREE.MeshStandardMaterial({ color: 0x475569, roughness: 0.4, metalness: 0.55 });
    for (let i = 0; i < 2; i++) {
      const cab = new THREE.Mesh(new THREE.BoxGeometry(0.72, 1.52, 0.56), cabMat);
      cab.position.set(4.1 + i * 0.84, 0.76, backZ + 0.38);
      cab.castShadow = true;
      g.add(cab);
    }
  } else if (theme.spaceRole === 'lobby') {
    // Decorative cyan arch framed on the left lobby alcove, never slicing the central 1F wallboard or receptionist!
    const cyanArch = new THREE.Mesh(
      new THREE.TorusGeometry(1.45, 0.04, 10, 32, Math.PI),
      new THREE.MeshStandardMaterial({
        color: 0x22f3e6,
        emissive: 0x14e8d8,
        emissiveIntensity: 1.55
      })
    );
    cyanArch.position.set(-4.35, 0.42, backZ + 0.14);
    g.add(cyanArch);

    const chairMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.62 });
    for (const zOff of [-0.75, 0.65]) {
      const armchair = new THREE.Mesh(new THREE.BoxGeometry(0.86, 0.58, 0.84), chairMat);
      armchair.position.set(3.9, 0.29, zOff);
      armchair.castShadow = true;
      g.add(armchair);
    }
    const frontPlantL = createBonsaiPlanter(1.0);
    frontPlantL.position.set(-slabW / 2 + 1.0, 0, slabD / 2 - 0.85);
    g.add(frontPlantL);

    const frontPlantR = createBonsaiPlanter(1.0);
    frontPlantR.position.set(slabW / 2 - 1.0, 0, slabD / 2 - 0.85);
    g.add(frontPlantR);
  } else {
    const shelf = createBookshelf();
    shelf.position.set(4.75, 0, backZ + 0.26);
    g.add(shelf);
  }

  return { group: g, wallBoardMat, holoChartMat };
}

/** Panoramic glass elevator shaft & moving illuminated cab on the right exterior edge */
export function createPanoramicElevator(totalH: number, baseY: number): {
  group: THREE.Group;
  cab: THREE.Group;
  shaftX: number;
  shaftZ: number;
} {
  const { slabW, slabD } = BUILDING_DIMS;
  const shaftX = slabW / 2 + 0.78;
  const shaftZ = -slabD * 0.14;
  const group = new THREE.Group();
  group.position.set(shaftX, baseY, shaftZ);

  const railMat = new THREE.MeshStandardMaterial({
    color: 0x94a3b8,
    roughness: 0.25,
    metalness: 0.82
  });

  for (const rx of [-0.58, 0.58]) {
    for (const rz of [-0.58, 0.58]) {
      const rail = new THREE.Mesh(new THREE.BoxGeometry(0.08, totalH, 0.08), railMat);
      rail.position.set(rx, totalH / 2, rz);
      group.add(rail);
    }
  }

  const shaftGlass = new THREE.Mesh(
    new THREE.BoxGeometry(1.22, totalH, 1.22),
    new THREE.MeshPhysicalMaterial({
      color: 0xbfe3ff,
      transparent: true,
      opacity: 0.14,
      roughness: 0.08,
      metalness: 0.15,
      depthWrite: false
    })
  );
  shaftGlass.position.y = totalH / 2;
  group.add(shaftGlass);

  const cab = new THREE.Group();
  cab.position.y = 0.28;
  const cabFloor = new THREE.Mesh(
    new THREE.BoxGeometry(1.04, 0.14, 1.04),
    new THREE.MeshStandardMaterial({ color: 0x1e293b, metalness: 0.65, roughness: 0.28 })
  );
  cab.add(cabFloor);

  const cabRoof = new THREE.Mesh(
    new THREE.BoxGeometry(1.04, 0.12, 1.04),
    new THREE.MeshStandardMaterial({
      color: 0x38bdf8,
      emissive: 0x22d3ee,
      emissiveIntensity: 1.75,
      roughness: 0.2
    })
  );
  cabRoof.position.y = 1.65;
  cab.add(cabRoof);

  const cabFrame = new THREE.Mesh(
    new THREE.BoxGeometry(0.98, 1.52, 0.98),
    new THREE.MeshPhysicalMaterial({
      color: 0xe0f2fe,
      transparent: true,
      opacity: 0.24,
      roughness: 0.1,
      depthWrite: false
    })
  );
  cabFrame.position.y = 0.84;
  cab.add(cabFrame);

  group.add(cab);
  return { group, cab, shaftX, shaftZ };
}

/** Organic Pixar-style rounded leafy courtyard tree */
function createOrganicLeafyTree(scale = 1): THREE.Group {
  const g = new THREE.Group();
  const trunkMat = new THREE.MeshStandardMaterial({ color: 0x4b2f1c, roughness: 0.88 });
  const trunk = new THREE.Mesh(
    new THREE.CylinderGeometry(0.18 * scale, 0.32 * scale, 2.2 * scale, 10),
    trunkMat
  );
  trunk.position.y = 1.1 * scale;
  trunk.castShadow = true;
  g.add(trunk);

  for (const [bx, bz, rotZ] of [
    [-0.25, 0.08, 0.45],
    [0.25, -0.06, -0.42]
  ]) {
    const br = new THREE.Mesh(
      new THREE.CylinderGeometry(0.08 * scale, 0.14 * scale, 0.9 * scale, 8),
      trunkMat
    );
    br.position.set(bx * scale, 1.95 * scale, bz * scale);
    br.rotation.z = rotZ;
    g.add(br);
  }

  const greens = [0x14532d, 0x166534, 0x15803d, 0x1c7a40, 0x228b45];
  const clusters: Array<[number, number, number, number]> = [
    [0, 3.1, 0, 1.38],
    [-0.95, 2.65, 0.32, 1.05],
    [0.98, 2.75, -0.25, 1.08],
    [0.22, 2.6, 0.88, 0.96],
    [-0.28, 2.68, -0.82, 0.98],
    [0.12, 3.85, 0.08, 0.92]
  ];
  clusters.forEach(([x, y, z, r], idx) => {
    const puff = new THREE.Mesh(
      new THREE.SphereGeometry(r * scale, 16, 14),
      new THREE.MeshStandardMaterial({ color: greens[idx % greens.length], roughness: 0.78 })
    );
    puff.scale.set(1.08, 0.86, 1.04);
    puff.position.set(x * scale, y * scale, z * scale);
    puff.castShadow = true;
    puff.receiveShadow = true;
    g.add(puff);
  });

  return g;
}

function createLushShrub(scale = 1): THREE.Group {
  const g = new THREE.Group();
  const greens = [0x166534, 0x15803d, 0x228b45];
  for (let i = 0; i < 3; i++) {
    const puff = new THREE.Mesh(
      new THREE.SphereGeometry((0.46 - i * 0.06) * scale, 14, 12),
      new THREE.MeshStandardMaterial({ color: greens[i], roughness: 0.8 })
    );
    puff.position.set((i - 1) * 0.32 * scale, (0.32 + (i === 1 ? 0.1 : 0)) * scale, (i % 2) * 0.14 * scale);
    puff.castShadow = true;
    g.add(puff);
  }
  return g;
}

/** Dreamy Midnight Sky Dome, Glowing Crescent Moon, Distant Mountains & Illuminated Courtyard Terrace */
export function createExteriorEnvironment(): {
  group: THREE.Group;
  skyDomeMat: THREE.MeshBasicMaterial;
  moonSprite: THREE.Sprite;
  streetLampLights: THREE.PointLight[];
  streetLampBulbMats: THREE.MeshStandardMaterial[];
  stars: THREE.Points;
} {
  const group = new THREE.Group();
  const streetLampLights: THREE.PointLight[] = [];
  const streetLampBulbMats: THREE.MeshStandardMaterial[] = [];

  const skyDomeMat = new THREE.MeshBasicMaterial({
    map: createSkyDomeTexture('night'),
    side: THREE.BackSide,
    depthWrite: false,
    fog: false
  });
  const skyDome = new THREE.Mesh(new THREE.SphereGeometry(165, 36, 24), skyDomeMat);
  group.add(skyDome);

  const moonSprite = new THREE.Sprite(
    new THREE.SpriteMaterial({
      map: createCrescentMoonTexture(),
      color: new THREE.Color(1.45, 1.42, 1.25),
      transparent: true,
      depthWrite: false,
      toneMapped: false,
      fog: false
    })
  );
  moonSprite.position.set(17.5, 23.2, -32);
  moonSprite.scale.set(9.5, 9.5, 1);
  group.add(moonSprite);

  const starCount = 650;
  const starPos = new Float32Array(starCount * 3);
  let seed = 1337;
  const nextRand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
  for (let i = 0; i < starCount; i++) {
    const theta = nextRand() * Math.PI * 2;
    const phi = nextRand() * Math.PI * 0.46;
    const r = 115 + nextRand() * 34;
    starPos[i * 3] = r * Math.sin(phi) * Math.cos(theta);
    starPos[i * 3 + 1] = 10 + r * Math.cos(phi);
    starPos[i * 3 + 2] = r * Math.sin(phi) * Math.sin(theta);
  }
  const starGeo = new THREE.BufferGeometry();
  starGeo.setAttribute('position', new THREE.BufferAttribute(starPos, 3));
  const stars = new THREE.Points(
    starGeo,
    new THREE.PointsMaterial({
      color: 0xf1f5ff,
      size: 0.42,
      transparent: true,
      opacity: 0.88,
      fog: false
    })
  );
  group.add(stars);

  const farMountainMat = new THREE.MeshStandardMaterial({
    color: 0x0b1832,
    roughness: 0.96,
    metalness: 0.02
  });
  const nearMountainMat = new THREE.MeshStandardMaterial({
    color: 0x102242,
    roughness: 0.94,
    metalness: 0.04
  });
  const ridges: Array<[number, number, number, number, number, boolean]> = [
    [-58, -64, 32, 15, 22, true],
    [-22, -74, 38, 19, 24, true],
    [22, -72, 36, 18, 24, true],
    [60, -60, 34, 16, 22, true],
    [-46, -46, 26, 10, 18, false],
    [46, -44, 28, 11, 18, false],
    [-72, -16, 24, 9, 24, false],
    [72, -14, 24, 9.5, 24, false]
  ];
  for (const [mx, mz, rx, ry, rz, isFar] of ridges) {
    const ridge = new THREE.Mesh(
      new THREE.SphereGeometry(1, 24, 14, 0, Math.PI * 2, 0, Math.PI * 0.55),
      isFar ? farMountainMat : nearMountainMat
    );
    ridge.scale.set(rx, ry, rz);
    ridge.position.set(mx, -2.6, mz);
    group.add(ridge);
  }

  const valleyCount = 180;
  const valleyPos = new Float32Array(valleyCount * 3);
  for (let i = 0; i < valleyCount; i++) {
    const angle = -Math.PI * 0.88 + nextRand() * Math.PI * 0.76;
    const dist = 46 + nextRand() * 26;
    valleyPos[i * 3] = Math.cos(angle) * dist;
    valleyPos[i * 3 + 1] = -0.3 + nextRand() * 1.1;
    valleyPos[i * 3 + 2] = Math.sin(angle) * dist;
  }
  const valleyGeo = new THREE.BufferGeometry();
  valleyGeo.setAttribute('position', new THREE.BufferAttribute(valleyPos, 3));
  const valleyLights = new THREE.Points(
    valleyGeo,
    new THREE.PointsMaterial({ color: 0xffd584, size: 0.45, transparent: true, opacity: 0.75 })
  );
  group.add(valleyLights);

  const stoneTex = createCourtyardStoneTexture();
  const terrace = new THREE.Mesh(
    new THREE.BoxGeometry(30, 0.45, 22),
    new THREE.MeshStandardMaterial({
      map: stoneTex,
      roughness: 0.65,
      metalness: 0.1
    })
  );
  terrace.position.set(0, -0.22, 1.0);
  terrace.receiveShadow = true;
  group.add(terrace);

  const lawn = new THREE.Mesh(
    new THREE.CylinderGeometry(48, 52, 0.4, 64),
    new THREE.MeshStandardMaterial({ color: 0x0f2a22, roughness: 0.92 })
  );
  lawn.position.y = -0.45;
  lawn.receiveShadow = true;
  group.add(lawn);

  const pad = new THREE.Mesh(
    new THREE.BoxGeometry(16.6, 0.34, 11.4),
    new THREE.MeshStandardMaterial({ color: 0x243044, roughness: 0.6, metalness: 0.15 })
  );
  pad.position.set(0.3, 0.17, 0);
  pad.receiveShadow = true;
  group.add(pad);

  const redCarpet = new THREE.Mesh(
    new THREE.BoxGeometry(3.8, 0.04, 6.8),
    new THREE.MeshStandardMaterial({ color: 0x9f1239, roughness: 0.88 })
  );
  redCarpet.position.set(0, 0.03, 8.6);
  redCarpet.receiveShadow = true;
  group.add(redCarpet);

  const goldTrimMat = new THREE.MeshStandardMaterial({
    color: 0xffd67d,
    emissive: 0xff9f2e,
    emissiveIntensity: 0.65
  });
  for (const gx of [-1.92, 1.92]) {
    const trim = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.045, 6.8), goldTrimMat);
    trim.position.set(gx, 0.035, 8.6);
    group.add(trim);
  }

  const wallMat = new THREE.MeshStandardMaterial({ color: 0x475569, roughness: 0.72 });
  const leftBorder = new THREE.Mesh(new THREE.BoxGeometry(11.5, 0.42, 0.42), wallMat);
  leftBorder.position.set(-9.2, 0.21, 11.8);
  group.add(leftBorder);

  const rightBorder = new THREE.Mesh(new THREE.BoxGeometry(11.5, 0.42, 0.42), wallMat);
  rightBorder.position.set(9.2, 0.21, 11.8);
  group.add(rightBorder);

  const bollardCoords: Array<[number, number]> = [
    [-2.4, 6.8],
    [2.4, 6.8],
    [-2.4, 9.8],
    [2.4, 9.8],
    [-6.0, 11.6],
    [-10.2, 11.6],
    [6.0, 11.6],
    [10.2, 11.6],
    [-13.8, 6.4],
    [-13.8, 0.5],
    [13.8, 6.4],
    [13.8, 0.5]
  ];
  const poleMat = new THREE.MeshStandardMaterial({ color: 0x1e2536, roughness: 0.35, metalness: 0.75 });
  bollardCoords.forEach(([lx, lz], idx) => {
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.1, 0.82, 10), poleMat);
    post.position.set(lx, 0.41, lz);
    group.add(post);

    const bulbMat = new THREE.MeshStandardMaterial({
      color: 0xfff5d6,
      emissive: 0xffb84d,
      emissiveIntensity: 2.2
    });
    streetLampBulbMats.push(bulbMat);

    const lantern = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.11, 0.26, 12), bulbMat);
    lantern.position.set(lx, 0.88, lz);
    group.add(lantern);

    if (idx < 4) {
      const pt = new THREE.PointLight(0xffbe5c, 2.0, 10, 1.8);
      pt.position.set(lx, 1.35, lz);
      group.add(pt);
      streetLampLights.push(pt);
    }
  });

  const treeCoords: Array<[number, number, number]> = [
    [-12.8, 5.2, 1.32],
    [-14.6, -1.2, 1.5],
    [-11.8, -6.5, 1.25],
    [-10.2, 10.2, 1.12],
    [13.2, 5.0, 1.35],
    [15.0, -1.0, 1.52],
    [12.2, -6.8, 1.28],
    [10.6, 10.0, 1.15],
    [-6.2, -11.4, 1.42],
    [6.4, -11.2, 1.36]
  ];
  for (const [tx, tz, sc] of treeCoords) {
    const tree = createOrganicLeafyTree(sc);
    tree.position.set(tx, 0, tz);
    group.add(tree);
  }

  const shrubCoords: Array<[number, number, number]> = [
    [-9.5, 8.2, 1.2],
    [-12.2, 8.8, 1.1],
    [9.6, 8.2, 1.2],
    [12.4, 8.8, 1.1],
    [-8.6, 11.2, 0.95],
    [8.6, 11.2, 0.95],
    [-13.0, 2.4, 1.15],
    [13.2, 2.2, 1.15]
  ];
  for (const [sx, sz, sc] of shrubCoords) {
    const shrub = createLushShrub(sc);
    shrub.position.set(sx, 0, sz);
    group.add(shrub);
  }

  return {
    group,
    skyDomeMat,
    moonSprite,
    streetLampLights,
    streetLampBulbMats,
    stars
  };
}
