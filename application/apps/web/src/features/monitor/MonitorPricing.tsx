import { useId, useRef, useState } from 'react';
import { useRailPopover } from './useRailPopover.js';
import { RotateCcw, SlidersHorizontal, X } from 'lucide-react';
import { scopedStorage } from '../../local-preferences.js';
import { Button, Input, PopoverSurface, Select } from '../../components/ui/index.js';
import { Tooltip } from '../../ui/Tooltip.js';
import './monitor-pricing.css';

const fields = ['未命中输入', '缓存命中', '输出'] as const;
type Rates = readonly [number, number, number];
const defaults: Rates = [1, 0.05, 5];
// Keep the original storage key so existing per-model numbers survive unchanged.
const priceKey = (model: string) => `monitor.rates.cny.v1:${model}`;
const valid = (rates: unknown): rates is Rates => Array.isArray(rates) && rates.length === 3 &&
  rates.every(value => Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER);
const amount = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 4, maximumFractionDigits: 6 });
export function formatCost(value: number | null) {
  if (value === null) return '—';
  return value > 0 && value < 0.000001 ? '<0.000001' : amount.format(value);
}

export function useMonitorPricing() {
  const [storage] = useState(() => scopedStorage());
  const [, refresh] = useState(0);
  function read(model: string) {
    const saved = storage.readLocal<unknown>(priceKey(model), null);
    return valid(saved) ? saved : defaults;
  }
  function save(model: string, rates: Rates | null) {
    if (rates) storage.writeLocal(priceKey(model), rates);
    else storage.removeLocal(priceKey(model));
    refresh(n => n + 1);
  }
  return { read, save };
}

export function rateHint([miss, hit, output]: Rates) {
  return `每百万 Token：未命中 ${miss} · 命中 ${hit} · 输出 ${output}`;
}

type Pricing = ReturnType<typeof useMonitorPricing>;

export function PriceSettings({ models, current, pricing }: {
  models: string[]; current: string; pricing: Pricing;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState<string | null>(null);

  useRailPopover(trigger, surface, editing !== null);

  function close() {
    surface.current?.hidePopover();
    trigger.current?.focus({ preventScroll: true });
  }
  return <>
    <Tooltip className="monitor-cache-tooltip" label={editing === null ? `${current} · ${rateHint(pricing.read(current))}。仅供估算，非实际账单。` : ''}>
      <Button ref={trigger} className="monitor-price-trigger" size="xs" variant="ghost"
        aria-label="设置模型单价" aria-haspopup="dialog" aria-expanded={editing !== null}
        popoverTarget={id} aria-controls={id}>
        <SlidersHorizontal size={13} aria-hidden="true"/>单价
      </Button>
    </Tooltip>
    <PopoverSurface ref={surface} id={id} className="monitor-price-popover" popover="manual"
      role="dialog" aria-label="模拟费用单价" onToggle={event => {
        setEditing(event.currentTarget.matches(':popover-open') ? current : null);
      }} onKeyDown={event => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}>
      {editing !== null && <PriceEditor models={models} initial={editing} pricing={pricing} close={close} />}
    </PopoverSurface>
  </>;
}

function PriceEditor({ models, initial, pricing, close }: {
  models: string[]; initial: string; pricing: ReturnType<typeof useMonitorPricing>; close(): void;
}) {
  // Keep the edited model stable even when newer requests displace it from the window.
  const [model, setModel] = useState(initial);
  const [errors, setErrors] = useState<Record<number, string>>({});
  const [resetKey, setResetKey] = useState(0);
  function update(index: number, value: number) {
    // Save this field alone, even if another input is temporarily empty.
    const next = [...pricing.read(model)];
    next[index] = value;
    let message = '';
    if (!valid(next)) message = '请输入有效的非负单价';
    else {
      try { pricing.save(model, next); }
      catch { message = '无法在本机保存'; }
    }
    setErrors(previous => ({ ...previous, [index]: message, [-1]: '' }));
  }
  function reset() {
    try {
      pricing.save(model, null);
      setErrors({});
      setResetKey(n => n + 1);
    } catch {
      setErrors(previous => ({ ...previous, [-1]: '无法恢复默认单价' }));
    }
  }
  const failed = fields.findIndex((_, i) => errors[i]);
  const error = errors[-1] || (failed >= 0 ? `${fields[failed]}未保存：${errors[failed]}` : '');
  return <form className="monitor-prices" aria-label="模型单价" onSubmit={event => event.preventDefault()}>
    <div className="monitor-prices-heading">
      <h4>模型单价</h4>
      <Button size="icon-xs" aria-label="关闭单价设置" onClick={close}><X size={15}/></Button>
    </div>
    <Select aria-label="模型" value={model} title={model} onChange={event => { setModel(event.target.value); setErrors({}); }}>
      {[...new Set([...models, model])].map(name => <option key={name} value={name}>{name}</option>)}
    </Select>
    <div className="monitor-prices-caption">每百万 Token 的单价</div>
    <div className="monitor-prices-rows" key={resetKey}>
      {pricing.read(model).map((rate, i) => <label key={`${model}:${i}`}>
        <i className={['missed', 'cached', 'output'][i]} aria-hidden="true" />{fields[i]}
        <span className="monitor-prices-value">
          <Input type="number" inputMode="decimal" aria-label={fields[i]} required min="0" step="any" name={fields[i]} defaultValue={rate}
            aria-invalid={!!errors[i]} onInput={event => update(i, event.currentTarget.valueAsNumber)} />
        </span>
      </label>)}
    </div>
    {error && <div role="alert">{error}</div>}
    <div className="monitor-prices-caption">各模型请使用同一计价单位，仅供估算</div>
    <div className="monitor-prices-actions">
      <Button size="sm" variant="ghost" type="button" onClick={reset}><RotateCcw size={13} aria-hidden="true"/>恢复默认</Button>
      <span className="monitor-prices-caption">输入即自动保存</span>
    </div>
  </form>;
}
