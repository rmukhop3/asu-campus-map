// GET /api/shuttles: live ASU shuttle routes, stops, arrivals and bus positions from
// Peak Transit (agency 140), the feed behind asu-shuttles.rider.peaktransit.com.
// The rider key is read from the tracker page, as the AI platform's asu_shuttles tool does,
// so it stays server-side and follows the tracker if it changes.
import { defineHandler } from 'void';
import { cached, fetchJson, fetchText, forget } from '../../src/server/util';

const API = 'https://api.peaktransit.com/v5/index.php';
const AGENCY_ID = 140;
const TRACKER_URL = 'https://asu-shuttles.rider.peaktransit.com/';
const KEY_TTL_MS = 3600_000;
const STATIC_TTL_MS = 3600_000;
const LIVE_TTL_MS = 15_000;
const STALE_BUS_S = 3600; // the tracker hides buses silent for an hour
const ARRIVAL_GRACE_S = 60;
const ARRIVAL_HORIZON_S = 150 * 60;

const flag = (v: unknown) => ['1', 'true', 'yes'].includes(String(v).trim().toLowerCase());
const num = (v: unknown) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);
const id = (v: unknown) => (v === null || v === undefined ? '' : String(v).trim());

function apiKey(): Promise<string> {
  return cached('peak-key', KEY_TTL_MS, async () => {
    const html = await fetchText(TRACKER_URL);
    const match = html.match(/\bBPTAPI\s*=\s*["'`]([^"'`]+)["'`]/);
    const key = match ? new URL(match[1]).searchParams.get('key')?.trim() : '';
    if (!key) throw new Error('the tracker page no longer sets BPTAPI with a key');
    return key;
  });
}

async function list(controller: string, key: string, field: string, required = true): Promise<any[]> {
  const params = new URLSearchParams({
    app_id: '_RIDER',
    key,
    controller,
    action: 'list',
    agencyID: String(AGENCY_ID),
  });
  const data: any = await fetchJson(`${API}?${params}`);
  const items = data?.[field];
  // Empty arrival and bus lists come back as {"success": true} with no list.
  if (items === undefined && (required || data?.success === false)) {
    throw new Error(`${controller} response has no ${field}`);
  }
  return (items || []).filter((x: unknown) => x && typeof x === 'object');
}

async function loadShuttles() {
  const key = await apiKey();
  let staticData, vehicles, etas;
  try {
    staticData = await cached('peak-static', STATIC_TTL_MS, async () => ({
      routes: await list('route2', key, 'routes'),
      stops: await list('stop2', key, 'stop'),
      links: await list('routestop2', key, 'routeStops'),
    }));
    [vehicles, etas] = await Promise.all([
      list('vehicles2', key, 'vehicles', false),
      list('eta', key, 'stop', false),
    ]);
  } catch (error) {
    // A changed key fails here, so the next call reads the tracker page again.
    forget('peak-key');
    throw new Error(String((error as Error).message).replaceAll(key, '***'));
  }
  const now = Date.now() / 1000;

  const routes = new Map<string, any>();
  for (const r of [...staticData.routes].sort((a, b) => (num(a.sequence) ?? 0) - (num(b.sequence) ?? 0))) {
    if (flag(r.hidden) || flag(r.disabled)) continue;
    const color = String(r.color || '').replace('#', '');
    routes.set(id(r.routeID), {
      id: id(r.routeID),
      name: String(r.longName || r.shortName || r.routeID).trim(),
      color: /^[0-9a-f]{6}$/i.test(color) ? `#${color.toUpperCase()}` : '#FFC627',
      scheduleUrl: String(r.scheduleURL || '').startsWith('http') ? r.scheduleURL : undefined,
      liveBuses: 0,
    });
  }

  const stops = new Map<string, any>();
  for (const s of staticData.stops) {
    if (flag(s.hidden) || flag(s.disabled) || num(s.lat) === null || num(s.lng) === null) continue;
    stops.set(id(s.stopID), {
      id: id(s.stopID),
      name: String(s.longName || s.shortName || s.stopID).trim(),
      lat: +Number(s.lat).toFixed(6),
      lng: +Number(s.lng).toFixed(6),
      closed: flag(s.closed) || undefined,
      routes: [] as string[],
      arrivals: [] as { route: string; times: string[] }[],
    });
  }
  for (const link of staticData.links) {
    const stop = stops.get(id(link.stopID));
    const rid = id(link.routeID);
    if (stop && routes.has(rid) && !stop.routes.includes(rid)) stop.routes.push(rid);
  }

  for (const e of etas) {
    const stop = stops.get(id(e.stopID));
    const rid = id(e.routeID);
    if (!stop || stop.closed || !routes.has(rid)) continue;
    const times = [num(e.ETA1), num(e.ETA2)]
      .filter((t): t is number => t !== null && t >= now - ARRIVAL_GRACE_S && t <= now + ARRIVAL_HORIZON_S)
      .sort((a, b) => a - b)
      .map((t) => new Date(t * 1000).toISOString());
    if (times.length) stop.arrivals.push({ route: rid, times });
  }

  const buses = [];
  for (const v of vehicles) {
    const route = routes.get(id(v.routeID));
    const updated = num(v.updated);
    if (!route || num(v.lat) === null || num(v.lng) === null) continue;
    if (updated !== null && now - updated > STALE_BUS_S) continue;
    route.liveBuses += 1;
    const full = num(v.APCPercentage);
    const late = num(v.minsLate);
    buses.push({
      id: id(v.vehicleID),
      name: String(v.vehicleName || v.vehicleID),
      route: route.id,
      lat: +Number(v.lat).toFixed(6),
      lng: +Number(v.lng).toFixed(6),
      heading: num(v.course) ?? undefined,
      nextStop: stops.get(id(v.nextStopID))?.name,
      minutesLate: late !== null && Math.round(late) ? Math.round(late) : undefined,
      percentFull: flag(v.HasAPC) && full !== null ? Math.round(full) : undefined,
      updated: updated !== null ? new Date(updated * 1000).toISOString() : undefined,
    });
  }

  return {
    asOf: new Date(now * 1000).toISOString(),
    trackerUrl: TRACKER_URL,
    routes: [...routes.values()],
    stops: [...stops.values()].filter((s) => s.routes.length),
    buses,
  };
}

export const GET = defineHandler(async (c) => {
  try {
    const data = await cached('shuttles', LIVE_TTL_MS, loadShuttles);
    c.header('Cache-Control', 'public, max-age=10');
    return data;
  } catch (error) {
    return c.json({ error: `ASU shuttle data is unavailable: ${(error as Error).message}` }, 502);
  }
});
