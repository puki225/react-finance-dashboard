import React, { useState, useMemo } from 'react';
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

// ─── Formatting — same conventions as PVM.js ──────────────────────────────────────────
const fmtMoney = (n, sym = '£') => {
  const v = parseFloat(n || 0);
  return (v < 0 ? '−' : '') + sym + Math.abs(v).toLocaleString('en-GB', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
};
const fmtSigned = (n, sym = '£') => {
  const v = parseFloat(n || 0);
  return (v < 0 ? '−' : '+') + sym + Math.abs(v).toLocaleString('en-GB', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
};
const fmtSignedPct = (n, suffix = 'pp') => {
  const v = parseFloat(n || 0);
  return (v < 0 ? '−' : '+') + Math.abs(v).toFixed(1) + suffix;
};
const fmtPct1 = (n) => parseFloat(n || 0).toFixed(1) + '%';

// Favorable/unfavorable, not up/down — a falling TACOS is good, a falling margin isn't.
const isFavorable = (line) => line.direction === 'lower_better' ? line.delta <= 0 : line.delta >= 0;
const lineColor = (line) => !line.material ? 'var(--muted)' : (isFavorable(line) ? 'var(--green)' : 'var(--red)');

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

function Insight({ insight }) {
  if (!insight) return null;
  return (
    <div style={{
      marginTop: 6, fontSize: 12, color: 'var(--accent2)', background: 'var(--accent)10',
      border: '1px solid var(--accent)30', borderRadius: 7, padding: '6px 10px', lineHeight: 1.4,
    }}>
      {insight.text}
    </div>
  );
}

// A diverging bar centered on zero, scaled against the largest |%-of-revenue| move across
// every £ line on the board — so a line's bar length is directly comparable to every other
// line's, the same convention Zebra BI's own IBCS variance charts use.
function VarianceRow({ line, maxAbsPct, sym }) {
  const pct = line.delta_pct_of_revenue;
  const halfWidthPct = Math.min(Math.abs(pct) / maxAbsPct, 1) * 50;
  const color = lineColor(line);
  const positive = pct >= 0;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, padding: '10px 0', borderBottom: '1px solid var(--border)' }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10 }}>
        <div style={{ width: 170, flexShrink: 0, fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>{line.label}</div>
        <div style={{ width: 170, flexShrink: 0, fontSize: 11, color: 'var(--muted)', fontFamily: 'var(--mono)' }}>
          {fmtMoney(line.s1, sym)} → {fmtMoney(line.s2, sym)}
        </div>
        <div style={{ flex: 1, position: 'relative', height: 18, background: 'var(--bg2)', borderRadius: 4, overflow: 'hidden' }}>
          <div style={{ position: 'absolute', left: '50%', top: 0, bottom: 0, width: 1, background: 'var(--border)' }} />
          <div style={{
            position: 'absolute', top: 2, bottom: 2, borderRadius: 3, background: color,
            opacity: line.material ? 0.85 : 0.35,
            left: positive ? '50%' : `${50 - halfWidthPct}%`,
            width: `${halfWidthPct}%`,
          }} />
        </div>
        <div style={{ width: 150, flexShrink: 0, textAlign: 'right', fontSize: 12, fontFamily: 'var(--mono)', fontWeight: 700, color }}>
          {fmtSigned(line.delta, sym)}
        </div>
        <div style={{ width: 90, flexShrink: 0, textAlign: 'right', fontSize: 11, fontFamily: 'var(--mono)', color: 'var(--muted)' }}>
          {fmtSignedPct(line.delta_pct_of_revenue, '% NR')}
        </div>
      </div>
      <Insight insight={line.insight} />
    </div>
  );
}

function RateCard({ line, sym }) {
  const color = lineColor(line);
  return (
    <div style={{
      background: 'var(--bg3)', border: '1px solid var(--border)', borderRadius: 12, padding: '16px 18px',
      display: 'flex', flexDirection: 'column', gap: 8, flex: 1, minWidth: 220,
      borderLeft: `3px solid ${line.material ? color : 'var(--border)'}`,
    }}>
      <div style={{ fontSize: 11, color: 'var(--muted)', fontWeight: 600, letterSpacing: '0.04em', textTransform: 'uppercase' }}>{line.label}</div>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10 }}>
        <span style={{ fontSize: 24, fontWeight: 800, fontFamily: 'var(--mono)', color: 'var(--text)' }}>{fmtPct1(line.s2)}</span>
        <span style={{ fontSize: 12, color: 'var(--muted)' }}>vs {fmtPct1(line.s1)}</span>
      </div>
      <div style={{ fontSize: 13, fontWeight: 700, fontFamily: 'var(--mono)', color }}>{fmtSignedPct(line.delta)}</div>
      <Insight insight={line.insight} />
    </div>
  );
}

export default function TestBoard() {
  const isMobile = useIsMobile();
  const [presetId, setPresetId] = useState('lm');
  const [periods, setPeriods] = useState(() => PRESETS[0].build());
  const [channel, setChannel] = useState('all');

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

  const maxAbsPct = useMemo(() => {
    if (!data?.lines) return 1;
    const m = Math.max(1, ...data.lines.map(l => Math.abs(l.delta_pct_of_revenue)));
    return m;
  }, [data]);

  return (
    <div style={{ padding: isMobile ? '16px' : '28px 32px', display: 'flex', flexDirection: 'column', gap: isMobile ? 18 : 24 }}>
      <div>
        <h1 style={{ fontSize: 22, fontWeight: 700, letterSpacing: '-0.02em' }}>P&amp;L Variance</h1>
        <p style={{ fontSize: 13, color: 'var(--muted)', marginTop: 2 }}>
          Every P&amp;L line vs a comparison period, as an absolute £ move and as a % of net revenue — plus, where the data exists to say why, what's driving the biggest swings.
          A working first cut: insights only cover Net Revenue, Gross Margin %, TACOS and OPEX so far.
        </p>
      </div>

      <PeriodControls presetId={presetId} onPreset={onPreset} periods={periods} onEditDate={onEditDate} channel={channel} onChannel={setChannel} isMobile={isMobile} />

      {loading && <div style={{ color: 'var(--muted)', fontSize: 13 }}>Loading…</div>}
      {error && <div style={{ color: '#f87171', fontSize: 13 }}>{error}</div>}

      {!loading && !error && data && (
        <>
          <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
            {data.rate_lines.map(l => <RateCard key={l.key} line={l} sym={sym} />)}
          </div>

          <div style={{ background: 'var(--bg3)', border: '1px solid var(--border)', borderRadius: 12, padding: '6px 18px' }}>
            {data.lines.map(l => <VarianceRow key={l.key} line={l} maxAbsPct={maxAbsPct} sym={sym} />)}
          </div>
        </>
      )}
    </div>
  );
}
