import { buildReportHtml, computeStatsForRows } from '../../src/lib/reportExport.ts';
import { makeDemoData, X_DOMAIN, Y_DOMAIN } from '../../src/lib/demoData.ts';
import { mkdirSync, writeFileSync } from 'node:fs';

const data = makeDemoData(2000);
const rows = data.map((p) => ({
  id: p.id, temp: p.temp, pressure: p.pressure, yield: p.yield, tool: String(p.tool),
}));
const html = buildReportHtml({
  title: 'mimic-JMP 分析报告 · 半导体封装工艺',
  x: { field: 'temp', label: '温度', domain: X_DOMAIN },
  y: { field: 'yield', label: '良率', domain: Y_DOMAIN },
  rows,
  selection: { revision: 0, resolveMode: 'union', brushes: [] },
  stats: computeStatsForRows(rows, ['temp', 'yield', 'pressure'], 'yield', 'tool'),
  createdAt: new Date().toISOString(),
});
const out = 'D:/AI_DEV/mimic-JMP/.workbuddy/tmp/mimic-jmp-report.html';
mkdirSync('D:/AI_DEV/mimic-JMP/.workbuddy/tmp', { recursive: true });
writeFileSync(out, html, 'utf-8');
console.log(`written ${(html.length / 1024).toFixed(1)} KB`);
