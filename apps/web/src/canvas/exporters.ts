import { jsPDF } from 'jspdf';
import type { BoardObject } from '@mirro/shared';
import { computeContentBounds, getConnectorEndpoints } from './geometry';
import { renderBoard } from './renderer';

function triggerDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderToOffscreenCanvas(objects: BoardObject[], scale = 2): HTMLCanvasElement {
  const bounds = computeContentBounds(objects) ?? { minX: 0, minY: 0, maxX: 800, maxY: 600 };
  const pad = 48;
  const w = Math.max(400, Math.min(4096, bounds.maxX - bounds.minX + pad * 2));
  const h = Math.max(300, Math.min(4096, bounds.maxY - bounds.minY + pad * 2));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  const ctx = canvas.getContext('2d')!;
  ctx.scale(scale, scale);

  const byId = new Map(objects.map((o) => [o.id, o]));
  renderBoard({
    ctx,
    width: w,
    height: h,
    camera: { x: bounds.minX - pad, y: bounds.minY - pad, zoom: 1 },
    objects,
    byId,
    selectedIds: new Set(),
    commentCounts: new Map(),
    peers: [],
    marquee: null,
    draftConnector: null,
    drawGrid: false,
    showCursors: false,
  });
  return canvas;
}

export function exportBoardPng(objects: BoardObject[], title: string) {
  const canvas = renderToOffscreenCanvas(objects, 2);
  canvas.toBlob((blob) => {
    if (blob) triggerDownload(blob, `${slug(title)}.png`);
  }, 'image/png');
}

export function exportBoardSvg(objects: BoardObject[], title: string) {
  const bounds = computeContentBounds(objects) ?? { minX: 0, minY: 0, maxX: 800, maxY: 600 };
  const pad = 48;
  const vx = bounds.minX - pad;
  const vy = bounds.minY - pad;
  const vw = Math.max(400, bounds.maxX - bounds.minX + pad * 2);
  const vh = Math.max(300, bounds.maxY - bounds.minY + pad * 2);
  const byId = new Map(objects.map((o) => [o.id, o]));

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vx} ${vy} ${vw} ${vh}" width="${vw}" height="${vh}" font-family="Inter, system-ui, sans-serif">`,
    `<defs><marker id="arrow" markerWidth="10" markerHeight="10" refX="8" refY="3" orient="auto"><path d="M0,0 L0,6 L9,3 z" fill="#475569"/></marker></defs>`,
    `<rect x="${vx}" y="${vy}" width="${vw}" height="${vh}" fill="#f8fafc"/>`,
  ];

  for (const o of objects) {
    if (o.type === 'frame') {
      parts.push(
        `<rect x="${o.x}" y="${o.y}" width="${o.w}" height="${o.h}" rx="12" fill="${o.color || '#f8fafc'}" stroke="${o.stroke || '#94a3b8'}" stroke-dasharray="6,4" stroke-width="1.5"/>`
      );
      if (o.text) {
        parts.push(
          `<text x="${o.x + 14}" y="${o.y + 26}" font-size="${o.fontSize ?? 16}" font-weight="600" fill="${o.textColor || '#0f172a'}">${escapeXml(o.text)}</text>`
        );
      }
    } else if (o.type === 'sticky' || o.type === 'rect') {
      const fill = o.color || (o.type === 'sticky' ? '#fef08a' : '#ffffff');
      const stroke = o.type === 'sticky' ? 'rgba(15,23,42,0.12)' : o.stroke || '#334155';
      parts.push(
        `<rect x="${o.x}" y="${o.y}" width="${o.w}" height="${o.h}" rx="8" fill="${fill}" stroke="${stroke}" stroke-width="${o.type === 'sticky' ? 1 : 2}"/>`
      );
      parts.push(svgTextLines(o.text, o.x + 14, o.y + 26, o.fontSize ?? 14, o.textColor || '#0f172a'));
    } else if (o.type === 'ellipse') {
      parts.push(
        `<ellipse cx="${o.x + o.w / 2}" cy="${o.y + o.h / 2}" rx="${o.w / 2}" ry="${o.h / 2}" fill="${o.color || '#e0f2fe'}" stroke="${o.stroke || '#0284c7'}" stroke-width="2"/>`
      );
      parts.push(
        svgTextLines(o.text, o.x + o.w / 2, o.y + o.h / 2, o.fontSize ?? 13, o.textColor || '#0f172a', 'middle')
      );
    } else if (o.type === 'text') {
      parts.push(svgTextLines(o.text, o.x + 4, o.y + 22, o.fontSize ?? 20, o.textColor || '#0f172a'));
    } else if (o.type === 'connector') {
      const { x1, y1, x2, y2 } = getConnectorEndpoints(o, byId);
      parts.push(
        `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${o.stroke || '#475569'}" stroke-width="2" marker-end="${o.arrow === 'none' ? '' : 'url(#arrow)'}"/>`
      );
      if (o.text) {
        parts.push(
          `<text x="${(x1 + x2) / 2}" y="${(y1 + y2) / 2 - 6}" text-anchor="middle" font-size="12" fill="#334155">${escapeXml(o.text)}</text>`
        );
      }
    }
  }

  parts.push('</svg>');
  const blob = new Blob([parts.join('\n')], { type: 'image/svg+xml;charset=utf-8' });
  triggerDownload(blob, `${slug(title)}.svg`);
}

function svgTextLines(
  text: string,
  x: number,
  y: number,
  fontSize: number,
  color: string,
  anchor: 'start' | 'middle' = 'start'
): string {
  if (!text) return '';
  const lines = text.split('\n');
  return lines
    .map(
      (line, idx) =>
        `<text x="${x}" y="${y + idx * fontSize * 1.35}" text-anchor="${anchor}" font-size="${fontSize}" fill="${color}">${escapeXml(line)}</text>`
    )
    .join('');
}

export function exportBoardPdf(objects: BoardObject[], title: string) {
  const canvas = renderToOffscreenCanvas(objects, 1.5);
  const imgData = canvas.toDataURL('image/png');
  const landscape = canvas.width >= canvas.height;
  const pdf = new jsPDF({ orientation: landscape ? 'landscape' : 'portrait', unit: 'pt', format: 'a4' });
  const pageW = pdf.internal.pageSize.getWidth();
  const pageH = pdf.internal.pageSize.getHeight();
  const margin = 24;
  const ratio = Math.min((pageW - margin * 2) / canvas.width, (pageH - margin * 2 - 20) / canvas.height);
  const drawW = canvas.width * ratio;
  const drawH = canvas.height * ratio;

  pdf.setFontSize(12);
  pdf.text(title || 'Mirro Board', margin, margin);
  pdf.addImage(imgData, 'PNG', margin, margin + 12, drawW, drawH);
  pdf.save(`${slug(title)}.pdf`);
}

function slug(s: string): string {
  return (s || 'mirro-board').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'mirro-board';
}
