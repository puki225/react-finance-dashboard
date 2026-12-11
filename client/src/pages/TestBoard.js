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

const PRESETS = [
  { id: 'lm', label: 'Last Month vs PY', build: () => { const s2 = lastCompleteMonth(); return { s1: shiftCalendarYear(s2), s2 }; } },
  { id: 'lq', label: 'Last Quarter vs PY', build: () => { const s2 = lastCompleteQuarter(); return { s1: shiftCalendarYear(s2), s2 }; } },
  { id: 'l12w', label: 'L12W vs PY', build: () => { const s2 = lastNWeeks(12); return { s1: { from: addDays(s2.from, -WEEK_SHIFT_DAYS), to: addDays(s2.to, -WEEK_SHIFT_DAYS) }, s2 }; } },
];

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
  return (v < 0 ? '−' : '+') + Math.abs(v).toFixed(1);
};
const fmtPct1 = (n) => parseFloat(n || 0).toFixed(1) + '%';

// Favorable/unfavorable, not up/down — a falling TACOS is good, a falling margin isn't.
const isFavorable = (kpi) => kpi.direction === 'lower_better' ? kpi.delta <= 0 : kpi.delta >= 0;
const kpiColor = (kpi, huge) => !huge ? 'var(--muted)' : (isFavorable(kpi) ? 'var(--green)' : 'var(--red)');

const dateInput = { background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: 6, color: 'var(--text)', padding: '5px 8px', fontSize: 12, fontFamily: 'var(--mono)' };

function PeriodControls({ presetId, onPreset, periods, onEditDate, channel, onChannel, isMobile }) {
  return (
    <div style={{ display: 'flex', flexDirection: isMobile ? 'column' : 'row', gap: 14, alignItems: isMobile ? 'stretch' : 'center', flexWrap: 'wrap' }}>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        {PRESETS.map(p => (
          <button key={p.id} onClick={() => onPreset(p)} style={{
            padding: '6px 12px', borderRadius: 7, fontSize: 12, fontWeight: 600, cursor: 'pointer',
            border: `1px solid ${presetId === p.id ? 'var(--accent)' : 'var(--border)'}`,
            background: presetId === p.id ? 'var(--accent)20' : 'var(--bg3)',
            color: presetId === p.id ? 'var(--accent2)' : 'var(--muted)',
          }}>{p.label}</button>
        ))}
      </div>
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

function Insight({ insight, onHoverAsin }) {
  if (!insight) return null;
  return (
    <div style={{
      marginTop: 6, fontSize: 12, color: 'var(--accent2)', background: 'var(--accent)10',
      border: '1px solid var(--accent)30', borderRadius: 7, padding: '6px 10px', lineHeight: 1.5,
    }}>
      {insight.text}{insight.asins.length > 0 && ' '}
      {insight.asins.map((a, i) => (
        <React.Fragment key={a.asin || a.sku || i}>
          <AsinChip a={a} onHover={onHoverAsin} /> ({a.metric_label}){i < insight.asins.length - 1 ? ', ' : ''}
        </React.Fragment>
      ))}
    </div>
  );
}

// One row of the board — a Zebra-BI-style PY/AC comparison: two thin value bars (PY, then
// AC, on a scale shared across every KPI of the same unit so lengths are comparable), a
// small diverging Δ bar, and a Δ% arrow indicator. Only "huge" KPIs (flagged server-side)
// get colored instead of muted, and only they can carry a root-cause insight underneath.
function KpiRow({ kpi, scale, onHoverAsin }) {
  const isPct = kpi.unit === 'percent';
  const valueMax = isPct ? 100 : scale.maxValue;
  const deltaMax = isPct ? scale.maxPpDelta : scale.maxCurrencyDelta;
  const barWidth = (v) => Math.min(Math.abs(v) / (valueMax || 1), 1) * 100;
  const halfDeltaWidth = Math.min(Math.abs(kpi.delta) / (deltaMax || 1), 1) * 50;
  const color = kpiColor(kpi, kpi.huge);
  const positive = kpi.delta >= 0;
  const deltaLabel = isPct ? fmtSignedPp(kpi.delta) : fmtSigned(kpi.delta, scale.sym);
  const pctLabel = isPct ? null : fmtSignedPct1(kpi.delta_pct);
  const arrow = kpi.delta === 0 ? '•' : (positive ? '▲' : '▼');

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, padding: '9px 0', borderBottom: '1px solid var(--border)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <div style={{ width: 150, flexShrink: 0, fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>{kpi.label}</div>

        <div style={{ width: 110, flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
          <div style={{ height: 6, borderRadius: 3, background: 'var(--bg2)', overflow: 'hidden' }}>
            <div style={{ height: '100%', width: `${barWidth(kpi.s1)}%`, background: 'var(--border)' }} />
          </div>
          <div style={{ height: 6, borderRadius: 3, background: 'var(--bg2)', overflow: 'hidden' }}>
            <div style={{ height: '100%', width: `${barWidth(kpi.s2)}%`, background: 'var(--muted)' }} />
          </div>
        </div>

        <div style={{ width: 90, flexShrink: 0, position: 'relative', height: 16, background: 'var(--bg2)', borderRadius: 4, overflow: 'hidden' }}>
          <div style={{ position: 'absolute', left: '50%', top: 0, bottom: 0, width: 1, background: 'var(--border)' }} />
          <div style={{
            position: 'absolute', top: 2, bottom: 2, borderRadius: 3, background: color,
            opacity: kpi.huge ? 0.9 : 0.35,
            left: positive ? '50%' : `${50 - halfDeltaWidth}%`,
            width: `${halfDeltaWidth}%`,
          }} />
        </div>
        <div style={{ width: 110, flexShrink: 0, fontSize: 12, fontFamily: 'var(--mono)', fontWeight: 700, color }}>{deltaLabel}</div>

        <div style={{ width: 60, flexShrink: 0, display: 'flex', alignItems: 'center', gap: 4, fontSize: 11, fontFamily: 'var(--mono)', color }}>
          <span>{arrow}</span>
          {pctLabel && <span>{pctLabel}</span>}
        </div>
      </div>
      <Insight insight={kpi.insight} onHoverAsin={onHoverAsin} />
    </div>
  );
}

export default function TestBoard() {
  const isMobile = useIsMobile();
  const [presetId, setPresetId] = useState('lm');
  const [periods, setPeriods] = useState(() => PRESETS[0].build());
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

  // Interleaved so each rate sits right under the £ KPI it explains.
  const rows = useMemo(() => {
    if (!data) return [];
    const byKey = Object.fromEntries(data.kpis.map(k => [k.key, k]));
    const rateByKey = Object.fromEntries(data.rate_kpis.map(k => [k.key, k]));
    return [
      byKey.net_revenue,
      byKey.gross_margin, rateByKey.gross_margin_pct,
      byKey.ppc_cost, rateByKey.tacos_pct,
      byKey.product_contribution,
      byKey.opex,
      byKey.profit,
    ].filter(Boolean);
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
        <div style={{ background: 'var(--bg3)', border: '1px solid var(--border)', borderRadius: 12, padding: '4px 18px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '8px 0 4px', borderBottom: '1px solid var(--border)' }}>
            <div style={{ width: 150, flexShrink: 0 }} />
            <div style={{ width: 110, flexShrink: 0, fontSize: 9, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>PY · Current</div>
            <div style={{ width: 90, flexShrink: 0, fontSize: 9, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.05em', textAlign: 'center' }}>Δ</div>
            <div style={{ width: 110, flexShrink: 0 }} />
            <div style={{ width: 60, flexShrink: 0, fontSize: 9, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Δ%</div>
          </div>
          {rows.map(kpi => <KpiRow key={kpi.key} kpi={kpi} scale={scale} onHoverAsin={setAsinTip} />)}
        </div>
      )}

      <AsinPopup tip={asinTip} />
    </div>
  );
}
