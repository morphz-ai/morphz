import { useId, useRef, useState } from 'react';
import { useRailPopover } from './useRailPopover.js';
import { RotateCcw, SlidersHorizontal, X } from 'lucide-react';
import { scopedStorage } from '../../local-preferences.js';
import { Button, Input, PopoverSurface, Select } from '../../components/ui/index.js';
import { formatNumber } from '../../i18n/format.js';
import { t, useLocale } from '../../i18n/index.js';
import { Tooltip } from '../../ui/Tooltip.js';
import './monitor-pricing.css';

function getFields(): readonly [string, string, string] {
  return [
    t('monitor.pricingFieldMiss'),
    t('monitor.pricingFieldHit'),
    t('monitor.pricingFieldOutput'),
  ];
}
type Rates = readonly [number, number, number];
const defaults: Rates = [1, 0.05, 5];
// Keep the original storage key so existing per-model numbers survive unchanged.
const priceKey = (model: string) => `monitor.rates.cny.v1:${model}`;
const valid = (rates: unknown): rates is Rates => Array.isArray(rates) && rates.length === 3 &&
  rates.every(value => Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER);
export function formatCost(value: number | null) {
  if (value === null) return '—';
  return value > 0 && value < 0.000001
    ? '<0.000001'
    : formatNumber(value, { minimumFractionDigits: 4, maximumFractionDigits: 6 });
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
  return t('monitor.rateHint', { miss, hit, output });
}

type Pricing = ReturnType<typeof useMonitorPricing>;

export function PriceSettings({ models, current, pricing }: {
  models: string[]; current: string; pricing: Pricing;
}) {
  useLocale();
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
    <Tooltip className="monitor-cache-tooltip" label={editing === null ? t('monitor.pricingTooltip', { model: current, hint: rateHint(pricing.read(current)) }) : ''}>
      <Button ref={trigger} className="monitor-price-trigger" size="xs" variant="ghost"
        aria-label={t('monitor.pricingTriggerAria')} aria-haspopup="dialog" aria-expanded={editing !== null}
        popoverTarget={id} aria-controls={id}>
        <SlidersHorizontal size={13} aria-hidden="true"/>{t('monitor.pricingTrigger')}
      </Button>
    </Tooltip>
    <PopoverSurface ref={surface} id={id} className="monitor-price-popover" popover="manual"
      role="dialog" aria-label={t('monitor.pricingDialogAria')} onToggle={event => {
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
  useLocale();
  const fields = getFields();
  // Keep the edited model stable even when newer requests displace it from the window.
  const [model, setModel] = useState(initial);
  const [errors, setErrors] = useState<Record<number, string>>({});
  const [resetKey, setResetKey] = useState(0);
  function update(index: number, value: number) {
    // Save this field alone, even if another input is temporarily empty.
    const next = [...pricing.read(model)];
    next[index] = value;
    let message = '';
    if (!valid(next)) message = t('monitor.pricingInvalidValue');
    else {
      try { pricing.save(model, next); }
      catch { message = t('monitor.pricingSaveFailed'); }
    }
    setErrors(previous => ({ ...previous, [index]: message, [-1]: '' }));
  }
  function reset() {
    try {
      pricing.save(model, null);
      setErrors({});
      setResetKey(n => n + 1);
    } catch {
      setErrors(previous => ({ ...previous, [-1]: t('monitor.pricingResetFailed') }));
    }
  }
  const failed = fields.findIndex((_, i) => errors[i]);
  const error = errors[-1] || (failed >= 0 ? t('monitor.pricingFieldSaveError', { field: fields[failed]!, error: errors[failed]! }) : '');
  return <form className="monitor-prices" aria-label={t('monitor.pricingFormTitle')} onSubmit={event => event.preventDefault()}>
    <div className="monitor-prices-heading">
      <h4>{t('monitor.pricingFormTitle')}</h4>
      <Button size="icon-xs" aria-label={t('monitor.pricingCloseAria')} onClick={close}><X size={15}/></Button>
    </div>
    <Select aria-label={t('monitor.model')} value={model} title={model} onChange={event => { setModel(event.target.value); setErrors({}); }}>
      {[...new Set([...models, model])].map(name => <option key={name} value={name}>{name}</option>)}
    </Select>
    <div className="monitor-prices-caption">{t('monitor.pricingPerMillionCaption')}</div>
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
    <div className="monitor-prices-caption">{t('monitor.pricingUnitNotice')}</div>
    <div className="monitor-prices-actions">
      <Button size="sm" variant="ghost" type="button" onClick={reset}><RotateCcw size={13} aria-hidden="true"/>{t('monitor.pricingReset')}</Button>
      <span className="monitor-prices-caption">{t('monitor.pricingAutoSave')}</span>
    </div>
  </form>;
}
