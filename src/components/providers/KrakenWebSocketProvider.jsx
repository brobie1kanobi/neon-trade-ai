import React, { createContext, useContext, useEffect, useState, useCallback, useRef } from 'react';
import { useKrakenWebSocketManager } from '@/components/hooks/useKrakenWebSocketManager';
import { useSettings } from '@/components/utils/SettingsContext';
import { base44 } from '@/api/base44Client';
import { invalidateCache } from '@/components/hooks/useDataFetching';
import { playTradeSound } from '@/components/utils/TradeSoundEngine';

// Track last execution timestamp for recovery
let lastExecutionTimestamp = null;

// Keep ONE context instance across hot reloads — re-creating it on module reload
// left already-mounted consumers pointing at a different context than the
// provider, throwing "must be used within KrakenWebSocketProvider".
const KrakenWebSocketContext = globalThis.__krakenWsContext || (globalThis.__krakenWsContext = createContext(null));

export const useKrakenWebSocket = () => {
  const context = useContext(KrakenWebSocketContext);
  if (!context) {
    throw new Error('useKrakenWebSocket must be used within KrakenWebSocketProvider');
  }
  return context;
};

/**
 * Normalize Kraken's internal asset symbols to standard symbols.
 * Kraken uses codes like XDG (Dogecoin), XXBT (Bitcoin), XETH (Ethereum), etc.
 */
const KRAKEN_SYMBOL_MAP = {
  'XXBT': 'BTC', 'XBT': 'BTC',
  'XETH': 'ETH', 'ETH2': 'ETH',
  'XXRP': 'XRP', 'XXLM': 'XLM', 'XLTC': 'LTC',
  'XDG': 'DOGE', 'XXDG': 'DOGE',
  'ZUSD': 'USD'
};

function normalizeKrakenSymbol(sym) {
  const upper = (sym || '').toUpperCase();
  if (KRAKEN_SYMBOL_MAP[upper]) return KRAKEN_SYMBOL_MAP[upper];
  // Strip staking suffixes like ".S", ".M"
  const cleaned = upper.replace(/\.\w+$/, '');
  if (KRAKEN_SYMBOL_MAP[cleaned]) return KRAKEN_SYMBOL_MAP[cleaned];
  return cleaned;
}

/**
 * Helper: compute portfolio metrics from GLOBAL WS state directly.
 * CRITICAL: Reads from GLOBAL_WS_STATE, not from React state (avoids stale closures).
 */
function computeMetricsFromGlobal() {
  // Read connection state directly from global singleton - NOT from React state
  const isConnected = !!(
    (typeof window !== 'undefined' && window.__krakenWsConnected) ||
    false
  );
  
  // Read data from global Maps directly
  const prices = {};
  const balances = {};
  const orders = {};

  // Access window globals set by the WS manager
  if (typeof window !== 'undefined') {
    // Prices from global
    if (window.__krakenWsPrices) {
      Object.assign(prices, window.__krakenWsPrices);
    }
    // Balances from global
    if (window.__krakenWsBalances) {
      Object.assign(balances, window.__krakenWsBalances);
    }
    // Orders from global
    if (window.__krakenWsOrders) {
      Object.assign(orders, window.__krakenWsOrders);
    }
  }

  let usdBalance = 0;
  let cryptoHoldingsValue = 0;
  let totalAssets = 0;

  if (balances && Object.keys(balances).length > 0) {
    usdBalance = balances['USD']?.balance || balances['USD']?.available || balances['ZUSD']?.balance || balances['ZUSD']?.available || 0;

    Object.entries(balances).forEach(([asset, balance]) => {
      const normalized = normalizeKrakenSymbol(asset);
      if (normalized === 'USD') return;
      const quantity = balance.balance || balance.available || 0;
      if (quantity <= 0) return;
      // Try both normalized and raw symbol for price lookup
      const price = prices[`${normalized}/USD`]?.price || prices[`${asset}/USD`]?.price || 0;
      cryptoHoldingsValue += quantity * price;
      totalAssets++;
    });
  }

  return {
    isConnected,
    prices,
    balances,
    orders,
    executions: [],
    usdBalance,
    cryptoHoldingsValue,
    totalPortfolioValue: usdBalance + cryptoHoldingsValue,
    totalAssets
  };
}

/**
 * Global WebSocket Provider - SINGLE SOURCE OF TRUTH for ALL Kraken data.
 *
 * Data priority (highest to lowest):
 *   1. WebSocket real-time streams (balances, prices)
 *   2. REST snapshot (getKrakenBalance) – initial load & post-trade verification
 *   3. Nothing (show loading / 0)
 *
 * Components consume `useKrakenWebSocket()` and NEVER call REST for balances.
 */
export function KrakenWebSocketProvider({ children }) {
  const { settings, user } = useSettings();
  const isSimMode = settings?.sim_trading_mode !== false;
  const shouldConnect = !isSimMode && !!user?.email;

  const wsManager = useKrakenWebSocketManager({
    subscribeToPrices: shouldConnect,
    priceSymbols: settings?.watched_crypto || [],
    subscribeToBalances: shouldConnect,
    subscribeToOrders: false,
    // Delay executions subscription to avoid rate limits at boot; we'll trigger via refreshOrders after first snapshot
    subscribeToExecutions: false
  });

  const lastRestCallRef = useRef(0);
  const lastPriceRef = useRef({});
  const hasInitialSnapshotRef = useRef(false);
  const ordersSubscribedRef = useRef(false);
  const restInFlightRef = useRef(false);
  const MIN_REST_INTERVAL = 60000; // Increased from 30s to 60s to reduce rate limits

  // CRITICAL: Counter that increments on every WS balance/price update.
  // Components that depend on live data can include this in their deps to re-render.
  const [wsUpdateCounter, setWsUpdateCounter] = useState(0);

  // ── Merged state: WS real-time + REST snapshot ──
  const [state, setState] = useState({
    isConnected: false,
    prices: {},
    balances: {},
    orders: {},
    executions: [],
    usdBalance: 0,
    cryptoHoldingsValue: 0,
    totalPortfolioValue: 0,
    totalAssets: 0
  });

  // Prevent SIM bleed: when switching into LIVE mode, clear any page-level cached wallet
  useEffect(() => {
    if (shouldConnect && typeof window !== 'undefined') {
      try {
        window.dispatchEvent(new CustomEvent('wallet:updated')); // force wallet hooks to refetch
      } catch (_) {}
    }
  }, [shouldConnect]);

  const [restData, setRestData] = useState({
    krakenBalance: null,
    krakenPnL: null,
    krakenOrders: [],
    krakenTrades: [],
    lastFetchTime: 0,
    isLoading: false,
    error: null
  });

  // ── Reactive WS state updates via window events ──
  // CRITICAL: Only runs in LIVE mode (shouldConnect = !isSimMode && !!user)
  // SIM mode should NEVER listen for Kraken WS events
  useEffect(() => {
    if (!shouldConnect) return;

    // Immediate first read
    setState(computeMetricsFromGlobal());

    const handleUpdate = () => {
      setState(computeMetricsFromGlobal());
      setWsUpdateCounter(c => c + 1);
    };

    window.addEventListener('kraken:balance-update', handleUpdate);
    window.addEventListener('kraken:price-update', handleUpdate);
    window.addEventListener('kraken:connected', handleUpdate);
    window.addEventListener('kraken:disconnected', handleUpdate);

    // Fallback interval at 30s for connection-state changes only.
    // Use functional update to avoid setting identical state (prevents re-renders).
    const interval = setInterval(() => {
      setState(prev => {
        const next = computeMetricsFromGlobal();
        // Only update if connection state actually changed
        if (prev.isConnected !== next.isConnected) return next;
        return prev;
      });
    }, 30000);

    return () => {
      window.removeEventListener('kraken:balance-update', handleUpdate);
      window.removeEventListener('kraken:price-update', handleUpdate);
      window.removeEventListener('kraken:connected', handleUpdate);
      window.removeEventListener('kraken:disconnected', handleUpdate);
      clearInterval(interval);
    };
  }, [shouldConnect]);

  // ── Manual refresh (WS re-subscribe + immediate state push) ──
  const refresh = useCallback(async () => {
    console.log('[KrakenWSProvider] Manual refresh');
    try {
      await wsManager.refreshBalances?.();
      await wsManager.refreshOrders?.();
      await new Promise(r => setTimeout(r, 500));
      setState(computeMetricsFromGlobal());
    } catch (err) {
      console.error('[KrakenWSProvider] Refresh error:', err);
    }
  }, [wsManager]);

  // Refs to hold latest callback references (avoids "before initialization" errors)
  const fetchRestDataRef = useRef(null);
  const refreshRef = useRef(refresh);
  useEffect(() => { refreshRef.current = refresh; }, [refresh]);

  // ── Trade / sync events: aggressive invalidation + sound triggers ──
  useEffect(() => {
    const handleTradeCompleted = (e) => {
      console.log('[KrakenWSProvider] Trade completed – invalidating caches');
      lastExecutionTimestamp = new Date().toISOString();
      invalidateCache();
      setTimeout(() => {
        fetchRestDataRef.current?.(true);
        refreshRef.current?.();
      }, 2000);

      // Play trade sound based on type — trade data is nested under e.detail.trade
      const tradeType = e?.detail?.trade?.type || e?.detail?.type;
      if (tradeType === 'buy') playTradeSound('buy', settings);
      else if (tradeType === 'sell') playTradeSound('sell', settings);
    };

    const handleSync = () => {
      invalidateCache();
      setTimeout(() => {
        fetchRestDataRef.current?.(true);
        refreshRef.current?.();
      }, 1500);
    };

    const handleOrderPlaced = () => {
      setTimeout(() => fetchRestDataRef.current?.(true), 2000);
    };

    const handleOrderFilled = (e) => {
      console.log('[KrakenWSProvider] Order filled on Kraken – refreshing balances');
      invalidateCache();
      setTimeout(() => {
        fetchRestDataRef.current?.(true);
        refreshRef.current?.();
      }, 1500);

      // Play sound based on the fill's side (buy/sell) from Kraken WS data
      const side = (e?.detail?.side || '').toLowerCase();
      if (side === 'buy') playTradeSound('buy', settings);
      else if (side === 'sell') playTradeSound('sell', settings);
    };

    window.addEventListener('trade:completed', handleTradeCompleted);
    window.addEventListener('kraken:synced', handleSync);
    window.addEventListener('kraken:order-placed', handleOrderPlaced);
    window.addEventListener('kraken:order-filled', handleOrderFilled);
    window.addEventListener('kraken:order-canceled', handleOrderFilled);

    return () => {
      window.removeEventListener('trade:completed', handleTradeCompleted);
      window.removeEventListener('kraken:synced', handleSync);
      window.removeEventListener('kraken:order-placed', handleOrderPlaced);
      window.removeEventListener('kraken:order-filled', handleOrderFilled);
      window.removeEventListener('kraken:order-canceled', handleOrderFilled);
    };
  }, [settings]);

  // ── WebSocket reconnect recovery ──
  useEffect(() => {
    if (!shouldConnect) return;

    const handleReconnect = async () => {
      if (!lastExecutionTimestamp) return;
      console.log('[KrakenWSProvider] Reconnected – recovering missed trades');
      try {
        const res = await base44.functions.invoke('wsRecovery', {
          action: 'recoverMissedTrades',
          since_timestamp: lastExecutionTimestamp
        });
        const result = res?.data || res;
        if (result?.trades_recovered > 0) {
          window.dispatchEvent(new CustomEvent('kraken:synced', { detail: { recovered: result.trades_recovered } }));
        }
      } catch (e) {
        console.warn('[KrakenWSProvider] Recovery failed:', e.message);
      }
    };

    window.addEventListener('kraken:ws-reconnected', handleReconnect);
    return () => window.removeEventListener('kraken:ws-reconnected', handleReconnect);
  }, [shouldConnect]);

  // ── REST fetcher (LIVE mode ONLY - never fires in SIM mode) ──
  const fetchRestData = useCallback(async (force = false) => {
    if (isSimMode || !shouldConnect) return null;

    if (restInFlightRef.current) { return null; }
    const now = Date.now();
    const timeSinceLastFetch = now - lastRestCallRef.current;
    const needsInitialSnapshot = !hasInitialSnapshotRef.current;
    const isRecoveryMode = !state.isConnected && timeSinceLastFetch > MIN_REST_INTERVAL;

    if (!force && !needsInitialSnapshot && !isRecoveryMode) {
      return null;
    }
    restInFlightRef.current = true;

    setRestData(prev => ({ ...prev, isLoading: true, error: null }));

    const reason = force ? 'forced' : needsInitialSnapshot ? 'initial' : 'recovery';
    console.log(`[KrakenWSProvider] REST fetch (${reason}) at ${new Date().toISOString()}`);
    lastRestCallRef.current = now;

    try {
      // Fetch BALANCE snapshot first to reduce rate-limit pressure; defer orders subscription
      const balanceRes = await Promise.race([
        base44.functions.invoke('getKrakenBalance', force ? { fresh: true } : {}),
        new Promise((_, rej) => setTimeout(() => rej(new Error('Balance fetch timeout')), 25000))
      ]).catch(e => {
        console.warn('[KrakenWSProvider] Balance fetch failed:', e.message);
        return { error: e.message, success: false };
      });

      const balanceData = balanceRes?.data || balanceRes;
      hasInitialSnapshotRef.current = true;
      
      console.log('[KrakenWSProvider] REST snapshot complete - Balance:', balanceData?.success, 'USD:', balanceData?.usd_balance);

      setRestData(prev => ({
        // Never let an older Kraken report replace a newer one already shown.
        krakenBalance: balanceData?.success &&
          !(prev.krakenBalance?.as_of && balanceData.as_of && balanceData.as_of < prev.krakenBalance.as_of)
          ? balanceData : prev.krakenBalance,
        krakenOrders: prev.krakenOrders || [],
        krakenTrades: prev.krakenTrades,
        krakenPnL: prev.krakenPnL,
        lastFetchTime: Date.now(),
        isLoading: false,
        error: balanceData?.success ? null : (balanceData?.error || null),
        // Only a non-stale success from Kraken counts as verified.
        isVerified: !!(balanceData?.success && !balanceData.stale),
        lastVerifiedAt: balanceData?.success && !balanceData.stale
          ? (balanceData.as_of || new Date().toISOString())
          : (balanceData?.success && balanceData.as_of ? balanceData.as_of : prev.lastVerifiedAt)
      }));

      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('kraken:snapshot-loaded', {
          detail: { balance: balanceData, orders: null }
        }));
      }

      // Keep the trade-key execution subscription well clear of the balance
      // token and initial balance snapshot. Starting both private streams at
      // once causes Kraken's temporary-lockout response on some account tiers.
      if (!ordersSubscribedRef.current && wsManager?.refreshOrders) {
        ordersSubscribedRef.current = true;
        setTimeout(() => {
          try { wsManager.refreshOrders?.(); } catch (_) {}
        }, 45000);
      }

      restInFlightRef.current = false;
      return { krakenBalance: balanceData };
    } catch (err) {
      console.error('[KrakenWSProvider] REST error:', err);
      hasInitialSnapshotRef.current = true;
      setRestData(prev => ({ ...prev, isLoading: false, error: err.message, isVerified: false }));
      restInFlightRef.current = false;
      return null;
    }
  }, [isSimMode, state.isConnected]);

  // Keep ref in sync so event handlers always call the latest version
  useEffect(() => { fetchRestDataRef.current = fetchRestData; }, [fetchRestData]);

  // ── PnL fetcher (LIVE mode ONLY) ──
  // Profit now arrives with every balance report — refreshing PnL = refreshing balance.
  const fetchPnL = useCallback(async () => {
    if (isSimMode || !shouldConnect) return;
    await fetchRestDataRef.current?.(true);
  }, [isSimMode, shouldConnect]);

  // ── Initial REST snapshot (fallback only) ──
  // The balance WebSocket is the primary source. REST is only a backstop for
  // when the WS hasn't delivered a balance snapshot yet — calling it
  // unconditionally on every boot doubles up private Kraken calls right at
  // startup, which is what was triggering "Temporary lockout" immediately
  // after opening the app.
  useEffect(() => {
    if (shouldConnect && !hasInitialSnapshotRef.current && restData.lastFetchTime === 0) {
      // Give the private balance WebSocket (staggered ~8s after mount) time to
      // authenticate and deliver its snapshot before falling back to REST.
      const timer = setTimeout(() => {
        if (hasInitialSnapshotRef.current) return;
        const wsAlreadyHasBalances = typeof window !== 'undefined' &&
          window.__krakenWsBalances && Object.keys(window.__krakenWsBalances).length > 0;

        // Always load Kraken's own balance report — it is the source of truth.
        void wsAlreadyHasBalances;
        fetchRestData(true);

      }, 3000); // balance reads are now served from a shared cross-instance cache,
                // so this no longer races the WS token for a fresh Kraken call

      // Safety: don't stay in loading forever
      const safetyTimer = setTimeout(() => {
        if (!hasInitialSnapshotRef.current) {
          console.log('[KrakenWSProvider] Safety timeout - marking snapshot complete');
          hasInitialSnapshotRef.current = true;
          setRestData(prev => ({ ...prev, isLoading: false }));
        }
      }, 25000);

      return () => { clearTimeout(timer); clearTimeout(safetyTimer); };
    }
  }, [shouldConnect]);

  // ── Keep the balance report fresh: every 60s, plus shortly after any live
  // balance change (debounced) so auto-trader fills show up without a manual sync.
  useEffect(() => {
    if (!shouldConnect) return;
    let debounce = null;
    const refreshSoon = () => {
      clearTimeout(debounce);
      debounce = setTimeout(() => {
        if (Date.now() - lastRestCallRef.current > 15000) fetchRestDataRef.current?.(true);
      }, 3000);
    };
    window.addEventListener('kraken:balance-update', refreshSoon);
    const id = setInterval(() => fetchRestDataRef.current?.(true), 60000);
    return () => {
      window.removeEventListener('kraken:balance-update', refreshSoon);
      clearInterval(id);
      clearTimeout(debounce);
    };
  }, [shouldConnect]);

  // ── PnL polling (only thing not available via WS) - every 5 min ──


  // ── FREE real-time price polling via Kraken public Ticker API (no integration credits) ──
  // Updates prices every 30s even when WS is disconnected, keeping dashboard balances fresh
  useEffect(() => {
    if (!shouldConnect) return;

    const KRAKEN_PAIR_MAP = {
      BTC: 'XXBTZUSD', ETH: 'XETHZUSD', SOL: 'SOLUSD', XRP: 'XXRPZUSD',
      ADA: 'ADAUSD', DOGE: 'XDGUSD', DOT: 'DOTUSD', LINK: 'LINKUSD',
      LTC: 'XLTCZUSD', BCH: 'BCHUSD', XLM: 'XXLMZUSD', AVAX: 'AVAXUSD',
      ATOM: 'ATOMUSD', UNI: 'UNIUSD', TRX: 'TRXUSD', PEPE: 'PEPEUSD',
      SHIB: 'SHIBUSD', HBAR: 'HBARUSD', SUI: 'SUIUSD', NEAR: 'NEARUSD',
      TRUMP: 'TRUMPUSD', BONK: 'BONKUSD', FLOKI: 'FLOKIUSD', BABY: 'BABYUSD'
    };

    const pollPrices = async () => {
      // Get symbols from REST snapshot or WS balances (can't use bestHoldings — not yet defined)
      // Normalize WS symbols (e.g., XDG → DOGE) to match REST and price map keys
      const restSymbols = (restData.krakenBalance?.holdings || []).map(h => h.symbol);
      const wsSymbols = Object.keys(state.balances)
        .map(normalizeKrakenSymbol)
        .filter(a => a !== 'USD');
      const holdingSymbols = [...new Set([...restSymbols, ...wsSymbols])].filter(Boolean);
      if (holdingSymbols.length === 0) return;

      const pairs = holdingSymbols
        .map(s => KRAKEN_PAIR_MAP[s] || `${s}USD`)
        .filter(Boolean);
      if (pairs.length === 0) return;

      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 8000);
        const resp = await fetch(
          `https://api.kraken.com/0/public/Ticker?pair=${pairs.join(',')}`,
          { signal: controller.signal, headers: { 'User-Agent': 'NeonTrade/1.0' } }
        );
        clearTimeout(timeout);

        if (!resp.ok) return;
        const data = await resp.json();
        if (data.error?.length) return;

        let updated = false;
        const priceWindow = typeof window !== 'undefined' ? (window.__krakenWsPrices || {}) : {};

        for (const sym of holdingSymbols) {
          const normalized = normalizeKrakenSymbol(sym);
          const pair = KRAKEN_PAIR_MAP[normalized] || `${normalized}USD`;
          const ticker = data.result?.[pair];
          if (!ticker?.c?.[0]) continue;
          const price = parseFloat(ticker.c[0]);
          if (price > 0) {
            const wsPair = `${normalized}/USD`;
            if (!priceWindow[wsPair] || Math.abs(priceWindow[wsPair].price - price) > 0.001) {
              // CRITICAL: Preserve change_24h (and any other fields) set by the private
              // ticker WS — this poller only refreshes price, and replacing the whole
              // object was wiping change_24h every ~30s, causing the 24h PnL card to
              // flicker between the real value and 0 even though price barely moved.
              priceWindow[wsPair] = { ...priceWindow[wsPair], price, timestamp: Date.now() };
              updated = true;
            }
          }
        }

        if (updated && typeof window !== 'undefined') {
          window.__krakenWsPrices = priceWindow;
          window.dispatchEvent(new CustomEvent('kraken:price-update'));
        }
      } catch (_e) {
        // Non-critical — silent fail
      }
    };

    // Poll immediately, then every 30s
    pollPrices();
    const id = setInterval(pollPrices, 30000);
    return () => clearInterval(id);
  }, [shouldConnect, restData.krakenBalance, state.balances]);

  // ── Recovery mode: poll REST while WS is down (conservative, 5 min) ──
  // CRITICAL: Only in LIVE mode (shouldConnect already gates on !isSimMode)
  useEffect(() => {
    if (!shouldConnect || state.isConnected || !hasInitialSnapshotRef.current) return;
    console.log('[KrakenWSProvider] WS down – entering recovery polling (every 5 min)');
    const id = setInterval(() => fetchRestData(true), 300000);
    return () => clearInterval(id);
  }, [shouldConnect, state.isConnected, fetchRestData]);

  // ── Derived: best available balance (WS > REST > cached) ──
  // Priority: WS real-time > REST snapshot > 0
  // CRITICAL: Use global window state for connection check (not stale React state)
  const wsActuallyConnected = !!(state.isConnected || (typeof window !== 'undefined' && window.__krakenWsConnected));
  // Balances the stream already delivered stay valid through brief disconnects;
  // gating on the connection flag flipped the view between stream and snapshot.
  const wsHasBalances = Object.keys(state.balances).length > 0;
  const restHasBalance = restData.krakenBalance?.success;
  
  // CRITICAL: Best-available balance logic — ANTI-FLICKER
  // REST API (getKrakenBalance) is the STABLE baseline for balances and holdings.
  // WS-derived crypto value is unreliable when WS doesn't have prices for ALL
  // holdings (missing prices → $0 → total drops → flicker). So:
  //   - USD balance: WS is accurate (it's a single number, not price-dependent)
  //   - Crypto value: Stick to REST snapshot; Dashboard recomputes with WS prices itself
  //   - Holdings list: Always prefer REST (has quantities + snapshot prices)
  
  // QUANTITIES: the live balance stream reflects every fill/buy/sell as it happens,
  // while the REST snapshot is a point-in-time copy that goes stale (and is kept
  // when a refresh gets rate-limited). So whenever the stream has balances, it
  // decides amounts; the snapshot only supplies prices/cost basis as a fallback
  // so a missing live price never zeroes a holding.
  const restHoldings = restHasBalance ? (restData.krakenBalance.holdings || []) : [];
  const restBySymbol = Object.fromEntries(restHoldings.map(h => [h.symbol, h]));

  // SOURCE OF TRUTH: Kraken's own balance report (REST) decides quantities + cash.
  // The stream's per-wallet balance math has repeatedly miscounted (e.g. LTC in
  // spot vs earn), so it's only used before the first REST snapshot arrives.
  const revalue = (h) => {
    const livePrice = state.prices[`${h.symbol}/USD`]?.price || h.current_price_usd || 0;
    if (livePrice > 0) lastPriceRef.current[h.symbol] = livePrice;
    const price = livePrice || lastPriceRef.current[h.symbol] || 0;
    return { ...h, current_price: price, current_price_usd: price, total_value_usd: (h.quantity || 0) * price, avg_cost: h.avg_cost || 0, is_simulation: false };
  };

  const bestHoldings = restHasBalance
    ? restHoldings.map(revalue)
    : wsHasBalances
    ? Object.values(Object.entries(state.balances).reduce((acc, [asset, bal]) => {
        const symbol = normalizeKrakenSymbol(asset);
        const qty = bal.balance || 0;
        if (symbol === 'USD' || qty <= 0) return acc;
        const rest = restBySymbol[symbol];
        const livePrice = state.prices[`${symbol}/USD`]?.price || state.prices[`${asset}/USD`]?.price || rest?.current_price_usd || 0;
        // Never let a momentarily-missing price zero a holding — reuse the last known one.
        if (livePrice > 0) lastPriceRef.current[symbol] = livePrice;
        const price = livePrice || lastPriceRef.current[symbol] || 0;
        const quantity = (acc[symbol]?.quantity || 0) + qty;
        acc[symbol] = {
          ...(rest || {}),
          symbol,
          quantity,
          asset_type: 'crypto',
          current_price: price,
          current_price_usd: price,
          total_value_usd: quantity * price,
          avg_cost: rest?.avg_cost || 0,
          is_simulation: false
        };
        return acc;
      }, {}))
    : restHoldings.map(h => ({ ...h, avg_cost: h.avg_cost || 0, is_simulation: false }));

  const wsHasUsd = wsHasBalances && ('USD' in state.balances || 'ZUSD' in state.balances);
  const bestUsdBalance = restHasBalance
    ? (restData.krakenBalance.usd_balance || 0)
    : (wsHasUsd ? state.usdBalance : 0);

  const bestCryptoValue = bestHoldings.reduce((sum, h) => sum + (h.total_value_usd || 0), 0);

  // Every consumer (Dashboard, Portfolio, Wallet) reads krakenBalance, so expose
  // the merged live view there too — no page can fall back to a stale snapshot.
  const mergedKrakenBalance = (restHasBalance || wsHasBalances) ? {
    ...(restData.krakenBalance || {}),
    success: true,
    connected: true,
    holdings: bestHoldings,
    total_assets: bestHoldings.length,
    usd_balance: bestUsdBalance,
    total_usd_balance: bestUsdBalance,
    total_crypto_value_usd: bestCryptoValue,
    total_portfolio_value_usd: bestUsdBalance + bestCryptoValue
  } : restData.krakenBalance;

  const hasData = !!(restHasBalance || wsHasBalances);

  // PROFIT: derived from Kraken's balance report (cost basis from Kraken's trade
  // history, 24h-ago prices, net deposits) and re-valued with live prices so
  // every page shows the same 24h and lifetime numbers.
  const basePnl = restHasBalance ? restData.krakenBalance.pnl : null;
  let livePnL = null;
  if (basePnl) {
    let unrealized = 0, costBasis = 0, d24 = 0, v24 = 0;
    for (const h of bestHoldings) {
      const qty = h.quantity || 0, price = h.current_price_usd || 0;
      if (h.avg_cost > 0 && price > 0) { unrealized += qty * (price - h.avg_cost); costBasis += qty * h.avg_cost; }
      if (h.price_24h_ago > 0 && price > 0) { d24 += qty * (price - h.price_24h_ago); v24 += qty * h.price_24h_ago; }
    }
    const totalValue = bestUsdBalance + bestCryptoValue;
    // Kraken's deposit history is incomplete, so lifetime = open-position profit.
    void totalValue;
    const hasDeposits = false;
    const lifetime = unrealized;
    const prevTotal = bestUsdBalance + v24;
    livePnL = {
      success: true,
      pnl_24h: d24,
      pnl_24h_pct: prevTotal > 0 ? (d24 / prevTotal) * 100 : 0,
      pnl_lifetime: lifetime,
      pnl_lifetime_pct: hasDeposits
        ? (basePnl.net_deposits > 0 ? (lifetime / basePnl.net_deposits) * 100 : 0)
        : (costBasis > 0 ? (unrealized / costBasis) * 100 : 0),
      unrealized_pnl: unrealized,
      unrealized_pnl_pct: costBasis > 0 ? (unrealized / costBasis) * 100 : 0,
      realized_pnl: basePnl.realized_pnl || 0,
      realized_pnl_24h: basePnl.realized_pnl_24h || 0,
      realized_basis: basePnl.realized_basis || null,
      account_lifetime: basePnl.account_lifetime ?? null,
      account_lifetime_basis: basePnl.account_lifetime_basis || null,
      net_deposits: basePnl.net_deposits,
      lifetime_source: basePnl.lifetime_source,
      positions: bestHoldings.map(h => ({ symbol: h.symbol, quantity: h.quantity, avgPrice: h.avg_cost }))
    };
  }

  const value = {
    ...state,
    // CRITICAL: Counter that increments on every WS event — use in dependency arrays
    wsUpdateCounter,
    // Override connection status with global check
    isConnected: wsActuallyConnected,
    // Override with best-available merged values
    usdBalance: bestUsdBalance,
    cryptoHoldingsValue: bestCryptoValue,
    totalPortfolioValue: bestUsdBalance + bestCryptoValue,
    // Derived holdings for consumers
    bestHoldings,
    hasData,
    refresh,
    wsManager,
    krakenBalance: mergedKrakenBalance,
    krakenPnL: livePnL,
    krakenOrders: restData.krakenOrders,
    krakenTrades: restData.krakenTrades,
    restDataLoading: restData.isLoading,
    restDataError: restData.error,
    lastRestFetchTime: restData.lastFetchTime,
    balanceVerified: !!restData.isVerified,
    lastVerifiedAt: restData.lastVerifiedAt || null,
    fetchKrakenData: fetchRestData,
    fetchPnL
  };

  return (
    <KrakenWebSocketContext.Provider value={value}>
      {children}
    </KrakenWebSocketContext.Provider>
  );
}