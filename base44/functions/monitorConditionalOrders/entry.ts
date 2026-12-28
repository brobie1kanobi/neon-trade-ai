import { createClientFromRequest } from 'npm:@base44/sdk@0.8.25';
import { evaluateProfitLock } from '../../shared/profitLock.ts';
import { getMinOrderSizes, FALLBACK_MIN_ORDER_SIZES } from '../../shared/krakenMinimums.ts';
import { krakenPausedUntil } from '../../shared/krakenCircuit.ts';

/**
 * Server-side TP/SL Monitor - runs as a scheduled automation (hourly)
 * 
 * Fetches all active ConditionalOrder records, checks current Kraken prices,
 * and executes market sells when TP/SL/trailing conditions are met.
 * This ensures orders are enforced even when the app is not open.
 */

const KRAKEN_PAIR_MAP = {
  'BTC': 'XXBTZUSD', 'ETH': 'XETHZUSD', 'SOL': 'SOLUSD', 'XRP': 'XXRPZUSD',
  'ADA': 'ADAUSD', 'DOGE': 'XDGUSD', 'DOT': 'DOTUSD', 'LINK': 'LINKUSD',
  'MATIC': 'MATICUSD', 'POL': 'POLUSD', 'AVAX': 'AVAXUSD', 'UNI': 'UNIUSD',
  'ATOM': 'ATOMUSD', 'LTC': 'XLTCZUSD', 'BCH': 'BCHUSD', 'XLM': 'XXLMZUSD',
  'TRX': 'TRXUSD', 'SHIB': 'SHIBUSD', 'PEPE': 'PEPEUSD', 'HBAR': 'HBARUSD',
  'SUI': 'SUIUSD', 'NEAR': 'NEARUSD', 'ARB': 'ARBUSD', 'OP': 'OPUSD',
  'INJ': 'INJUSD', 'FIL': 'FILUSD', 'ALGO': 'ALGOUSD', 'APT': 'APTUSD',
  'TRUMP': 'TRUMPUSD', 'TAO': 'TAOUSD', 'KAS': 'KASUSD', 'FET': 'FETUSD',
  'TIA': 'TIAUSD', 'JUP': 'JUPUSD', 'WIF': 'WIFUSD', 'BONK': 'BONKUSD',
  'FLOKI': 'FLOKIUSD'
};

// Refreshed from Kraken's live minimums at the start of every run.
let MIN_ORDER_SIZES: Record<string, number> = FALLBACK_MIN_ORDER_SIZES;

// Normalize Kraken asset key (e.g., XXLM -> XLM, XBT -> BTC)
function normalizeAssetKey(key) {
  let s = String(key || '').toUpperCase();
  if (s.startsWith('Z') && s.length === 4) s = s.slice(1);
  if (s.startsWith('XX') && s.length <= 5) s = s.slice(1);
  if (s.startsWith('X') && s.length === 4) s = s.slice(1);
  const map = { XBT: 'BTC', XXBT: 'BTC', XDG: 'DOGE' };
  return map[s] || s;
}

// Total holdings (free + locked by resting orders), filled alongside the available
// map so the monitor can tell "coins are locked" apart from "coins are gone".
let lastTotalMap = {};

// Fetch available (free) holdings per asset from Kraken extended balance
async function getAvailableMap(base44, fresh = false) {
  lastTotalMap = {};
  try {
    const resp = await base44.asServiceRole.functions.invoke('krakenApi', { action: 'getExtendedBalance', payload: fresh ? { bypassCache: true } : {} });
    let data = resp?.data || resp;
    if (data?.data) data = data.data;
    const out = {};
    const bal = data?.balance || data;
    if (!bal) return out;
    lastTotalMap = {};
    for (const [k, v] of Object.entries(bal)) {
      const t = parseFloat((v && typeof v === 'object') ? (v.balance ?? v.total ?? 0) : (v || 0)) || 0;
      if (t > 0) lastTotalMap[normalizeAssetKey(k)] = t;
    }
    for (const [k, v] of Object.entries(bal)) {
      const sym = normalizeAssetKey(k);
      let qty = 0;
      if (v && typeof v === 'object') {
        const rawBal = parseFloat(v.balance ?? v.total ?? 0) || 0;
        const heldTrade = parseFloat(v.hold_trade ?? v.hold ?? 0) || 0;
        const heldFunding = parseFloat(v.hold_funding ?? 0) || 0;
        const avail = parseFloat(v.available ?? (rawBal - heldTrade - heldFunding));
        qty = isFinite(avail) ? avail : Math.max(0, rawBal - heldTrade - heldFunding);
      } else {
        qty = parseFloat(v || 0) || 0;
      }
      if (qty < 0) qty = 0;
      if (!isNaN(qty)) out[sym] = qty;
    }
    return out;
  } catch (_e) {
    console.warn('[monitor] getAvailableMap failed:', _e.message);
    return {};
  }
}

async function fetchKrakenPrices(symbols) {
  const pairs = symbols.map(s => KRAKEN_PAIR_MAP[s] || `${s}USD`);
  const prices = {};
  if (pairs.length === 0) return prices;

  try {
    const resp = await fetch(`https://api.kraken.com/0/public/Ticker?pair=${pairs.join(',')}`);
    if (!resp.ok) throw new Error(`Kraken ticker ${resp.status}`);
    const data = await resp.json();
    if (data.error?.length) console.warn('[monitor] Kraken warnings:', data.error);

    for (const sym of symbols) {
      const pair = KRAKEN_PAIR_MAP[sym] || `${sym}USD`;
      // Kraken returns data under various key formats
      const ticker = data.result?.[pair]
        || data.result?.[`X${sym}ZUSD`]
        || data.result?.[`${sym}USD`];
      if (ticker?.c?.[0]) {
        prices[sym] = parseFloat(ticker.c[0]);
      }
    }
  } catch (e) {
    console.error('[monitor] Price fetch error:', e.message);
  }
  return prices;
}

Deno.serve(async (req) => {
  const start = Date.now();
  try {
    const base44 = createClientFromRequest(req);

    // Auth check – require admin role; reject unauthenticated requests
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (user.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });
    // CIRCUIT BREAKER: no price checks or sells while Kraken is blocking the app.
    const pausedUntil = await krakenPausedUntil(base44);
    if (pausedUntil) return Response.json({ success: true, message: `Kraken unreachable — monitor paused until ${pausedUntil}`, kraken_paused_until: pausedUntil });
    MIN_ORDER_SIZES = await getMinOrderSizes();

    // 1. Fetch all active conditional orders
    const allOrders = await base44.asServiceRole.entities.ConditionalOrder.filter({ status: 'active' });

    // SECURITY: live (real-money) orders run against the shared Kraken account,
    // so they are only honored when the order's OWNER is an admin. Live orders
    // created by anyone else are cancelled and never executed.
    const admins = await base44.asServiceRole.entities.User.filter({ role: 'admin' });
    const adminIds = new Set(admins.map((u) => u.id));
    const orders = [];
    for (const o of allOrders) {
      if (o.is_simulation !== false || adminIds.has(o.created_by_id)) { orders.push(o); continue; }
      console.warn(`[monitor] Cancelling unauthorized live order ${o.id} (owner ${o.created_by_id} is not an admin)`);
      await base44.asServiceRole.entities.ConditionalOrder.update(o.id, {
        status: 'cancelled',
        closure_reason: 'Live trading is restricted to admins; order was not executed'
      });
    }
    if (!orders.length) {
      console.log('[monitor] No active conditional orders.');
      return Response.json({ success: true, processed: 0, executed: 0 });
    }
    console.log(`[monitor] ${orders.length} active conditional orders`);

    // 2. Fetch current prices for all relevant symbols
    const symbols = [...new Set(orders.map(o => o.symbol))];
    const prices = await fetchKrakenPrices(symbols);
    console.log('[monitor] Prices:', JSON.stringify(prices));

    let processed = 0;
    let executed = 0;
    const results = [];
    // CRITICAL: Fetch the live-account available-balance map ONCE per run and
    // reuse it for every triggered order below. Previously each triggered
    // order called getExtendedBalance separately, so a run with several
    // simultaneous TP/SL hits fired multiple redundant private Kraken calls
    // in the same few seconds — a major contributor to "Temporary lockout".
    let availMapCache = null;
    // DUPLICATE-SELL GUARD: once a symbol has been sold in this run, any other
    // ConditionalOrder on that same symbol must NOT be sold again. Stacked
    // orders on one position were firing two market sells seconds apart.
    const soldSymbols = new Set();
    const getAvailMapCached = async () => {
      if (!availMapCache) availMapCache = await getAvailableMap(base44);
      return availMapCache;
    };

    // 3. Evaluate each order
    for (const order of orders) {
      const price = prices[order.symbol];
      if (!price) {
        console.warn(`[monitor] No price for ${order.symbol}, skipping order ${order.id}`);
        continue;
      }
      processed++;

      const { id, symbol, quantity, purchase_price, gain_margin, loss_margin,
              is_simulation, trailing_enabled, highest_price, trailing_margin,
              kraken_tp_order_id, kraken_sl_order_id, asset_type, signal_id } = order;

      // CRITICAL: If this position already has a REAL resting take-profit order on
      // Kraken, the exchange owns the exit — do not touch it. Previously this
      // monitor evaluated its own TP/profit-lock/trailing rules on top of the
      // exchange order, and on trigger it CANCELLED the resting Kraken TP and
      // market-sold instead. That is why take-profit orders kept showing up as
      // "Canceled" seconds/minutes after being placed and exits landed as market
      // sells at worse prices. A resting TP fires on Kraken's matching engine the
      // instant the target trades; this function cannot beat it and must not race it.
      // The STOP-LOSS, however, must still be enforced here: Kraken spot can't hold
      // a resting TP and SL on the same coins, so no exchange SL exists. Skipping
      // these orders entirely let losing positions sink with no exit at all.
      // A zero/negative gain_margin is a "recovery exit" (sell once the loss shrinks
      // to that level) — it sits below the exchange TP, so this monitor must run it.
      const exchangeOwnsTp = !is_simulation && !!kraken_tp_order_id && gain_margin > 0;

      const gainPct = ((price - purchase_price) / purchase_price) * 100;
      let shouldSell = false;
      let reason = '';

      // Update trailing high-water mark
      let peak = highest_price || purchase_price;
      if (price > peak) {
        peak = price;
        await base44.asServiceRole.entities.ConditionalOrder.update(id, { highest_price: peak });
      }

      // Take-Profit check
      if (gainPct >= gain_margin) {
        shouldSell = true;
        reason = gain_margin > 0
          ? `Take-Profit hit (+${gainPct.toFixed(2)}% >= +${gain_margin}%)`
          : `Recovery Exit hit (${gainPct.toFixed(2)}% >= ${gain_margin}%)`;
      }

      // Stop-Loss check
      if (!shouldSell && gainPct <= -loss_margin) {
        shouldSell = true;
        reason = `Stop-Loss hit (${gainPct.toFixed(2)}% <= -${loss_margin}%)`;
      }

      // PROFIT LOCK — sell a near-target position that starts rolling over,
      // so a run to +2.5% on a 3% target isn't given back entirely.
      if (!shouldSell) {
        const lock = evaluateProfitLock({
          purchasePrice: purchase_price,
          price,
          peak,
          gainMargin: gain_margin
        });
        if (lock) {
          shouldSell = true;
          reason = lock.reason;
        }
      }

      // Trailing stop check — only ARM once price has moved up by at least
      // trailing_margin% from entry, so a trailing sell always locks in a
      // real gain instead of firing on a tiny uptick followed by a pullback.
      const peakGainPct = ((peak - purchase_price) / purchase_price) * 100;
      if (!shouldSell && trailing_enabled && trailing_margin > 0 && peakGainPct >= trailing_margin) {
        const dropPct = ((peak - price) / peak) * 100;
        if (dropPct >= trailing_margin) {
          shouldSell = true;
          reason = `Trailing Stop hit (${dropPct.toFixed(2)}% drop from peak $${peak.toFixed(2)})`;
        }
      }

      if (!shouldSell) continue;
      // Exchange TP owns the upside exit — only a stop-loss overrides it.
      if (exchangeOwnsTp && !reason.startsWith('Stop-Loss')) continue;

      if (soldSymbols.has(symbol)) {
        console.warn(`[monitor] ${symbol} #${id}: already sold in this run — cancelling duplicate order instead of selling again`);
        await base44.asServiceRole.entities.ConditionalOrder.update(id, {
          status: 'cancelled',
          closure_reason: `Auto-cancelled: duplicate order — ${symbol} position was already closed in this run`,
          executed_at: new Date().toISOString()
        });
        results.push({ id, symbol, reason, error: 'Duplicate order for already-closed position' });
        continue;
      }

      console.log(`[monitor] TRIGGERED ${symbol} #${id}: ${reason} | price=$${price}`);

      // BUG FIX #2: Sell ONLY this order's tracked quantity, not the full account balance.
      // This prevents stacked orders from eating each other's positions.
      let sellQuantity = quantity;
      const minQty = MIN_ORDER_SIZES[symbol] || 0.00001;

      let linkedCancelled = false;
      if (!is_simulation) {
        // Resting TP/SL orders lock the coins (available = 0). Cancel them FIRST,
        // then read a fresh balance — otherwise the position looks "consumed" and
        // the protection record gets cancelled instead of the stop-loss selling.
        const linked = [kraken_tp_order_id, kraken_sl_order_id].filter(Boolean);
        if (!linked.length) {
          // No stored ids — find any resting SELL on this coin that would lock the balance.
          const ooRes = await base44.asServiceRole.functions.invoke('krakenApi', { action: 'getOpenOrders', payload: { bypassCache: true } }).catch(() => null);
          const pairNames = [KRAKEN_PAIR_MAP[symbol], `${symbol}USD`, symbol === 'BTC' ? 'XBTUSD' : null].filter(Boolean);
          for (const o of ((ooRes?.data || ooRes)?.orders || [])) {
            if (o.descr?.type === 'sell' && pairNames.includes(o.descr?.pair)) linked.push(o.order_id);
          }
        }
        if (linked.length) {
          const cres = await base44.asServiceRole.functions.invoke('krakenTrade', { action: 'cancel_order', orderIds: linked })
            .catch((e) => ({ data: { success: false, error: e.message } }));
          const cd = cres?.data || cres;
          linkedCancelled = true;
          if (!cd?.success && !/unknown order/i.test(cd?.error || '')) {
            console.warn(`[monitor] ${symbol} #${id}: could not cancel linked orders (${cd?.error}) — will retry next run`);
            results.push({ id, symbol, reason, error: `Cancel linked orders failed: ${cd?.error}` });
            continue;
          }
          await new Promise((r) => setTimeout(r, 1500));
          availMapCache = await getAvailableMap(base44, true);
        }

        // Verify there's enough available on Kraken to fill THIS order's quantity
        const availMap = await getAvailMapCached();
        const available = availMap[symbol] || 0;

        // CRITICAL: Only sell this order's quantity, NOT the full balance.
        // If available < order qty, this order's position was already consumed
        // (likely by a stacked duplicate order that fired first). Cancel cleanly.
        if (available < minQty || quantity > available * 1.05) {
          // Coins still on the account but locked by a resting order (or a failed
          // cancel / empty balance read) — the position is NOT gone. Keep tracking it
          // and retry next run instead of dropping its stop-loss coverage.
          const total = lastTotalMap[symbol] || 0;
          if (Object.keys(lastTotalMap).length === 0 || total >= quantity * 0.95) {
            console.warn(`[monitor] ${symbol} #${id}: coins locked or balance unreadable (available=${available.toFixed(8)}, total=${total.toFixed(8)}) — keeping order active, retry next run`);
            results.push({ id, symbol, reason, error: 'Coins locked by a resting order — retrying next run' });
            continue;
          }
          // Position already consumed — cancel this stale order
          console.warn(`[monitor] ${symbol} #${id}: position consumed (available=${available.toFixed(8)}, order qty=${quantity}) — cancelling stale order`);
          await base44.asServiceRole.entities.ConditionalOrder.update(id, {
            status: 'cancelled',
            closure_reason: `Auto-cancelled: position already consumed. Available ${symbol}: ${available.toFixed(8)}, order needed: ${quantity}`,
            executed_at: new Date().toISOString()
          });
          results.push({ id, symbol, reason, error: `Position consumed: ${available.toFixed(8)} < ${quantity}` });
          continue;
        }

        // Sell the EXACT original order quantity (no haircut — that left unsellable
        // dust). Only fall back to the available balance if it's genuinely short.
        const exactQty = Math.floor(quantity * 1e8 + 1e-6) / 1e8;
        const availQty = Math.floor(available * 1e8 + 1e-6) / 1e8;
        sellQuantity = (availQty + 1e-8 >= exactQty) ? exactQty : availQty;

        if (sellQuantity < minQty) {
          console.warn(`[monitor] ${symbol} #${id}: adjusted sell qty ${sellQuantity} below Kraken minimum ${minQty} - cancelling`);
          await base44.asServiceRole.entities.ConditionalOrder.update(id, {
            status: 'cancelled', closure_reason: `Auto-cancelled: adjusted quantity (${sellQuantity.toFixed(8)}) below Kraken minimum (${minQty})`,
            executed_at: new Date().toISOString()
          });
          results.push({ id, symbol, reason, error: `Below minimum after adjustment` });
          continue;
        }

        console.log(`[monitor] ${symbol}: order qty=${quantity}, available=${available.toFixed(8)}, selling=${sellQuantity.toFixed(8)}`);
      }

      try {
        // Cancel any existing Kraken TP/SL orders to prevent double-sell
        const toCancel = [kraken_tp_order_id, kraken_sl_order_id].filter(Boolean);
        if (toCancel.length && !is_simulation && !linkedCancelled) {
          try {
            await base44.asServiceRole.functions.invoke('krakenTrade', {
              action: 'cancel_order', orderIds: toCancel
            });
          } catch (ce) {
            console.warn(`[monitor] Cancel linked orders failed: ${ce.message}`);
          }
        }

        let sellResult;
        if (is_simulation) {
          sellResult = { success: true, order_id: `sim_${Date.now()}` };
        } else {
          const res = await base44.asServiceRole.functions.invoke('krakenTrade', {
            action: 'place_order', symbol, side: 'sell', quantity: sellQuantity, orderType: 'market'
          });
          sellResult = res?.data || res;
        }

        if (sellResult?.success) {
          executed++;
          soldSymbols.add(symbol);
          // Invalidate the cached balance snapshot — this sale changed the
          // account's available balance, so any later order in this same run
          // (e.g. a second order on the same symbol) must see the fresh amount.
          if (!is_simulation) availMapCache = null;
          await base44.asServiceRole.entities.ConditionalOrder.update(id, {
            status: 'executed', closure_reason: reason, executed_at: new Date().toISOString()
          });

          let exitReason = 'manual';
          if (reason.includes('Take-Profit')) exitReason = 'take_profit';
          else if (reason.includes('Profit Lock')) exitReason = 'take_profit';
          else if (reason.includes('Stop-Loss')) exitReason = 'stop_loss';
          else if (reason.includes('Trailing')) exitReason = 'trailing_stop';

          if (is_simulation) {
            // SIM has no exchange to reconcile against, so the simulated price
            // IS the truth here — record and notify immediately.
            await base44.asServiceRole.entities.Trade.create({
              symbol, type: 'sell', asset_type: asset_type || 'crypto',
              quantity: sellQuantity, price, total_value: sellQuantity * price,
              status: 'filled', is_auto_trade: true, is_simulation: true,
              signal_id, kraken_order_id: sellResult.order_id,
              exit_purchase_price: purchase_price, exit_reason: exitReason,
              filled_at: new Date().toISOString()
            });

            await base44.asServiceRole.entities.Notification.create({
              title: `SIM ${reason.split(' ')[0]}: ${symbol}`,
              message: `Sold ${sellQuantity} ${symbol} @ $${price.toFixed(6)} – ${reason}`,
              type: gainPct >= 0 ? 'success' : 'warning', read: false,
              details_json: JSON.stringify({ symbol, quantity: sellQuantity, price, reason, is_simulation: true })
            });

            try {
              const outcomePct = ((price - purchase_price) / purchase_price) * 100;
              const entryTime = new Date(order.created_date || order.updated_date).getTime();
              await base44.asServiceRole.entities.ModelPerformance.create({
                signal_id: signal_id || null,
                trade_id: sellResult.order_id || null,
                asset_symbol: symbol,
                entry_price: purchase_price,
                exit_price: price,
                outcome_percentage: Math.round(outcomePct * 100) / 100,
                duration_held_minutes: Math.round((Date.now() - entryTime) / 60000),
                is_success: outcomePct > 0,
                exit_reason: exitReason,
                is_simulation: true,
                source: 'simulation'
              });
            } catch (mpErr) {
              console.warn(`[monitor] ModelPerformance write failed for ${symbol}:`, mpErr.message);
            }
          } else {
            // LIVE: this function does NOT know the fill price. The ticker price it
            // read is an estimate, and writing it as a completed trade was inventing
            // profit that never happened (and produced a second, contradictory record
            // once the exchange sync wrote the real fill). Record the sale as
            // PENDING_FILL with no price, no value and no profit claim. syncTradesWithKraken
            // corrects THIS SAME record from Kraken's authoritative fill and only then
            // notifies the user and writes performance analytics.
            await base44.asServiceRole.entities.Trade.create({
              symbol, type: 'sell', asset_type: asset_type || 'crypto',
              quantity: sellQuantity, price: 0, total_value: 0,
              status: 'pending_fill', is_auto_trade: true, is_simulation: false,
              signal_id, kraken_order_id: sellResult.order_id,
              exit_purchase_price: purchase_price, exit_reason: exitReason,
              submitted_at: new Date().toISOString()
            });
            console.log(`[monitor] ${symbol}: sell sent to Kraken (${sellResult.order_id}) — awaiting real fill from exchange sync`);
          }

          results.push({ id, symbol, reason, trigger_price: price, success: true, awaiting_fill: !is_simulation });
        } else {
          console.error(`[monitor] Sell failed for ${symbol}: ${sellResult?.error}`);
          await base44.asServiceRole.entities.ConditionalOrder.update(id, {
            status: 'failed', error_message: sellResult?.error || 'Unknown sell error',
            executed_at: new Date().toISOString()
          });
          await base44.asServiceRole.entities.Notification.create({
            title: `SELL FAILED: ${symbol}`, message: `${reason} but sell failed: ${sellResult?.error}`,
            type: 'error', read: false
          });
          results.push({ id, symbol, reason, error: sellResult?.error });
        }
      } catch (err) {
        console.error(`[monitor] Error processing ${symbol} #${id}: ${err.message}`);
        await base44.asServiceRole.entities.ConditionalOrder.update(id, {
          status: 'failed', error_message: err.message, executed_at: new Date().toISOString()
        });
        results.push({ id, symbol, reason, error: err.message });
      }
    }

    console.log(`[monitor] Done: ${processed} checked, ${executed} executed in ${Date.now() - start}ms`);
    return Response.json({ success: true, processed, executed, results, duration_ms: Date.now() - start });

  } catch (err) {
    console.error('[monitor] Fatal:', err.message);
    return Response.json({ success: false, error: err.message }, { status: 500 });
  }
});