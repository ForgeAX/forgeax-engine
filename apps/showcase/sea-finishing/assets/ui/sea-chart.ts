import { fishingSpotRows, GameConfig } from '../shared/game-config.ts';
import { groundHeightGame } from '../shared/island-layout.ts';
import { t } from '../shared/i18n.ts';

/** A small geographic chart of the published fishing grounds, with a metric scale. */
export function createSeaChart(doc: Document, currentSpotId: string, boatTier: number): HTMLElement {
  const cfg = GameConfig.uiTheme.chart;
  const figure = doc.createElement('figure');
  figure.className = 'sea-chart';
  const header = doc.createElement('figcaption');
  const title = doc.createElement('strong');
  title.textContent = t('ui.chart.title');
  const detail = doc.createElement('span');
  detail.textContent = t('ui.chart.depth') + ' / m';
  header.append(title, detail);
  const canvas = doc.createElement('canvas');
  canvas.width = cfg.width; canvas.height = cfg.height;
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', fishingSpotRows.map(spot => `${t(spot.name_key)} · ${spot.water_depth_m} m`).join(' / '));
  const footer = doc.createElement('div');
  footer.className = 'sea-chart-location';
  const current = GameConfig.fishingSpots[currentSpotId];
  footer.textContent = current ? `${t('ui.chart.current')} · ${t(current.name_key)}` : t('ui.chart.current');
  figure.append(header, canvas, footer);
  const ctx = canvas.getContext('2d');
  if (!ctx) return figure;

  const [cx, , cz] = GameConfig.harborLayout.island.center as [number, number, number];
  const radius = GameConfig.harborLayout.island.radius_m;
  const xs = [cx - radius, cx + radius, ...fishingSpotRows.map(s => s.world_pos[0]!)];
  const zs = [cz - radius, cz + radius, ...fishingSpotRows.map(s => s.world_pos[2]!)];
  const minX = Math.min(...xs), maxX = Math.max(...xs), minZ = Math.min(...zs), maxZ = Math.max(...zs);
  const scale = Math.min((cfg.width - 2 * cfg.padding) / (maxX - minX), (cfg.height - 2 * cfg.padding) / (maxZ - minZ));
  const project = (x: number, z: number): [number, number] => [
    cfg.width / 2 + (x - (maxX + minX) / 2) * scale,
    cfg.height / 2 + (z - (maxZ + minZ) / 2) * scale,
  ];
  const line = (a: readonly [number, number], b: readonly [number, number]) => {
    ctx.beginPath(); ctx.moveTo(...a); ctx.lineTo(...b); ctx.stroke();
  };
  const circle = (x: number, y: number, r: number) => {
    ctx.beginPath(); ctx.arc(x, y, r, 0, 2 * Math.PI);
  };
  ctx.fillStyle = cfg.water; ctx.fillRect(0, 0, cfg.width, cfg.height);
  ctx.strokeStyle = cfg.grid; ctx.lineWidth = 1;
  const grid = cfg.gridM * scale;
  const [gridLeft, gridTop] = project(0, 0);
  for (let x = gridLeft % grid; x < cfg.width; x += grid) line([x, 0], [x, cfg.height]);
  for (let y = gridTop % grid; y < cfg.height; y += grid) line([0, y], [cfg.width, y]);

  // Trace the real shoreline from the procedural terrain at sea level.
  ctx.beginPath();
  for (let i = 0; i < 96; i++) {
    const angle = i * Math.PI / 48;
    const dx = Math.cos(angle), dz = Math.sin(angle);
    let r = radius * 1.6;
    for (; r > 0 && groundHeightGame(cx + dx * r, cz + dz * r) < 0; r -= 1) { /* find coast */ }
    const [x, y] = project(cx + dx * r, cz + dz * r);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
  ctx.closePath(); ctx.fillStyle = cfg.coast; ctx.fill();
  ctx.strokeStyle = cfg.ink; ctx.lineWidth = 1.5; ctx.stroke();

  // Geographic reference line links soundings; their exact chart position remains visible.
  ctx.strokeStyle = cfg.track; ctx.setLineDash([3, 8]); ctx.lineWidth = 2;
  const soundings = fishingSpotRows.slice().sort((a, b) => a.water_depth_m - b.water_depth_m);
  for (let i = 1; i < soundings.length; i++) {
    const a = soundings[i - 1]!, b = soundings[i]!;
    line(project(a.world_pos[0]!, a.world_pos[2]!), project(b.world_pos[0]!, b.world_pos[2]!));
  }
  ctx.setLineDash([]);

  ctx.font = `600 22px ${GameConfig.uiTheme.fonts.numbers}`;
  ctx.textBaseline = 'middle';
  for (const spot of soundings) {
    const [x, y] = project(spot.world_pos[0]!, spot.world_pos[2]!);
    const unlocked = boatTier >= spot.min_boat_tier;
    const selected = currentSpotId === spot.id;
    const color = selected ? cfg.active : unlocked ? cfg.ink : cfg.locked;
    ctx.strokeStyle = color; ctx.fillStyle = cfg.water; ctx.lineWidth = selected ? 3 : 2;
    circle(x, y, selected ? 11 : 7); ctx.fill(); ctx.stroke();
    if (selected) { ctx.fillStyle = color; circle(x, y, 4); ctx.fill(); }
    const left = spot.world_pos[0]! < cx;
    const labelX = x + (left ? -23 : 23);
    line([x + (left ? -10 : 10), y], [labelX, y]);
    ctx.fillStyle = color; ctx.textAlign = left ? 'right' : 'left';
    ctx.fillText(`${spot.layer}  ${spot.water_depth_m}m`, labelX + (left ? -5 : 5), y);
  }

  // North arrow and one-grid metric scale, both oriented to the world coordinates.
  const nx = cfg.width - 66, ny = 66;
  ctx.strokeStyle = cfg.ink; ctx.fillStyle = cfg.ink; ctx.lineWidth = 2;
  ctx.textAlign = 'center'; ctx.fillText('N', nx, ny - 30);
  circle(nx, ny + 13, 24); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(nx, ny - 8); ctx.lineTo(nx - 8, ny + 24); ctx.lineTo(nx, ny + 17); ctx.lineTo(nx + 8, ny + 24); ctx.closePath(); ctx.fill();
  const sx = 28, sy = cfg.height - 28;
  line([sx, sy], [sx + grid, sy]); line([sx, sy - 5], [sx, sy + 5]); line([sx + grid, sy - 5], [sx + grid, sy + 5]);
  ctx.textAlign = 'left'; ctx.font = `500 18px ${GameConfig.uiTheme.fonts.numbers}`;
  ctx.fillText(`${cfg.gridM} m`, sx, sy - 16);
  return figure;
}
