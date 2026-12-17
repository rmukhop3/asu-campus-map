// ASU building lookup on the official campus map's public ArcGIS facilities layer.
// Mirrors the matching in the AI platform's asu_campus_map tool: code first, then name words.
import type { Campus } from './campuses';
import { cached, fetchJson } from './util';

const BUILDINGS_URL =
  'https://gisprodportal.asu.edu/server/rest/services/University_Facilities/FeatureServer/0/query';
const DAY_MS = 86_400_000;
const STOP_WORDS = new Set([
  'hall', 'building', 'bldg', 'center', 'the', 'of', 'and', 'at', 'asu', 'room', 'rm', 'campus', 'tempe',
]);
// Venue names whose everyday form doesn't match the official building name.
const ALIASES: Record<string, string> = { 'asu gammage': 'GGMA', gammage: 'GGMA' };

export type Building = { name: string; code: string; lat: number; lng: number };

function words(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[a-z0-9]+/g) || []).filter((w) => !STOP_WORDS.has(w)));
}

function titleCase(text: string): string {
  return text.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase()).replace(/\bAsu\b/g, 'ASU');
}

/** Buildings of one campus, cached for a day. Skips buildings without real coordinates. */
export function campusBuildings(campus: Campus): Promise<Building[]> {
  return cached(`buildings-${campus.id}`, DAY_MS, async () => {
    const params = new URLSearchParams({
      where: campus.where,
      outFields: 'BLDG_NAME,BLDG_CODE',
      outSR: '4326',
      resultRecordCount: '2000',
      f: 'json',
    });
    const body = await fetchJson(`${BUILDINGS_URL}?${params}`);
    if (body.error) throw new Error(body.error.message || 'building query failed');
    const names = campus.nameIncludes;
    return (body.features || [])
      .filter((f: any) => Math.abs(f.geometry?.x) > 1 && Math.abs(f.geometry?.y) > 1)
      .filter((f: any) => !names || names.some((n) => String(f.attributes.BLDG_NAME || '').toUpperCase().includes(n)))
      .map((f: any) => ({
        name: titleCase((f.attributes.BLDG_NAME || '').trim()),
        code: (f.attributes.BLDG_CODE || '').trim().toUpperCase(),
        lat: +f.geometry.y.toFixed(6),
        lng: +f.geometry.x.toFixed(6),
      }));
  });
}

/**
 * Find the building an event location string refers to, e.g. "RBH197, Ross-Blakley Hall",
 * "COOR 170" or "Desert Financial Arena". Returns null when nothing matches confidently.
 */
export function matchBuilding(location: string, buildings: Building[]): Building | null {
  if (!location) return null;
  const byCode = new Map(buildings.map((b) => [b.code, b]));
  // 1. Whole codes, including ones with digits: "ISTB1 401", "MU Ballroom", "Music building".
  //    Two- and three-letter codes must be written in capitals, so words like "Art" don't match.
  for (const token of location.match(/[A-Za-z0-9]{2,8}/g) || []) {
    if (token.length <= 3 && token !== token.toUpperCase()) continue;
    if (/^\d+$/.test(token)) continue;
    const hit = byCode.get(token.toUpperCase());
    if (hit) return hit;
  }
  // 2. Codes with a room number attached: "COOR170", "RBH197", "BYENG-210".
  for (const m of location.matchAll(/\b([A-Za-z]{2,6})[\s-]?[A-Za-z]?\d{1,4}[A-Za-z]?\b/g)) {
    const hit = byCode.get(m[1].toUpperCase());
    if (hit) return hit;
  }
  for (const part of location.split(/[,;|/]| and | & /i).map((p) => p.trim()).filter(Boolean)) {
    const alias = ALIASES[part.toLowerCase()];
    if (alias && byCode.get(alias)) return byCode.get(alias)!;
    const hit = matchPart(part, buildings);
    if (hit) return hit;
  }
  return null;
}

function matchPart(part: string, buildings: Building[]): Building | null {
  const wanted = words(part);
  if (!wanted.size) return null;
  // 1. Every word of a building's name appears in the location: pick the longest such name.
  let best: Building | null = null;
  let bestSize = 0;
  for (const b of buildings) {
    const name = words(b.name);
    if (name.size && [...name].every((w) => wanted.has(w)) && name.size > bestSize) {
      best = b;
      bestSize = name.size;
    }
  }
  // A single short generic word (e.g. "Union") is not enough on its own.
  if (best && !(bestSize === 1 && [...words(best.name)][0].length < 5)) return best;
  // 2. Every location word appears in exactly one building's name.
  const contained = buildings.filter((b) => {
    const name = words(b.name);
    return [...wanted].every((w) => name.has(w));
  });
  return contained.length === 1 ? contained[0] : null;
}
