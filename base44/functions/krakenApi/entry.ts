import { createClientFromRequest } from 'npm:@base44/sdk@0.8.20';
import { parseKrakenResponse, isTransientKrakenError } from '../../shared/krakenResponse.ts';
import { krakenGate, krakenFailed, krakenRecovered, isKrakenBlockError } from '../../shared/krakenCircuit.ts';

/**
 * Kraken API proxy — the only place the app talks to Kraken's private REST API.
 *
 * Credentials come from application secrets (never the database):
 *   Kraken_API_Key / Kraken_API_Secret -> read-only balance key
 *   Trade_Key / Trade_Secret           -> trading key (orders + WS auth token)
 *
 * Admin only. Every read is cached twice: in memory for this isolate, and in
 * KrakenApiCache so every warm isolate shares ONE Kraken call. There is a single
 * Kraken account, so the rate limiter is per API key — keying it per user
 * multiplied the real request rate and caused "Temporary lockout".
 */

const KRAKEN_API_URL = 'https://api.kraken.com';
const API_TIMEOUT = 10000;
const MAX_RETRIES = 3;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class KrakenError extends Error {
  kind: string;
  constructor(message: string, kind = 'api') {
    super(message);
    this.name = 'KrakenError';
    this.kind = kind;
  }
}

/* ------------------------------------------------------------------ */
/* Rate limiting                                                       */
/* ------------------------------------------------------------------ */

class TokenBucket {
  capacity: number;
  refillPerSec: number;
  tokens: number;
  lastRefill: number;
  constructor(capacity: number, refillPerSec: number) {
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.tokens = capacity;
    this.lastRefill = Date.now();
  }
  refill() {
    const now = Date.now();
    this.tokens = Math.min(this.capacity, this.tokens + ((now - this.lastRefill) / 1000) * this.refillPerSec);
    this.lastRefill = now;
  }
  async take(cost = 1, maxWaitMs = 10000) {
    const deadline = Date.now() + maxWaitMs;
    while (true) {
      this.refill();
      if (this.tokens >= cost) {
        this.tokens -= cost;
        return;
      }
      const waitMs = Math.ceil(((cost - this.tokens) / this.refillPerSec) * 1000) + 50;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new KrakenError('Kraken request queue is busy — try again shortly', 'busy');
      await sleep(Math.min(waitMs, remaining));
    }
  }
}

const limiters = new Map<string, TokenBucket>();
function limiterFor(purpose: 'balance' | 'trade') {
  if (!limiters.has(purpose)) {
    // Conservative: Kraken Starter allows ~15 tokens refilling 1/sec.
    limiters.set(purpose, purpose === 'trade' ? new TokenBucket(3, 0.5) : new TokenBucket(4, 0.33));
  }
  return limiters.get(purpose)!;
}

function endpointCost(endpoint: string) {
  if (endpoint.includes('TradesHistory')) return 2;
  if (endpoint.includes('Ledgers')) return 2;
  return 1;
}

/* ------------------------------------------------------------------ */
/* Nonce + signed request                                              */
/* ------------------------------------------------------------------ */

let lastNonce = 0;
function generateNonce() {
  const now = Date.now() * 1000;
  lastNonce = now > lastNonce ? now : lastNonce + 1;
  return lastNonce.toString();
}

const hmacKeyCache = new Map<string, CryptoKey>();
const inFlightCalls = new Map<string, Promise<any>>();

async function requestOnce(apiKey: string, apiSecret: string, endpoint: string, data: Record<string, any>) {
  const nonce = generateNonce();
  const body = new URLSearchParams({ nonce, ...data }).toString();

  const msgHash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(nonce + body));

  let hmacKey = hmacKeyCache.get(apiSecret);
  if (!hmacKey) {
    const raw = Uint8Array.from(atob(apiSecret), (c) => c.charCodeAt(0));
    hmacKey = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-512' }, false, ['sign']);
    hmacKeyCache.set(apiSecret, hmacKey);
  }

  const pathBytes = new TextEncoder().encode(endpoint);
  const combined = new Uint8Array(pathBytes.length + msgHash.byteLength);
  combined.set(pathBytes);
  combined.set(new Uint8Array(msgHash), pathBytes.length);
  const signature = await crypto.subtle.sign('HMAC', hmacKey, combined);
  const apiSign = btoa(String.fromCharCode(...new Uint8Array(signature)));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT);
  let response: Response;
  try {
    response = await fetch(`${KRAKEN_API_URL}${endpoint}`, {
      method: 'POST',
      headers: {
        'API-Key': apiKey,
        'API-Sign': apiSign,
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': 'NeonTrade-AI/1.0',
      },
      body,
      signal: controller.signal,
    });
  } catch (e: any) {
    throw new KrakenError(
      e?.name === 'AbortError' ? 'Kraken API timeout' : `Kraken request failed: ${e?.message || e}`,
      'transient',
    );
  } finally {
    clearTimeout(timer);
  }

  // Throws a transient error for outage/block pages (526, HTML instead of JSON).
  const result = await parseKrakenResponse(response);

  const errors: string[] = Array.isArray(result?.error) ? result.error : [];
  if (errors.length > 0) {
    const message = errors.join(', ');
    if (/rate limit|too many requests/i.test(message)) throw new KrakenError(message, 'rate_limit');
    if (/nonce/i.test(message)) throw new KrakenError(message, 'nonce');
    if (/signature|invalid key/i.test(message)) throw new KrakenError('Invalid signature — check the API key and secret.', 'signature');
    throw new KrakenError(message, 'api');
  }

  return result;
}

/**
 * One Kraken call, with rate-limit/nonce retries done in a loop.
 * Identical concurrent requests share a single call — the nonce is deliberately
 * left out of the de-duplication key (including it made every request unique,
 * so the de-duplication never fired).
 */
async function callKraken(apiKey: string, apiSecret: string, endpoint: string, data: Record<string, any> = {}) {
  const dedupKey = `${endpoint}|${JSON.stringify(data)}`;
  const existing = inFlightCalls.get(dedupKey);
  if (existing) return existing;

  const run = (async () => {
    let lastError: any = null;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        return await requestOnce(apiKey, apiSecret, endpoint, data);
      } catch (e: any) {
        lastError = e;
        const retryable = e?.kind === 'rate_limit' || e?.kind === 'nonce';
        if (!retryable || attempt === MAX_RETRIES) throw e;
        const base = endpoint.includes('GetWebSocketsToken') ? 3000 : 1500;
        await sleep(base * Math.pow(2, attempt) + Math.floor(Math.random() * 1000));
      }
    }
    throw lastError;
  })();

  inFlightCalls.set(dedupKey, run);
  try {
    return await run;
  } finally {
    inFlightCalls.delete(dedupKey);
  }
}

function getSecrets(purpose: 'balance' | 'trade') {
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

/* ------------------------------------------------------------------ */
/* Caching                                                             */
/* ------------------------------------------------------------------ */

const READ_TTL: Record<string, number> = {
  getBalance: 20000,
  getExtendedBalance: 20000,
  getOpenOrders: 15000,
  getTradesHistory: 60000,
  getLedgers: 900000,
};

const SHARED_TTL: Record<string, number> = {
  getBalance: 30000,
  getExtendedBalance: 30000,
  getOpenOrders: 20000,
  getTradesHistory: 300000,
  getLedgers: 900000,
};

const responseCache = new Map<string, { data: any; expiresAt: number }>();
const wsTokenCache = new Map<string, { token: string; expiresAt: number; fingerprint: string }>();
const inFlightTokens = new Map<string, Promise<any>>();

const LOCKOUT_KEY = 'kraken:lockout';
const TRADE_LOCKOUT_KEY = 'kraken:lockout:trade';
const LOCKOUT_MS = 15 * 60 * 1000;
const BALANCE_LOCKOUT_MS = 600000;
const STALE_BALANCE_MAX_MS = 6 * 60 * 60 * 1000;

function normalizeAsset(asset: string) {
  let a = asset;
  if (a.startsWith('X') && a.length === 4) a = a.substring(1);
  if (a.startsWith('Z') && a.length === 4) a = a.substring(1);
  if (a === 'XBT') a = 'BTC';
  return a;
}

/* ------------------------------------------------------------------ */
/* Handler                                                             */
/* ------------------------------------------------------------------ */

Deno.serve(async (req) => {
  let staleShared: any = null; // last snapshot still usable during a cooldown
  let staleAny: any = null;    // last snapshot of any age (only when unreachable)
  let setSharedLockout: (() => Promise<void>) | null = null;
  let circuitClient: any = null;

  try {
    const base44 = createClientFromRequest(req);
    circuitClient = base44;

    let body: any = {};
    try { body = await req.json(); } catch (_e) {}
    const action = body?.action;
    const payload = body?.payload && typeof body.payload === 'object' ? body.payload : {};

    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    if (user.role !== 'admin') return Response.json({ success: false, error: 'Forbidden' }, { status: 403 });
    if (!action) return Response.json({ success: false, error: 'Missing action' }, { status: 400 });

    if (action === 'status') {
      const hasBalance = !!(Deno.env.get('Kraken_API_Key') && Deno.env.get('Kraken_API_Secret'));
      const hasTrade = !!(Deno.env.get('Trade_Key') && Deno.env.get('Trade_Secret'));
      return Response.json({ success: true, connected: hasBalance, trade_key_present: hasTrade }, { status: 200 });
    }

    if (action === 'connect' || action === 'disconnect') {
      return Response.json({
        success: false,
        error: 'Connection is managed via Application Secrets. Set keys in Settings > Secrets.',
      }, { status: 200 });
    }

    /* ---- shared (entity-backed) cache, shared by every warm isolate ---- */
    const sharedGet = async (key: string) => {
      try {
        const rows = await base44.asServiceRole.entities.KrakenApiCache.filter({ cache_key: key }, '-updated_date', 1);
        const row = rows?.[0];
        if (!row) return null;
        return {
          id: row.id,
          data: row.data_json ? JSON.parse(row.data_json) : null,
          expired: new Date(row.expires_at).getTime() <= Date.now(),
        };
      } catch (_e) {
        return null;
      }
    };

    const sharedSet = async (key: string, data: any, ttlMs: number) => {
      try {
        const rows = await base44.asServiceRole.entities.KrakenApiCache.filter({ cache_key: key }, '-updated_date', 1);
        const record = {
          cache_key: key,
          data_json: data == null ? '' : JSON.stringify(data),
          expires_at: new Date(Date.now() + ttlMs).toISOString(),
        };
        if (rows?.[0]) await base44.asServiceRole.entities.KrakenApiCache.update(rows[0].id, record);
        else await base44.asServiceRole.entities.KrakenApiCache.create(record);
      } catch (_e) {}
    };

    // Cache keys are global: one Kraken account, admin-only function. Per-user
    // keys split the shared cache and made invalidation unreliable.
    const { bypassCache: _ignored, ...keyPayload } = payload;
    const bypassCache = !!payload?.bypassCache;
    const cacheKeyFor = (act: string) => `kraken:read:${act}:${JSON.stringify(keyPayload)}`;

    const readCached = (act: string) => {
      const ttl = READ_TTL[act];
      if (!ttl) return null;
      const hit = responseCache.get(cacheKeyFor(act));
      return hit && hit.expiresAt > Date.now() ? hit.data : null;
    };

    const writeCached = async (act: string, data: any) => {
      const ttl = READ_TTL[act];
      if (ttl) responseCache.set(cacheKeyFor(act), { data, expiresAt: Date.now() + ttl });
      if (SHARED_TTL[act]) await sharedSet(cacheKeyFor(act), data, SHARED_TTL[act]);
    };

    // getOrderInfo runs on the Trade key — its lockout must not freeze balance reads.
    setSharedLockout = () => (action === 'getOrderInfo'
      ? sharedSet(TRADE_LOCKOUT_KEY, { locked: true }, LOCKOUT_MS)
      : sharedSet(LOCKOUT_KEY, { locked: true }, BALANCE_LOCKOUT_MS));

    /* ---- invalidate every cached read (called right after a fill) ---- */
    if (action === 'invalidateCache') {
      for (const key of Array.from(responseCache.keys())) {
        if (key.startsWith('kraken:read:')) responseCache.delete(key);
      }
      try {
        // Mark the shared rows expired instead of deleting them: the next call
        // re-reads Kraken, and the snapshot stays available as the outage fallback.
        const rows = await base44.asServiceRole.entities.KrakenApiCache.filter({}, '-updated_date', 200);
        const ids = (rows || [])
          .filter((r: any) => String(r?.cache_key || '').startsWith('kraken:read:'))
          .map((r: any) => r.id);
        if (ids.length > 0) {
          await base44.asServiceRole.entities.KrakenApiCache.updateMany(
            { id: { $in: ids } },
            { $set: { expires_at: new Date(0).toISOString() } },
          );
        }
      } catch (_e) {}
      return Response.json({ success: true, invalidated: true }, { status: 200 });
    }

    /* ---- serve a fresh cached read without touching Kraken ---- */
    const fresh = bypassCache ? null : readCached(action);
    if (fresh) return Response.json({ ...fresh, cached: true }, { status: 200 });

    if (SHARED_TTL[action]) {
      const hit = await sharedGet(cacheKeyFor(action));
      if (hit?.data) {
        if (!hit.expired && !bypassCache) {
          responseCache.set(cacheKeyFor(action), {
            data: hit.data,
            expiresAt: Date.now() + (READ_TTL[action] || 15000),
          });
          return Response.json({ ...hit.data, cached: 'shared' }, { status: 200 });
        }
        // Only ever served as a fallback while Kraken is cooling down or unreachable.
        const age = Date.now() - new Date(hit.data.fetched_at || 0).getTime();
        if (action !== 'getExtendedBalance' || age < STALE_BALANCE_MAX_MS) staleShared = hit.data;
        staleAny = hit.data;
      }

      // Kraken recently rate-limited this key: do not call again, serve last good data.
      const lock = await sharedGet(LOCKOUT_KEY);
      if (lock && !lock.expired) {
        if (staleShared) return Response.json({ ...staleShared, cached: 'stale', kraken_backoff: true }, { status: 200 });
        return Response.json({
          success: false,
          error: 'Kraken API is in cooldown after rate limiting — retrying shortly',
          kraken_backoff: true,
        }, { status: 200 });
      }
    }

    /* ---- circuit breaker: never call Kraken while it is blocking us ---- */
    const gate = await krakenGate(base44);
    if (gate.blockedUntil) {
      const snap = staleShared || staleAny;
      if (snap) {
        return Response.json({
          ...snap, cached: 'stale', kraken_unavailable: true, kraken_paused_until: gate.blockedUntil,
        }, { status: 200 });
      }
      return Response.json({
        success: false,
        error: `Kraken unreachable — calls paused until ${gate.blockedUntil}`,
        kraken_unavailable: true,
        kraken_paused_until: gate.blockedUntil,
      }, { status: 200 });
    }

    let circuitActive = gate.active;
    const kcall = async (apiKey: string, apiSecret: string, endpoint: string, data: Record<string, any> = {}) => {
      const result = await callKraken(apiKey, apiSecret, endpoint, data);
      if (circuitActive) {
        circuitActive = false;
        await krakenRecovered(base44);
      }
      return result;
    };

    /* ---------------- actions ---------------- */

    if (action === 'getBalance') {
      const { apiKey, apiSecret } = getSecrets('balance');
      await limiterFor('balance').take(endpointCost('/0/private/Balance'));
      const result = await kcall(apiKey, apiSecret, '/0/private/Balance');
      const raw = result.result || {};
      const balance: Record<string, number> = {};
      for (const [asset, amount] of Object.entries(raw)) {
        balance[normalizeAsset(asset)] = parseFloat(String(amount)) || 0;
      }
      const out = { success: true, balance, raw_balance: raw, fetched_at: new Date().toISOString() };
      await writeCached('getBalance', out);
      return Response.json(out, { status: 200 });
    }

    if (action === 'getExtendedBalance') {
      const { apiKey, apiSecret } = getSecrets('balance');
      await limiterFor('balance').take(endpointCost('/0/private/BalanceEx'));
      const result = await kcall(apiKey, apiSecret, '/0/private/BalanceEx');
      const raw = result.result || {};
      const balance: Record<string, any> = {};
      for (const [asset, info] of Object.entries<any>(raw)) {
        const available = parseFloat(info?.balance) || 0;
        const hold = parseFloat(info?.hold_trade) || 0;
        balance[normalizeAsset(asset)] = {
          balance: available,
          hold_trade: hold,
          total: available + hold,
          credit: parseFloat(info?.credit) || 0,
          credit_used: parseFloat(info?.credit_used) || 0,
        };
      }
      const out = { success: true, balance, raw_balance: raw, fetched_at: new Date().toISOString() };
      await writeCached('getExtendedBalance', out);
      return Response.json(out, { status: 200 });
    }

    if (action === 'getTradesHistory') {
      const { apiKey, apiSecret } = getSecrets('balance');
      await limiterFor('balance').take(endpointCost('/0/private/TradesHistory'));
      const params: Record<string, any> = { type: 'all' };
      if (payload?.ofs) params.ofs = String(payload.ofs);
      const result = await kcall(apiKey, apiSecret, '/0/private/TradesHistory', params);
      const trades = Object.entries<any>(result.result?.trades || {}).map(([txid, trade]) => ({
        trade_id: txid, txid, ...trade,
      }));
      const out = { success: true, trades, count: trades.length, fetched_at: new Date().toISOString() };
      await writeCached('getTradesHistory', out);
      return Response.json(out, { status: 200 });
    }

    if (action === 'getLedgers') {
      const { apiKey, apiSecret } = getSecrets('balance');
      await limiterFor('balance').take(endpointCost('/0/private/Ledgers'));
      const type = ['deposit', 'withdrawal'].includes(payload?.type) ? payload.type : 'all';
      const params: Record<string, any> = { type };
      if (payload?.ofs) params.ofs = String(payload.ofs);
      const result = await kcall(apiKey, apiSecret, '/0/private/Ledgers', params);
      const entries = Object.entries<any>(result.result?.ledger || {}).map(([id, entry]) => ({ id, ...entry }));
      const out = {
        success: true,
        entries,
        count: Number(result.result?.count) || entries.length,
        fetched_at: new Date().toISOString(),
      };
      await writeCached('getLedgers', out);
      return Response.json(out, { status: 200 });
    }

    if (action === 'getOpenOrders') {
      const { apiKey, apiSecret } = getSecrets('balance');
      await limiterFor('balance').take(endpointCost('/0/private/OpenOrders'));
      const result = await kcall(apiKey, apiSecret, '/0/private/OpenOrders', { trades: true });
      const orders = Object.entries<any>(result.result?.open || {}).map(([orderId, order]) => ({
        order_id: orderId, ...order,
      }));
      const out = { success: true, orders, count: orders.length, fetched_at: new Date().toISOString() };
      await writeCached('getOpenOrders', out);
      return Response.json(out, { status: 200 });
    }

    // Actual Kraken fill price/cost for one order (QueryOrders, Trade key).
    if (action === 'getOrderInfo') {
      const txid = payload?.orderId || payload?.txid;
      if (!txid) return Response.json({ success: false, error: 'Missing orderId' }, { status: 200 });
      const { apiKey, apiSecret } = getSecrets('trade');
      await limiterFor('trade').take(1);
      const result = await kcall(apiKey, apiSecret, '/0/private/QueryOrders', { txid: String(txid), trades: true });
      const order = result.result?.[txid];
      if (!order) return Response.json({ success: false, connected: true, error: 'Order not found' }, { status: 200 });
      return Response.json({
        success: true,
        connected: true,
        order: {
          status: order.status,
          price: parseFloat(order.price) || 0,
          cost: parseFloat(order.cost) || 0,
          fee: parseFloat(order.fee) || 0,
          vol: parseFloat(order.vol) || 0,
          vol_exec: parseFloat(order.vol_exec) || 0,
        },
      }, { status: 200 });
    }

    if (action === 'getWebSocketUrl' || action === 'getWebSocketToken') {
      const keyType: 'balance' | 'trade' = payload?.keyType === 'balance' ? 'balance' : 'trade';
      const wsLockKey = keyType === 'trade' ? TRADE_LOCKOUT_KEY : LOCKOUT_KEY;
      const wsUrl = 'wss://ws-auth.kraken.com/v2';
      const publicWsUrl = 'wss://ws.kraken.com/v2';

      try {
        const forceRefresh = !!payload?.forceRefresh;
        const { apiKey, apiSecret } = getSecrets(keyType);
        const fingerprint = `${keyType}:${String(apiKey).slice(0, 6)}...${String(apiKey).slice(-4)}`;
        const now = Date.now();

        const cached = wsTokenCache.get(keyType);
        if (!forceRefresh && cached && cached.fingerprint === fingerprint && cached.expiresAt - now > 60000) {
          return Response.json({
            success: true, connected: true, wsUrl, publicWsUrl, token: cached.token,
            expires_in: Math.floor((cached.expiresAt - now) / 1000),
            used_key_type: keyType, fingerprint, cached: true,
          }, { status: 200 });
        }

        const wsCacheKey = `ws_token:${keyType}:${fingerprint}`;
        if (!forceRefresh) {
          const sharedHit = await sharedGet(wsCacheKey);
          const sharedToken = sharedHit?.data;
          if (sharedToken?.token && !sharedHit?.expired) {
            const remaining = Math.floor((Number(sharedToken.expiresAtMs || 0) - now) / 1000);
            if (remaining > 60) {
              wsTokenCache.set(keyType, { token: sharedToken.token, expiresAt: Number(sharedToken.expiresAtMs), fingerprint });
              return Response.json({
                success: true, connected: true, wsUrl, publicWsUrl, token: sharedToken.token,
                expires_in: remaining, used_key_type: keyType, fingerprint, cached: 'shared',
              }, { status: 200 });
            }
          }
        }

        // Already locked out: asking for another token only renews the lockout.
        const wsLock = await sharedGet(wsLockKey);
        if (wsLock && !wsLock.expired) {
          return Response.json({
            success: false, connected: true, error: `Kraken ${keyType} key is in cooldown after rate limiting — retrying shortly`,
            kraken_backoff: true, used_key_type: keyType,
          }, { status: 200 });
        }

        await limiterFor(keyType).take(endpointCost('/0/private/GetWebSocketsToken'));
        let pending = inFlightTokens.get(keyType);
        if (!pending || forceRefresh) {
          pending = kcall(apiKey, apiSecret, '/0/private/GetWebSocketsToken', {});
          inFlightTokens.set(keyType, pending);
        }
        const result = await pending.finally(() => inFlightTokens.delete(keyType));

        const token = result.result?.token;
        const expires = Number(result.result?.expires) || 900;
        if (!token) throw new Error('Failed to get WebSocket token from Kraken');

        const expiresAtMs = now + expires * 1000;
        wsTokenCache.set(keyType, { token, expiresAt: expiresAtMs, fingerprint });
        // Expire 60s before Kraken does, so no isolate hands out a dying token.
        await sharedSet(wsCacheKey, { token, expiresAtMs }, Math.max(30000, expires * 1000 - 60000));

        return Response.json({
          success: true, connected: true, wsUrl, publicWsUrl, token, expires_in: expires,
          used_key_type: keyType, fingerprint,
        }, { status: 200 });
      } catch (e: any) {
        const message = String(e?.message || 'Unknown error');
        if (/rate limit|lockout|too many requests/i.test(message)) {
          try { await sharedSet(wsLockKey, { locked: true }, keyType === 'trade' ? LOCKOUT_MS : BALANCE_LOCKOUT_MS); } catch (_e) {}
          return Response.json({
            success: false, connected: true, error: message, kraken_backoff: true, used_key_type: keyType,
          }, { status: 200 });
        }
        if (isKrakenBlockError(message)) {
          await krakenFailed(base44, message);
          return Response.json({
            success: false, connected: false, error: message,
            kraken_unavailable: true, kraken_backoff: true, used_key_type: keyType,
          }, { status: 200 });
        }
        return Response.json({ success: false, connected: false, error: message, used_key_type: keyType }, { status: 200 });
      }
    }

    if (action === 'getAssetPairs') {
      const pairs = String(payload?.pairs || 'BTCUSD,ETHUSD,SOLUSD');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), API_TIMEOUT);
      try {
        const res = await fetch(`${KRAKEN_API_URL}/0/public/AssetPairs?pair=${encodeURIComponent(pairs)}`, { signal: controller.signal });
        const data = await parseKrakenResponse(res);
        if (Array.isArray(data?.error) && data.error.length > 0) throw new Error(data.error.join(', '));
        return Response.json({ success: true, pairs: data?.result || {} }, { status: 200 });
      } finally {
        clearTimeout(timer);
      }
    }

    return Response.json({ success: false, error: `Unknown action: ${action}` }, { status: 400 });
  } catch (error: any) {
    const message = error?.message || 'Unknown error';
    console.error('[krakenApi] Error:', message);

    // Rate limit / temporary lockout: cool the key down and serve the last snapshot.
    if (/rate limit|lockout|too many requests/i.test(message)) {
      try { await setSharedLockout?.(); } catch (_e) {}
      if (staleShared) return Response.json({ ...staleShared, cached: 'stale', kraken_backoff: true }, { status: 200 });
    }

    // Outage/block reply: pause every Kraken caller app-wide.
    if (circuitClient && isKrakenBlockError(message)) {
      try { await krakenFailed(circuitClient, message); } catch (_e) {}
    }

    // Briefly unreachable: keep showing the last good snapshot instead of $0.
    if (isTransientKrakenError(message) && (staleShared || staleAny)) {
      return Response.json({ ...(staleShared || staleAny), cached: 'stale', kraken_unavailable: true }, { status: 200 });
    }

    return Response.json({ success: false, connected: false, error: message }, { status: 200 });
  }
});