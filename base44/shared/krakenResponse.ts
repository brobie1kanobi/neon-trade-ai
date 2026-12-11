/**
 * Kraken sits behind Cloudflare. During a Kraken/Cloudflare hiccup the API
 * answers with a plain-text page like "error code: 526" instead of JSON, and
 * a bare response.json() then throws the cryptic
 * "Unexpected token 'e' ... is not valid JSON". These helpers turn that into a
 * clear, retryable "Kraken temporarily unavailable" error.
 */

export const KRAKEN_UNAVAILABLE = 'Kraken temporarily unavailable';

/**
 * Diagnostics for a failed Kraken response: HTTP status, Cloudflare Ray ID and
 * the endpoint path only. Never includes keys, signatures or request bodies.
 */
function krakenDiagnostics(response: Response, bodyCode?: string) {
  let endpoint = 'unknown';
  try { endpoint = new URL(response.url).pathname; } catch (_e) {}
  return {
    http_status: response.status,
    error_code: bodyCode || String(response.status),
    cf_ray: response.headers.get('cf-ray') || 'unavailable',
    endpoint,
    at: new Date().toISOString()
  };
}

export async function parseKrakenResponse(response: Response): Promise<any> {
  const text = await response.text();
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch (_e) {
    const diag = krakenDiagnostics(response, text.match(/error code:\s*(\d{3})/i)?.[1]);
    console.error('[KrakenDiagnostics]', JSON.stringify(diag));
    const err = new Error(`${KRAKEN_UNAVAILABLE} (HTTP ${diag.error_code}, Ray ID ${diag.cf_ray}) — will retry automatically`);
    (err as any).transient = true;
    (err as any).diagnostics = diag;
    throw err;
  }
  if (!response.ok) {
    console.error('[KrakenDiagnostics]', JSON.stringify(krakenDiagnostics(response)));
  }
  return parsed;
}

/** Errors that clear up on their own and must never pause trading. */
export function isTransientKrakenError(message: unknown): boolean {
  return /temporarily unavailable|not valid JSON|unexpected token|error code:\s*5\d\d|HTTP 5\d\d|cloudflare|bad gateway|service unavailable|gateway time|lockout|unknown key|rate limit|too many requests|429|timeout|timed out|fetch failed|network|connection (reset|refused|closed)|ECONNRESET|aborted/i
    .test(String(message || ''));
}