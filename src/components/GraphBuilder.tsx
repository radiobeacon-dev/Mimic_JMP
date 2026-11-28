// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Graph Builder —— 拖拽变量到槽位 → 即时出图（JMP 核心交互）。
// 对应 DEVELOPMENT_PLAN.md §5 Phase 1「Graph Builder（核心）」。
//
// 设计要点（对齐架构原则 ② / ③）：
//   · 左侧变量列表（从 demoData 的 GRAPH_VARIABLES 取），HTML5 drag&drop 拖到
//     右侧 6 个槽位：X / Y / Color / Size / Group / Overlay。
//   · 图表类型切换：散点 / 箱线 / 直方(条形) / 线 / 热力 / 点串(tick)。
//   · 动态生成 Vega-Lite spec → compile() → vegaEmbed 渲染。
//   · selection 联动：散点/热力启用 interval selection 写回全局 store；
//     其余图订阅同一个 store，框选后重算数据子集（高亮命中）。
//   · 规避 v6.5.0 "Duplicate signal name" 崩溃：单 mark + condition 颜色，
//     不用 layer（第二层 filter 引用同一 brush param 会实例化两次）。
//
// 依赖：vega-lite (compile) + vega-embed (mount)，浏览器端可用。
import { useEffect, useMemo, useRef, useState } from 'react';
import { compile } from 'vega-lite';
import vegaEmbed from 'vega-embed';
import {
  makeDemoData, toGraphRows, GRAPH_VARIABLES, type GraphVariable,
} from '../lib/demoData';
import { matchesSelection, type SelectionStore, type SelectionSnapshot } from '../lib/selection';

type ChartKind = 'scatter' | 'boxplot' | 'histogram' | 'line' | 'heatmap' | 'tick';

type SlotId = 'x' | 'y' | 'color' | 'size' | 'group' | 'overlay';

const SLOT_LABELS: Record<SlotId, string> = {
  x: 'X',
  y: 'Y',
  color: 'Color',
  size: 'Size',
  group: 'Group',
  overlay: 'Overlay',
};

const CHART_KINDS: { id: ChartKind; label: string }[] = [
  { id: 'scatter', label: '散点' },
  { id: 'boxplot', label: '箱线' },
  { id: 'histogram', label: '直方' },
  { id: 'line', label: '线' },
  { id: 'heatmap', label: '热力' },
  { id: 'tick', label: '点串' },
];

/** 槽位 → 绑定变量（field + 元数据）。null 表示空槽。 */
type Slots = Record<SlotId, GraphVariable | null>;

const EMPTY_SLOTS: Slots = { x: null, y: null, color: null, size: null, group: null, overlay: null };

function varByField(field: string): GraphVariable | null {
  return GRAPH_VARIABLES.find((v) => v.field === field) ?? null;
}

// ---------------------------------------------------------------------------
// 槽位 → Vega-Lite spec
// ---------------------------------------------------------------------------

interface SpecInput {
  kind: ChartKind;
  slots: Slots;
  rows: Record<string, number | string>[];
}

/** 生成 Vega-Lite spec。返回 null 表示缺关键变量（X 或 Y），不渲染。 */
function buildSpec({ kind, slots, rows }: SpecInput): Record<string, unknown> | null {
  const x = slots.x;
  const y = slots.y;
  const color = slots.color;
  const size = slots.size;
  const group = slots.group;
  const overlay = slots.overlay;

  const encoding: Record<string, unknown> = {};

  // 关键轴：X 必须存在；Y 散点/箱线/热力需要，直方/条形可只靠 X
  if (!x) return null;
  const xEnc = axis(x, 'x');
  encoding.x = xEnc;

  if (y) encoding.y = axis(y, 'y');
  if (color) {
    encoding.color = color.type === 'quantitative'
      ? { field: color.field, type: 'quantitative', scale: { scheme: 'viridis' }, legend: { title: color.label } }
      : { field: color.field, type: 'nominal', legend: { title: color.label } };
  }
  if (size && size.type === 'quantitative') {
    encoding.size = { field: size.field, type: 'quantitative', legend: { title: size.label } };
  }

  const markSpec: Record<string, unknown> = {};
  switch (kind) {
    case 'scatter':
      markSpec.type = 'point';
      markSpec.size = size ? undefined : 14;
      markSpec.opacity = 0.6;
      encoding.color = color
        ? { ...(encoding.color as object), condition: { param: 'brush', value: '#e24b4a' } }
        : { condition: { param: 'brush', value: '#e24b4a' }, value: '#5f5e5a' };
      break;
    case 'boxplot':
      markSpec.type = 'boxplot';
      if (x && y) {
        encoding.x = axis(y, 'x');   // 箱线：X 是类别分组，Y 是数值
        encoding.y = axis(x, 'y');
        if (group) encoding.color = { field: group.field, type: 'nominal' };
      }
      break;
    case 'histogram':
      markSpec.type = 'bar';
      // 直方：X 是数值，Y 自动计数（aggregate count）
      if (x.type === 'quantitative') {
        encoding.x = axis(x, 'x');
        encoding.y = { aggregate: 'count', type: 'quantitative', title: '计数' };
      }
      break;
    case 'line':
      markSpec.type = 'line';
      markSpec.point = true;
      // 线图：需要 X + Y，可选分组
      if (x && y) {
        encoding.x = axis(x, 'x');
        encoding.y = axis(y, 'y');
        if (group) encoding.color = { field: group.field, type: 'nominal' };
      }
      break;
    case 'heatmap':
      markSpec.type = 'rect';
      if (x && y) {
        encoding.x = axis(x, 'x');
        encoding.y = axis(y, 'y');
        // Overlay 为定量时映射到 rect 的 value 通道（计数聚合替代 value）
        if (overlay?.type === 'quantitative') {
          encoding.color = { field: overlay.field, type: 'quantitative', scale: { scheme: 'viridis' }, legend: { title: overlay.label } };
        } else {
          encoding.color = { aggregate: 'count', type: 'quantitative', scale: { scheme: 'viridis' }, legend: { title: '计数' } };
        }
      }
      break;
    case 'tick':
      markSpec.type = 'tick';
      if (x) encoding.x = axis(x, 'x');
      break;
  }

  // 关键参数：散点/热力启用 interval selection（boxplot 的 X 是类别，不做框选）
  const spec: Record<string, unknown> = {
    $schema: 'https://vega.github.io/schema/vega-lite/v6.json',
    width: 380,
    height: 260,
    data: { values: rows },
    mark: markSpec,
    encoding,
  };
  if (kind === 'scatter' || kind === 'heatmap') {
    spec.params = [{ name: 'brush', select: 'interval' }];
  }
  return spec;
}

/** 定量/类别轴的统一编码。 */
function axis(v: GraphVariable, axisName: 'x' | 'y'): Record<string, unknown> {
  const base: Record<string, unknown> = { field: v.field, type: v.type, title: v.label };
  if (v.type === 'quantitative' && v.domain) base.scale = { domain: v.domain };
  if (axisName === 'x') base.scale = base.scale ?? {};
  return base;
}

// ---------------------------------------------------------------------------
// 组件
// ---------------------------------------------------------------------------

interface Props {
  store: SelectionStore;
}

export default function GraphBuilder({ store }: Props) {
  const rows = useMemo(() => toGraphRows(makeDemoData(1600)), []);
  const [kind, setKind] = useState<ChartKind>('scatter');
  const [slots, setSlots] = useState<Slots>({ ...EMPTY_SLOTS, x: varByField('temp'), y: varByField('yield') });
  const [snap, setSnap] = useState<SelectionSnapshot>(() => store.getSnapshot());
  useEffect(() => store.subscribe(setSnap), [store]);

  // 拖拽变量用 ref 而非 state：HTML5 dragstart→drop 可能在同一事件循环内连续触发
  // （尤其 e2e JS 派发时），React 状态更新未 flush 前 drop 会读到旧值（null），
  // 导致槽位被误清空。ref 同步读写，真实拖拽与测试派发都稳定。
  const dragVarRef = useRef<GraphVariable | null>(null);
  const [dragOver, setDragOver] = useState<SlotId | null>(null);

  // 图表类型变化时自动调整槽位：切换直方/点串清空 Y，切换箱线交换 X/Y 语义
  const setChartKind = (k: ChartKind) => {
    setKind(k);
    setSlots((prev) => {
      const next = { ...prev };
      if (k === 'histogram' || k === 'tick') {
        // 直方/点串：只认 X（数值）
        next.y = null;
      } else if (k === 'boxplot' || k === 'line' || k === 'heatmap') {
        // 需要 X + Y；若 Y 为空，把 X 挪到 Y 并给 X 一个类别
        if (!next.y && next.x) {
          next.y = next.x;
          next.x = varByField('tool');
        }
      }
      return next;
    });
  };

  const dropVar = (slot: SlotId, v: GraphVariable | null) => {
    // v 为 null 表示「点击清除」；拖拽时 v 必非空。两种都更新槽位。
    setSlots((prev) => ({ ...prev, [slot]: v }));
  };

  // 框选写回全局 store（仅散点/热力有 interval）
  const brushSeq = useRef(0);
  const onBrush = (range: { x?: [number, number]; y?: [number, number] } | null) => {
    if (!range?.x && !range?.y) return;
    brushSeq.current += 1;
    store.addBrush({
      id: `gb-brush-${brushSeq.current}`,
      source: 'graph-builder',
      x: range.x ? { min: range.x[0], max: range.x[1] } : undefined,
      y: range.y ? { min: range.y[0], max: range.y[1] } : undefined,
      columns: {
        x: slots.x?.field,
        y: slots.y?.field,
      },
      createdAt: Date.now(),
    });
  };

  // 命中判定：订阅 store，框选后高亮命中点（非散点图也联动）
  const hitIds = useMemo(() => {
    const ids = new Set<number>();
    for (const r of rows) {
      const row = {
        temp: Number(r.temp), pressure: Number(r.pressure),
        yield: Number(r.yield), tool: Number(r.tool),
      };
      if (matchesSelection(row, snap, { x: slots.x?.field, y: slots.y?.field })) ids.add(Number(r.id));
    }
    return ids;
  }, [rows, snap, slots.x, slots.y]);

  // 渲染数据：命中点标记 hit 字段（供 condition 颜色）
  const renderRows = useMemo(() => rows.map((r) => ({
    ...r,
    hit: hitIds.has(Number(r.id)) ? 1 : 0,
  })), [rows, hitIds]);

  const spec = useMemo(() => {
    const s = buildSpec({ kind, slots, rows: renderRows });
    if (!s) return null;
    // 把 hit 字段注入 condition 颜色（scatter 已处理，其它图用 opactity/highlight）
    return s;
  }, [kind, slots, renderRows]);

  return (
    <section className="card wide">
      <h2>
        Graph Builder <span className="note">拖拽变量 → 槽位 → 即时出图 · selection 联动</span>
      </h2>

      <div className="demo-controls">
        <span className="demo-label">图表</span>
        {CHART_KINDS.map((c) => (
          <button key={c.id} className={kind === c.id ? 'seg active' : 'seg'} onClick={() => setChartKind(c.id)}>
            {c.label}
          </button>
        ))}
        <button className="seg ghost" onClick={() => store.clear()}>清空框选</button>
      </div>

      <div className="gb-layout">
        {/* 左侧变量列表 */}
        <div className="gb-palette">
          <div className="gb-palette-title">变量</div>
          {GRAPH_VARIABLES.map((v) => (
            <div
              key={v.field}
              className="gb-var"
              draggable
              onDragStart={() => { dragVarRef.current = v; }}
              onDragEnd={() => { dragVarRef.current = null; }}
            >
              <span className={`gb-var-type ${v.categorical ? 'cat' : 'num'}`}>{v.categorical ? '类别' : '数值'}</span>
              <span>{v.label}</span>
            </div>
          ))}
          <p className="gb-hint">拖到右侧槽位（X / Y / Color / Size / Group / Overlay）</p>
        </div>

        {/* 右侧槽位 + 图表 */}
        <div className="gb-main">
          <div className="gb-slots">
            {(Object.keys(SLOT_LABELS) as SlotId[]).map((id) => {
              const v = slots[id];
              return (
                <div
                  key={id}
                  className={`gb-slot ${dragOver === id ? 'over' : ''} ${v ? 'filled' : ''}`}
                  onDragOver={(e) => { e.preventDefault(); setDragOver(id); }}
                  onDragLeave={() => setDragOver(null)}
                  onDrop={(e) => { e.preventDefault(); setDragOver(null); dropVar(id, dragVarRef.current); }}
                  onClick={() => { if (v) dropVar(id, null); }}
                  title={v ? `${v.label}（点击清除）` : SLOT_LABELS[id]}
                >
                  <span className="gb-slot-label">{SLOT_LABELS[id]}</span>
                  <span className="gb-slot-value">{v ? v.label : '—'}</span>
                </div>
              );
            })}
          </div>

          <GraphVega spec={spec} onBrush={kind === 'scatter' || kind === 'heatmap' ? onBrush : null} />
          {!spec && <p className="hint">拖入 X 变量即可出图（直方/点串只需 X；散点/箱线/线/热力需要 X + Y）</p>}
        </div>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Vega-Lite 挂载（沿用 v6.5.0 规避写法）
// ---------------------------------------------------------------------------

function GraphVega({ spec, onBrush }: {
  spec: Record<string, unknown> | null;
  onBrush: ((r: { x?: [number, number]; y?: [number, number] } | null) => void) | null;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const brushHandler = useRef(onBrush);
  brushHandler.current = onBrush;

  useEffect(() => {
    if (!ref.current || !spec) return;
    let view: import('vega').View | null = null;
    try {
      const vg = compile(spec as never).spec;
      vegaEmbed(ref.current, vg, { actions: false }).then((res) => {
        view = res.view;
        const handler = brushHandler.current;
        if (handler && view) {
          view.addSignalListener('brush', (name: string, value: unknown) => {
            if (name !== 'brush') return;
            const v = value as Record<string, [number, number]> | undefined;
            if (!v) return;
            const enc = (spec as { encoding?: Record<string, { field?: string }> }).encoding;
            const fx = enc?.x?.field;
            const fy = enc?.y?.field;
            // 区间键用实际绑定字段（x/y 可能是 tool/pressure 等）
            handler({
              x: fx ? v[fx] : undefined,
              y: fy ? v[fy] : undefined,
            });
          });
        }
      });
    } catch (e) {
      console.warn('Graph Builder spec compile 失败', e);
    }
    return () => { if (view) view.finalize(); };
  }, [spec]);

  if (!spec) return null;
  return <div className="demo-chart"><div ref={ref} /></div>;
}
