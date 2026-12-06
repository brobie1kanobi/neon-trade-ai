/**
 * Shared circuit breaker for EVERY server-side call to Kraken.
 *
 * Kraken (via Cloudflare) blocks clients that keep sending failing requests.
 * When a call fails with an outage/block reply (526, non-JSON page, 5xx,
 * timeout), the breaker opens and every part of the app stops calling Kraken:
 * 30 min the first time, doubling each time Kraken is still blocking, up to 2h.
 * When a pause ends, exactly one caller is allowed through as a test call.
 * A successful private call closes the breaker and everything resumes.
 */
const KEY = 'kraken:circuit';
const BASE_MS = 30 * 60000;
const MAX_MS = 2 * 3600000;
const PROBE_MS = 2 * 60000; // how long other callers wait while one test call runs

async function read(base44: any) {
  const rows = await base44.asServiceRole.entities.KrakenApiCache.filter({ cache_key: KEY }, '-updated_date', 1).catch(() => []);
  const row = rows?.[0] || null;
  let state: any = {};
  try { state = row?.data_json ? JSON.parse(row.data_json) : {}; } catch (_e) {}
  return { row, state };
}

async function write(base44: any, row: any, state: any) {
  const rec = { cache_key: KEY, data_json: JSON.stringify(state), expires_at: new Date(state.until).toISOString() };
  if (row) await base44.asServiceRole.entities.KrakenApiCache.update(row.id, rec);
  else await base44.asServiceRole.entities.KrakenApiCache.create(rec);
}

/** Read-only check for gatekeepers (scheduled jobs). Returns the ISO time the pause ends, or null. */
export async function krakenPausedUntil(base44: any): Promise<string | null> {
  const { state } = await read(base44);
  return state.until && Date.now() < state.until ? new Date(state.until).toISOString() : null;
}

/**
 * For code that is about to call Kraken. Returns the pause end (don't call) or
 * null (go ahead). If a pause just ended, this caller becomes the single test call.
 */
export async function krakenGate(base44: any): Promise<{ blockedUntil: string | null; active: boolean }> {
  const { row, state } = await read(base44);
  if (!row) return { blockedUntil: null, active: false };
  if (state.until && Date.now() < state.until) return { blockedUntil: new Date(state.until).toISOString(), active: true };
  await write(base44, row, { ...state, until: Date.now() + PROBE_MS, probing: true }).catch(() => {});
  console.log('[krakenCircuit] Pause over — sending one test call to Kraken');
  return { blockedUntil: null, active: true };
}

/** Kraken answered with an outage/block reply: open (or extend) the pause. */
export async function krakenFailed(base44: any, message: string) {
  const { row, state } = await read(base44);
  const backoffMs = state.backoffMs ? Math.min(MAX_MS, state.backoffMs * 2) : BASE_MS;
  const now = Date.now();
  await write(base44, row, {
    until: now + backoffMs, backoffMs, trips: (state.trips || 0) + 1,
    first_blocked_at: state.first_blocked_at || new Date(now).toISOString(),
    last_error: String(message || '').slice(0, 200), last_error_at: new Date(now).toISOString()
  }).catch(() => {});
  console.warn(`[krakenCircuit] Kraken unreachable — pausing all Kraken calls for ${Math.round(backoffMs / 60000)} min`);
}

/** A private Kraken call succeeded: close the breaker. */
export async function krakenRecovered(base44: any) {
  const { row, state } = await read(base44);
  if (!row) return;
  await base44.asServiceRole.entities.KrakenApiCache.delete(row.id).catch(() => {});
  console.log(`[krakenCircuit] Kraken reachable again (blocked since ${state.first_blocked_at || 'unknown'}) — resuming`);
}

/** Outage/block replies that should open the breaker (not order or rate-limit errors). */
// A single slow response or rate limit doesn't count — those have their own handling.
export function isKrakenBlockError(message: unknown): boolean {
  return /temporarily unavailable|not valid JSON|unexpected token|error code:\s*5\d\d|HTTP 5\d\d|cloudflare|bad gateway|service unavailable|gateway time/i
    .test(String(message || ''));
}