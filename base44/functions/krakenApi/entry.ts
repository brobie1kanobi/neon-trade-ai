import { createClientFromRequest } from 'npm:@base44/sdk@0.8.20';
import { parseKrakenResponse, isTransientKrakenError } from '../../shared/krakenResponse.ts';
import { krakenGate, krakenFailed, krakenRecovered, isKrakenBlockError } from '../../shared/krakenCircuit.ts';

/**
 * Kraken API Proxy - Secrets-based version (no DB-stored keys)
 *
 * Keys are read from application secrets:
 * - Balance (read-only) key: Kraken_API_Key + Kraken_API_Secret
 * - Trade key (order placement): Trade_Key + Trade_Secret
 *
 * Read-only actions use the Balance key; WebSocket token for trading uses the Trade key.
 */

const KRAKEN_API_URL = 'https://api.kraken.com';
const API_TIMEOUT = 10000;
const MAX_NONCE_RETRIES = 3;

// In-memory WS token cache per key type
const wsTokenCache = new Map(); // key: 'balance'|'trade' => { token, expiresAt, fingerprint }
// De-duplicate in-flight requests for WS token
const inFlight = new Map(); // keyType => Promise

class TokenBucket {
  constructor(capacity, refillPerSec) {
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.tokens = capacity;
    this.lastRefill = Date.now();
  }
  refill() {
    const now = Date.now();
    const elapsed = (now - this.lastRefill) / 1000;
    this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerSec);
    this.lastRefill = now;
  }
  async remove(cost = 1, maxWaitMs = 8000) {
    const deadline = Date.now() + maxWaitMs;
    while (true) {
      this.refill();
      if (this.tokens >= cost) {
        this.tokens -= cost;
        return;
      }
      const deficit = cost - this.tokens;
      const waitMs = Math.ceil((deficit / this.refillPerSec) * 1000) + 50;
      const now = Date.now();
      if (now + waitMs > deadline) {
        const remaining = Math.max(0, deadline - now);
        if (remaining === 0) return; // give up without consuming to avoid bursts
        await new Promise(res => setTimeout(res, remaining));
      } else {
        await new Promise(res => setTimeout(res, waitMs));
      }
    }
  }
}
const rateLimiters = new Map();
function getLimiter(bucketKey, type = 'balance') {
  const key = `${bucketKey}:${type}`;
  if (!rateLimiters.has(key)) {
    // Conservative limits — Kraken allows ~15 tokens with 1/sec refill for Starter tier
    const cfg = type === 'trade' ? { capacity: 3, refillPerSec: 0.5 } : { capacity: 4, refillPerSec: 0.33 };
    rateLimiters.set(key, new TokenBucket(cfg.capacity, cfg.refillPerSec));
  }
  return rateLimiters.get(key);
}
function endpointCost(endpoint) {
  if (endpoint.includes('GetWebSocketsToken')) return 1;
  if (endpoint.includes('OpenOrders')) return 1;
  if (endpoint.includes('TradesHistory')) return 2;
  if (endpoint.includes('BalanceEx')) return 1;
  if (endpoint.includes('Balance')) return 1;
  return 1;
}

let lastNonce = 0;
function generateNonce() { const now = Date.now() * 1000; if (now <= lastNonce) lastNonce++; else lastNonce = now; return lastNonce.toString(); }

// Global caches to reduce CPU and duplicate calls
const hmacKeyCache = new Map(); // cleanSecret(base64) -> CryptoKey
const inFlightCalls = new Map(); // `${endpoint}|${postData}` -> Promise

// Short-TTL response cache for expensive private READ endpoints.
// Multiple callers (dashboard, portfolio, auto-trader, PnL, status) within the
// TTL window share ONE Kraken response instead of each triggering a fresh
// private call — this is the main defense against "Temporary lockout".
const responseCache = new Map(); // cacheKey -> { data, expiresAt }
const RESPONSE_TTL = {
  getExtendedBalance: 20000, // 20s — balances change slowly; WS carries live updates
  getBalance: 20000,
  getOpenOrders: 15000,
  getTradesHistory: 60000,   // 60s — trade history is essentially historical
};

async function callKraken(apiKey, apiSecret, endpoint, data = {}, retryCount = 0) {
  const cleanKey = String(apiKey || '').trim().replace(/\s+/g, '');
  const cleanSecret = String(apiSecret || '').trim().replace(/\s+/g, '');
  const nonce = generateNonce();
  const postData = new URLSearchParams({ nonce, ...data }).toString();

  // Build a de-duplication key for identical concurrent requests
  const dedupKey = `${endpoint}|${postData}`;
  const existing = inFlightCalls.get(dedupKey);
  if (existing) return existing;

  const p = (async () => {
    // Compute signature with cached CryptoKey to avoid repeated imports
    const message = nonce + postData;
    const msgHash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(message));

    let hmacKey = hmacKeyCache.get(cleanSecret);
    if (!hmacKey) {
      const raw = Uint8Array.from(atob(cleanSecret), c => c.charCodeAt(0));
      hmacKey = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-512' }, false, ['sign']);
      hmacKeyCache.set(cleanSecret, hmacKey);
    }

    const pathBytes = new TextEncoder().encode(endpoint);
    const combined = new Uint8Array(pathBytes.length + msgHash.byteLength);
    combined.set(pathBytes); combined.set(new Uint8Array(msgHash), pathBytes.length);
    const signature = await crypto.subtle.sign('HMAC', hmacKey, combined);
    const apiSign = btoa(String.fromCharCode(...new Uint8Array(signature)));

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), API_TIMEOUT);
    try {
      const response = await fetch(`${KRAKEN_API_URL}${endpoint}` , {
        method: 'POST',
        headers: {
          'API-Key': cleanKey,
          'API-Sign': apiSign,
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'NeonTrade-AI/1.0'
        },
        body: postData,
        signal: controller.signal
      });
      clearTimeout(timeoutId);
      const result = await parseKrakenResponse(response);
      if (result.error?.length > 0) {
        const errorMsg = result.error.join(', ');
        if ((/rate limit/i.test(errorMsg) || /EAPI:Rate limit exceeded/i.test(errorMsg)) && retryCount < MAX_NONCE_RETRIES) {
          const isWs = endpoint.includes('GetWebSocketsToken');
          const baseDelay = isWs ? 3000 : 1500;
          const delay = baseDelay * Math.pow(2, retryCount) + Math.floor(Math.random() * 1000);
          await new Promise(r => setTimeout(r, delay));
          return callKraken(apiKey, apiSecret, endpoint, data, retryCount + 1);
        }
        if (/nonce/i.test(errorMsg) && retryCount < MAX_NONCE_RETRIES) {
          await new Promise(r => setTimeout(r, 500 * Math.pow(2, retryCount)));
          return callKraken(apiKey, apiSecret, endpoint, data, retryCount + 1);
        }
        if (/signature/i.test(errorMsg)) throw new Error('Invalid signature - check API credentials.');
        if (/nonce/i.test(errorMsg)) throw new Error('Invalid nonce - enable Custom nonce window in Kraken API settings.');
        throw new Error(errorMsg);
      }
      return result;
    } catch (e) {
      clearTimeout(timeoutId);
      if (e.name === 'AbortError') throw new Error('Kraken API timeout');
      // Outage/block page (e.g. "error code: 526"): no retry — retrying is what
      // keeps Kraken's block alive. The shared circuit breaker pauses all calls.
      throw e;
    }
  })();

  inFlightCalls.set(dedupKey, p);
  try {
    return await p;
  } finally {
    inFlightCalls.delete(dedupKey);
  }
}

function getSecrets(purpose) {
  const balKey = Deno.env.get('Kraken_API_Key');
  const balSecret = Deno.env.get('Kraken_API_Secret');
  const tradeKey = Deno.env.get('Trade_Key');
  const tradeSecret = Deno.env.get('Trade_Secret');
  if (purpose === 'trade') {
    if (!tradeKey || !tradeSecret) throw new Error('Missing Trade_Key/Trade_Secret in application secrets');
    return { apiKey: tradeKey.trim(), apiSecret: tradeSecret.trim() };
  }
  if (!balKey || !balSecret) throw new Error('Missing Kraken_API_Key/Kraken_API_Secret in application secrets');
  return { apiKey: balKey.trim(), apiSecret: balSecret.trim() };
}

// Cross-instance (entity-backed) cache TTLs. The in-memory caches above only
// dedupe within ONE warm Deno isolate; the platform runs several, so every
// isolate was making its own private Kraken call on app launch. These shared
// TTLs make all isolates reuse a single Kraken response.
const SHARED_TTL = {
  getExtendedBalance: 30000,
  getBalance: 30000,
  getOpenOrders: 20000,
  getTradesHistory: 300000,
  getLedgers: 900000, // deposits/withdrawals rarely change
  getTradeFees: 6 * 60 * 60 * 1000 // fee tier changes at most with 30-day volume
};
const LOCKOUT_KEY = 'kraken:lockout';
// Kraken rate limits are per API key, so the Trade key gets its own cooldown —
// a Balance-key lockout must never block the Trade key from getting a token.
const TRADE_LOCKOUT_KEY = 'kraken:lockout:trade';
const LOCKOUT_MS = 15 * 60 * 1000; // trade key: Kraken lockouts last ~15 min and renew on every call
// Balance key: Kraken's temporary lockout lasts longer than 3 min, and every
// retry during it renews the lockout — so balance reads back off for 10 min and
// serve the last verified balance meanwhile.
const BALANCE_LOCKOUT_MS = 600000;
// How old a verified balance may be and still be served during a cooldown.
const STALE_BALANCE_MAX_MS = 6 * 60 * 60 * 1000;

Deno.serve(async (req) => {
  let staleShared = null;
  let staleAny = null; // last verified snapshot of any age — only used while Kraken is unreachable
  let sharedSetLockout = null;
  let circuitClient = null;
  try {
    const base44 = createClientFromRequest(req);
    circuitClient = base44;

    let body = {};
    try { body = await req.json(); } catch (_) {}
    const { action, payload } = body || {};

    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorized', success: false }, { status: 401 });
    if (user.role !== 'admin') return Response.json({ error: 'Forbidden', success: false }, { status: 403 });
    if (!action) return Response.json({ error: 'Missing action', success: false }, { status: 400 });

    // Status uses presence of secrets
    if (action === 'status') {
      const hasBal = !!(Deno.env.get('Kraken_API_Key') && Deno.env.get('Kraken_API_Secret'));
      const hasTrade = !!(Deno.env.get('Trade_Key') && Deno.env.get('Trade_Secret'));
      return Response.json({ success: true, connected: hasBal, trade_key_present: hasTrade }, { status: 200 });
    }

    if (action === 'connect' || action === 'disconnect') {
      return Response.json({ success: false, error: 'Connection is managed via Application Secrets. Set keys in Settings > Secrets.' }, { status: 200 });
    }

    // Bust this user's cached read responses (call after a trade/order fill so
    // balances/orders refresh immediately instead of serving stale cache)
    if (action === 'invalidateCache') {
      const prefix = `${user.email}|`;
      for (const k of responseCache.keys()) {
        if (k.startsWith(prefix)) responseCache.delete(k);
      }
      return Response.json({ success: true, invalidated: true }, { status: 200 });
    }

    // Helpers to choose creds
    const credsFor = (purpose) => {
      const useTrade = new Set(['getWebSocketUrl','getWebSocketToken']).has(purpose);
      const { apiKey, apiSecret } = getSecrets(useTrade ? 'trade' : 'balance');
      return { apiKey, apiSecret, keyType: useTrade ? 'trade' : 'balance' };
    };

    // Serve a cached response for read endpoints when still fresh.
    // Cache is per-user + per-payload so different requests don't collide.
    // bypassCache only changes HOW we read, not WHAT — keep it out of the key so
    // bypassing and normal callers share one last-known-good snapshot.
    const { bypassCache: _bc, ...keyPayload } = payload || {};
    const cacheKeyFor = (act) => `${user.email}|${act}|${JSON.stringify(keyPayload)}`;
    const getCached = (act) => {
      const ttl = RESPONSE_TTL[act];
      if (!ttl) return null;
      const hit = responseCache.get(cacheKeyFor(act));
      if (hit && hit.expiresAt > Date.now()) return hit.data;
      return null;
    };
    // Entity-backed cache shared by ALL function instances
    const sharedGet = async (key) => {
      try {
        const rows = await base44.asServiceRole.entities.KrakenApiCache.filter({ cache_key: key }, '-updated_date', 1);
        const row = rows?.[0];
        if (!row) return null;
        return {
          id: row.id,
          data: row.data_json ? JSON.parse(row.data_json) : null,
          expired: new Date(row.expires_at).getTime() <= Date.now()
        };
      } catch (_e) { return null; }
    };
    const sharedSet = async (key, data, ttlMs) => {
      try {
        const rows = await base44.asServiceRole.entities.KrakenApiCache.filter({ cache_key: key }, '-updated_date', 1);
        const record = {
          cache_key: key,
          data_json: data == null ? '' : JSON.stringify(data),
          expires_at: new Date(Date.now() + ttlMs).toISOString()
        };
        if (rows?.[0]) await base44.asServiceRole.entities.KrakenApiCache.update(rows[0].id, record);
        else await base44.asServiceRole.entities.KrakenApiCache.create(record);
      } catch (_e) {}
    };
    // getOrderInfo runs on the Trade key — its lockout must not freeze balance reads.
    sharedSetLockout = () => action === 'getOrderInfo'
      ? sharedSet(TRADE_LOCKOUT_KEY, { locked: true }, LOCKOUT_MS)
      : sharedSet(LOCKOUT_KEY, { locked: true }, BALANCE_LOCKOUT_MS);

    const setCached = async (act, data) => {
      const ttl = RESPONSE_TTL[act];
      if (ttl) responseCache.set(cacheKeyFor(act), { data, expiresAt: Date.now() + ttl });
      if (SHARED_TTL[act]) await sharedSet(cacheKeyFor(act), data, SHARED_TTL[act]);
    };

    // Short-circuit: return fresh cached read responses before touching Kraken.
    // CRITICAL: callers that need a guaranteed-live number (e.g. the dashboard's
    // primary balance/total display) pass bypassCache:true. This in-memory cache
    // is per function instance — across multiple warm instances an invalidateCache
    // call on one instance can't clear another instance's copy, so a stale (often
    // inflated) balance could otherwise be served for up to the full TTL even
    // right after a trade. Bypassing it for the balance display removes that risk.
    const bypassCache = !!payload?.bypassCache;
    const cachedRead = bypassCache ? null : getCached(action);
    if (cachedRead) {
      return Response.json({ ...cachedRead, cached: true }, { status: 200 });
    }

    // Cross-instance cache + lockout guard for private READ endpoints.
    if (SHARED_TTL[action]) {
      const hit = await sharedGet(cacheKeyFor(action));
      if (hit?.data) {
        if (!hit.expired && !bypassCache) {
          responseCache.set(cacheKeyFor(action), { data: hit.data, expiresAt: Date.now() + (RESPONSE_TTL[action] || 15000) });
          return Response.json({ ...hit.data, cached: 'shared' }, { status: 200 });
        }
        // Only reuse a stale balance as a fallback if it's recent — an hours-old
        // copy hid new fills (e.g. ADA buys) for as long as lockouts kept recurring.
        const age = Date.now() - new Date(hit.data.fetched_at || 0).getTime();
        // It is only ever served while Kraken is unreachable/cooling down.
        if (action !== 'getExtendedBalance' || age < STALE_BALANCE_MAX_MS) staleShared = hit.data;
        staleAny = hit.data;
      }

      // If Kraken recently rate-limited/locked us out, do NOT call it again —
      // serve the last known-good response so the UI keeps showing balances.
      const lock = await sharedGet(LOCKOUT_KEY);
      if (lock && !lock.expired) {
        if (staleShared) {
          return Response.json({ ...staleShared, cached: 'stale', kraken_backoff: true }, { status: 200 });
        }
        return Response.json({ success: false, error: 'Kraken API is in cooldown after rate limiting — retrying shortly', kraken_backoff: true }, { status: 200 });
      }
    }

    // CIRCUIT BREAKER: while Kraken is blocking us, don't call it at all —
    // serve the last verified snapshot so the UI keeps showing balances.
    const gate = await krakenGate(base44);
    if (gate.blockedUntil) {
      const snap = staleShared || staleAny;
      if (snap) return Response.json({ ...snap, cached: 'stale', kraken_unavailable: true, kraken_paused_until: gate.blockedUntil }, { status: 200 });
      return Response.json({ success: false, error: `Kraken unreachable — calls paused until ${gate.blockedUntil}`, kraken_unavailable: true, kraken_paused_until: gate.blockedUntil }, { status: 200 });
    }
    let circuitActive = gate.active;
    const kcall = async (...args) => {
      const r = await callKraken(...args);
      if (circuitActive) { circuitActive = false; await krakenRecovered(base44); }
      return r;
    };

    if (action === 'getBalance') {
      const { apiKey, apiSecret } = credsFor('getBalance');
      await getLimiter(user.email, 'balance').remove(endpointCost('/0/private/Balance'));
      const result = await kcall(apiKey, apiSecret, '/0/private/Balance', {});
      const raw = result.result || {};
      const balances = {};
      for (const [asset, amount] of Object.entries(raw)) {
        let a = asset; if (a.startsWith('X') && a.length === 4) a = a.substring(1); if (a.startsWith('Z') && a.length === 4) a = a.substring(1); if (a === 'XBT') a = 'BTC';
        balances[a] = parseFloat(amount) || 0;
      }
      const out = { success: true, balance: balances, raw_balance: raw };
      await setCached('getBalance', out);
      return Response.json(out, { status: 200 });
    }

    if (action === 'getExtendedBalance') {
      const { apiKey, apiSecret } = credsFor('getExtendedBalance');
      await getLimiter(user.email, 'balance').remove(endpointCost('/0/private/BalanceEx'));
      const result = await kcall(apiKey, apiSecret, '/0/private/BalanceEx', {});
      const raw = result.result || {};
      const balances = {};
      for (const [asset, info] of Object.entries(raw)) {
        let a = asset; if (a.startsWith('X') && a.length === 4) a = a.substring(1); if (a.startsWith('Z') && a.length === 4) a = a.substring(1); if (a === 'XBT') a = 'BTC';
        const available = parseFloat(info?.balance) || 0; const hold = parseFloat(info?.hold_trade) || 0; balances[a] = { balance: available, hold_trade: hold, total: available + hold, credit: parseFloat(info?.credit) || 0, credit_used: parseFloat(info?.credit_used) || 0 };
      }
      const out = { success: true, balance: balances, raw_balance: raw, fetched_at: new Date().toISOString() };
      await setCached('getExtendedBalance', out);
      return Response.json(out, { status: 200 });
    }

    if (action === 'getTradesHistory') {
      const { apiKey, apiSecret } = credsFor('getTradesHistory');
      await getLimiter(user.email, 'balance').remove(endpointCost('/0/private/TradesHistory'));
      const params = { type: 'all' };
      // Support pagination via ofs parameter
      if (payload?.ofs) params.ofs = String(payload.ofs);
      const result = await kcall(apiKey, apiSecret, '/0/private/TradesHistory', params);
      const trades = [];
      for (const [txid, trade] of Object.entries(result.result?.trades || {})) {
        trades.push({ trade_id: txid, txid, ordertxid: trade.ordertxid, pair: trade.pair, time: trade.time, type: trade.type, ordertype: trade.ordertype, price: trade.price, cost: trade.cost, fee: trade.fee, vol: trade.vol, margin: trade.margin, misc: trade.misc, ...trade });
      }
      const out = { success: true, trades, count: trades.length };
      await setCached('getTradesHistory', out);
      return Response.json(out, { status: 200 });
    }

    if (action === 'getLedgers') {
      const { apiKey, apiSecret } = credsFor('getLedgers');
      await getLimiter(user.email, 'balance').remove(2);
      const params = { type: ['deposit', 'withdrawal'].includes(payload?.type) ? payload.type : 'all' };
      if (payload?.ofs) params.ofs = String(payload.ofs);
      const result = await kcall(apiKey, apiSecret, '/0/private/Ledgers', params);
      const entries = Object.entries(result.result?.ledger || {}).map(([id, e]) => ({ id, ...e }));
      const out = { success: true, entries, count: result.result?.count || entries.length };
      await setCached('getLedgers', out);
      return Response.json(out, { status: 200 });
    }

    // Per-pair taker/maker fee % for THIS account (Kraken TradeVolume).
    if (action === 'getTradeFees') {
      const pairs = String(payload?.pairs || '').split(',').map(p => p.trim()).filter(Boolean);
      if (!pairs.length) return Response.json({ success: false, error: 'Missing pairs' }, { status: 200 });
      const { apiKey, apiSecret } = credsFor('getTradeFees');
      await getLimiter(user.email, 'balance').remove(2);
      const result = await kcall(apiKey, apiSecret, '/0/private/TradeVolume', { pair: pairs.join(',') });
      const fees = {};
      for (const [pair, f] of Object.entries(result.result?.fees || {})) fees[pair] = { taker: parseFloat(f?.fee) };
      for (const [pair, f] of Object.entries(result.result?.fees_maker || {})) fees[pair] = { ...(fees[pair] || {}), maker: parseFloat(f?.fee) };
      const out = { success: true, fees, fetched_at: new Date().toISOString() };
      await setCached('getTradeFees', out);
      return Response.json(out, { status: 200 });
    }

    if (action === 'getOpenOrders') {
      const { apiKey, apiSecret } = credsFor('getOpenOrders');
      await getLimiter(user.email, 'balance').remove(endpointCost('/0/private/OpenOrders'));
      const result = await kcall(apiKey, apiSecret, '/0/private/OpenOrders', { trades: true });
      const openOrders = [];
      for (const [orderId, order] of Object.entries(result.result?.open || {})) { openOrders.push({ order_id: orderId, ...order }); }
      const out = { success: true, orders: openOrders, count: openOrders.length };
      await setCached('getOpenOrders', out);
      return Response.json(out, { status: 200 });
    }

    // CRITICAL: Returns the ACTUAL Kraken fill price/cost for an order (average
    // execution price, real cost, real executed volume) via QueryOrders — used
    // to correct the estimate price used at signal time with what Kraken really
    // charged, so Trade records/PnL match the exchange exactly.
    if (action === 'getOrderInfo') {
      const txid = payload?.orderId || payload?.txid;
      if (!txid) return Response.json({ success: false, error: 'Missing orderId' }, { status: 200 });
      const { apiKey, apiSecret } = getSecrets('trade');
      await getLimiter(user.email, 'trade').remove(1);
      const result = await kcall(apiKey, apiSecret, '/0/private/QueryOrders', { txid: String(txid), trades: true });
      const order = result.result?.[txid];
      if (!order) return Response.json({ success: false, error: 'Order not found' }, { status: 200 });
      return Response.json({
        success: true,
        order: {
          status: order.status,
          price: parseFloat(order.price) || 0,       // average fill price
          cost: parseFloat(order.cost) || 0,          // actual total USD cost
          fee: parseFloat(order.fee) || 0,
          vol: parseFloat(order.vol) || 0,
          vol_exec: parseFloat(order.vol_exec) || 0    // actual executed quantity
        }
      }, { status: 200 });
    }

    if (action === 'getWebSocketUrl' || action === 'getWebSocketToken') {
      const keyType = (payload?.keyType === 'balance') ? 'balance' : 'trade';
      const wsLockKey = keyType === 'trade' ? TRADE_LOCKOUT_KEY : LOCKOUT_KEY;
      try {
        const forceRefresh = !!payload?.forceRefresh;
        const { apiKey, apiSecret } = getSecrets(keyType === 'trade' ? 'trade' : 'balance');
        const fingerprint = `${keyType}:${String(apiKey).slice(0,6)}...${String(apiKey).slice(-4)}`;

        const cached = wsTokenCache.get(keyType);
        const now = Date.now();
        if (!forceRefresh && cached && cached.fingerprint === fingerprint && cached.expiresAt - now > 60000) {
          const remaining = Math.floor((cached.expiresAt - now) / 1000);
          return Response.json({ success: true, connected: true, wsUrl: 'wss://ws-auth.kraken.com/v2', publicWsUrl: 'wss://ws.kraken.com/v2', token: cached.token, expires_in: remaining, used_key_type: keyType, fingerprint, cached: true }, { status: 200 });
        }

        // CROSS-INSTANCE TOKEN CACHE: the in-memory cache above only dedupes
        // within ONE warm Deno isolate, and the platform runs several — so each
        // isolate was calling GetWebSocketsToken for itself, multiplying private
        // API calls until Kraken issued a "Temporary lockout". This entity-backed
        // cache makes every isolate reuse ONE token per token lifetime.
        const wsCacheKey = `ws_token:${keyType}:${fingerprint}`;
        if (!forceRefresh) {
          const sharedHit = await sharedGet(wsCacheKey);
          const sharedToken = sharedHit?.data;
          if (sharedToken?.token && !sharedHit.expired) {
            const remaining = Math.floor((Number(sharedToken.expiresAtMs || 0) - now) / 1000);
            if (remaining > 60) {
              wsTokenCache.set(keyType, { token: sharedToken.token, expiresAt: Number(sharedToken.expiresAtMs), fingerprint });
              return Response.json({ success: true, connected: true, wsUrl: 'wss://ws-auth.kraken.com/v2', publicWsUrl: 'wss://ws.kraken.com/v2', token: sharedToken.token, expires_in: remaining, used_key_type: keyType, fingerprint, cached: 'shared' }, { status: 200 });
            }
          }

        }

        // Kraken already locked us out — do not ask for another token (even a
        // forced refresh) and renew that lockout. Tell the caller to back off.
        const wsLock = await sharedGet(wsLockKey);
        if (wsLock && !wsLock.expired) {
          return Response.json({ success: false, connected: true, error: `Kraken ${keyType} key is in cooldown after rate limiting — retrying shortly`, kraken_backoff: true, used_key_type: keyType }, { status: 200 });
        }

        await getLimiter(user.email, keyType).remove(endpointCost('/0/private/GetWebSocketsToken'));
        let p = inFlight.get(keyType);
        if (!p || forceRefresh) {
          p = kcall(apiKey, apiSecret, '/0/private/GetWebSocketsToken', {});
          inFlight.set(keyType, p);
        }
        const result = await p.finally(() => { inFlight.delete(keyType); });
        const token = result.result?.token; const expires = result.result?.expires || 900;
        if (!token) throw new Error('Failed to get WebSocket token from Kraken');
        const expiresAtMs = now + expires * 1000;
        wsTokenCache.set(keyType, { token, expiresAt: expiresAtMs, fingerprint });
        // Publish to the cross-instance cache, expiring 60s before Kraken does
        // so no isolate ever hands out a token that dies mid-connection.
        await sharedSet(wsCacheKey, { token, expiresAtMs }, Math.max(30000, expires * 1000 - 60000));
        return Response.json({ success: true, connected: true, wsUrl: 'wss://ws-auth.kraken.com/v2', publicWsUrl: 'wss://ws.kraken.com/v2', token, expires_in: expires, used_key_type: keyType, fingerprint }, { status: 200 });
      } catch (e) {
        // A lockout hit while fetching a token must start the global cooldown
        // too, otherwise every caller keeps retrying and renewing it.
        if (/rate limit|lockout|too many requests/i.test(String(e?.message || ''))) {
          try { await sharedSet(wsLockKey, { locked: true }, keyType === 'trade' ? LOCKOUT_MS : BALANCE_LOCKOUT_MS); } catch (_e) {}
          return Response.json({ success: false, connected: true, error: e.message, kraken_backoff: true, used_key_type: keyType }, { status: 200 });
        }
        if (isKrakenBlockError(e?.message)) {
          await krakenFailed(base44, e.message);
          return Response.json({ success: false, connected: false, error: e.message, kraken_unavailable: true, kraken_backoff: true, used_key_type: keyType }, { status: 200 });
        }
        return Response.json({ success: false, connected: false, error: e.message, used_key_type: keyType }, { status: 200 });
      }
    }

    if (action === 'getAssetPairs') {
      const pairsToFetch = payload?.pairs || 'BTCUSD,ETHUSD,SOLUSD';
      const controller = new AbortController(); const t = setTimeout(() => controller.abort(), 2000);
      try { const res = await fetch(`https://api.kraken.com/0/public/AssetPairs?pair=${pairsToFetch}`, { signal: controller.signal }); clearTimeout(t); const data = await res.json(); if (data.error?.length > 0) throw new Error(data.error.join(', ')); return Response.json({ success: true, pairs: data.result || {} }, { status: 200 }); } catch (err) { clearTimeout(t); throw err; }
    }

    return Response.json({ error: 'Unknown action', success: false }, { status: 400 });
  } catch (error) {
    const msg = error?.message || 'Unknown error';
    console.error('[krakenApi] Error:', msg);

    // Kraken rate-limit / temporary lockout: start a global cooldown so every
    // other caller stops hammering the key, and serve the last good snapshot.
    if (/rate limit|lockout|too many requests/i.test(msg)) {
      try { await sharedSetLockout?.(); } catch (_e) {}
      if (staleShared) {
        return Response.json({ ...staleShared, cached: 'stale', kraken_backoff: true }, { status: 200 });
      }
    }
    // Outage/block reply: pause every Kraken caller app-wide (circuit breaker).
    if (circuitClient && isKrakenBlockError(msg)) {
      try { await krakenFailed(circuitClient, msg); } catch (_e) {}
    }
    // Kraken briefly unreachable: keep showing the last good snapshot instead of $0.
    if (isTransientKrakenError(msg) && (staleShared || staleAny)) {
      return Response.json({ ...(staleShared || staleAny), cached: 'stale', kraken_unavailable: true }, { status: 200 });
    }
    return Response.json({ error: msg, success: false, connected: false }, { status: 200 });
  }
});