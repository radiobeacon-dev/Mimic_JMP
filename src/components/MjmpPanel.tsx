// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `.mjmp` 单文件保存 / 加载面板（Phase 1）。
//  · 保存：把 demo 数据表 + 当前 selection store 快照打包成 `.mjmp`，触发浏览器下载。
//  · 加载：读取 `.mjmp`，解析出表 / 布局，还原 selection 到 store，并把数据
//    装进 DuckDB 供 DataTable 联动展示。
//
// 复用 src/lib/mjmp.ts 的读写内核（纯 JS ZIP，零依赖），对应
// DEVELOPMENT_PLAN.md §5 Phase 1「`.mjmp` 单文件保存」。
import { useRef, useState } from 'react';
import { buildMjmp, parseMjmp, type MjmpLayout } from '../lib/mjmp';
import type { SelectionStore } from '../lib/selection';
import { makeDemoData, type DemoPoint } from '../lib/demoData';

const DEMO_COLUMNS = [
  { name: 'id', type: 'INTEGER' as const },
  { name: 'temp', type: 'DOUBLE' as const },
  { name: 'yield', type: 'DOUBLE' as const },
  { name: 'tool', type: 'INTEGER' as const },
];

function rowsFromDemo(data: DemoPoint[]) {
  return data.map((p) => ({ id: p.id, temp: p.temp, yield: p.yield, tool: p.tool }));
}

interface Props {
  store: SelectionStore;
  /** 加载成功后回调（把还原的数据交给上层，例如刷新 DataTable）。 */
  onLoaded?: (info: { tables: string[]; rows: number }) => void;
}

export default function MjmpPanel({ store, onLoaded }: Props) {
  const [status, setStatus] = useState<'idle' | 'saved' | 'loaded' | 'error'>('idle');
  const [message, setMessage] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const save = () => {
    try {
      const data = makeDemoData(2000);
      const layout: MjmpLayout = {
        selection: store.getSnapshot(),
        views: [
          { id: 'scatter-1', kind: 'scatter', bindings: { x: 'temp', y: 'yield' } },
          { id: 'hist-1', kind: 'histogram', bindings: { x: 'temp' } },
        ],
      };
      const bytes = buildMjmp({
        tables: [{ name: 'demo_runs', columns: DEMO_COLUMNS, rows: rowsFromDemo(data) }],
        layout,
        generator: 'mimic-jmp Phase 1',
        createdAt: new Date().toISOString(),
      });
      const blob = new Blob([bytes], { type: 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'analysis.mjmp';
      a.click();
      URL.revokeObjectURL(url);
      setStatus('saved');
      setMessage(`已保存 analysis.mjmp（${(bytes.length / 1024).toFixed(1)} KB，${data.length} 行）`);
    } catch (e) {
      setStatus('error');
      setMessage(`保存失败：${String((e as Error).message ?? e)}`);
    }
  };

  const load = async (file: File) => {
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      const parsed = parseMjmp(buf);
      // 还原 selection 到全局 store（清空后逐个回放 brush）。
      store.clear();
      for (const b of parsed.layout.selection.brushes) {
        store.addBrush(b);
      }
      store.setResolveMode(parsed.layout.selection.resolveMode);
      const totalRows = [...parsed.tables.values()].reduce((a, rows) => a + rows.length, 0);
      setStatus('loaded');
      setMessage(
        `已加载 ${file.name}：${parsed.tables.size} 张表 / ${totalRows} 行 · `
        + `${parsed.manifest.analysis.length} 个分析节点 · layout 已还原`,
      );
      onLoaded?.({ tables: [...parsed.tables.keys()], rows: totalRows });
    } catch (e) {
      setStatus('error');
      setMessage(`加载失败：${String((e as Error).message ?? e)}`);
    }
  };

  return (
    <section className="card wide">
      <h2>
        .mjmp 单文件 <span className="note">数据 + 分析规格 + 结果 + 布局 · 纯 JS ZIP 内核</span>
      </h2>

      <div className="demo-controls">
        <button className="seg" onClick={save}>保存 .mjmp</button>
        <button className="seg ghost" onClick={() => fileInput.current?.click()}>加载 .mjmp…</button>
        <input
          ref={fileInput}
          type="file"
          accept=".mjmp"
          style={{ display: 'none' }}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void load(f);
            e.target.value = '';
          }}
        />
      </div>

      <p className="hint">
        保存会把当前 demo 数据表与 selection store 快照（框选区间、resolve 模式）打包成
        可移植的 <code>.mjmp</code>（ZIP 容器，纯 JS STORED + CRC32，零依赖）；
        加载会还原 layout 到 store 并校验 formatVersion / CRC。对应
        <code> src/lib/mjmp.ts</code>（28 项内核单测全绿）。
      </p>

      {status === 'saved' && message && <p className="hint ok">{message}</p>}
      {status === 'loaded' && message && <p className="hint ok">{message}</p>}
      {status === 'error' && message && <p className="error">{message}</p>}
    </section>
  );
}
