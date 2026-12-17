// GET /api/campuses: the campus picker's list. The browser filters ASU's map layers with
// `where` and `nameIncludes`; events and dining terms stay on the server.
import { defineHandler } from 'void';
import { CAMPUSES, DEFAULT_CAMPUS, DEFAULT_TIMEZONE } from '../../src/server/campuses';

export const GET = defineHandler((c) => {
  c.header('Cache-Control', 'public, max-age=3600');
  return {
    default: DEFAULT_CAMPUS,
    campuses: CAMPUSES.map(({ id, label, group, where, nameIncludes, eventTerms, diningHalls, timezone }) => ({
      id,
      label,
      group,
      timezone: timezone || DEFAULT_TIMEZONE,
      where,
      nameIncludes: nameIncludes || [],
      hasEvents: eventTerms.length > 0,
      hasDiningHalls: Object.keys(diningHalls).length > 0,
    })),
  };
});
