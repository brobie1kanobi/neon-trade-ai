/**
 * Kraken sits behind Cloudflare. During a Kraken/Cloudflare hiccup the API
 * answers with a plain-text page like "error code: 526" instead of JSON, and
 * a bare response.json() then throws the cryptic
 * "Unexpected token 'e' ... is not valid JSON". These helpers turn that into a
 * clear, retryable "Kraken temporarily unavailable" error.
 */

export const KRAKEN_UNAVAILABLE = 'Kraken temporarily unavailable';

export async function parseKrakenResponse(response: Response): Promise<any> {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch (_e) {
    const code = text.match(/error code:\s*(\d{3})/i)?.[1] || String(response.status);
    const err = new Error(`${KRAKEN_UNAVAILABLE} (HTTP ${code}) — will retry automatically`);
    (err as any).transient = true;
    throw err;
  }
}

/** Errors that clear up on their own and must never pause trading. */
export function isTransientKrakenError(message: unknown): boolean {
  return /temporarily unavailable|not valid JSON|unexpected token|error code:\s*5\d\d|HTTP 5\d\d|cloudflare|bad gateway|service unavailable|gateway time|lockout|unknown key|rate limit|too many requests|429|timeout|timed out|fetch failed|network|connection (reset|refused|closed)|ECONNRESET|aborted/i
    .test(String(message || ''));
}