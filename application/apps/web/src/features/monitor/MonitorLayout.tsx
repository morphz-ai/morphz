import { createContext, useContext, useId, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, ListFilter, Pin, RotateCcw, X } from 'lucide-react';
import { Button, PopoverSurface, Switch } from '../../components/ui/index.js';
import { scopedStorage } from '../../local-preferences.js';
import { CacheHint } from './MonitorCache.js';
import { useRailPopover } from './useRailPopover.js';
import { useMetricSort } from './useMetricSort.js';
import './monitor-layout.css';

const titles = { cache: '缓存命中率', usage: 'Token 用量', cost: '模拟费用', memory: '上下文水位', rate: '输出速率', recent: '最近调用' };
export type Metric = keyof typeof titles;
const all = Object.keys(titles) as Metric[];
const key = 'monitor.inspector.layout.v1';
const mime = 'application/x-morphz-monitor-metric';
type Layout = { order: Metric[]; hidden: Metric[]; folded: Metric[] };
function normalize(raw: unknown): Layout {
  const saved = raw as Partial<Layout> | null;
  const valid = (items: unknown) => Array.isArray(items) ? [...new Set(items.filter((v): v is Metric => all.includes(v)))] : [];
  return { order: [...new Set([...valid(saved?.order), ...all])], hidden: valid(saved?.hidden), folded: valid(saved?.folded) };
}
function useLayoutState(scope: string, showPanel: () => void) {
  const storage = useMemo(() => scopedStorage(), [scope]);
  const initial = useMemo(() => normalize(storage.readLocal(key, null)), [storage]);
  const [saved, setSaved] = useState({ scope, layout: initial, failed: false });
  const layout = saved.scope === scope ? saved.layout : initial;
  function update(change: Partial<Layout>) {
    const next = { ...layout, ...change };
    let failed = false;
    try { storage.writeLocal(key, next); } catch { failed = true; }
    setSaved({ scope, layout: next, failed });
  }
  function move(id: Metric, index: number) {
    const order = layout.order.filter(k => k !== id);
    order.splice(index, 0, id);
    update({ order });
  }
  function pin(id: Metric, before?: Metric) {
    const order = [...layout.order];
    if (before && before !== id) {
      order.splice(order.indexOf(id), 1);
      order.splice(order.indexOf(before), 0, id);
    }
    update({ order, hidden: layout.hidden.filter(k => k !== id), folded: layout.folded.filter(k => k !== id) });
    showPanel();
  }
  function drop(target?: Metric) {
    return {
      onDragOver(e: DragEvent<HTMLElement>) {
        if (!e.dataTransfer.types.includes(mime)) return;
        e.preventDefault(); e.stopPropagation();
        e.dataTransfer.dropEffect = 'copy';
      },
      onDrop(e: DragEvent<HTMLElement>) {
        const [from, id] = e.dataTransfer.getData(mime).split(':') as [string, Metric];
        if (!all.includes(id)) return;
        e.preventDefault(); e.stopPropagation();
        if (from === 'pin') pin(id, target);
      },
    };
  }
  return { ...layout, failed: saved.scope === scope && saved.failed, update, move, pin, drop };
}
const LayoutContext = createContext<ReturnType<typeof useLayoutState> | null>(null);
export function MonitorLayoutProvider({ scopeKey, showPanel, children }: { scopeKey: string; showPanel(): void; children: ReactNode }) {
  const value = useLayoutState(scopeKey, showPanel);
  return <LayoutContext.Provider value={value}>{children}</LayoutContext.Provider>;
}
export const useMonitorLayout = () => useContext(LayoutContext)!;
function dragPin(id: Metric) {
  return { draggable: true, onDragStart(e: DragEvent<HTMLElement>) {
    e.stopPropagation(); e.dataTransfer.effectAllowed = 'copy';
    e.dataTransfer.setData(mime, `pin:${id}`);
  } };
}
export function PinMetric({ id }: { id: Metric }) {
  const layout = useMonitorLayout();
  const label = `将${titles[id]}固定到右侧栏`;
  return <Button size="xs" variant="ghost" className="monitor-pin" aria-label={label} title={`${label}，也可以拖到右栏`} {...dragPin(id)} onClick={() => layout.pin(id)}><Pin size={13}/></Button>;
}
export function LayoutEditor() {
  const { order, hidden, move, update, drop } = useMonitorLayout();
  const startSort = useMetricSort(order, move);
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  useRailPopover(button, surface, open);
  return <>
    <Button size="xs" variant="ghost" ref={button} aria-label="编辑监控布局" aria-expanded={open} aria-haspopup="dialog" popoverTarget={id}><ListFilter size={14}/>布局</Button>
    <PopoverSurface id={id} ref={surface} popover="auto" className="monitor-layout-popup" role="dialog" aria-label="编辑监控布局" onToggle={e => setOpen(e.currentTarget.matches(':popover-open'))}
      onKeyDown={e => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        e.currentTarget.hidePopover();
        button.current?.focus({ preventScroll: true });
      }}>
      <div className="monitor-layout-title">监控布局<Button variant="ghost" size="xs" aria-label="关闭布局" onClick={() => surface.current?.hidePopover()}><X size={14}/></Button></div>
      {order.map((k,i) => <div className="monitor-layout-row" key={k} data-sort-key={k} onPointerDown={startSort} {...drop(k)}>
        <span>{titles[k]}</span>
        <Button size="xs" variant="ghost" aria-label={`上移${titles[k]}`} disabled={!i} onClick={() => move(k,i-1)}><ArrowUp size={13}/></Button>
        <Button size="xs" variant="ghost" aria-label={`下移${titles[k]}`} disabled={i===order.length-1} onClick={() => move(k,i+1)}><ArrowDown size={13}/></Button>
        <Switch aria-label={titles[k]} checked={!hidden.includes(k)} onChange={e => update({ hidden: e.target.checked ? hidden.filter(x=>x!==k) : [...hidden,k] })}/>
      </div>)}
      <Button size="xs" variant="ghost" onClick={() => update(normalize(null))}><RotateCcw size={13}/>恢复默认布局</Button>
    </PopoverSurface>
  </>;
}
export function MetricCard({ id, extra, children }: { id: Metric; extra?: ReactNode; children: ReactNode }) {
  const { folded, update, drop, order, move } = useMonitorLayout();
  const startSort = useMetricSort(order, move);
  const open = !folded.includes(id);
  return <section data-metric={id} data-sort-key={id} onPointerDown={startSort} {...drop(id)}>
    <div className={`monitor-mini-section ${id === 'cost' ? 'monitor-mini-fee' : ''}`}>
      <h3><Button variant="ghost" size="xs" aria-expanded={open} onClick={() => update({ folded: open ? [...folded,id] : folded.filter(k=>k!==id) })}>
        {open ? <ChevronDown size={12}/> : <ChevronRight size={12}/>}{titles[id]}</Button>
        {id === 'cache' && <CacheHint/>}
      </h3>
      {open && extra}
    </div>
    {open && children}
  </section>;
}
