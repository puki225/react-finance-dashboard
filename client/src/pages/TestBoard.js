import React, { useState, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useApi } from '../hooks/useApi';
import { useIsMobile } from '../hooks/useIsMobile';

// ─── Period presets — same pairing convention as PVM.js (current period vs the same
// period a year earlier), duplicated here in miniature rather than shared, since PVM's
// own module isn't set up as an importable util yet. ──────────────────────────────────
const pad2 = (n) => String(n).padStart(2, '0');
const iso = (d) => `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
const lastDayOfMonth = (year, month0) => new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();
const addDays = (dateStr, days) => iso(new Date(Date.parse(dateStr + 'T00:00:00Z') + days * 86400000));
const WEEK_SHIFT_DAYS = 364;

function lastCompleteMonth() {
  const now = new Date();
  const year = now.getUTCMonth() === 0 ? now.getUTCFullYear() - 1 : now.getUTCFullYear();
  const m0 = now.getUTCMonth() === 0 ? 11 : now.getUTCMonth() - 1;
  return { from: `${year}-${pad2(m0 + 1)}-01`, to: `${year}-${pad2(m0 + 1)}-${pad2(lastDayOfMonth(year, m0))}` };
}
function lastCompleteQuarter() {
  const now = new Date();
  const q0 = Math.floor(now.getUTCMonth() / 3);
  const year = q0 === 0 ? now.getUTCFullYear() - 1 : now.getUTCFullYear();
  const prevQ0 = q0 === 0 ? 3 : q0 - 1;
  const m0 = prevQ0 * 3;
  return { from: `${year}-${pad2(m0 + 1)}-01`, to: `${year}-${pad2(m0 + 3)}-${pad2(lastDayOfMonth(year, m0 + 2))}` };
}
function shiftCalendarYear({ from, to }) {
  const back = (s) => {
    const [y, m, d] = s.split('-').map(Number);
    const py = y - 1;
    return `${py}-${pad2(m)}-${pad2(Math.min(d, lastDayOfMonth(py, m - 1)))}`;
  };
  return { from: back(from), to: back(to) };
}
function lastNWeeks(weeks) {
  const to = iso(new Date(Date.now() - 86400000));
  return { from: addDays(to, -(weeks * 7) + 1), to };
}
// Ends yesterday, same reasoning as lastNWeeks above — today is partial and would
// understate the latest period. "This Month"/"This Quarter" and "MTD"/"QTD" are the same
// calculation (there's no "project forward" concept here) — both are offered since people
// reach for either name.
const yesterday = () => iso(new Date(Date.now() - 86400000));
const ymd = (s) => { const [y, m, d] = s.split('-').map(Number); return { y, m, d }; };
const toDateRange = (startOf) => { const to = yesterday(); return { from: startOf(to), to }; };
const mtdStart = (to) => { const { y, m } = ymd(to); return `${y}-${pad2(m)}-01`; };
const qtdStart = (to) => { const { y, m } = ymd(to); const q0 = Math.floor((m - 1) / 3); return `${y}-${pad2(q0 * 3 + 1)}-01`; };
const ytdStart = (to) => `${ymd(to).y}-01-01`;

const CALENDAR_PRESETS = [
  { id: 'mtd', label: 'MTD', build: () => { const s2 = toDateRange(mtdStart); return { s1: shiftCalendarYear(s2), s2 }; } },
  { id: 'qtd', label: 'QTD', build: () => { const s2 = toDateRange(qtdStart); return { s1: shiftCalendarYear(s2), s2 }; } },
  { id: 'ytd', label: 'YTD', build: () => { const s2 = toDateRange(ytdStart); return { s1: shiftCalendarYear(s2), s2 }; } },
  { id: 'this_month', label: 'This Month', build: () => { const s2 = toDateRange(mtdStart); return { s1: shiftCalendarYear(s2), s2 }; } },
  { id: 'this_quarter', label: 'This Quarter', build: () => { const s2 = toDateRange(qtdStart); return { s1: shiftCalendarYear(s2), s2 }; } },
  { id: 'lm', label: 'Last Month', build: () => { const s2 = lastCompleteMonth(); return { s1: shiftCalendarYear(s2), s2 }; } },
  { id: 'lq', label: 'Last Quarter', build: () => { const s2 = lastCompleteQuarter(); return { s1: shiftCalendarYear(s2), s2 }; } },
];
const ROLLING_PRESETS = [12, 11, 10, 9, 8, 7, 6, 5, 4, 3].map(w => ({
  id: `l${w}w`, label: `L${w}W`,
  build: () => { const s2 = lastNWeeks(w); return { s1: { from: addDays(s2.from, -WEEK_SHIFT_DAYS), to: addDays(s2.to, -WEEK_SHIFT_DAYS) }, s2 }; },
}));
const PRESETS = [...CALENDAR_PRESETS, ...ROLLING_PRESETS];

const CHANNELS = [
  { id: 'all', label: 'All' },
  { id: 'amazon', label: 'Amazon' },
  { id: 'shopify', label: 'Shopify' },
];

// ─── Formatting ────────────────────────────────────────────────────────────────────────
const fmtMoney = (n, sym = '£') => {
  const v = parseFloat(n || 0);
  return (v < 0 ? '−' : '') + sym + Math.abs(v).toLocaleString('en-GB', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
};
const fmtSigned = (n, sym = '£') => {
  const v = parseFloat(n || 0);
  return (v < 0 ? '−' : '+') + sym + Math.abs(v).toLocaleString('en-GB', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
};
const fmtSignedPp = (n) => {
  const v = parseFloat(n || 0);
  return (v < 0 ? '−' : '+') + Math.abs(v).toFixed(1) + 'pp';
};
const fmtSignedPct1 = (n) => {
  const v = parseFloat(n || 0);
  return (v < 0 ? '−' : '+') + Math.abs(v).toFixed(1) + '%';
};
const fmtPct1 = (n) => parseFloat(n || 0).toFixed(1) + '%';

// Favorable/unfavorable, not up/down — a falling TACOS is good, a falling margin isn't.
const isFavorable = (kpi) => kpi.direction === 'lower_better' ? kpi.delta <= 0 : kpi.delta >= 0;
const kpiColor = (kpi, huge) => !huge ? 'var(--muted)' : (isFavorable(kpi) ? 'var(--green)' : 'var(--red)');

// Shared grid so the header row and every KPI row stay pixel-locked to each other.
const ROW_GRID = '1fr 210px 190px 90px';

// Named clusters instead of an accounting subtotal hierarchy — gives the board some
// visual structure without "imitating P&L structure".
const GROUPS = [
  { title: 'Revenue & Margin', keys: ['net_revenue', 'gross_margin'] },
  { title: 'Advertising', keys: ['ppc_cost', 'tacos_pct'] },
  { title: 'Bottom Line', keys: ['product_contribution', 'opex', 'profit'] },
];

const dateInput = { background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: 6, color: 'var(--text)', padding: '5px 8px', fontSize: 12, fontFamily: 'var(--mono)' };
const periodSelect = { background: 'var(--bg3)', border: '1px solid var(--accent)', borderRadius: 7, color: 'var(--accent2)', padding: '7px 10px', fontSize: 12, fontWeight: 600, fontFamily: 'var(--font)', cursor: 'pointer' };

function PeriodControls({ presetId, onPreset, periods, onEditDate, channel, onChannel, isMobile }) {
  return (
    <div style={{ display: 'flex', flexDirection: isMobile ? 'column' : 'row', gap: 14, alignItems: isMobile ? 'stretch' : 'center', flexWrap: 'wrap' }}>
      <select
        value={presetId || ''}
        onChange={e => { const p = PRESETS.find(x => x.id === e.target.value); if (p) onPreset(p); }}
        style={periodSelect}
      >
        {!presetId && <option value="" disabled>Custom range</option>}
        <optgroup label="Calendar">
          {CALENDAR_PRESETS.map(p => <option key={p.id} value={p.id}>{p.label} vs PY</option>)}
        </optgroup>
        <optgroup label="Rolling">
          {ROLLING_PRESETS.map(p => <option key={p.id} value={p.id}>{p.label} vs PY</option>)}
        </optgroup>
      </select>
      <div style={{ display: 'flex', gap: 6 }}>
        {CHANNELS.map(c => (
          <button key={c.id} onClick={() => onChannel(c.id)} style={{
            padding: '6px 10px', borderRadius: 7, fontSize: 11, fontWeight: 600, cursor: 'pointer',
            border: `1px solid ${channel === c.id ? 'var(--accent)' : 'var(--border)'}`,
            background: channel === c.id ? 'var(--accent)20' : 'transparent',
            color: channel === c.id ? 'var(--accent2)' : 'var(--muted)',
          }}>{c.label}</button>
        ))}
      </div>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginLeft: isMobile ? 0 : 'auto', flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
          <span style={{ fontSize: 10, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Comparison</span>
          <input type="date" style={dateInput} value={periods.s1.from} onChange={e => onEditDate('s1', 'from', e.target.value)} />
          <span style={{ color: 'var(--muted)' }}>→</span>
          <input type="date" style={dateInput} value={periods.s1.to} onChange={e => onEditDate('s1', 'to', e.target.value)} />
        </div>
        <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
          <span style={{ fontSize: 10, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Current</span>
          <input type="date" style={dateInput} value={periods.s2.from} onChange={e => onEditDate('s2', 'from', e.target.value)} />
          <span style={{ color: 'var(--muted)' }}>→</span>
          <input type="date" style={dateInput} value={periods.s2.to} onChange={e => onEditDate('s2', 'to', e.target.value)} />
        </div>
      </div>
    </div>
  );
}

// Same fast custom tooltip pattern as PVM.js (native `title` has a fixed ~1s OS delay) —
// portalled to document.body so it can't get clipped by the board's own container.
function AsinPopup({ tip }) {
  if (!tip) return null;
  return createPortal(
    <div style={{
      position: 'fixed', top: tip.top, left: tip.left, zIndex: 9999, maxWidth: 260,
      background: 'var(--bg3)', border: '1px solid var(--border)', borderRadius: 10,
      padding: 10, display: 'flex', gap: 10, alignItems: 'center',
      boxShadow: '0 4px 16px rgba(0,0,0,0.35)', pointerEvents: 'none',
    }}>
      <div style={{ width: 44, height: 44, flexShrink: 0, borderRadius: 7, overflow: 'hidden', background: 'var(--bg2)', border: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        {tip.image_url
          ? <img src={tip.image_url} alt="" style={{ width: '100%', height: '100%', objectFit: 'contain' }} />
          : <span style={{ fontSize: 15, opacity: 0.2 }}>◉</span>}
      </div>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{tip.product_name || tip.asin || tip.sku}</div>
        <div style={{ fontSize: 10, color: 'var(--muted)' }}>{tip.asin || tip.sku}</div>
        {tip.metric_label && <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--accent2)', marginTop: 2 }}>{tip.metric_label}</div>}
      </div>
    </div>,
    document.body
  );
}

function AsinChip({ a, onHover }) {
  const ref = useRef(null);
  return (
    <span
      ref={ref}
      onMouseEnter={() => {
        const r = ref.current.getBoundingClientRect();
        onHover({ top: r.bottom + 6, left: r.left, ...a });
      }}
      onMouseLeave={() => onHover(null)}
      style={{ fontWeight: 700, color: 'var(--text)', textDecoration: 'underline dotted', textUnderlineOffset: 3, cursor: 'help' }}
    >
      {a.product_name || a.sku || a.asin}
    </span>
  );
}

// Plain indented note, not a boxed callout — this is our own addition on top of the
// chart, not part of the Zebra BI chart itself, so it stays visually quiet.
function Insight({ insight, onHoverAsin }) {
  if (!insight) return null;
  return (
    <div style={{
      marginTop: 4, paddingLeft: 2, borderLeft: '2px solid var(--accent)',
      fontSize: 12, color: 'var(--muted)', lineHeight: 1.5,
    }}>
      <span style={{ paddingLeft: 8 }}>
        {insight.text}{insight.asins.length > 0 && ' '}
        {insight.asins.map((a, i) => (
          <React.Fragment key={a.asin || a.sku || i}>
            <AsinChip a={a} onHover={onHoverAsin} /> ({a.metric_label}){i < insight.asins.length - 1 ? ', ' : ''}
          </React.Fragment>
        ))}
      </span>
    </div>
  );
}

// One row of the board — a Zebra-BI-style PY/AC comparison: two flat, neutral value bars
// (length is the only signal — PY and AC are never color-coded against each other, same
// as the reference chart) on a scale shared across every KPI of the same unit, a diverging
// Δ bar with its value, and a Δ%. Only "huge" KPIs (flagged server-side) get colored
// instead of muted, and only they can carry a root-cause note underneath.
function KpiRow({ kpi, scale, onHoverAsin, isLast }) {
  const isPct = kpi.unit === 'percent';
  const valueMax = isPct ? 100 : scale.maxValue;
  const deltaMax = isPct ? scale.maxPpDelta : scale.maxCurrencyDelta;
  // A real but tiny bar (e.g. OPEX next to Net Revenue) gets a 1.5% floor so it reads as a
  // deliberately small bar rather than appearing to have no data at all.
  const barWidth = (v) => v === 0 ? 0 : Math.max(Math.min(Math.abs(v) / (valueMax || 1), 1) * 100, 1.5);
  const halfDeltaWidth = Math.min(Math.abs(kpi.delta) / (deltaMax || 1), 1) * 50;
  const color = kpiColor(kpi, kpi.huge);
  const positive = kpi.delta >= 0;
  const deltaLabel = isPct ? fmtSignedPp(kpi.delta) : fmtSigned(kpi.delta, scale.sym);
  // Δ% is normally "how big a relative move was this vs its own PY value". Gross Margin is
  // the one KPI that overrides it with `delta_pp` instead — its own margin-RATE point delta
  // (e.g. "margin is down 2 points"), which is what actually matters for a rate and is a
  // genuinely different number from the £ relative change already answered by the Δ column,
  // not a duplicate of it. That override gets its own color/arrow since margin £ and margin
  // rate can in principle move in different directions (e.g. up on volume, down on rate).
  const hasPpOverride = kpi.delta_pp !== undefined;
  const pctValue = hasPpOverride ? kpi.delta_pp : (kpi.delta_pct !== undefined ? kpi.delta_pct : (kpi.s1 !== 0 ? (kpi.delta / Math.abs(kpi.s1) * 100) : null));
  const pctLabel = pctValue !== null ? (hasPpOverride ? fmtSignedPp(pctValue) : fmtSignedPct1(pctValue)) : '—';
  const pctFavorable = hasPpOverride ? (kpi.direction === 'lower_better' ? pctValue <= 0 : pctValue >= 0) : isFavorable(kpi);
  const pctColor = !kpi.huge ? 'var(--muted)' : (pctFavorable ? 'var(--green)' : 'var(--red)');
  const pctArrow = pctValue === 0 ? '—' : (pctValue > 0 ? '▲' : '▼');

  return (
    <div style={{ padding: '8px 20px', borderBottom: isLast ? 'none' : '1px solid var(--border)' }}>
      <div style={{ display: 'grid', gridTemplateColumns: ROW_GRID, columnGap: 18, alignItems: 'center' }}>
        <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>{kpi.label}</div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 3, width: '100%' }}>
          <div style={{ height: 7, borderRadius: 2, background: 'var(--bg2)', overflow: 'hidden' }}>
            <div style={{ height: '100%', width: `${barWidth(kpi.s1)}%`, borderRadius: 2, background: 'var(--border2)' }} />
          </div>
          <div style={{ height: 7, borderRadius: 2, background: 'var(--bg2)', overflow: 'hidden' }}>
            <div style={{ height: '100%', width: `${barWidth(kpi.s2)}%`, borderRadius: 2, background: 'var(--text)' }} />
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div style={{ flex: 1, position: 'relative', height: 10, background: 'var(--bg2)', borderRadius: 2, overflow: 'hidden' }}>
            <div style={{ position: 'absolute', left: '50%', top: 0, bottom: 0, width: 1, background: 'var(--border2)' }} />
            <div style={{
              position: 'absolute', top: 0, bottom: 0, borderRadius: 2, background: color,
              opacity: kpi.huge ? 1 : 0.3,
              left: positive ? '50%' : `${50 - halfDeltaWidth}%`,
              width: `${Math.max(halfDeltaWidth, kpi.delta === 0 ? 0 : 1.5)}%`,
            }} />
          </div>
          <div style={{ width: 92, flexShrink: 0, textAlign: 'right', fontSize: 13, fontFamily: 'var(--mono)', fontWeight: 700, color }}>{deltaLabel}</div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 5, fontSize: 12, fontFamily: 'var(--mono)', fontWeight: 700, color: pctColor }}>
          <span style={{ fontSize: 9 }}>{pctArrow}</span>
          <span>{pctLabel}</span>
        </div>
      </div>
      <Insight insight={kpi.insight} onHoverAsin={onHoverAsin} />
    </div>
  );
}

function KpiGroup({ title, kpis, scale, onHoverAsin }) {
  if (kpis.length === 0) return null;
  return (
    <div>
      <div style={{ padding: '10px 20px 6px', fontSize: 11, fontWeight: 700, letterSpacing: '0.08em', textTransform: 'uppercase', color: 'var(--muted)' }}>
        {title}
      </div>
      {kpis.map((kpi, i) => <KpiRow key={kpi.key} kpi={kpi} scale={scale} onHoverAsin={onHoverAsin} isLast={i === kpis.length - 1} />)}
    </div>
  );
}

export default function TestBoard() {
  const isMobile = useIsMobile();
  const [presetId, setPresetId] = useState('lm');
  const [periods, setPeriods] = useState(() => PRESETS.find(p => p.id === 'lm').build());
  const [channel, setChannel] = useState('all');
  const [asinTip, setAsinTip] = useState(null);

  const onPreset = (p) => { setPresetId(p.id); setPeriods(p.build()); };
  const onEditDate = (which, field, value) => {
    setPresetId(null);
    setPeriods(prev => ({ ...prev, [which]: { ...prev[which], [field]: value } }));
  };

  const params = useMemo(() => ({
    s1_from: periods.s1.from, s1_to: periods.s1.to,
    s2_from: periods.s2.from, s2_to: periods.s2.to,
    channel,
  }), [periods, channel]);

  const { data, loading, error } = useApi('/api/pnl-variance', params);
  const sym = data?.currency_symbol || '£';

  const groups = useMemo(() => {
    if (!data) return [];
    const byKey = Object.fromEntries([...data.kpis, ...data.rate_kpis].map(k => [k.key, k]));
    return GROUPS.map(g => ({ title: g.title, kpis: g.keys.map(k => byKey[k]).filter(Boolean) }));
  }, [data]);

  const scale = useMemo(() => {
    if (!data) return { maxValue: 1, maxCurrencyDelta: 1, maxPpDelta: 1, sym };
    const currencyKpis = data.kpis;
    const maxValue = Math.max(1, ...currencyKpis.map(k => Math.max(Math.abs(k.s1), Math.abs(k.s2))));
    const maxCurrencyDelta = Math.max(1, ...currencyKpis.map(k => Math.abs(k.delta)));
    const maxPpDelta = Math.max(1, ...data.rate_kpis.map(k => Math.abs(k.delta)));
    return { maxValue, maxCurrencyDelta, maxPpDelta, sym };
  }, [data, sym]);

  return (
    <div style={{ padding: isMobile ? '16px' : '28px 32px', display: 'flex', flexDirection: 'column', gap: isMobile ? 18 : 24 }}>
      <div>
        <h1 style={{ fontSize: 22, fontWeight: 700, letterSpacing: '-0.02em' }}>P&amp;L Variance</h1>
        <p style={{ fontSize: 13, color: 'var(--muted)', marginTop: 2 }}>
          This business's key KPIs vs a comparison period — PY/current value bars, the Δ, and the Δ%.
          Only a huge swing gets called out with its most likely cause; hover a named product for its picture.
        </p>
      </div>

      <PeriodControls presetId={presetId} onPreset={onPreset} periods={periods} onEditDate={onEditDate} channel={channel} onChannel={setChannel} isMobile={isMobile} />

      {loading && <div style={{ color: 'var(--muted)', fontSize: 13 }}>Loading…</div>}
      {error && <div style={{ color: '#f87171', fontSize: 13 }}>{error}</div>}

      {!loading && !error && data && (
        <div style={{ overflowX: 'auto' }}>
          <div style={{ border: '1px solid var(--border)', borderRadius: 8, minWidth: 760 }}>
            <div style={{ display: 'grid', gridTemplateColumns: ROW_GRID, columnGap: 18, padding: '10px 20px', borderBottom: '1px solid var(--border)' }}>
              <div />
              <div style={{ fontSize: 9, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.08em', fontWeight: 700 }}>PY · Current</div>
              <div style={{ fontSize: 9, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.08em', fontWeight: 700 }}>Δ vs PY</div>
              <div style={{ fontSize: 9, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.08em', fontWeight: 700, textAlign: 'right' }}>Δ%</div>
            </div>
            {groups.map(g => <KpiGroup key={g.title} title={g.title} kpis={g.kpis} scale={scale} onHoverAsin={setAsinTip} />)}
          </div>
        </div>
      )}

      <AsinPopup tip={asinTip} />
    </div>
  );
}
