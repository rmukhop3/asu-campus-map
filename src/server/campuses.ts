// ASU campuses and other locations that have mapped buildings in ASU's facilities layer
// (University_Facilities). The browser reads this list from GET /api/campuses.
//
// Left out on purpose: Mesa City Center and the Bermuda Institute (their buildings have no
// coordinates), and off-campus entries that aren't campuses (radio transmitter sites,
// prep academies, offices, the Community Services maintenance yard).

export type Campus = {
  id: string;
  label: string;
  group: 'Campuses' | 'Other ASU locations';
  /** ArcGIS where clause on the facilities layers. */
  where: string;
  /** Keep only buildings whose name contains one of these (upper case); for sites filed as "off campus". */
  nameIncludes?: string[];
  /** IANA timezone for event times; Arizona (no daylight saving) unless set. */
  timezone?: string;
  /** ASU Events location terms for this campus. */
  eventTerms: string[];
  /** Sun Devil Dining halls: display name -> [campus url key, location url key]. */
  diningHalls: Record<string, [string, string]>;
};

const code = (c: string) => `BLDG_CAMPUS_CODE='${c}'`;
const offCampus = code('OC');

export const CAMPUSES: Campus[] = [
  {
    id: 'tempe',
    label: 'Tempe',
    group: 'Campuses',
    where: code('MC'),
    eventTerms: ['Tempe campus'],
    diningHalls: {
      'Barrett Dining Center': ['tempe-campus', 'barrett-dining-center'],
      'Hassayampa Dining Hall': ['tempe-campus', 'hassayampa-dining-hall'],
      'HIDA Dining Hall': ['tempe-campus', 'hida-dining-hall'],
      'Manzanita Dining Hall': ['tempe-campus', 'manzanita-dining-hall'],
      'Pitchforks Dining Hall': ['tempe-campus', 'pitchforks-dining-hall'],
      'Tooker House Dining Hall': ['tempe-campus', 'tooker-house-dining-hall'],
    },
  },
  {
    id: 'downtown',
    label: 'Downtown Phoenix',
    group: 'Campuses',
    where: code('DT'),
    eventTerms: ['Downtown Phoenix campus', 'Phoenix Biomedical Campus', 'Thunderbird School of Global Management at ASU'],
    diningHalls: { 'Gordon Commons Dining Hall': ['downtown-phoenix-campus', 'gordon-commons-residential-restaurant'] },
  },
  {
    id: 'polytechnic',
    label: 'Polytechnic',
    group: 'Campuses',
    where: code('EC'),
    eventTerms: ['Polytechnic campus'],
    diningHalls: { 'Citrus Dining Pavilion': ['polytechnic-campus', 'citrus-dining-pavilion'] },
  },
  {
    id: 'west',
    label: 'West Valley',
    group: 'Campuses',
    where: code('WC'),
    eventTerms: ['West Valley campus'],
    diningHalls: { 'Verde Dining Pavilion': ['west-valley-campus', 'verde-dining-pavilion'] },
  },
  {
    id: 'skysong',
    label: 'SkySong (Scottsdale Innovation Center)',
    group: 'Other ASU locations',
    where: offCampus,
    nameIncludes: ['SCOTTSDALE INNOVATION CENTER'],
    eventTerms: ['SkySong, the ASU Scottsdale Innovation Center'],
    diningHalls: {},
  },
  {
    id: 'california',
    label: 'ASU California Center (Los Angeles)',
    group: 'Other ASU locations',
    where: offCampus,
    nameIncludes: ['ASU CALIFORNIA CENTER'],
    timezone: 'America/Los_Angeles',
    eventTerms: ['Los Angeles', 'California'],
    diningHalls: {},
  },
  {
    id: 'dc',
    label: 'Barrett & O’Connor Center (Washington, D.C.)',
    group: 'Other ASU locations',
    where: offCampus,
    nameIncludes: ["BARRETT & O'CONNOR", '1776 EYE STREET'],
    timezone: 'America/New_York',
    eventTerms: ['Washington, D.C.'],
    diningHalls: {},
  },
  {
    id: 'research-park',
    label: 'ASU Research Park',
    group: 'Other ASU locations',
    where: code('RP'),
    eventTerms: ['ASU Research Park'],
    diningHalls: {},
  },
  {
    id: 'chandler',
    label: 'Chandler Innovation Center',
    group: 'Other ASU locations',
    where: offCampus,
    nameIncludes: ['CHANDLER INNOVATION CENTER'],
    eventTerms: [],
    diningHalls: {},
  },
  {
    id: 'health-futures',
    label: 'Health Futures Center',
    group: 'Other ASU locations',
    where: code('HF'),
    eventTerms: [],
    diningHalls: {},
  },
  {
    id: 'kerr',
    label: 'Kerr Cultural Center (Scottsdale)',
    group: 'Other ASU locations',
    where: offCampus,
    nameIncludes: ['KERR CULTURAL CENTER'],
    eventTerms: [],
    diningHalls: {},
  },
  {
    id: 'phoenix-municipal',
    label: 'Phoenix Municipal Stadium',
    group: 'Other ASU locations',
    where: code('PM'),
    eventTerms: [],
    diningHalls: {},
  },
  {
    id: 'tontozona',
    label: 'Tontozona (Payson)',
    group: 'Other ASU locations',
    where: code('TZ'),
    eventTerms: [],
    diningHalls: {},
  },
];

export const DEFAULT_CAMPUS = 'tempe';
export const DEFAULT_TIMEZONE = 'America/Phoenix';

export function campusById(id: string | undefined | null): Campus {
  return CAMPUSES.find((c) => c.id === id) || CAMPUSES.find((c) => c.id === DEFAULT_CAMPUS)!;
}
