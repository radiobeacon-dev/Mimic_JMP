// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 导出交互式 HTML 报告 UI。
// 复用 stats.ts 的 DuckDB 计算（描述统计 / ANOVA / 相关矩阵），
// 把数据 + 统计 + selection 快照打包成自包含 HTML（零网络、零外部库），
// 下载到本地后用浏览器打开即可框选筛选，无需安装本软件。
import { useMemo, useState } from 'react';
import { makeDemoData, X_DOMAIN, Y_DOMAIN } from '../lib/demoData';
import { computeStatsForRows, buildReportHtml, type ReportState } from '../lib/reportExport';
import { type SelectionStore, type SelectionSnapshot } from '../lib/selection';

interface Props {
  store: SelectionStore;
}

export default function ReportExport({ store }: Props) {
  const [status, setStatus] = useState<'idle' | 'done' | 'error'>('idle');
  const [message, setMessage] = useState<string | null>(null);

  const snap: SelectionSnapshot = useMemo(() => store.getSnapshot(), [store]);

  const exportReport = () => {
    try {
      const data = makeDemoData(2000);
      const rows = data.map((p) => ({
        id: p.id, temp: p.temp, pressure: p.pressure, yield: p.yield, tool: String(p.tool),
      }));
      const state: ReportState = {
        title: 'mimic-JMP 分析报告',
        x: { field: 'temp', label: '温度', domain: X_DOMAIN },
        y: { field: 'yield', label: '良率', domain: Y_DOMAIN },
        rows,
        selection: snap,
        stats: computeStatsForRows(rows, ['temp', 'yield'], 'yield', 'tool'),
        createdAt: new Date().toISOString(),
      };
      const html = buildReportHtml(state);
      const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'mimic-jmp-report.html';
      a.click();
      URL.revokeObjectURL(url);
      setStatus('done');
      setMessage(`已导出 mimic-jmp-report.html（${(html.length / 1024).toFixed(1)} KB，${rows.length} 行，离线可用）`);
    } catch (e) {
      setStatus('error');
      setMessage(`导出失败：${String((e as Error).message ?? e)}`);
    }
  };

  const hits = snap.brushes.length;

  return (
    <section className="card wide">
      <h2>
        导出报告 <span className="note">交互式 HTML · 无需装本软件即可查看筛选</span>
      </h2>

      <div className="demo-controls">
        <button className="seg" onClick={exportReport}>导出 HTML 报告</button>
        <span className="demo-hits">{hits} 个框选</span>
      </div>

      <p className="hint">
        报告会内联全部数据、预渲染 SVG 图表、并用原生 JS 实现框选筛选
        （<strong>零网络、零外部库</strong>）——下载后用任意浏览器打开即可交互，
        符合 Phase 1「导出交互式 HTML 报告」验收项。
      </p>

      {status === 'done' && message && <p className="hint ok">{message}</p>}
      {status === 'error' && message && <p className="error">{message}</p>}
    </section>
  );
}
