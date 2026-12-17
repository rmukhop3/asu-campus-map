// Small helpers shared by the server routes in routes/api/.

const TIMEOUT_MS = 20_000;

/** fetch() that rejects on timeouts and non-2xx responses, and parses JSON. */
export async function fetchJson<T = any>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`${new URL(url).host} returned HTTP ${response.status}`);
  return (await response.json()) as T;
}

/** fetch() for text bodies, with the same timeout and status handling as fetchJson. */
export async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`${new URL(url).host} returned HTTP ${response.status}`);
  return response.text();
}

type Entry = { at: number; value: unknown; pending?: Promise<unknown> };
const store = new Map<string, Entry>();

/**
 * Memoize an async loader for `ttlMs` inside this Worker isolate.
 * Concurrent callers share one in-flight request, and a failed load is not cached.
 */
export async function cached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
  const hit = store.get(key);
  if (hit && !hit.pending && Date.now() - hit.at < ttlMs) return hit.value as T;
  if (hit?.pending) return hit.pending as Promise<T>;
  const pending = load();
  store.set(key, { at: hit?.at ?? 0, value: hit?.value, pending });
  try {
    const value = await pending;
    store.set(key, { at: Date.now(), value });
    return value;
  } catch (error) {
    if (hit && !hit.pending && hit.at) store.set(key, hit);
    else store.delete(key);
    throw error;
  }
}

/** Forget a cached value so the next call reloads it. */
export function forget(key: string): void {
  store.delete(key);
}

/** Strip HTML tags and entities and collapse whitespace. */
export function plain(value: unknown, limit = 400): string {
  if (typeof value !== 'string') return '';
  const text = value
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
}

/** Arizona does not observe daylight saving time, so local time is always UTC-7. */
export const PHOENIX_OFFSET_MS = -7 * 3600_000;

/** Current Phoenix wall-clock parts. */
export function phoenixNow(now = Date.now()) {
  const d = new Date(now + PHOENIX_OFFSET_MS);
  return {
    date: d.toISOString().slice(0, 10), // YYYY-MM-DD
    weekday: (d.getUTCDay() + 6) % 7, // Mon=0 … Sun=6
    minutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
  };
}
