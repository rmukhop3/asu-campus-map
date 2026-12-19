// GET /api/events?campus=<id>: upcoming events for one campus from the ASU Events calendar
// (asuevents.asu.edu), each matched to a building of that campus when its location names one.
// The calendar's JSON:API sends no CORS headers, so the browser can't call it directly.
// The query follows the AI platform's asu_events tool.
import { defineHandler } from 'void';
import { campusBuildings, matchBuilding, type Building } from '../../src/server/buildings';
import { campusById, DEFAULT_TIMEZONE, type Campus } from '../../src/server/campuses';
import { cached, fetchJson, plain } from '../../src/server/util';

const SITE = 'https://asuevents.asu.edu';
const API = `${SITE}/jsonapi/node/asu_event`;
const WINDOW_DAYS = 30;
const PAGE_SIZE = 50; // JSON:API cap per page
const MAX_PAGES = 4;
const TTL_MS = 15 * 60_000;

const FIELDS = [
  'drupal_internal__nid',
  'title',
  'path',
  'field_event_date',
  'field_event_location_title',
  'field_venue_name',
  'field_venue_street_address',
  'field_asu_events_price_desc',
  'field_link_to_register',
  'field_asu_events_date_time_text',
  'field_asu_events_event_type',
].join(',');

type Occurrence = { value: string; end_value?: string; timezone?: string };

// Events with no end time count as running for this long (the browser applies the same rule).
const NO_END_MS = 2 * 3600_000;
function query(terms: string[], startSec: number, endSec: number): URLSearchParams {
  const params = new URLSearchParams({
    'filter[status]': '1',
    'filter[field_asu_events_do_not_list]': '0',
    'filter[loc][condition][path]': 'field_asu_events_location.name',
    'filter[loc][condition][operator]': 'IN',
    // Starts in the window, or is still running at its start (long exhibits).
    'filter[win][group][conjunction]': 'OR',
    'filter[start][condition][path]': 'field_event_date.value',
    'filter[start][condition][operator]': '>=',
    'filter[start][condition][value]': String(startSec - NO_END_MS / 1000), // reaches back so no-end events still running are fetched
    'filter[start][condition][memberOf]': 'win',
    'filter[ongoing][condition][path]': 'field_event_date.end_value',
    'filter[ongoing][condition][operator]': '>=',
    'filter[ongoing][condition][value]': String(startSec),
    'filter[ongoing][condition][memberOf]': 'win',
    'filter[end][condition][path]': 'field_event_date.value',
    'filter[end][condition][operator]': '<',
    'filter[end][condition][value]': String(endSec),
    sort: 'field_event_date.value',
    'page[limit]': String(PAGE_SIZE),
    include: 'field_asu_events_event_type',
    'fields[node--asu_event]': FIELDS,
    'fields[taxonomy_term--event_types]': 'name',
  });
  terms.forEach((term, i) => params.set(`filter[loc][condition][value][${i}]`, term));
  return params;
}

/** First occurrence that is still running or starts inside the window. */
function nextOccurrence(dates: Occurrence[], startMs: number, endMs: number): Occurrence | null {
  const sorted = [...(dates || [])].sort((a, b) => a.value.localeCompare(b.value));
  for (const occ of sorted) {
    const start = Date.parse(occ.value);
    const end = occ.end_value ? Date.parse(occ.end_value) : start + NO_END_MS;
    if (end >= startMs && start < endMs) return occ;
  }
  return null;
}

async function loadEvents(campus: Campus) {
  const now = Date.now();
  if (!campus.eventTerms.length) {
    return { asOf: new Date(now).toISOString(), campus: campus.id, windowDays: WINDOW_DAYS, truncated: false, events: [] };
  }
  const endMs = now + WINDOW_DAYS * 86_400_000;
  const nodes: any[] = [];
  const names = new Map<string, string>();
  let url: string | null = `${API}?${query(campus.eventTerms, Math.floor(now / 1000), Math.floor(endMs / 1000))}`;
  let truncated = false;
  for (let page = 0; url; page++) {
    if (page === MAX_PAGES) {
      truncated = true;
      break;
    }
    const doc: any = await fetchJson(url, { headers: { Accept: 'application/vnd.api+json' } });
    nodes.push(...(doc.data || []));
    for (const item of doc.included || []) names.set(`${item.type}/${item.id}`, item.attributes?.name);
    url = doc.links?.next?.href || null;
  }

  let buildings: Building[] = [];
  try {
    buildings = await campusBuildings(campus);
  } catch {
    // Events still list without pins when the map server is unreachable.
  }

  const events = [];
  for (const node of nodes) {
    const a = node.attributes || {};
    const occ = nextOccurrence(a.field_event_date, now, endMs);
    if (!occ) continue;
    const location = plain(a.field_event_location_title || a.field_venue_name, 160);
    // At a small site every event is at the site, so unmatched ones go to its first building.
    const building = matchBuilding(location, buildings) || (campus.group !== 'Campuses' ? buildings[0] || null : null);
    const types = (node.relationships?.field_asu_events_event_type?.data || [])
      .map((r: any) => names.get(`${r.type}/${r.id}`))
      .filter(Boolean);
    const dates = a.field_event_date || [];
    events.push({
      id: String(a.drupal_internal__nid),
      title: plain(a.title, 200),
      start: new Date(occ.value).toISOString(),
      // The calendar's own timezone when it has one, else the campus's.
      timezone: occ.timezone || campus.timezone || DEFAULT_TIMEZONE,
      end: occ.end_value ? new Date(occ.end_value).toISOString() : null,
      occurrences: dates.length > 1 ? dates.length : undefined,
      when: plain(a.field_asu_events_date_time_text, 160) || undefined,
      location: location || undefined,
      address: plain(a.field_venue_street_address, 160) || undefined,
      cost: plain(a.field_asu_events_price_desc, 80) || undefined,
      types,
      url: SITE + (a.path?.alias || `/node/${a.drupal_internal__nid}`),
      registerUrl: (a.field_link_to_register || [])[0]?.uri || undefined,
      building: building ? { code: building.code, name: building.name } : undefined,
      lat: building?.lat,
      lng: building?.lng,
    });
  }
  events.sort((x, y) => x.start.localeCompare(y.start));
  return { asOf: new Date(now).toISOString(), campus: campus.id, windowDays: WINDOW_DAYS, truncated, events };
}

export const GET = defineHandler(async (c) => {
  try {
    const campus = campusById(c.req.query('campus'));
    const data = await cached(`events-${campus.id}`, TTL_MS, () => loadEvents(campus));
    c.header('Cache-Control', 'public, max-age=300, s-maxage=900');
    return data;
  } catch (error) {
    return c.json({ error: `ASU Events is unavailable: ${(error as Error).message}` }, 502);
  }
});
