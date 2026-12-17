# ASU Campus Map

An interactive map of Arizona State University's campuses, built on live ASU data. No API keys are needed.

## Features

- 📍 Campus picker: Tempe (default), Downtown Phoenix, Polytechnic and West Valley, plus SkySong, the ASU California Center, the Washington, D.C. center, Research Park, the Chandler Innovation Center, Health Futures Center, Kerr Cultural Center, Phoenix Municipal Stadium and Tontozona. Link to one with `?campus=<id>` (ids are in `src/server/campuses.ts`)
- 🏙 3D campus view by default (MapLibre), using ASU's official building footprints and heights, with a one-click switch to a flat 2D map
- 🌗 Light and dark mode (follows the system setting until you choose); both choices are remembered
- 🛰 Map, satellite and hybrid base maps (OpenFreeMap and Esri imagery)
- 🏛 Buildings, libraries, dining, parking, light rail, DART stops, accessible entrances, all-gender restrooms, drinking fountains, emergency call boxes, AEDs and campus police from the official ASU campus map
- 🎉 Upcoming events for the selected campus from ASU Events, pinned to their buildings
- 🍽 Today's dining hall hours and open/closed status from Sun Devil Dining (Tempe, Downtown Phoenix, Polytechnic and West Valley)
- 🚌 Live ASU shuttle positions and next arrivals, refreshed every 20 seconds
- 🔍 Search by building name or code (e.g. `COOR`, `Hayden Library`)
- 🚶🚲🚗 Walking, cycling and driving directions (OSRM routing on OpenStreetMap data). Destinations more than 3 km away start in Drive mode; without a shared location, routes start from the campus center
- 🚲 Bike paths (OpenStreetMap cycleways), plus ASU bike parking and bike repair stations
- ♿ Keyboard and screen-reader support: skip links, landmarks, ARIA tabs, an accessible search combobox, focusable map pins, a focus-trapped details dialog, WCAG AA contrast in both themes, and reduced-motion support

## Data sources

| Data | Source | Fetched by |
|---|---|---|
| Buildings and campus services | ASU campus map ArcGIS layers (`gisprodportal.asu.edu`), the data behind [asu.edu/about/map](https://www.asu.edu/about/map) | Browser |
| Events | [ASU Events](https://asuevents.asu.edu) JSON:API | `routes/api/events.ts` |
| Dining hours | [Sun Devil Dining](https://asu.mydininghub.com/en) GraphQL API | `routes/api/dining.ts` |
| Shuttles | Peak Transit, the feed behind the [ASU shuttle tracker](https://asu-shuttles.rider.peaktransit.com/) | `routes/api/shuttles.ts` |
| Base map and bike paths | [OpenFreeMap](https://openfreemap.org) (OpenStreetMap data) and Esri World Imagery | Browser |
| Walking, cycling and driving routes | [FOSSGIS OSRM servers](https://routing.openstreetmap.de) | Browser |

Events, dining and shuttles go through server routes because those services don't allow browser requests from other sites. The shuttle route also keeps Peak Transit's rider key on the server. Each route caches its upstream data: events for 15 minutes, dining hours for 30 minutes, shuttle positions for 15 seconds.

The queries follow the ASU tools in the AI platform (`aiml-enterprise-ai-llm-platform-image-library`, `containers/lambda/query/src/tools/`).

## Development

Requires Node.js 24.22+ or 26.12+.

```bash
npm install
npm run dev        # http://localhost:5173
npm run build      # production build
npm run preview    # serve the production build locally
```

## Deployment

The app is a [Void](https://void.cloud) app (static pages plus server routes on a Cloudflare Worker), hosted on ASU Vibe Hosting:

```bash
void connect 'void.services.asu.edu'   # once per checkout
npm run deploy                          # void deploy
```

## Project structure

```
├── index.html            # The map app (3D by default, 2D toggle, light/dark mode)
├── campus-3d.html        # Redirect for the old 3D page URL
├── public/js/
│   ├── layers.js         # Map categories and their ASU data sources
│   └── app.js            # Map app
├── routes/api/           # Server routes (Void file-based routing)
│   ├── campuses.ts       # GET /api/campuses (campus picker list)
│   ├── events.ts         # GET /api/events?campus=<id>
│   ├── dining.ts         # GET /api/dining?campus=<id>
│   ├── shuttles.ts       # GET /api/shuttles
│   └── health.ts         # GET /api/health
├── src/server/           # Server helpers: campus list, caching, building matching
├── vite.config.ts        # Vite + voidPlugin(), two HTML entry pages
└── void.config.ts        # Void project config
```

## License

MIT
