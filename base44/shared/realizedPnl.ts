import { extractBaseAsset } from './krakenAssets.ts';

/**
 * Realized PnL from Kraken's own fills (average-cost method, fees included).
 * Buys add cost + fee to the position; sells realize proceeds - fee - avg cost.
 */
export function realizedFromFills(fills: any[]) {
  const sorted = [...(fills || [])].sort((a, b) => (parseFloat(a.time) || 0) - (parseFloat(b.time) || 0));
  const pos: Record<string, { qty: number; cost: number }> = {};
  const bySymbol: Record<string, number> = {};
  let realized = 0, realized24h = 0;
  const cutoff = Date.now() / 1000 - 86400;

  for (const t of sorted) {
    const vol = parseFloat(t.vol) || 0;
    if (!t.pair || vol <= 0) continue;
    const sym = extractBaseAsset(t.pair);
    const cost = parseFloat(t.cost) || 0;
    const fee = parseFloat(t.fee) || 0;
    const p = (pos[sym] ||= { qty: 0, cost: 0 });
    if (t.type === 'buy') {
      p.qty += vol;
      p.cost += cost + fee;
    } else if (t.type === 'sell') {
      // Sells of coins bought before the fetched history have no known cost — skip them.
      if (p.qty <= 0) continue;
      const sold = Math.min(vol, p.qty);
      const avg = p.cost / p.qty;
      const pnl = (cost - fee) * (sold / vol) - avg * sold;
      realized += pnl;
      bySymbol[sym] = (bySymbol[sym] || 0) + pnl;
      if ((parseFloat(t.time) || 0) >= cutoff) realized24h += pnl;
      p.cost -= avg * sold;
      p.qty -= sold;
      if (p.qty <= 1e-9) { p.qty = 0; p.cost = 0; }
    }
  }
  return { realized, realized24h, bySymbol };
}