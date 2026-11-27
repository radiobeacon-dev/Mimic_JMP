// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Vega-Lite 联动视图：散点图（Vega-Lite interval selection 捕获框选 → 写 store）
// + 直方图（订阅 store → 重算命中分布）。
//
// 设计要点（对应架构原则 ②）：
//   · 散点图用 Vega-Lite 内建 interval selection 捕获框选，listener 把区间回写进
//     SelectionStore —— 这样散点图是「交互源」，不订阅 store，避免循环重绘。
//   · 直方图订阅同一个 store，selection 变化 → 重算命中计数 → 双层柱。
//   · 散点与直方图都在同一张 Vega-Lite 图里（facets/concat），共享同一份 data.values，
//     无需在 React 侧做二次数据搬运。
//
// 依赖：vega-lite (compile) + vega-embed (mount)。两者均为 ESM，浏览器端直接可用。
import { useEffect, useMemo, useRef, useState } from 'react';
import { compile } from 'vega-lite';
import vegaEmbed from 'vega-embed';
import { makeDemoData, buildHistogram, X_DOMAIN, Y_DOMAIN, type DemoPoint } from '../lib/demoData';
import { matchesSelection, type ResolveMode, type SelectionStore } from '../lib/selection';

const N_POINTS = 1600;

// ---- 直方图分箱（订阅 store，React 侧重算）----
function buildBins(data: DemoPoint[], snap: ReturnType<SelectionStore['getSnapshot']>): {
  label: number; all: number; hit: number;
}[] {
  return buildHistogram(data, (() => {
    const ids = new Set<number>();
    for (const p of data) {
      if (matchesSelection({ temp: p.temp, yield: p.yield }, snap, { x: 'temp', y: 'yield' })) ids.add(p.id);
    }
    return ids;
  })());
}

interface Props {
  store: SelectionStore;
}

export default function VegaLinkedView({ store }: Props) {
  const data = useMemo(() => makeDemoData(N_POINTS), []);
  const [snap, setSnap] = useState(() => store.getSnapshot());
  useEffect(() => store.subscribe(setSnap), [store]);

  // 把 Vega-Lite 的 interval selection 区间回写进 store。
  const brushSeq = useRef(0);
  const onBrush = (range: { x?: [number, number]; y?: [number, number] } | null) => {
    if (!range?.x && !range?.y) return;
    brushSeq.current += 1;
    store.addBrush({
      id: `vl-brush-${brushSeq.current}`,
      source: 'scatter',
      x: range.x ? { min: range.x[0], max: range.x[1] } : undefined,
      y: range.y ? { min: range.y[0], max: range.y[1] } : undefined,
      createdAt: Date.now(),
    });
  };

  const bins = useMemo(() => buildBins(data, snap), [data, snap]);
  const maxAll = Math.max(1, ...bins.map((b) => b.all));
  const predicate = store.compile({ x: 'temp', y: 'yield' });

  return (
    <section className="card wide demo">
      <h2>Vega-Lite 联动视图 <span className="note">散点框选 → store → 直方图</span></h2>

      <div className="demo-controls">
        <span className="demo-label">resolve</span>
        {(['global', 'union', 'intersect'] as ResolveMode[]).map((m) => (
          <button key={m} className={snap.resolveMode === m ? 'seg active' : 'seg'}
            onClick={() => store.setResolveMode(m)}>{m}</button>
        ))}
        <button className="seg ghost" onClick={() => store.clear()}>清空框选</button>
        <span className="demo-hits">{bins.reduce((a, b) => a + b.hit, 0)} / {data.length} 行命中</span>
      </div>

      <div className="demo-charts">
        <ScatterVega data={data} onBrush={onBrush} />
        <HistogramSvg bins={bins} maxAll={maxAll} />
      </div>

      <div className="predicate">
        <strong>编译出的 SQL 谓词</strong>
        <code>{predicate.sql || '（无筛选 · 全量）'}</code>
        <span>revision {snap.revision} · {snap.brushes.length} 个 brush · 生效 {predicate.effectiveBrushes} 个</span>
      </div>
    </section>
  );
}

// ---- 散点图：Vega-Lite interval selection 作为交互源 ----
function ScatterVega({ data, onBrush }: {
  data: DemoPoint[];
  onBrush: (r: { x?: [number, number]; y?: [number, number] } | null) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const handlerRef = useRef(onBrush);
  handlerRef.current = onBrush;

  useEffect(() => {
    if (!ref.current) return;
    const spec = {
      $schema: 'https://vega.github.io/schema/vega-lite/v6.json',
      width: 360,
      height: 220,
      data: { values: data.map((p) => ({ temp: p.temp, yield: p.yield })) },
      params: [{
        name: 'brush',
        select: 'interval' as const,
      }],
      // 单 mark + condition 颜色：不要用 layer（第二层 filter 引用同一 brush param
      // 会让 v6.5.0 把 selection 信号实例化两次，触发 "Duplicate signal name" 崩溃）。
      mark: { type: 'point' as const, size: 14, opacity: 0.6 },
      encoding: {
        x: { field: 'temp', type: 'quantitative' as const, scale: { domain: X_DOMAIN }, title: '温度' },
        y: { field: 'yield', type: 'quantitative' as const, scale: { domain: Y_DOMAIN }, title: '良率' },
        color: {
          condition: { param: 'brush', value: '#e24b4a' },
          value: '#5f5e5a',
        },
      },
    };
    const vg = compile(spec as never).spec;
    let view: import('vega').View | null = null;
    vegaEmbed(ref.current, vg, { actions: false }).then((res) => {
      view = res.view;
      // 最简 interval（不带 fields/encodings）：v6.5.0 下这两种写法会生成
      // 重名信号导致 "Duplicate signal name" 崩溃。默认按所有定量编码生成 brush 信号，
      // 其值是 { temp: [min,max], yield: [min,max] }（未选中时为 undefined）。
      const signalHandler = (name: string, value: unknown) => {
        if (name !== 'brush') return;
        const v = value as { temp?: [number, number]; yield?: [number, number] } | undefined;
        if (!v) return;
        handlerRef.current({
          x: v.temp as [number, number] | undefined,
          y: v.yield as [number, number] | undefined,
        });
      };
      if (view) {
        view.addSignalListener('brush', signalHandler);
      }
    });
    return () => { if (view) view.finalize(); };
  }, [data]);

  return <div className="demo-chart"><div className="chart-title">散点 · 温度 × 良率（Vega-Lite interval）</div><div ref={ref} /></div>;
}

// ---- 直方图：订阅 store，React 侧重算（与 LinkedBrushingDemo 同画法）----
function HistogramSvg({ bins, maxAll }: {
  bins: { label: number; all: number; hit: number }[];
  maxAll: number;
}) {
  const W = 360;
  const H = 220;
  const PAD = 30;
  const PLOT_W = W - 2 * PAD;
  const PLOT_H = H - 2 * PAD;
  return (
    <div className="demo-chart">
      <div className="chart-title">Distribution · 温度分布（淡=全量，深=选中）</div>
      <svg className="demo-svg" viewBox={`0 0 ${W} ${H}`} width={W} height={H}>
        <line x1={PAD} y1={H - PAD} x2={W - PAD} y2={H - PAD} className="axis" />
        {bins.map((b, i) => {
          const bw = PLOT_W / bins.length;
          const ha = (b.all / maxAll) * PLOT_H;
          const hh = (b.hit / maxAll) * PLOT_H;
          return (
            <g key={b.label}>
              <rect x={PAD + i * bw + 1} y={H - PAD - ha} width={bw - 2} height={ha} className="bar all" />
              <rect x={PAD + i * bw + 1} y={H - PAD - hh} width={bw - 2} height={hh} className="bar hit" />
            </g>
          );
        })}
        <text x={PAD} y={H - PAD + 15} className="tick">120</text>
        <text x={W - PAD} y={H - PAD + 15} className="tick" textAnchor="end">180</text>
      </svg>
      <p className="hint">直方图订阅同一个 store；框选后全量柱淡色，选中部分叠加高亮。</p>
    </div>
  );
}
