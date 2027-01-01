import * as THREE from 'three';
import {
  STATE_VISUALS,
  type CharacterPersona,
  type FloorTheme,
  type LightingMode
} from './constants';

export interface FloorWallProjectInfo {
  code: string;
  name: string;
  color: string;
  progressPct: number;
  totalWorkOrders: number;
  deliveredWorkOrders: number;
}

export interface FloorWorkOrderStats {
  total: number;
  backlog: number;
  inProgress: number;
  inReview: number;
  blocked: number;
  delivered: number;
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function configureTexture(canvas: HTMLCanvasElement, repeatX = 1, repeatY = 1): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  if (repeatX !== 1 || repeatY !== 1) {
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(repeatX, repeatY);
  }
  tex.needsUpdate = true;
  return tex;
}

/**
 * High-resolution Pixar-inspired equirectangular face texture mapped cleanly onto SphereGeometry
 * where u=0.25 (+Z front) is exact face center, left-to-right matches -X to +X.
 */
export function createCharacterFaceTexture(
  persona: CharacterPersona,
  isStale: boolean
): THREE.CanvasTexture {
  const W = 512;
  const H = 256;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d')!;

  const baseSkin = isStale ? '#9aa3b0' : persona.skinHex;
  ctx.fillStyle = baseSkin;
  ctx.fillRect(0, 0, W, H);

  // Subtle ambient neck/chin shadow & forehead warmth
  const faceCx = W * 0.25; // u = 0.25 -> +Z exact front
  const faceCy = H * 0.5;

  if (!isStale) {
    const warmth = ctx.createRadialGradient(faceCx, faceCy - 14, 10, faceCx, faceCy, 95);
    warmth.addColorStop(0, 'rgba(255, 244, 232, 0.28)');
    warmth.addColorStop(1, 'rgba(180, 110, 75, 0.08)');
    ctx.fillStyle = warmth;
    ctx.fillRect(0, 0, W, H);

    // Gentle rosy Pixar cheek blush aligned below wider eye spacing
    for (const dir of [-1, 1]) {
      const bx = faceCx + dir * 39;
      const by = faceCy + 16;
      const blush = ctx.createRadialGradient(bx, by, 2, bx, by, 18);
      blush.addColorStop(0, persona.gender === 'female' ? 'rgba(244, 105, 138, 0.42)' : 'rgba(225, 125, 105, 0.28)');
      blush.addColorStop(1, 'rgba(244, 114, 140, 0)');
      ctx.fillStyle = blush;
      ctx.beginPath();
      ctx.arc(bx, by, 18, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Expressive Pixar eyes calibrated to exact 3D glasses angle (~19 deg -> +-27 px on 512px equirectangular map!)
  const eyeOffsetX = 27;
  const eyeY = faceCy - 6;
  for (const dir of [-1, 1]) {
    const ex = faceCx + dir * eyeOffsetX;
    if (isStale) {
      ctx.strokeStyle = '#475569';
      ctx.lineWidth = 4;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(ex, eyeY + 2, 10, 0.12 * Math.PI, 0.88 * Math.PI);
      ctx.stroke();
    } else {
      // Crisp white sclera
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.ellipse(ex, eyeY, 13.5, 11.2, 0, 0, Math.PI * 2);
      ctx.fill();

      // Rich warm dark-brown iris
      ctx.fillStyle = '#331e12';
      ctx.beginPath();
      ctx.arc(ex, eyeY + 0.6, 8.6, 0, Math.PI * 2);
      ctx.fill();

      // Deep pupil
      ctx.fillStyle = '#09090d';
      ctx.beginPath();
      ctx.arc(ex, eyeY + 1.0, 5.2, 0, Math.PI * 2);
      ctx.fill();

      // Twin bright specular catchlights for unmistakable Pixar warmth
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(ex - 3.2, eyeY - 3.0, 3.1, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(ex + 3.4, eyeY + 3.2, 1.6, 0, Math.PI * 2);
      ctx.fill();

      // Bold upper eyelid lash arch
      ctx.strokeStyle = '#181110';
      ctx.lineWidth = persona.gender === 'female' ? 4.4 : 3.4;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(ex, eyeY + 1.8, 13.6, Math.PI * 1.1, Math.PI * 1.9);
      ctx.stroke();
    }

    // Sculpted expressive eyebrows
    ctx.strokeStyle = isStale ? '#475569' : persona.hairHex;
    ctx.lineWidth = persona.gender === 'female' ? 3.8 : 4.8;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(ex - dir * 13, eyeY - 17);
    ctx.quadraticCurveTo(ex, eyeY - 22, ex + dir * 13, eyeY - 15.5);
    ctx.stroke();
  }

  // Soft nose contour
  ctx.strokeStyle = isStale ? 'rgba(71,85,105,0.4)' : 'rgba(155, 92, 62, 0.45)';
  ctx.lineWidth = 2.6;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(faceCx - 2, faceCy + 4);
  ctx.quadraticCurveTo(faceCx - 4.5, faceCy + 13, faceCx + 2.5, faceCy + 15);
  ctx.stroke();

  // Optional tailored facial hair (Director silver-charcoal beard or stylish tech goatee)
  if (!isStale && persona.facialHair === 'director_beard') {
    ctx.fillStyle = 'rgba(84, 96, 114, 0.9)';
    ctx.beginPath();
    ctx.moveTo(faceCx - 40, faceCy + 18);
    ctx.quadraticCurveTo(faceCx - 35, faceCy + 56, faceCx, faceCy + 60);
    ctx.quadraticCurveTo(faceCx + 35, faceCy + 56, faceCx + 40, faceCy + 18);
    ctx.quadraticCurveTo(faceCx + 22, faceCy + 36, faceCx, faceCy + 36);
    ctx.quadraticCurveTo(faceCx - 22, faceCy + 36, faceCx - 40, faceCy + 18);
    ctx.closePath();
    ctx.fill();

    ctx.strokeStyle = 'rgba(76, 88, 106, 0.95)';
    ctx.lineWidth = 6.0;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(faceCx - 18, faceCy + 23);
    ctx.quadraticCurveTo(faceCx, faceCy + 17.5, faceCx + 18, faceCy + 23);
    ctx.stroke();
  } else if (!isStale && persona.facialHair === 'goatee') {
    ctx.fillStyle = 'rgba(36, 25, 19, 0.84)';
    ctx.beginPath();
    ctx.ellipse(faceCx, faceCy + 43, 16, 10, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(36, 25, 19, 0.88)';
    ctx.lineWidth = 4.2;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(faceCx - 14, faceCy + 23);
    ctx.quadraticCurveTo(faceCx, faceCy + 19, faceCx + 14, faceCy + 23);
    ctx.stroke();
  }

  // Warm clearly readable smiling mouth
  const mouthY = faceCy + 29;
  if (isStale) {
    ctx.strokeStyle = '#475569';
    ctx.lineWidth = 3.4;
    ctx.beginPath();
    ctx.moveTo(faceCx - 12, mouthY);
    ctx.lineTo(faceCx + 12, mouthY);
    ctx.stroke();
  } else {
    ctx.strokeStyle = persona.lipHex;
    ctx.lineWidth = persona.gender === 'female' ? 4.8 : 4.0;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(faceCx - 16, mouthY - 2);
    ctx.quadraticCurveTo(faceCx, mouthY + 11, faceCx + 16, mouthY - 2);
    ctx.stroke();

    ctx.fillStyle = 'rgba(255, 255, 255, 0.9)';
    ctx.beginPath();
    ctx.moveTo(faceCx - 10.5, mouthY + 0.5);
    ctx.quadraticCurveTo(faceCx, mouthY + 7.2, faceCx + 10.5, mouthY + 0.5);
    ctx.quadraticCurveTo(faceCx, mouthY + 2.4, faceCx - 10.5, mouthY + 0.5);
    ctx.fill();
  }

  const tex = configureTexture(canvas);
  tex.anisotropy = 8;
  return tex;
}

/** Cinematic gradient sky dome with soft moonlit clouds */
export function createSkyDomeTexture(mode: LightingMode): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 512;
  const ctx = canvas.getContext('2d')!;

  const grad = ctx.createLinearGradient(0, 0, 0, 512);
  if (mode === 'night') {
    grad.addColorStop(0.0, '#030816');
    grad.addColorStop(0.32, '#09152e');
    grad.addColorStop(0.58, '#132852');
    grad.addColorStop(0.78, '#1a3668');
    grad.addColorStop(1.0, '#081224');
  } else if (mode === 'dusk') {
    grad.addColorStop(0.0, '#0e1430');
    grad.addColorStop(0.35, '#252652');
    grad.addColorStop(0.62, '#6e4568');
    grad.addColorStop(0.8, '#cc7b64');
    grad.addColorStop(1.0, '#181c2e');
  } else {
    grad.addColorStop(0.0, '#4f8ee0');
    grad.addColorStop(0.45, '#8ec2f7');
    grad.addColorStop(0.76, '#dbeeff');
    grad.addColorStop(1.0, '#c8ddf2');
  }
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 1024, 512);

  let seed = 4207;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
  const cloudColor =
    mode === 'night'
      ? 'rgba(130, 175, 240, 0.08)'
      : mode === 'dusk'
        ? 'rgba(255, 190, 150, 0.14)'
        : 'rgba(255, 255, 255, 0.28)';

  for (let i = 0; i < 42; i++) {
    const cx = rand() * 1024;
    const cy = 135 + rand() * 180;
    const rx = 55 + rand() * 130;
    const ry = 14 + rand() * 26;
    const g = ctx.createRadialGradient(cx, cy, 4, cx, cy, rx);
    g.addColorStop(0, cloudColor);
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(1, ry / rx);
    ctx.beginPath();
    ctx.arc(0, 0, rx, 0, Math.PI * 2);
    ctx.fillStyle = g;
    ctx.fill();
    ctx.restore();
  }

  return configureTexture(canvas);
}

/** Luminous crescent moon sprite with soft silvery lunar corona */
export function createCrescentMoonTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, 256, 256);

  const halo = ctx.createRadialGradient(128, 128, 22, 128, 128, 118);
  halo.addColorStop(0, 'rgba(255, 250, 230, 0.42)');
  halo.addColorStop(0.45, 'rgba(186, 220, 255, 0.14)');
  halo.addColorStop(1, 'rgba(186, 220, 255, 0)');
  ctx.fillStyle = halo;
  ctx.fillRect(0, 0, 256, 256);

  const mask = document.createElement('canvas');
  mask.width = 256;
  mask.height = 256;
  const mctx = mask.getContext('2d')!;
  mctx.fillStyle = '#fff9e6';
  mctx.beginPath();
  mctx.arc(128, 128, 48, 0, Math.PI * 2);
  mctx.fill();

  mctx.globalCompositeOperation = 'destination-out';
  mctx.beginPath();
  mctx.arc(148, 114, 42, 0, Math.PI * 2);
  mctx.fill();

  ctx.drawImage(mask, 0, 0);
  return configureTexture(canvas);
}

/** Open architectural rooftop sign with dedicated high-contrast Day mode metal plate */
export function createRooftopSignTexture(
  companyName: string,
  lightingMode: LightingMode = 'night'
): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 232;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, 1024, 232);

  const isDay = lightingMode === 'day';
  ctx.fillStyle = isDay ? 'rgba(15, 23, 42, 0.95)' : 'rgba(10, 18, 38, 0.68)';
  roundRect(ctx, 14, 14, 996, 204, 22);
  ctx.fill();

  ctx.save();
  ctx.shadowColor = isDay ? 'rgba(217, 119, 6, 0.45)' : 'rgba(255, 196, 86, 0.95)';
  ctx.shadowBlur = isDay ? 10 : 24;
  ctx.strokeStyle = isDay ? '#f59e0b' : '#ffd67d';
  ctx.lineWidth = isDay ? 8 : 7;
  roundRect(ctx, 18, 18, 988, 196, 18);
  ctx.stroke();
  ctx.restore();

  ctx.strokeStyle = isDay ? 'rgba(253, 230, 138, 0.6)' : 'rgba(255, 232, 178, 0.45)';
  ctx.lineWidth = 2;
  roundRect(ctx, 30, 30, 964, 172, 12);
  ctx.stroke();

  const displayTitle = companyName.length > 10 ? companyName.slice(0, 10) : companyName;
  const fontSize = displayTitle.length <= 5 ? 98 : displayTitle.length <= 8 ? 82 : 68;
  ctx.save();
  ctx.font = `700 ${fontSize}px "PingFang SC", "Noto Sans SC", "Microsoft YaHei", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.shadowColor = isDay ? 'rgba(15, 23, 42, 0.85)' : 'rgba(255, 184, 66, 0.95)';
  ctx.shadowBlur = isDay ? 6 : 28;
  ctx.fillStyle = isDay ? '#fef3c7' : '#fff5d6';
  ctx.fillText(displayTitle, 512, 120);
  ctx.restore();

  return configureTexture(canvas);
}

/** Crisp left-front floor architectural neon plaque showing headcount (sum = 19!) */
export function createFloorPlaqueTexture(
  floorNo: number,
  departmentName: string,
  accentHex: string,
  isFocused: boolean,
  headcount = 0
): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 560;
  canvas.height = 112;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, 560, 112);

  ctx.fillStyle = isFocused ? 'rgba(20, 32, 58, 0.95)' : 'rgba(12, 20, 36, 0.88)';
  roundRect(ctx, 6, 6, 548, 100, 18);
  ctx.fill();

  ctx.save();
  ctx.shadowColor = accentHex;
  ctx.shadowBlur = isFocused ? 18 : 10;
  ctx.strokeStyle = accentHex;
  ctx.lineWidth = isFocused ? 5 : 3.5;
  roundRect(ctx, 6, 6, 548, 100, 18);
  ctx.stroke();
  ctx.restore();

  ctx.fillStyle = accentHex;
  roundRect(ctx, 20, 24, 12, 64, 6);
  ctx.fill();

  ctx.fillStyle = '#ffffff';
  ctx.font = '700 36px "PingFang SC", "Noto Sans SC", sans-serif';
  ctx.textBaseline = 'middle';
  const label = `${floorNo}F ${departmentName}`;
  ctx.fillText(label.length > 10 ? `${label.slice(0, 10)}…` : label, 46, 58);

  if (headcount > 0) {
    const badge = `${headcount}人`;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.14)';
    roundRect(ctx, 442, 28, 92, 56, 14);
    ctx.fill();
    ctx.strokeStyle = accentHex;
    ctx.lineWidth = 2;
    roundRect(ctx, 442, 28, 92, 56, 14);
    ctx.stroke();
    ctx.fillStyle = '#f8fafc';
    ctx.font = '700 28px "PingFang SC", "Noto Sans SC", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(badge, 488, 58);
    ctx.textAlign = 'left';
  }

  return configureTexture(canvas);
}

/** Warm architectural wood planks / studio carpet / polished lobby marble texture */
export function createFloorSurfaceTexture(theme: FloorTheme): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = theme.floorBaseHex;
  ctx.fillRect(0, 0, 512, 512);

  if (theme.floorType === 'wood') {
    const plankH = 32;
    for (let y = 0; y < 512; y += plankH) {
      ctx.fillStyle = y % 64 === 0 ? 'rgba(255,232,195,0.09)' : 'rgba(35,18,6,0.08)';
      ctx.fillRect(0, y, 512, plankH - 1);
      ctx.fillStyle = 'rgba(30,16,6,0.22)';
      ctx.fillRect(0, y + plankH - 1, 512, 1.5);
      const offset = ((y / plankH) % 3) * 140;
      for (let x = offset; x < 512; x += 210) {
        ctx.fillRect(x, y, 1.5, plankH);
      }
    }
  } else if (theme.floorType === 'marble') {
    const tile = 64;
    for (let y = 0; y < 512; y += tile) {
      for (let x = 0; x < 512; x += tile) {
        const alt = ((x + y) / tile) % 2 === 0;
        ctx.fillStyle = alt ? 'rgba(255,255,255,0.18)' : 'rgba(0,0,0,0.04)';
        ctx.fillRect(x + 1, y + 1, tile - 2, tile - 2);
      }
    }
    ctx.strokeStyle = 'rgba(150, 140, 128, 0.16)';
    ctx.lineWidth = 2;
    for (let i = 0; i < 8; i++) {
      ctx.beginPath();
      ctx.moveTo(i * 68, 0);
      ctx.bezierCurveTo(i * 68 + 30, 180, i * 68 - 25, 340, i * 68 + 20, 512);
      ctx.stroke();
    }
  } else {
    const tile = 64;
    for (let y = 0; y < 512; y += tile) {
      for (let x = 0; x < 512; x += tile) {
        ctx.fillStyle =
          (x / tile + y / tile) % 2 === 0 ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.05)';
        ctx.fillRect(x, y, tile, tile);
      }
    }
  }

  return configureTexture(canvas, 2, 2);
}

/** Courtyard architectural slate-stone tile paving texture */
export function createCourtyardStoneTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#333b4a';
  ctx.fillRect(0, 0, 512, 512);

  const tile = 64;
  for (let y = 0; y < 512; y += tile) {
    for (let x = 0; x < 512; x += tile) {
      const shade = ((x * 7 + y * 13) % 19) - 9;
      ctx.fillStyle = `rgb(${56 + shade}, ${63 + shade}, ${76 + shade})`;
      ctx.fillRect(x + 2, y + 2, tile - 4, tile - 4);
    }
  }
  return configureTexture(canvas, 5, 5);
}

/** Dynamic back-wall multi-project & real work-order distribution display driven strictly by PostgreSQL ledger */
export function createWallBoardTexture(
  theme: FloorTheme,
  floorProjects: FloorWallProjectInfo[] = [],
  workOrderStats?: FloorWorkOrderStats | null
): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 280;
  const ctx = canvas.getContext('2d')!;

  const bg = ctx.createLinearGradient(0, 0, 640, 280);
  bg.addColorStop(0, '#0d1930');
  bg.addColorStop(1, '#12223d');
  ctx.fillStyle = bg;
  roundRect(ctx, 4, 4, 632, 272, 16);
  ctx.fill();

  ctx.strokeStyle = theme.fasciaHex;
  ctx.lineWidth = 4;
  roundRect(ctx, 4, 4, 632, 272, 16);
  ctx.stroke();

  // Header strip
  ctx.fillStyle = 'rgba(255,255,255,0.07)';
  ctx.fillRect(14, 14, 612, 46);
  ctx.fillStyle = theme.fasciaHex;
  ctx.fillRect(14, 14, 9, 46);
  ctx.fillStyle = '#ffffff';
  ctx.font = '700 24px "PingFang SC", "Noto Sans SC", sans-serif';
  ctx.textBaseline = 'middle';
  ctx.fillText(theme.wallBoardTitle, 36, 38);

  if (floorProjects.length > 0) {
    ctx.fillStyle = '#94a3b8';
    ctx.font = '600 15px "PingFang SC", "Noto Sans SC", sans-serif';
    ctx.fillText('本层参与在办项目', 28, 78);

    floorProjects.slice(0, 3).forEach((proj, idx) => {
      const y = 96 + idx * 54;
      ctx.fillStyle = 'rgba(255,255,255,0.06)';
      roundRect(ctx, 24, y, 386, 44, 10);
      ctx.fill();

      ctx.fillStyle = proj.color || theme.fasciaHex;
      roundRect(ctx, 24, y, 7, 44, 4);
      ctx.fill();

      ctx.fillStyle = '#f8fafc';
      ctx.font = '700 17px "PingFang SC", "Noto Sans SC", sans-serif';
      const label = `${proj.code} ${proj.name}`;
      ctx.fillText(label.length > 15 ? `${label.slice(0, 15)}…` : label, 42, y + 15);

      ctx.fillStyle = 'rgba(148,163,184,0.22)';
      roundRect(ctx, 42, y + 29, 244, 8, 4);
      ctx.fill();
      if (proj.progressPct > 0) {
        ctx.fillStyle = proj.color || theme.fasciaHex;
        roundRect(ctx, 42, y + 29, Math.max(6, Math.round((244 * proj.progressPct) / 100)), 8, 4);
        ctx.fill();
      }

      ctx.fillStyle = '#e2e8f0';
      ctx.font = '700 15px "SF Mono", "PingFang SC", monospace';
      ctx.textAlign = 'right';
      ctx.fillText(`${proj.progressPct}% · ${proj.deliveredWorkOrders}/${proj.totalWorkOrders}单`, 400, y + 26);
      ctx.textAlign = 'left';
    });
  } else {
    ctx.font = '500 19px "PingFang SC", "Noto Sans SC", sans-serif';
    theme.wallBoardLines.forEach((line, i) => {
      const y = 104 + i * 52;
      ctx.fillStyle = theme.fasciaHex;
      ctx.beginPath();
      ctx.arc(34, y, 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#e2e8f0';
      ctx.fillText(line, 52, y + 1);
    });
  }

  // Right-side REAL ledger work-order status distribution (ZERO hardcoded fake bars!)
  ctx.fillStyle = 'rgba(255,255,255,0.04)';
  roundRect(ctx, 426, 70, 194, 188, 12);
  ctx.fill();
  ctx.fillStyle = '#94a3b8';
  ctx.font = '600 13px "PingFang SC", "Noto Sans SC", sans-serif';
  ctx.fillText('真实工单分布', 438, 86);

  const stats = workOrderStats ?? { total: 0, backlog: 0, inProgress: 0, inReview: 0, blocked: 0, delivered: 0 };
  if (stats.total === 0) {
    ctx.strokeStyle = 'rgba(148,163,184,0.28)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 4]);
    roundRect(ctx, 438, 108, 170, 134, 10);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#cbd5e1';
    ctx.font = '700 16px "PingFang SC", "Noto Sans SC", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('暂无在办工单', 523, 162);
    ctx.fillStyle = '#64748b';
    ctx.font = '500 13px "PingFang SC", "Noto Sans SC", sans-serif';
    ctx.fillText('账本实时待命中', 523, 190);
    ctx.textAlign = 'left';
  } else {
    const items = [
      { label: '待办', val: stats.backlog, color: '#94a3b8' },
      { label: '施工', val: stats.inProgress, color: '#10e898' },
      { label: '检查', val: stats.inReview, color: '#a855f7' },
      { label: '阻塞', val: stats.blocked, color: '#ff3b6b' },
      { label: '已交', val: stats.delivered, color: '#38bdf8' }
    ];
    const maxVal = Math.max(1, ...items.map((it) => it.val));
    items.forEach((it, i) => {
      const bx = 438 + i * 34;
      const barH = it.val > 0 ? Math.max(12, Math.round((it.val / maxVal) * 102)) : 3;
      const by = 224 - barH;
      ctx.fillStyle = it.val > 0 ? it.color : 'rgba(148,163,184,0.25)';
      roundRect(ctx, bx, by, 22, barH, 4);
      ctx.fill();

      ctx.fillStyle = '#f8fafc';
      ctx.font = '700 12px "SF Mono", monospace';
      ctx.textAlign = 'center';
      ctx.fillText(String(it.val), bx + 11, by - 9);

      ctx.fillStyle = '#94a3b8';
      ctx.font = '500 11px "PingFang SC", sans-serif';
      ctx.fillText(it.label, bx + 11, 242);
    });
    ctx.textAlign = 'left';
  }

  return configureTexture(canvas);
}

/** 6F Holographic floating cyan data panel driven by real company ledger stats */
export function createHoloChartTexture(workOrderStats?: FloorWorkOrderStats | null): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 320;
  canvas.height = 200;
  const ctx = canvas.getContext('2d')!;

  ctx.clearRect(0, 0, 320, 200);
  ctx.fillStyle = 'rgba(14, 165, 233, 0.22)';
  roundRect(ctx, 6, 6, 308, 188, 16);
  ctx.fill();

  ctx.strokeStyle = '#67e8f9';
  ctx.lineWidth = 3;
  roundRect(ctx, 6, 6, 308, 188, 16);
  ctx.stroke();

  ctx.fillStyle = '#e0f2fe';
  ctx.font = '700 16px "PingFang SC", "Noto Sans SC", sans-serif';
  ctx.fillText('全公司工单实时态势', 22, 32);

  const stats = workOrderStats ?? { total: 0, backlog: 0, inProgress: 0, inReview: 0, blocked: 0, delivered: 0 };
  if (stats.total === 0) {
    ctx.fillStyle = '#bae6fd';
    ctx.font = '700 20px "PingFang SC", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('0 工单 · 待派发', 160, 114);
    ctx.textAlign = 'left';
  } else {
    const items = [
      { label: '待办', val: stats.backlog, color: '#94a3b8' },
      { label: '施工', val: stats.inProgress, color: '#34f5b2' },
      { label: '检查', val: stats.inReview, color: '#c084fc' },
      { label: '阻塞', val: stats.blocked, color: '#fb7185' },
      { label: '已交', val: stats.delivered, color: '#67e8f9' }
    ];
    const maxVal = Math.max(1, ...items.map((it) => it.val));
    items.forEach((it, i) => {
      const x = 26 + i * 56;
      const h = it.val > 0 ? Math.max(14, Math.round((it.val / maxVal) * 92)) : 4;
      const y = 162 - h;
      ctx.fillStyle = it.val > 0 ? it.color : 'rgba(186,230,253,0.28)';
      roundRect(ctx, x, y, 32, h, 6);
      ctx.fill();

      ctx.fillStyle = '#ffffff';
      ctx.font = '700 15px "SF Mono", monospace';
      ctx.textAlign = 'center';
      ctx.fillText(String(it.val), x + 16, y - 10);

      ctx.fillStyle = '#bae6fd';
      ctx.font = '600 12px "PingFang SC", sans-serif';
      ctx.fillText(it.label, x + 16, 179);
    });
    ctx.textAlign = 'left';
  }

  return configureTexture(canvas);
}

/** Luminous pearlescent + glowing cyan 1F reception front sign */
export function createReceptionPlaqueTexture(companyName = '虚拟公司总部'): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 440;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;

  const bg = ctx.createLinearGradient(0, 0, 0, 128);
  bg.addColorStop(0, '#eef4fa');
  bg.addColorStop(1, '#d3e2ef');
  ctx.fillStyle = bg;
  roundRect(ctx, 4, 4, 432, 120, 16);
  ctx.fill();

  ctx.strokeStyle = '#22d3ee';
  ctx.lineWidth = 4;
  roundRect(ctx, 6, 6, 428, 116, 14);
  ctx.stroke();

  const label = companyName.length > 8 ? companyName.slice(0, 8) : companyName;
  const fSize = label.length <= 5 ? 44 : 36;
  ctx.save();
  ctx.shadowColor = 'rgba(20, 232, 216, 0.55)';
  ctx.shadowBlur = 10;
  ctx.fillStyle = '#082f49';
  ctx.font = `700 ${fSize}px "PingFang SC", "Noto Sans SC", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, 220, 64);
  ctx.restore();

  return configureTexture(canvas);
}

/** Vibrant syntax-highlighted / chart monitor screen driven by real ledger state */
export function createMonitorScreenTexture(visualState: string): THREE.CanvasTexture {
  const style = STATE_VISUALS[visualState] || STATE_VISUALS.unknown_stale;
  const canvas = document.createElement('canvas');
  canvas.width = 192;
  canvas.height = 120;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = style.screenBg;
  ctx.fillRect(0, 0, 192, 120);

  if (visualState !== 'unknown_stale') {
    ctx.fillStyle = style.screenAccent;
    ctx.globalAlpha = 0.9;
    ctx.fillRect(8, 8, 176, 12);

    const palette = [style.screenAccent, '#38bdf8', '#f472b6', '#fde047', '#e2e8f0'];
    const widths = [108, 142, 88, 126, 76, 118];
    ctx.globalAlpha = 0.85;
    widths.forEach((w, idx) => {
      ctx.fillStyle = palette[idx % palette.length];
      ctx.fillRect(12 + (idx % 2) * 12, 28 + idx * 14, w, 6);
    });
    ctx.globalAlpha = 1;
  } else {
    ctx.fillStyle = '#1b1f27';
    ctx.fillRect(10, 10, 172, 100);
  }

  return configureTexture(canvas);
}

/** Sleek translucent designer nameplate pill with role, project badge & Magpie model badge */
export function createEmployeeTagTexture(
  name: string,
  title: string,
  visualState: string,
  isSelected: boolean,
  isHuman: boolean,
  modelLabel?: string,
  projectBadge?: { code: string; color: string } | null
): THREE.CanvasTexture {
  const style = STATE_VISUALS[visualState] || STATE_VISUALS.unknown_stale;
  const isStale = visualState === 'unknown_stale';
  const canvas = document.createElement('canvas');
  canvas.width = 392;
  canvas.height = 98;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, 392, 98);

  ctx.fillStyle = isSelected
    ? 'rgba(255, 255, 255, 0.97)'
    : isStale
      ? 'rgba(39, 39, 46, 0.78)'
      : 'rgba(13, 21, 38, 0.84)';
  roundRect(ctx, 10, 8, 372, 82, 26);
  ctx.fill();

  ctx.strokeStyle = isSelected
    ? '#38bdf8'
    : isStale
      ? 'rgba(148, 163, 184, 0.3)'
      : projectBadge?.color || style.hex;
  ctx.lineWidth = isSelected ? 4 : 2.5;
  roundRect(ctx, 10, 8, 372, 82, 26);
  ctx.stroke();

  // Status dot
  ctx.fillStyle = style.hex;
  ctx.beginPath();
  ctx.arc(36, 49, 8.5, 0, Math.PI * 2);
  ctx.fill();

  // Name
  ctx.fillStyle = isSelected ? '#0f172a' : isStale ? '#a1a1aa' : '#ffffff';
  ctx.font = '700 25px "PingFang SC", "Noto Sans SC", sans-serif';
  ctx.textBaseline = 'middle';
  const nameText = isHuman ? `${name} ★` : name;
  ctx.fillText(nameText, 56, 35);

  // Compact Magpie model pill on top-right
  if (modelLabel) {
    const shortBadge = modelLabel.length > 12 ? modelLabel.slice(0, 11) : modelLabel;
    ctx.font = '600 14px "SF Mono", "PingFang SC", monospace';
    const bw = Math.min(126, ctx.measureText(shortBadge).width + 18);
    const bx = 366 - bw;
    ctx.fillStyle = isSelected
      ? 'rgba(14, 165, 233, 0.14)'
      : isStale
        ? 'rgba(82,82,91,0.5)'
        : 'rgba(56, 189, 248, 0.22)';
    roundRect(ctx, bx, 19, bw, 25, 12);
    ctx.fill();
    ctx.strokeStyle = isStale ? 'rgba(161,161,170,0.28)' : 'rgba(125,211,252,0.55)';
    ctx.lineWidth = 1.5;
    roundRect(ctx, bx, 19, bw, 25, 12);
    ctx.stroke();
    ctx.fillStyle = isSelected ? '#0369a1' : isStale ? '#a1a1aa' : '#e0f2fe';
    ctx.textAlign = 'center';
    ctx.fillText(shortBadge, bx + bw / 2, 32);
    ctx.textAlign = 'left';
  }

  // Role subtitle
  ctx.fillStyle = isSelected ? '#475569' : isStale ? '#71717a' : '#cbd5e1';
  ctx.font = '500 16px "PingFang SC", "Noto Sans SC", sans-serif';
  const maxTitleLen = projectBadge ? 7 : 11;
  const shortTitle = title.length > maxTitleLen ? `${title.slice(0, maxTitleLen)}…` : title;
  ctx.fillText(shortTitle, 56, 65);

  // Project badge pill on bottom-right
  if (projectBadge && !isStale) {
    const pText = projectBadge.code;
    ctx.font = '700 13px "SF Mono", "PingFang SC", monospace';
    const pw = Math.min(106, ctx.measureText(pText).width + 22);
    const px = 366 - pw;
    ctx.fillStyle = isSelected ? 'rgba(15, 23, 42, 0.08)' : 'rgba(255, 255, 255, 0.1)';
    roundRect(ctx, px, 53, pw, 24, 12);
    ctx.fill();
    ctx.fillStyle = projectBadge.color;
    ctx.beginPath();
    ctx.arc(px + 10, 65, 4.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = isSelected ? '#0f172a' : '#f1f5f9';
    ctx.fillText(pText, px + 18, 66);
  }

  return configureTexture(canvas);
}

/** Real-event speech callout bubble */
export function createEventCalloutTexture(
  text: string,
  visualState: string
): THREE.CanvasTexture {
  const style = STATE_VISUALS[visualState] || STATE_VISUALS.idle;
  const canvas = document.createElement('canvas');
  canvas.width = 400;
  canvas.height = 96;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, 400, 96);

  ctx.fillStyle = 'rgba(255, 255, 255, 0.97)';
  roundRect(ctx, 12, 8, 376, 64, 18);
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(188, 72);
  ctx.lineTo(200, 88);
  ctx.lineTo(212, 72);
  ctx.closePath();
  ctx.fill();

  ctx.strokeStyle = style.hex;
  ctx.lineWidth = 4;
  roundRect(ctx, 12, 8, 376, 64, 18);
  ctx.stroke();

  ctx.fillStyle = style.hex;
  ctx.beginPath();
  ctx.arc(36, 40, 8, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = '#0f172a';
  ctx.font = '600 22px "PingFang SC", "Noto Sans SC", sans-serif';
  ctx.textBaseline = 'middle';
  const clipped = text.length > 14 ? `${text.slice(0, 14)}…` : text;
  ctx.fillText(clipped, 54, 41);

  return configureTexture(canvas);
}

/** Compact floating pill shown on an active inter-employee collaboration arc */
export function createInteractionTagTexture(label: string, accentHex: string): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 440;
  canvas.height = 68;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, 440, 68);

  ctx.fillStyle = 'rgba(10, 18, 36, 0.9)';
  roundRect(ctx, 8, 8, 424, 52, 26);
  ctx.fill();

  ctx.strokeStyle = accentHex;
  ctx.lineWidth = 3;
  roundRect(ctx, 8, 8, 424, 52, 26);
  ctx.stroke();

  ctx.fillStyle = accentHex;
  ctx.beginPath();
  ctx.arc(32, 34, 7, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = '#f8fafc';
  ctx.font = '600 20px "PingFang SC", "Noto Sans SC", sans-serif';
  ctx.textBaseline = 'middle';
  const clipped = label.length > 18 ? `${label.slice(0, 18)}…` : label;
  ctx.fillText(clipped, 48, 35);

  return configureTexture(canvas);
}

/** Expressive dialogue / meeting speech bubble floating above a talking employee */
export function createSpeechBubbleTexture(
  speakerName: string,
  message: string,
  accentHex: string
): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 500;
  canvas.height = 114;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, 500, 114);

  ctx.fillStyle = 'rgba(255, 255, 255, 0.98)';
  roundRect(ctx, 12, 8, 476, 80, 20);
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(236, 88);
  ctx.lineTo(250, 106);
  ctx.lineTo(264, 88);
  ctx.closePath();
  ctx.fill();

  ctx.strokeStyle = accentHex;
  ctx.lineWidth = 4;
  roundRect(ctx, 12, 8, 476, 80, 20);
  ctx.stroke();

  ctx.fillStyle = accentHex;
  roundRect(ctx, 26, 20, 92, 28, 14);
  ctx.fill();

  ctx.fillStyle = '#ffffff';
  ctx.font = '700 17px "PingFang SC", "Noto Sans SC", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(speakerName.slice(0, 4), 72, 35);

  ctx.textAlign = 'left';
  ctx.fillStyle = '#0f172a';
  ctx.font = '600 20px "PingFang SC", "Noto Sans SC", sans-serif';
  const clipped = message.length > 20 ? `${message.slice(0, 20)}…` : message;
  ctx.fillText(clipped, 26, 68);

  return configureTexture(canvas);
}

/** 5F Four-Gate Quality Pipeline Arch Label */
export function createGateArchLabelTexture(label: string, accentHex: string): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 72;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, 256, 72);
  ctx.fillStyle = 'rgba(10, 22, 40, 0.88)';
  roundRect(ctx, 6, 6, 244, 60, 16);
  ctx.fill();
  ctx.strokeStyle = accentHex;
  ctx.lineWidth = 3;
  roundRect(ctx, 6, 6, 244, 60, 16);
  ctx.stroke();
  ctx.fillStyle = '#ffffff';
  ctx.font = '700 26px "PingFang SC", "Noto Sans SC", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, 128, 37);
  return configureTexture(canvas);
}
