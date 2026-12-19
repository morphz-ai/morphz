import { createContext, useContext, useId, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, ListFilter, Pin, RotateCcw, X } from 'lucide-react';
import { Button, PopoverSurface, Switch } from '../../components/ui/index.js';
import { scopedStorage } from '../../local-preferences.js';
import { t, useLocale } from '../../i18n/index.js';
import { CacheHint } from './MonitorCache.js';
import { useRailPopover } from './useRailPopover.js';
import { useMetricSort } from './useMetricSort.js';
import './monitor-layout.css';

export type Metric = 'cache' | 'usage' | 'cost' | 'memory' | 'rate' | 'recent';
const all: Metric[] = ['cache', 'usage', 'cost', 'memory', 'rate', 'recent'];
function getTitles(): Record<Metric, string> {
  return {
    cache: t('monitor.metric.cache'),
    usage: t('monitor.metric.usage'),
    cost: t('monitor.metric.cost'),
    memory: t('monitor.metric.memory'),
    rate: t('monitor.metric.rate'),
    recent: t('monitor.metric.recent'),
  };
}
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
  useLocale();
  const titles = getTitles();
  const layout = useMonitorLayout();
  const label = t('monitor.pinMetricLabel', { title: titles[id] });
  return <Button size="xs" variant="ghost" className="monitor-pin" aria-label={label} title={t('monitor.pinMetricTitle', { label })} {...dragPin(id)} onClick={() => layout.pin(id)}><Pin size={13}/></Button>;
}
export function LayoutEditor() {
  useLocale();
  const titles = getTitles();
  const { order, hidden, move, update, drop } = useMonitorLayout();
  const startSort = useMetricSort(order, move);
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  useRailPopover(button, surface, open);
  return <>
    <Button size="xs" variant="ghost" ref={button} aria-label={t('monitor.editLayout')} aria-expanded={open} aria-haspopup="dialog" popoverTarget={id}><ListFilter size={14}/>{t('monitor.layout')}</Button>
    <PopoverSurface id={id} ref={surface} popover="auto" className="monitor-layout-popup" role="dialog" aria-label={t('monitor.editLayout')} onToggle={e => setOpen(e.currentTarget.matches(':popover-open'))}
      onKeyDown={e => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        e.currentTarget.hidePopover();
        button.current?.focus({ preventScroll: true });
      }}>
      <div className="monitor-layout-title">{t('monitor.layoutTitle')}<Button variant="ghost" size="xs" aria-label={t('monitor.closeLayout')} onClick={() => surface.current?.hidePopover()}><X size={14}/></Button></div>
      {order.map((k,i) => <div className="monitor-layout-row" key={k} data-sort-key={k} onPointerDown={startSort} {...drop(k)}>
        <span>{titles[k]}</span>
        <Button size="xs" variant="ghost" aria-label={t('monitor.moveUp', { title: titles[k] })} disabled={!i} onClick={() => move(k,i-1)}><ArrowUp size={13}/></Button>
        <Button size="xs" variant="ghost" aria-label={t('monitor.moveDown', { title: titles[k] })} disabled={i===order.length-1} onClick={() => move(k,i+1)}><ArrowDown size={13}/></Button>
        <Switch aria-label={titles[k]} checked={!hidden.includes(k)} onChange={e => update({ hidden: e.target.checked ? hidden.filter(x=>x!==k) : [...hidden,k] })}/>
      </div>)}
      <Button size="xs" variant="ghost" onClick={() => update(normalize(null))}><RotateCcw size={13}/>{t('monitor.resetLayout')}</Button>
    </PopoverSurface>
  </>;
}
export function MetricCard({ id, extra, children }: { id: Metric; extra?: ReactNode; children: ReactNode }) {
  useLocale();
  const titles = getTitles();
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
