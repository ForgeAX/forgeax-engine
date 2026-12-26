import { GameConfig } from '../shared/game-config.ts';

export type SeaIcon = 'fish' | 'contract' | 'book' | 'eye' | 'anchor' | 'boat' | 'rod' | 'weather' | 'coin' | 'hold';

/** Small, matching line illustrations drawn directly into the interface. */
export function seaIcon(doc: Document, icon: SeaIcon, accent = false): HTMLCanvasElement {
  const canvas = doc.createElement('canvas');
  canvas.width = canvas.height = 48;
  canvas.className = 'sea-ui-icon';
  canvas.setAttribute('aria-hidden', 'true');
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  ctx.scale(2, 2);
  ctx.lineWidth = 1.35;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = accent ? GameConfig.uiTheme.paperPalette.goldInk : GameConfig.uiTheme.paperPalette.ink;
  const line = (points: readonly (readonly [number, number])[], close = false) => {
    ctx.beginPath();
    for (const [index, [x, y]] of points.entries()) index ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    if (close) ctx.closePath();
    ctx.stroke();
  };
  const circle = (x: number, y: number, r: number) => {
    ctx.beginPath(); ctx.arc(x, y, r, 0, 2 * Math.PI); ctx.stroke();
  };
  switch (icon) {
    case 'fish':
      ctx.beginPath(); ctx.moveTo(3, 12); ctx.quadraticCurveTo(9, 3, 17, 10);
      ctx.lineTo(22, 6); ctx.lineTo(22, 18); ctx.lineTo(17, 14); ctx.quadraticCurveTo(9, 21, 3, 12); ctx.stroke();
      circle(8, 11, .65); break;
    case 'contract':
      line([[6, 5], [3, 5], [3, 22], [20, 22], [20, 5], [17, 5]]);
      line([[8, 2], [15, 2], [15, 7], [8, 7]], true); line([[7, 12], [16, 12]]); line([[7, 16], [14, 16]]); break;
    case 'book':
      line([[12, 5], [3, 3], [3, 18], [12, 21], [21, 18], [21, 3], [12, 5], [12, 21]]);
      line([[6, 8], [9, 9]]); line([[15, 9], [18, 8]]); line([[6, 12], [9, 13]]); line([[15, 13], [18, 12]]); break;
    case 'eye':
      ctx.beginPath(); ctx.moveTo(2, 12); ctx.quadraticCurveTo(12, 1, 22, 12); ctx.quadraticCurveTo(12, 23, 2, 12); ctx.stroke();
      circle(12, 12, 3.4); break;
    case 'anchor':
      circle(12, 4.5, 2.5); line([[12, 7], [12, 21]]); line([[7, 10], [17, 10]]);
      ctx.beginPath(); ctx.moveTo(3, 14); ctx.quadraticCurveTo(4, 21, 12, 21); ctx.quadraticCurveTo(20, 21, 21, 14); ctx.stroke();
      line([[3, 18], [3, 14], [7, 14]]); line([[17, 14], [21, 14], [21, 18]]); break;
    case 'boat':
      line([[2, 15], [22, 15], [17, 21], [6, 21]], true); line([[12, 2], [12, 15]]);
      line([[12, 3], [20, 12], [12, 12]]); line([[9, 5], [3, 12], [9, 12]]); break;
    case 'rod':
      ctx.beginPath(); ctx.moveTo(4, 21); ctx.quadraticCurveTo(8, 4, 19, 3); ctx.lineTo(19, 13); ctx.stroke();
      circle(5, 16, 2); ctx.beginPath(); ctx.moveTo(19, 13); ctx.arc(17, 14, 2, 0, Math.PI); ctx.stroke(); break;
    case 'weather':
      circle(12, 12, 4.4);
      for (let i = 0; i < 8; i++) {
        const a = i * Math.PI / 4;
        line([[12 + Math.cos(a) * 7, 12 + Math.sin(a) * 7], [12 + Math.cos(a) * 10.5, 12 + Math.sin(a) * 10.5]]);
      } break;
    case 'coin':
      circle(12, 12, 9); circle(12, 12, 5.5); line([[12, 7.5], [12, 16.5]]); break;
    case 'hold':
      line([[3, 7], [21, 7], [21, 20], [3, 20]], true); line([[3, 11], [21, 11]]); line([[9, 7], [9, 3], [15, 3], [15, 7]]); break;
  }
  return canvas;
}
