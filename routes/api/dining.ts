// GET /api/dining: today's hours for the Tempe dining halls from Sun Devil Dining
// (asu.mydininghub.com). Its GraphQL API doesn't allow browser calls from other sites.
// The query and hours parsing follow the AI platform's asu_dining tool.
import { defineHandler } from 'void';
import { cached, fetchJson, phoenixNow } from '../../src/server/util';

const API = 'https://api.elevate-dxp.com/api/mesh/c087f756-cc72-4649-a36f-3a41b700c519/graphql';
const SITE = 'https://asu.mydininghub.com/en';
// Public headers the dining website itself sends; not a secret.
const HEADERS = {
  'Content-Type': 'application/json',
  'X-Api-Key': 'ElevateAPIProd',
  Store: 'ch_asu_en',
  'magento-store-code': 'ch_asu',
  'magento-website-code': 'ch_asu',
  'magento-store-view-code': 'ch_asu_en',
  'magento-customer-group': 'b6589fc6ab0dc82cf12099d1c2d40ab994e8410c',
};
const CAMPUS = 'tempe-campus';
const HALLS: Record<string, string> = {
  'Barrett Dining Center': 'barrett-dining-center',
  'Hassayampa Dining Hall': 'hassayampa-dining-hall',
  'HIDA Dining Hall': 'hida-dining-hall',
  'Manzanita Dining Hall': 'manzanita-dining-hall',
  'Pitchforks Dining Hall': 'pitchforks-dining-hall',
  'Tooker House Dining Hall': 'tooker-house-dining-hall',
};
const QUERY = `query($c:String!,$l:String!){getLocation(campusUrlKey:$c,locationUrlKey:$l){
aemAttributes{name hoursOfOperation{schedule}}}}`;
const DAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
const TTL_MS = 30 * 60_000;

type Schedule = {
  name?: string;
  type?: string;
  start_date?: string;
  end_date?: string;
  meal_periods?: { meal_period: string; opening_hours?: string }[];
};

/** Hours for one weekday from a spec like 'Mo-Fr 07:00-11:00; Sa 10:00-14:00', or null. */
function hoursFor(spec: string, weekday: number): string | null {
  for (const rule of spec.split(';').map((r) => r.trim()).filter(Boolean)) {
    const [days, ...rest] = rule.split(' ');
    const times = rest.join(' ').trim();
    for (const part of days.split(',')) {
      const [first, last] = part.split('-');
      const start = DAYS.indexOf(first);
      const end = DAYS.indexOf(last || first);
      if (start < 0 || end < 0) continue;
      const span =
        start <= end
          ? Array.from({ length: end - start + 1 }, (_, i) => start + i)
          : [...Array.from({ length: 7 - start }, (_, i) => start + i), ...Array.from({ length: end + 1 }, (_, i) => i)];
      if (span.includes(weekday)) return times;
    }
  }
  return null;
}

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/** Meal periods open today, with an `open` flag for the current Phoenix time. */
function todaysMeals(schedule: Schedule[], day: ReturnType<typeof phoenixNow>) {
  const special = schedule.filter(
    (e) => e.type === 'special' && (e.start_date || '') <= day.date && day.date <= (e.end_date || ''),
  );
  const entry = special[0] || schedule.find((e) => e.type === 'standard');
  const meals: { meal: string; hours: string; open: boolean }[] = [];
  for (const period of entry?.meal_periods || []) {
    const times = period.opening_hours ? hoursFor(period.opening_hours, day.weekday) : null;
    const range = times?.match(/^(\d{1,2}:\d{2})-(\d{1,2}:\d{2})$/);
    if (!range) continue; // "off" or unparseable
    const [from, to] = [toMinutes(range[1]), toMinutes(range[2])];
    const open = to > from ? day.minutes >= from && day.minutes < to : day.minutes >= from || day.minutes < to;
    meals.push({ meal: period.meal_period, hours: `${range[1]}–${range[2]}`, open });
  }
  meals.sort((a, b) => a.hours.localeCompare(b.hours));
  return { scheduleName: entry?.name, meals };
}

async function loadHall(name: string, slug: string) {
  const params = new URLSearchParams({ query: QUERY, variables: JSON.stringify({ c: CAMPUS, l: slug }) });
  const body: any = await fetchJson(`${API}?${params}`, { headers: HEADERS });
  if (body.errors?.length) throw new Error(body.errors[0].message || 'GraphQL error');
  const schedule: Schedule[] = body.data?.getLocation?.aemAttributes?.hoursOfOperation?.schedule || [];
  const { scheduleName, meals } = todaysMeals(schedule, phoenixNow());
  return {
    name,
    url: `${SITE}/${CAMPUS}/location/${slug}`,
    schedule: scheduleName,
    openNow: meals.some((m) => m.open),
    meals,
  };
}

async function loadDining() {
  const results = await Promise.allSettled(Object.entries(HALLS).map(([n, s]) => loadHall(n, s)));
  const halls = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
  if (!halls.length) throw new Error((results[0] as PromiseRejectedResult).reason?.message || 'no data');
  return { asOf: new Date().toISOString(), date: phoenixNow().date, halls };
}

export const GET = defineHandler(async (c) => {
  try {
    // Cached per Phoenix date so "open now" is recomputed at least every 30 minutes.
    const data = await cached(`dining-${phoenixNow().date}`, TTL_MS, loadDining);
    c.header('Cache-Control', 'public, max-age=300');
    return data;
  } catch (error) {
    return c.json({ error: `Sun Devil Dining is unavailable: ${(error as Error).message}` }, 502);
  }
});
