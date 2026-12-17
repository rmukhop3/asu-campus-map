import { defineHandler } from 'void';

// GET /api/health: lets uptime checks confirm the server routes are running.
export const GET = defineHandler(() => ({ ok: true, time: new Date().toISOString() }));
