import { MapProp, UserMap } from '../../core/models/map-studio.model';
import { VTTLightSource, VTTWall } from '../../core/models/vtt.model';

export interface MapRenderOptions {
  showGrid?: boolean;
  showWalls?: boolean;
  showLights?: boolean;
  showLightHalos?: boolean;
  baseImage?: HTMLImageElement | null;
  draftWall?: { x1: number; y1: number; x2: number; y2: number; is_door: boolean } | null;
  hoverCell?: { col: number; row: number; brushSize: number } | null;
}

function hash2d(x: number, y: number, seed = 13): number {
  let n = (x * 374761393 + y * 668265263 + seed * 1442695041) | 0;
  n = (n ^ (n >> 13)) * 1274126177;
  return ((n ^ (n >> 16)) >>> 0) / 4294967295;
}

function drawTerrainTile(
  ctx: CanvasRenderingContext2D,
  terrain: string,
  col: number,
  row: number,
  cs: number
): void {
  const x = col * cs;
  const y = row * cs;
  const r1 = hash2d(col, row, 1);
  const r2 = hash2d(col, row, 2);

  switch (terrain) {
    case 'stone': {
      const shade = Math.round((r1 - 0.5) * 14);
      ctx.fillStyle = `rgb(${72 + shade}, ${76 + shade}, ${86 + shade})`;
      ctx.fillRect(x, y, cs, cs);
      ctx.strokeStyle = 'rgba(20, 22, 28, 0.45)';
      ctx.lineWidth = 1;
      ctx.strokeRect(x + 0.5, y + 0.5, cs - 1, cs - 1);
      if (r2 > 0.55) {
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.05)';
        ctx.beginPath();
        ctx.moveTo(x + 4, y + cs * r1);
        ctx.lineTo(x + cs - 4, y + cs * r2);
        ctx.stroke();
      }
      break;
    }
    case 'cobble': {
      ctx.fillStyle = '#47433c';
      ctx.fillRect(x, y, cs, cs);
      const stones = 3;
      const sw = cs / stones;
      for (let sy = 0; sy < stones; sy++) {
        for (let sx = 0; sx < stones; sx++) {
          const j = hash2d(col * 3 + sx, row * 3 + sy, 5);
          const v = Math.round(78 + (j - 0.5) * 26);
          ctx.fillStyle = `rgb(${v + 4}, ${v}, ${v - 6})`;
          ctx.beginPath();
          ctx.roundRect(x + sx * sw + 1.5, y + sy * sw + 1.5, sw - 3, sw - 3, 3);
          ctx.fill();
        }
      }
      break;
    }
    case 'wood': {
      ctx.fillStyle = '#6f482b';
      ctx.fillRect(x, y, cs, cs);
      const planks = 4;
      const ph = cs / planks;
      for (let p = 0; p < planks; p++) {
        const j = hash2d(col, row * 4 + p, 7);
        const s = Math.round((j - 0.5) * 18);
        ctx.fillStyle = `rgb(${118 + s}, ${78 + Math.round(s * 0.7)}, ${46 + Math.round(s * 0.4)})`;
        ctx.fillRect(x, y + p * ph, cs, ph - 1);
        ctx.fillStyle = 'rgba(30, 16, 8, 0.35)';
        ctx.fillRect(x, y + (p + 1) * ph - 1, cs, 1);
      }
      break;
    }
    case 'dirt': {
      const s = Math.round((r1 - 0.5) * 16);
      ctx.fillStyle = `rgb(${108 + s}, ${84 + s}, ${58 + s})`;
      ctx.fillRect(x, y, cs, cs);
      ctx.fillStyle = 'rgba(56, 40, 24, 0.25)';
      ctx.beginPath();
      ctx.arc(x + cs * r1, y + cs * r2, Math.max(1.5, cs * 0.06), 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(x + cs * (1 - r2), y + cs * r1, Math.max(1, cs * 0.04), 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    case 'grass': {
      const s = Math.round((r1 - 0.5) * 18);
      ctx.fillStyle = `rgb(${58 + s}, ${104 + s}, ${52 + Math.round(s * 0.5)})`;
      ctx.fillRect(x, y, cs, cs);
      ctx.strokeStyle = 'rgba(130, 190, 96, 0.22)';
      ctx.lineWidth = 1.2;
      for (let i = 0; i < 3; i++) {
        const bx = x + hash2d(col + i, row, 11) * (cs - 8) + 4;
        const by = y + hash2d(col, row + i, 19) * (cs - 8) + 4;
        ctx.beginPath();
        ctx.moveTo(bx, by + 5);
        ctx.lineTo(bx + (i - 1) * 2.5, by);
        ctx.stroke();
      }
      break;
    }
    case 'forest': {
      const s = Math.round((r1 - 0.5) * 14);
      ctx.fillStyle = `rgb(${40 + s}, ${76 + s}, ${44 + s})`;
      ctx.fillRect(x, y, cs, cs);
      ctx.fillStyle = 'rgba(20, 40, 20, 0.25)';
      ctx.beginPath();
      ctx.arc(x + cs * r2, y + cs * r1, cs * 0.14, 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    case 'sand': {
      const s = Math.round((r1 - 0.5) * 14);
      ctx.fillStyle = `rgb(${194 + s}, ${164 + s}, ${108 + s})`;
      ctx.fillRect(x, y, cs, cs);
      ctx.strokeStyle = 'rgba(255, 240, 195, 0.2)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(x + 2, y + cs * (0.3 + r1 * 0.4));
      ctx.quadraticCurveTo(x + cs / 2, y + cs * (0.1 + r2 * 0.5), x + cs - 2, y + cs * (0.35 + r1 * 0.35));
      ctx.stroke();
      break;
    }
    case 'snow': {
      const s = Math.round((r1 - 0.5) * 12);
      ctx.fillStyle = `rgb(${204 + s}, ${218 + s}, ${230 + s})`;
      ctx.fillRect(x, y, cs, cs);
      ctx.fillStyle = 'rgba(130, 155, 185, 0.16)';
      ctx.beginPath();
      ctx.ellipse(x + cs * r1, y + cs * r2, cs * 0.25, cs * 0.12, 0.3, 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    case 'water': {
      const s = Math.round((r1 - 0.5) * 12);
      ctx.fillStyle = `rgb(${40 + s}, ${102 + s}, ${144 + s})`;
      ctx.fillRect(x, y, cs, cs);
      ctx.strokeStyle = 'rgba(165, 220, 255, 0.22)';
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.moveTo(x + cs * 0.15, y + cs * (0.35 + r2 * 0.3));
      ctx.quadraticCurveTo(x + cs * 0.5, y + cs * (0.2 + r1 * 0.3), x + cs * 0.85, y + cs * (0.35 + r2 * 0.3));
      ctx.stroke();
      break;
    }
    case 'deep_water': {
      const s = Math.round((r1 - 0.5) * 10);
      ctx.fillStyle = `rgb(${20 + s}, ${56 + s}, ${88 + s})`;
      ctx.fillRect(x, y, cs, cs);
      ctx.strokeStyle = 'rgba(110, 180, 230, 0.16)';
      ctx.beginPath();
      ctx.arc(x + cs * r1, y + cs * r2, cs * 0.18, 0.2, Math.PI - 0.2);
      ctx.stroke();
      break;
    }
    case 'lava': {
      ctx.fillStyle = r1 > 0.5 ? '#c43a14' : '#ab2f10';
      ctx.fillRect(x, y, cs, cs);
      ctx.fillStyle = 'rgba(255, 192, 60, 0.45)';
      ctx.beginPath();
      ctx.ellipse(x + cs * r1, y + cs * r2, cs * 0.28, cs * 0.16, r2 * Math.PI, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = 'rgba(55, 18, 12, 0.55)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(x, y + cs * r2);
      ctx.lineTo(x + cs * 0.5, y + cs * r1);
      ctx.lineTo(x + cs, y + cs * (1 - r2));
      ctx.stroke();
      break;
    }
    case 'carpet': {
      ctx.fillStyle = '#75202b';
      ctx.fillRect(x, y, cs, cs);
      ctx.strokeStyle = 'rgba(220, 178, 92, 0.28)';
      ctx.lineWidth = 1;
      ctx.strokeRect(x + 4, y + 4, cs - 8, cs - 8);
      break;
    }
    case 'marble': {
      const s = Math.round((r1 - 0.5) * 14);
      ctx.fillStyle = `rgb(${164 + s}, ${168 + s}, ${176 + s})`;
      ctx.fillRect(x, y, cs, cs);
      ctx.strokeStyle = 'rgba(80, 90, 110, 0.22)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x + cs * 0.1, y + cs * r1);
      ctx.bezierCurveTo(x + cs * 0.4, y + cs * r2, x + cs * 0.6, y + cs * (1 - r1), x + cs * 0.9, y + cs * r2);
      ctx.stroke();
      break;
    }
    case 'cavern': {
      const s = Math.round((r1 - 0.5) * 14);
      ctx.fillStyle = `rgb(${60 + s}, ${52 + s}, ${48 + s})`;
      ctx.fillRect(x, y, cs, cs);
      ctx.fillStyle = 'rgba(26, 22, 20, 0.35)';
      ctx.beginPath();
      ctx.arc(x + cs * r1, y + cs * r2, cs * 0.14, 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    default:
      break;
  }
}

function drawProp(ctx: CanvasRenderingContext2D, prop: MapProp, cs: number): void {
  const s = (prop.scale || 1) * (cs / 50);
  ctx.save();
  ctx.translate(prop.x, prop.y);
  ctx.rotate(((prop.rotation || 0) * Math.PI) / 180);
  ctx.scale(s, s);

  // Subtle grounded drop shadow
  ctx.fillStyle = 'rgba(0, 0, 0, 0.36)';
  ctx.beginPath();
  ctx.ellipse(2, 4, 18, 16, 0, 0, Math.PI * 2);
  ctx.fill();

  switch (prop.type) {
    case 'table':
      ctx.fillStyle = '#6c4223';
      ctx.strokeStyle = '#381e0c';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.roundRect(-22, -14, 44, 28, 4);
      ctx.fill();
      ctx.stroke();
      ctx.strokeStyle = 'rgba(255,255,255,0.12)';
      ctx.beginPath();
      ctx.moveTo(-20, -4);
      ctx.lineTo(20, -4);
      ctx.moveTo(-20, 5);
      ctx.lineTo(20, 5);
      ctx.stroke();
      break;
    case 'chair':
      ctx.fillStyle = '#7e512e';
      ctx.strokeStyle = '#3c210e';
      ctx.lineWidth = 1.5;
      ctx.fillRect(-9, -9, 18, 18);
      ctx.strokeRect(-9, -9, 18, 18);
      ctx.fillStyle = '#533219';
      ctx.fillRect(-9, -11, 18, 5);
      break;
    case 'chest':
      ctx.fillStyle = '#6b3e1b';
      ctx.strokeStyle = '#d4a64a';
      ctx.lineWidth = 2;
      ctx.fillRect(-14, -10, 28, 20);
      ctx.strokeRect(-14, -10, 28, 20);
      ctx.fillStyle = '#e8c468';
      ctx.fillRect(-3, -2, 6, 5);
      break;
    case 'barrel':
      ctx.fillStyle = '#7a4a27';
      ctx.strokeStyle = '#2e2a28';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(0, 0, 12, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.strokeStyle = 'rgba(255,255,255,0.18)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(0, 0, 8, 0, Math.PI * 2);
      ctx.stroke();
      break;
    case 'crate':
      ctx.fillStyle = '#8b6239';
      ctx.strokeStyle = '#3e2914';
      ctx.lineWidth = 2;
      ctx.fillRect(-13, -13, 26, 26);
      ctx.strokeRect(-13, -13, 26, 26);
      ctx.beginPath();
      ctx.moveTo(-13, -13);
      ctx.lineTo(13, 13);
      ctx.moveTo(13, -13);
      ctx.lineTo(-13, 13);
      ctx.stroke();
      break;
    case 'pillar':
      ctx.fillStyle = '#8a8f9a';
      ctx.strokeStyle = '#2b2e36';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(0, 0, 15, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#b4b9c4';
      ctx.beginPath();
      ctx.arc(-2, -2, 9, 0, Math.PI * 2);
      ctx.fill();
      break;
    case 'tree':
      ctx.fillStyle = '#234a26';
      ctx.beginPath();
      ctx.arc(0, 0, 22, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#346b32';
      ctx.beginPath();
      ctx.arc(-4, -4, 16, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#4f8c42';
      ctx.beginPath();
      ctx.arc(-7, -7, 9, 0, Math.PI * 2);
      ctx.fill();
      break;
    case 'rock':
      ctx.fillStyle = '#686b72';
      ctx.strokeStyle = '#2f3136';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(-16, 4);
      ctx.lineTo(-10, -14);
      ctx.lineTo(8, -12);
      ctx.lineTo(17, 2);
      ctx.lineTo(6, 15);
      ctx.lineTo(-12, 12);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      break;
    case 'campfire':
      ctx.fillStyle = '#4a301a';
      ctx.save();
      for (let i = 0; i < 4; i++) {
        ctx.rotate(Math.PI / 4);
        ctx.fillRect(-13, -3, 26, 6);
      }
      ctx.restore();
      ctx.fillStyle = '#ff6a1a';
      ctx.beginPath();
      ctx.arc(0, 0, 9, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#ffdc5c';
      ctx.beginPath();
      ctx.arc(0, -1, 5, 0, Math.PI * 2);
      ctx.fill();
      break;
    case 'stairs':
      ctx.fillStyle = '#565963';
      ctx.strokeStyle = '#202228';
      ctx.lineWidth = 1.5;
      ctx.fillRect(-18, -18, 36, 36);
      ctx.strokeRect(-18, -18, 36, 36);
      for (let i = -12; i <= 12; i += 6) {
        ctx.fillStyle = i % 12 === 0 ? '#777b87' : '#3d4048';
        ctx.fillRect(-16, i - 2, 32, 4);
      }
      break;
    case 'bed':
      ctx.fillStyle = '#5b3921';
      ctx.fillRect(-14, -20, 28, 40);
      ctx.fillStyle = '#992b36';
      ctx.fillRect(-11, -10, 22, 27);
      ctx.fillStyle = '#e6e2d8';
      ctx.beginPath();
      ctx.roundRect(-9, -18, 18, 9, 3);
      ctx.fill();
      break;
    case 'altar':
      ctx.fillStyle = '#73707a';
      ctx.strokeStyle = '#c4a8ff';
      ctx.lineWidth = 1.5;
      ctx.fillRect(-20, -12, 40, 24);
      ctx.strokeRect(-20, -12, 40, 24);
      ctx.fillStyle = '#7b222c';
      ctx.fillRect(-8, -12, 16, 24);
      break;
    case 'bookshelf':
      ctx.fillStyle = '#4e2f19';
      ctx.strokeStyle = '#29170b';
      ctx.lineWidth = 1.5;
      ctx.fillRect(-20, -8, 40, 16);
      ctx.strokeRect(-20, -8, 40, 16);
      const colors = ['#9e2a2b', '#2b5f8a', '#3a7d44', '#c9a227', '#6c3c94'];
      for (let i = 0; i < 6; i++) {
        ctx.fillStyle = colors[i % colors.length];
        ctx.fillRect(-17 + i * 5.8, -5, 4.5, 10);
      }
      break;
    case 'fountain':
      ctx.fillStyle = '#8b909a';
      ctx.strokeStyle = '#31343d';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(0, 0, 19, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#2d82b7';
      ctx.beginPath();
      ctx.arc(0, 0, 14, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#bfe8ff';
      ctx.beginPath();
      ctx.arc(0, 0, 4.5, 0, Math.PI * 2);
      ctx.fill();
      break;
    default:
      ctx.fillStyle = '#777';
      ctx.beginPath();
      ctx.arc(0, 0, 10, 0, Math.PI * 2);
      ctx.fill();
  }

  ctx.restore();
}

function drawWallSegment(ctx: CanvasRenderingContext2D, wall: VTTWall): void {
  const dx = wall.x2 - wall.x1;
  const dy = wall.y2 - wall.y1;
  const len = Math.hypot(dx, dy);
  if (len < 1) return;
  const angle = Math.atan2(dy, dx);

  ctx.save();
  ctx.translate(wall.x1, wall.y1);
  ctx.rotate(angle);

  if (wall.is_door) {
    const jambW = Math.min(6, len * 0.14);
    const doorLen = Math.max(8, len - jambW * 2);

    // Subtle doorway floor threshold
    ctx.fillStyle = 'rgba(20, 16, 12, 0.55)';
    ctx.fillRect(0, -6, len, 12);

    // Heavy stone door jambs flanking both sides
    ctx.fillStyle = '#333842';
    ctx.strokeStyle = '#121318';
    ctx.lineWidth = 1.5;
    ctx.fillRect(-2, -9, jambW + 2, 18);
    ctx.strokeRect(-2, -9, jambW + 2, 18);
    ctx.fillRect(len - jambW, -9, jambW + 2, 18);
    ctx.strokeRect(len - jambW, -9, jambW + 2, 18);

    if (wall.is_open) {
      // Classic D&D architectural door swing arc + swung-open leaf
      ctx.save();
      ctx.strokeStyle = 'rgba(52, 211, 153, 0.75)';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.arc(jambW, 0, doorLen, 0, -Math.PI * 0.44, true);
      ctx.stroke();
      ctx.restore();

      ctx.save();
      ctx.translate(jambW, 0);
      ctx.rotate(-Math.PI * 0.42);
      ctx.fillStyle = '#9a6432';
      ctx.strokeStyle = '#1f1208';
      ctx.lineWidth = 1.5;
      ctx.fillRect(0, -4, doorLen, 8);
      ctx.strokeRect(0, -4, doorLen, 8);
      // Brass handle
      ctx.fillStyle = '#facc15';
      ctx.beginPath();
      ctx.arc(doorLen - 6, 0, 2.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    } else {
      // Closed carved oak door slab with iron strap hinges & brass ring handle
      ctx.fillStyle = 'rgba(0, 0, 0, 0.42)';
      ctx.fillRect(jambW + 1, -4, doorLen, 11);

      ctx.fillStyle = '#8b5526';
      ctx.strokeStyle = '#1c1006';
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.roundRect(jambW, -5.5, doorLen, 11, 2);
      ctx.fill();
      ctx.stroke();

      // Wood grain highlight
      ctx.fillStyle = 'rgba(255, 224, 178, 0.22)';
      ctx.fillRect(jambW + 2, -4, Math.max(0, doorLen - 4), 2.5);

      // Dark iron strap bands (hinges)
      ctx.fillStyle = '#25262e';
      ctx.fillRect(jambW + Math.max(3, doorLen * 0.16), -5.5, 3, 11);
      ctx.fillRect(jambW + Math.min(doorLen - 6, doorLen * 0.78), -5.5, 3, 11);

      // Bright brass doorknob / ring so doors read unmistakably at any zoom
      ctx.fillStyle = '#facc15';
      ctx.strokeStyle = '#713f12';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(jambW + doorLen * 0.5, 0, 3.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  } else {
    // 1. Directional ambient drop shadow giving real wall height
    ctx.fillStyle = 'rgba(0, 0, 0, 0.48)';
    ctx.fillRect(1, -4.5, len, 13);

    // 2. Thick dark outer masonry foundation
    ctx.fillStyle = '#15171e';
    ctx.fillRect(-1, -7.5, len + 2, 15);

    // 3. Solid granite stone wall cap
    ctx.fillStyle = '#4e5463';
    ctx.fillRect(0, -5.5, len, 11);

    // 4. Individual stone block mortar seams along the wall
    ctx.strokeStyle = 'rgba(18, 20, 26, 0.65)';
    ctx.lineWidth = 1.4;
    const blockStep = 22;
    for (let bx = blockStep; bx < len - 4; bx += blockStep) {
      ctx.beginPath();
      ctx.moveTo(bx, -5.5);
      ctx.lineTo(bx, 5.5);
      ctx.stroke();
    }

    // 5. Crisp top-edge stone bevel highlight
    ctx.fillStyle = 'rgba(226, 232, 240, 0.28)';
    ctx.fillRect(0, -5.5, len, 2.2);

    // 6. Dark inner-edge shadow for 3D chisel contrast
    ctx.fillStyle = 'rgba(10, 11, 15, 0.32)';
    ctx.fillRect(0, 3.3, len, 2.2);

    // 7. Square corner capstone joints so wall intersections look seamless
    ctx.fillStyle = '#606778';
    ctx.strokeStyle = '#15171e';
    ctx.lineWidth = 1.5;
    ctx.fillRect(-6, -6, 12, 12);
    ctx.strokeRect(-6, -6, 12, 12);
    ctx.fillRect(len - 6, -6, 12, 12);
    ctx.strokeRect(len - 6, -6, 12, 12);
  }

  ctx.restore();
}

function drawLight(
  ctx: CanvasRenderingContext2D,
  light: VTTLightSource,
  cs: number,
  showHalo: boolean,
  showMarker: boolean
): void {
  if (showHalo) {
    const pxRadius = Math.max(cs, (light.dim_ft || light.bright_ft || 20) * (cs / 5));
    const grad = ctx.createRadialGradient(light.x, light.y, 4, light.x, light.y, pxRadius);
    const rawColor = (light.color || '').trim();
    const color = /^#[0-9a-fA-F]{6}$/.test(rawColor) ? rawColor : '#ffcf7a';
    grad.addColorStop(0, `${color}55`);
    grad.addColorStop(0.45, `${color}22`);
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.save();
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(light.x, light.y, pxRadius, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
  if (showMarker) {
    ctx.save();
    ctx.fillStyle = '#fde68a';
    ctx.strokeStyle = '#78350f';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(light.x, light.y, 7, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
}

export function renderUserMapCanvas(
  canvas: HTMLCanvasElement,
  map: UserMap,
  options: MapRenderOptions = {}
): void {
  const cs = map.cell_size || 50;
  const totalW = map.width * cs;
  const totalH = map.height * cs;
  if (canvas.width !== totalW) canvas.width = totalW;
  if (canvas.height !== totalH) canvas.height = totalH;

  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  // Base parchment/obsidian void
  ctx.fillStyle = '#0d0e14';
  ctx.fillRect(0, 0, totalW, totalH);

  // Optional imported/uploaded background image
  if (options.baseImage) {
    ctx.drawImage(options.baseImage, 0, 0, totalW, totalH);
  }

  // Painted terrain tiles
  const tiles = map.tiles || {};
  for (const [coord, terrain] of Object.entries(tiles)) {
    if (!terrain || terrain === 'void') continue;
    const [cxStr, cyStr] = coord.split(',');
    const col = Number(cxStr);
    const row = Number(cyStr);
    if (!Number.isInteger(col) || !Number.isInteger(row)) continue;
    if (col < 0 || col >= map.width || row < 0 || row >= map.height) continue;
    drawTerrainTile(ctx, terrain, col, row, cs);
  }

  // Ambient light glow layer
  if (options.showLightHalos !== false) {
    for (const light of map.lights || []) {
      drawLight(ctx, light, cs, true, false);
    }
  }

  // Optional tactical grid
  if (options.showGrid !== false) {
    ctx.save();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.11)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let c = 0; c <= map.width; c++) {
      const gx = c * cs + 0.5;
      ctx.moveTo(gx, 0);
      ctx.lineTo(gx, totalH);
    }
    for (let r = 0; r <= map.height; r++) {
      const gy = r * cs + 0.5;
      ctx.moveTo(0, gy);
      ctx.lineTo(totalW, gy);
    }
    ctx.stroke();
    ctx.restore();
  }

  // Props layer
  for (const prop of map.props || []) {
    drawProp(ctx, prop, cs);
  }

  // Walls & doors (render doors after solid walls so door jambs/slabs sit crisply on top)
  if (options.showWalls !== false) {
    const walls = map.walls || [];
    for (const wall of walls) {
      if (!wall.is_door) drawWallSegment(ctx, wall);
    }
    for (const wall of walls) {
      if (wall.is_door) drawWallSegment(ctx, wall);
    }
  }

  // Draft wall preview during drag
  if (options.draftWall) {
    ctx.save();
    ctx.strokeStyle = options.draftWall.is_door ? '#facc15' : '#a855f7';
    ctx.lineWidth = 5;
    ctx.setLineDash([8, 6]);
    ctx.beginPath();
    ctx.moveTo(options.draftWall.x1, options.draftWall.y1);
    ctx.lineTo(options.draftWall.x2, options.draftWall.y2);
    ctx.stroke();
    ctx.restore();
  }

  // Light markers (editor only)
  if (options.showLights) {
    for (const light of map.lights || []) {
      drawLight(ctx, light, cs, false, true);
    }
  }

  // Brush cursor preview
  if (options.hoverCell) {
    const { col, row, brushSize } = options.hoverCell;
    const half = Math.floor(brushSize / 2);
    ctx.save();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.65)';
    ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.lineWidth = 2;
    const px = (col - half) * cs;
    const py = (row - half) * cs;
    ctx.fillRect(px, py, brushSize * cs, brushSize * cs);
    ctx.strokeRect(px, py, brushSize * cs, brushSize * cs);
    ctx.restore();
  }
}

export interface ExportedMapImage {
  dataUrl: string;
  extension: 'webp' | 'png';
  mimeType: 'image/webp' | 'image/png';
}

/**
 * Export a clean raster image (tiles + props + grid, NO editor markers).
 * Prefers WebP (quality 0.85, ~70-85% smaller than PNG) with automatic PNG fallback.
 */
export function exportMapToImage(
  map: UserMap,
  options: { showGrid: boolean; baseImage: HTMLImageElement | null; quality?: number }
): ExportedMapImage {
  const offscreen = document.createElement('canvas');
  renderUserMapCanvas(offscreen, map, {
    showGrid: options.showGrid,
    showWalls: true,
    showLights: false,
    showLightHalos: true,
    baseImage: options.baseImage,
  });

  const quality = options.quality ?? 0.85;
  const webpUrl = offscreen.toDataURL('image/webp', quality);
  if (webpUrl && webpUrl.startsWith('data:image/webp;base64,')) {
    return { dataUrl: webpUrl, extension: 'webp', mimeType: 'image/webp' };
  }
  return {
    dataUrl: offscreen.toDataURL('image/png'),
    extension: 'png',
    mimeType: 'image/png',
  };
}

/** Backward-compatible helper returning the exported data URL (WebP preferred, PNG fallback). */
export function exportMapToPngDataUrl(
  map: UserMap,
  options: { showGrid: boolean; baseImage: HTMLImageElement | null }
): string {
  return exportMapToImage(map, options).dataUrl;
}
