// Forecast accountability: every prediction is stored, later scored against the
// real 1h candle close at its horizon end, and the per-asset hit rate decides
// whether a forecast is allowed to promote a signal.

const HOUR = 3600000;
const hoursOf = (h: string) => Number(String(h || '4h').replace('h', '')) || 4;
export const MIN_EVIDENCE = 8;      // resolved forecasts needed before trusting the record
export const MIN_HIT_RATE = 0.55;   // directional accuracy needed once evidence exists

// Close price of the closed 1h candle that ends at or after `dueMs`.
function closeAt(h1: any, dueMs: number) {
  const c: number[] = h1?.closes || [];
  if (!c.length || !h1.lastOpenTime) return null;
  const lastClose = h1.lastOpenTime + HOUR;
  if (dueMs > lastClose) return null; // horizon not finished yet
  const back = Math.floor((lastClose - dueMs) / HOUR);
  const i = c.length - 1 - back;
  return i >= 0 ? c[i] : null;
}

export async function resolveForecasts(base44: any, data: Record<string, any>) {
  const E = base44.asServiceRole.entities.ForecastOutcome;
  const pending = await E.filter({ status: 'pending' }, 'due_at', 300).catch(() => []);
  const now = Date.now();
  const updates: any[] = [];
  for (const f of pending) {
    const due = new Date(f.due_at).getTime();
    if (due > now) continue;
    const sym = String(f.asset_symbol || '').toUpperCase();
    const close = data[sym]?.h1 ? closeAt(data[sym].h1, due) : null;
    if (close && f.price_at_forecast > 0) {
      const actual = ((close - f.price_at_forecast) / f.price_at_forecast) * 100;
      updates.push({ id: f.id, status: 'resolved', actual_move_pct: Math.round(actual * 100) / 100,
        direction_correct: Math.sign(actual) === Math.sign(f.predicted_move_pct), resolved_at: new Date().toISOString() });
    } else if (now - due > 48 * HOUR) {
      updates.push({ id: f.id, status: 'expired' }); // asset no longer analyzed
    }
  }
  // The backend SDK version here has no bulkUpdate, so update in small batches.
  for (let i = 0; i < updates.length; i += 6) {
    await Promise.all(updates.slice(i, i + 6).map(({ id, ...rest }) =>
      E.update(id, rest).catch((e: Error) => console.warn('[forecast] resolve failed:', e.message))));
  }
}

// Per-asset accuracy over the last 30 days of resolved forecasts.
export async function forecastEvidence(base44: any, symbols: string[]) {
  const since = new Date(Date.now() - 30 * 24 * HOUR).toISOString();
  const rows = await base44.asServiceRole.entities.ForecastOutcome
    .filter({ status: 'resolved', asset_symbol: { $in: symbols }, forecast_at: { $gte: since } }, '-forecast_at', 1000).catch(() => []);
  const out: Record<string, any> = {};
  for (const s of symbols) out[s] = { resolved: 0, hits: 0, hit_rate: null, avg_actual_on_up_calls: null };
  const upSum: Record<string, { n: number; sum: number }> = {};
  for (const r of rows) {
    const e = out[r.asset_symbol]; if (!e) continue;
    e.resolved++; if (r.direction_correct) e.hits++;
    if (r.predicted_move_pct > 0) { const u = upSum[r.asset_symbol] ||= { n: 0, sum: 0 }; u.n++; u.sum += r.actual_move_pct || 0; }
  }
  for (const s of symbols) {
    const e = out[s];
    if (e.resolved) e.hit_rate = Math.round((e.hits / e.resolved) * 1000) / 1000;
    if (upSum[s]?.n) e.avg_actual_on_up_calls = Math.round((upSum[s].sum / upSum[s].n) * 100) / 100;
    e.status = e.resolved < MIN_EVIDENCE ? 'building' : e.hit_rate >= MIN_HIT_RATE ? 'supported' : 'weak';
  }
  return out;
}

export async function recordForecasts(base44: any, preds: Record<string, any>, data: Record<string, any>) {
  const now = Date.now();
  const rows = Object.entries(preds)
    .filter(([s, p]) => data[s]?.price > 0 && Number(p?.predicted_move_pct))
    .map(([s, p]) => ({
      asset_symbol: s, horizon: p.timing_window || '4h', predicted_move_pct: p.predicted_move_pct, source: p.source,
      price_at_forecast: data[s].price, forecast_at: new Date(now).toISOString(),
      due_at: new Date(now + hoursOf(p.timing_window) * HOUR).toISOString(), status: 'pending'
    }));
  if (rows.length) await base44.asServiceRole.entities.ForecastOutcome.bulkCreate(rows).catch((e: Error) => console.warn('[forecast] record failed:', e.message));
}