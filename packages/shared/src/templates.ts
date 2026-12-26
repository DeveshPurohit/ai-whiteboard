import { randomId } from './crdt.js';
import type { BoardObject, TemplateId } from './types.js';

export interface TemplateDefinition {
  id: TemplateId;
  name: string;
  description: string;
  build: (originX?: number, originY?: number, actorId?: string) => BoardObject[];
}

export const BOARD_TEMPLATES: Record<TemplateId, TemplateDefinition> = {
  retro: {
    id: 'retro',
    name: 'Sprint Retro',
    description: 'Start, Stop, Continue, and Action Items columns with starter notes',
    build: (ox = 0, oy = 0, actorId?: string) => {
      const now = Date.now();
      const cols = [
        { title: 'Start Doing', color: '#ecfdf5', stroke: '#10b981', sticky: '#bbf7d0', items: ['Pair on tricky CRDT bugs', 'Write perf benchmarks early'] },
        { title: 'Stop Doing', color: '#fef2f2', stroke: '#ef4444', sticky: '#fecdd3', items: ['Skipping PR review checklists', 'Merging without staging checks'] },
        { title: 'Continue Doing', color: '#eff6ff', stroke: '#3b82f6', sticky: '#bfdbfe', items: ['Daily 10-min sync standups', 'Clear incident post-mortems'] },
        { title: 'Action Items', color: '#fefce8', stroke: '#eab308', sticky: '#fef08a', items: ['Automate snapshot compaction', 'Add Redis failover alerts'] },
      ];
      const objects: BoardObject[] = [];
      const colW = 280;
      const gap = 36;
      cols.forEach((col, i) => {
        const fx = ox + i * (colW + gap);
        const fy = oy;
        const frameId = randomId('frame');
        objects.push({
          id: frameId,
          type: 'frame',
          x: fx,
          y: fy,
          w: colW,
          h: 480,
          text: col.title,
          color: col.color,
          stroke: col.stroke,
          textColor: '#0f172a',
          fontSize: 16,
          zIndex: -100 + i,
          createdBy: actorId,
          updatedBy: actorId,
          createdAt: now,
          updatedAt: now,
        });
        col.items.forEach((text, j) => {
          objects.push({
            id: randomId('sticky'),
            type: 'sticky',
            x: fx + 30,
            y: fy + 64 + j * 175,
            w: 220,
            h: 150,
            text,
            color: col.sticky,
            stroke: col.stroke,
            textColor: '#0f172a',
            fontSize: 14,
            zIndex: i * 10 + j + 1,
            parentId: frameId,
            createdBy: actorId,
            updatedBy: actorId,
            createdAt: now,
            updatedAt: now,
          });
        });
      });
      return objects;
    },
  },
  'user-journey': {
    id: 'user-journey',
    name: 'User Journey Map',
    description: 'End-to-end customer journey stages with touchpoints, emotions, and pain points',
    build: (ox = 0, oy = 0, actorId?: string) => {
      const now = Date.now();
      const stages = [
        { title: '1. Awareness', touch: 'Shared board link or blog post', mood: 'Curious & intrigued', pain: 'Unclear offline story' },
        { title: '2. Sign Up', touch: '1-click email signup & workspace', mood: 'Hopeful, wants fast start', pain: 'Too many onboarding fields' },
        { title: '3. First Board', touch: 'Pick Retro template & invite team', mood: 'Excited seeing live cursors', pain: 'Finding connector tool' },
        { title: '4. AI Assist', touch: 'Cluster 30 stickies into themes', mood: 'Delighted by instant order', pain: 'Wants easy 1-click undo' },
        { title: '5. Share & Export', touch: 'Export PDF/SVG & post recap', mood: 'Confident & ready to share', pain: 'Role checks on share links' },
      ];
      const objects: BoardObject[] = [];
      const colW = 240;
      const gap = 28;
      stages.forEach((s, i) => {
        const fx = ox + i * (colW + gap);
        const fy = oy;
        const frameId = randomId('frame');
        objects.push({
          id: frameId,
          type: 'frame',
          x: fx,
          y: fy,
          w: colW,
          h: 560,
          text: s.title,
          color: '#f8fafc',
          stroke: '#64748b',
          textColor: '#0f172a',
          fontSize: 15,
          zIndex: -100 + i,
          createdBy: actorId,
          updatedBy: actorId,
          createdAt: now,
          updatedAt: now,
        });
        const rows = [
          { label: `Touchpoint:\n${s.touch}`, color: '#bfdbfe', stroke: '#3b82f6' },
          { label: `Emotion:\n${s.mood}`, color: '#bbf7d0', stroke: '#10b981' },
          { label: `Pain Point:\n${s.pain}`, color: '#fecdd3', stroke: '#f43f5e' },
        ];
        rows.forEach((r, j) => {
          objects.push({
            id: randomId('sticky'),
            type: 'sticky',
            x: fx + 20,
            y: fy + 56 + j * 165,
            w: 200,
            h: 140,
            text: r.label,
            color: r.color,
            stroke: r.stroke,
            textColor: '#0f172a',
            fontSize: 13,
            zIndex: i * 10 + j + 1,
            parentId: frameId,
            createdBy: actorId,
            updatedBy: actorId,
            createdAt: now,
            updatedAt: now,
          });
        });
      });
      return objects;
    },
  },
};
