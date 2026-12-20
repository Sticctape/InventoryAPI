// Security headers for every Worker response (API, photo proxy, WebSocket errors). The API only
// serves JSON and CSV, so nothing may be sniffed, framed, or loaded by it. Headers a handler already
// set win: the photo proxy keeps its own stricter CSP (`default-src 'none'; sandbox`).
export const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
};

// Returns the response with the headers added. A 101 WebSocket upgrade is returned untouched (its
// headers must not be changed); a response with immutable headers (e.g. straight from fetch or the
// cache) is copied first.
export function withSecurityHeaders(res: Response): Response {
  if (res.status === 101 || (res as Response & { webSocket?: unknown }).webSocket) return res;
  const missing = Object.entries(SECURITY_HEADERS).filter(([k]) => !res.headers.has(k));
  if (!missing.length) return res;
  try {
    for (const [k, v] of missing) res.headers.set(k, v);
    return res;
  } catch {
    const copy = new Response(res.body, res);
    for (const [k, v] of missing) copy.headers.set(k, v);
    return copy;
  }
}
