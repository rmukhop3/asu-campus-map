// Map categories and where their data comes from.
// ArcGIS layers are ASU's official campus map layers (asu.edu/about/map), fetched live in the browser.
// "api" sources are this app's server routes in routes/api/. Every source is filtered to the
// campus picked in the header.

// Campuses come from GET /api/campuses; this is the fallback if that request fails.
const FALLBACK_CAMPUS = { id: 'tempe', label: 'Tempe', group: 'Campuses', where: "BLDG_CAMPUS_CODE='MC'", nameIncludes: [], hasEvents: true, hasDiningHalls: true };
const ARCGIS = 'https://gisprodportal.asu.edu/server/rest/services';
const WEB_LAYERS = `${ARCGIS}/CampusLayers/Campus_Map_Web_Layers/FeatureServer`;
const OFFICIAL_MAP_URL = 'https://www.asu.edu/about/map';

const titleCase = (s) =>
    String(s || '').toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase()).replace(/\bAsu\b/g, 'ASU').trim();
const yes = (v) => String(v || '').trim().toUpperCase() === 'Y';

// Each category: label, icon, color, group (legend heading), default visibility, and a source.
// `toItem(properties)` turns an ArcGIS feature's attributes into { name, subtitle, details[] }.
const CATEGORIES = [
    {
        id: 'building', label: 'Buildings', icon: '🏛️', color: '#8C1D40', group: 'Campus', defaultOn: true,
        // Building points (every building, used for the list, search and campus area) and
        // footprints (drawn on the map); both filtered by the selected campus.
        source: {
            type: 'buildings',
            centersUrl: `${ARCGIS}/University_Facilities/FeatureServer/0`,
            footprintsUrl: `${ARCGIS}/University_Facilities/FeatureServer/1`,
            outFields: 'BLDG_NAME,BLDG_CODE,BLDG_ADDRESS,BLDG_HEIGHT_FT,BLDG_HISTORICAL,BLDG_GSF',
        },
        toItem: (p) => ({
            name: titleCase(p.BLDG_NAME),
            code: (p.BLDG_CODE || '').trim(),
            subtitle: titleCase(p.BLDG_ADDRESS),
            details: [
                p.BLDG_HEIGHT_FT > 0 && `Height: ${Math.round(p.BLDG_HEIGHT_FT)} ft`,
                p.BLDG_GSF > 0 && `Floor area: ${Math.round(p.BLDG_GSF).toLocaleString()} sq ft`,
                p.BLDG_HISTORICAL === 'Y' && 'Historic building',
            ],
        }),
    },
    {
        id: 'library', label: 'Libraries', icon: '📚', color: '#3b82f6', group: 'Campus', defaultOn: true,
        source: { type: 'arcgis', url: `${WEB_LAYERS}/98` },
    },
    {
        id: 'dining', label: 'Dining', icon: '🍽️', color: '#06b6d4', group: 'Campus', defaultOn: true,
        source: { type: 'arcgis', url: `${WEB_LAYERS}/80` },
    },
    {
        id: 'event', label: 'Events', icon: '🎉', color: '#FFC627', group: 'Campus', defaultOn: true,
        source: { type: 'api', url: '/api/events' },
    },
    {
        id: 'parking', label: 'Parking', icon: '🅿️', color: '#64748b', group: 'Getting around', dense: true,
        source: { type: 'arcgis', url: `${WEB_LAYERS}/112` },
        toItem: (p) => ({ name: p.Name, subtitle: p.Type, description: p.Description }),
    },
    {
        id: 'shuttle', label: 'ASU shuttles (live)', icon: '🚌', color: '#e87645', group: 'Getting around', defaultOn: true,
        source: { type: 'api', url: '/api/shuttles' },
    },
    {
        // Cycleways and bike-designated paths from the OpenStreetMap map tiles (drawn as lines).
        id: 'bikepath', label: 'Bike paths', icon: '🚲', color: '#22c55e', group: 'Getting around',
        source: { type: 'tiles' },
    },
    {
        id: 'bikeparking', label: 'Bike parking', icon: '🅱️', color: '#16a34a', group: 'Getting around', dense: true,
        source: { type: 'arcgis', url: `${WEB_LAYERS}/82` },
        toItem: (p) => ({ name: p.Name || 'Bike parking', subtitle: p.Type, description: p.Description }),
    },
    {
        id: 'bikerepair', label: 'Bike repair', icon: '🔧', color: '#65a30d', group: 'Getting around',
        source: { type: 'arcgis', url: `${WEB_LAYERS}/83` },
    },
    {
        id: 'lightrail', label: 'Light rail', icon: '🚊', color: '#0ea5e9', group: 'Getting around',
        source: { type: 'arcgis', url: `${WEB_LAYERS}/120` },
        toItem: (p) => ({ name: p.Name, subtitle: 'Valley Metro light rail station' }),
    },
    {
        id: 'dart', label: 'DART stops', icon: '🚐', color: '#14b8a6', group: 'Getting around', dense: true,
        source: { type: 'arcgis', url: `${WEB_LAYERS}/118`, where: "Active='A'" },
        toItem: (p) => ({
            name: titleCase(p.BLDG_NAME) || 'DART stop',
            subtitle: 'Disability Access & Resource Transportation stop',
            details: [p.PICK_UP_PNT && `Pickup: ${titleCase(p.PICK_UP_PNT)}`, p.Description && titleCase(p.Description)],
        }),
    },
    {
        id: 'entrance', label: 'Accessible entrances', icon: '♿', color: '#2563eb', group: 'Accessibility', dense: true,
        source: { type: 'arcgis', url: `${WEB_LAYERS}/84`, where: "accessibleentrance<>'N'" },
        toItem: (p) => ({
            name: titleCase(p.buildingname) || 'Accessible entrance',
            subtitle: p.description,
            details: [
                yes(p.mainentrance) && 'Main entrance',
                yes(p.button) && 'Push-button door',
                yes(p.width32) && 'Door at least 32 in wide',
                p.notes,
            ],
        }),
    },
    {
        id: 'restroom', label: 'All-gender restrooms', icon: '🚻', color: '#f59e0b', group: 'Accessibility', dense: true,
        source: { type: 'arcgis', url: `${WEB_LAYERS}/85` },
    },
    {
        id: 'fountain', label: 'Drinking fountains', icon: '💧', color: '#38bdf8', group: 'Services', dense: true,
        source: { type: 'arcgis', url: `${WEB_LAYERS}/79` },
        toItem: (p) => ({ name: titleCase(p.BLDG_NAME) || 'Drinking fountain', subtitle: p.Type_Desc, description: p.Description }),
    },
    {
        id: 'callbox', label: 'Emergency call boxes', icon: '🆘', color: '#ef4444', group: 'Safety', dense: true,
        source: { type: 'arcgis', url: `${WEB_LAYERS}/4` },
        toItem: (p) => ({ name: `Call box ${p.Name || ''}`.trim(), subtitle: p.Description }),
    },
    {
        id: 'aed', label: 'AEDs', icon: '❤️', color: '#dc2626', group: 'Safety', dense: true,
        source: { type: 'arcgis', url: `${WEB_LAYERS}/73` },
        toItem: (p) => ({ name: `AED: ${p.Name || ''}`.trim(), subtitle: p.Description }),
    },
    {
        id: 'police', label: 'Campus police', icon: '🚓', color: '#1d4ed8', group: 'Safety',
        source: { type: 'arcgis', url: `${WEB_LAYERS}/5` },
    },
];

// Default for layers that use the common Name/Description/Type fields.
const defaultItem = (p) => ({ name: p.Name, subtitle: p.Type, description: p.Description });
