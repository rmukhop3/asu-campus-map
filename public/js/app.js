// ASU campus map: live data from ASU's campus map layers, ASU Events,
// Sun Devil Dining and the ASU shuttle tracker. Category config lives in layers.js.
// One MapLibre map that switches between a 3D view (default) and a flat 2D view,
// in light or dark mode.

// ========== SETTINGS ==========
const STYLES = {
    dark: 'https://tiles.openfreemap.org/styles/dark',
    light: 'https://tiles.openfreemap.org/styles/positron',
};
const ESRI_IMAGERY = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
const VIEW_3D = { pitch: 60, bearing: -20 };
const VIEW_2D = { pitch: 0, bearing: 0 };
const FT_TO_M = 0.3048;
const SHUTTLE_REFRESH_MS = 20_000;
const BUILDING_DEFAULT_FT = 40; // used when ASU's layer has no recorded height

const prefs = {
    get view() {
        const fromUrl = new URLSearchParams(location.search).get('view');
        if (fromUrl === '2d' || fromUrl === '3d') return fromUrl;
        return localStorage.getItem('asu-map-view') || '3d';
    },
    get theme() {
        return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
    },
};

// ========== STATE ==========
let map, popup, userMarker, routeGeojson = null;
let view = prefs.view; // '3d' | '2d'
let mapType = 'roadmap'; // 'roadmap' | 'satellite' | 'hybrid'
const TEMPE_CENTER = { lat: 33.4185, lng: -111.934 };
let userPosition = TEMPE_CENTER;
let userLocated = false; // true once the browser shares a real location
let campuses = [FALLBACK_CAMPUS];
let campus = FALLBACK_CAMPUS; // selected campus from /api/campuses
let campusArea = null; // { bbox: [w, s, e, n], center, buildings: GeoJSON features }
let campusReady = Promise.resolve(null);
let campusSeq = 0; // bumps on every campus switch so stale responses are ignored
const layers = {}; // category id -> { cfg, status, items, visible, error, geojson?, markers[] }
let dining = null; // /api/dining response
let shuttles = null; // /api/shuttles response
let busMarkers = [];
let shuttleTimer = null;

// ========== HELPERS ==========
const esc = (v) =>
    String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const plain = (v) => String(v ?? '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
const safeUrl = (u) => (/^https:\/\//i.test(String(u || '')) ? String(u) : '');
const words = (s) => new Set(String(s || '').toLowerCase().match(/[a-z0-9]+/g) || []);
const PHOENIX_TZ = 'America/Phoenix';
const phoenixTime = (iso, opts) => new Date(iso).toLocaleString('en-US', { timeZone: PHOENIX_TZ, ...opts });

/** Format an event time in the event's own timezone; outside Arizona, clock times show the zone (e.g. "EST"). */
function eventTime(e, iso, opts) {
    const timeZone = e.timezone || campus.timezone || PHOENIX_TZ;
    const withZone = timeZone !== PHOENIX_TZ && opts.hour ? { timeZoneName: 'short' } : {};
    try {
        return new Date(iso).toLocaleString('en-US', { timeZone, ...opts, ...withZone });
    } catch {
        return phoenixTime(iso, opts); // unknown timezone name from the calendar
    }
}
const EVENT_NO_END_MS = 2 * 3600_000; // events without an end time count as over two hours after they start
const eventOver = (e, now = Date.now()) => (e.end ? Date.parse(e.end) : Date.parse(e.start) + EVENT_NO_END_MS) < now;
const eventStarted = (e, now = Date.now()) => Date.parse(e.start) <= now;

async function getJson(url) {
    const res = await fetch(url, { signal: AbortSignal.timeout(25_000) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.error) throw new Error(body.error?.message || body.error || `HTTP ${res.status}`);
    return body;
}

/** ArcGIS GeoJSON query URL; `bbox` limits it to the campus area. */
function arcgisUrl(url, { where = '1=1', outFields = '*', bbox } = {}) {
    const params = new URLSearchParams({ where, outFields, outSR: '4326', f: 'geojson', resultRecordCount: '2000' });
    if (bbox) {
        params.set('geometry', bbox.join(','));
        params.set('geometryType', 'esriGeometryEnvelope');
        params.set('inSR', '4326');
        params.set('spatialRel', 'esriSpatialRelIntersects');
    }
    return `${url}/query?${params}`;
}

/** Keep facilities of the selected campus: real coordinates and, for "off campus" sites, a name match. */
function inCampus(feature) {
    const name = String(feature.properties?.BLDG_NAME || '').toUpperCase();
    if (campus.nameIncludes?.length && !campus.nameIncludes.some((n) => name.includes(n))) return false;
    const [x, y] = feature.geometry?.type === 'Point' ? feature.geometry.coordinates : [polygonCenter(feature.geometry).lng, polygonCenter(feature.geometry).lat];
    return Math.abs(x) > 1 && Math.abs(y) > 1;
}

/** Rough centre of a GeoJSON polygon or multipolygon (bounding-box midpoint). */
function polygonCenter(geometry) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const walk = (c) => {
        if (typeof c[0] === 'number') {
            minX = Math.min(minX, c[0]); maxX = Math.max(maxX, c[0]);
            minY = Math.min(minY, c[1]); maxY = Math.max(maxY, c[1]);
        } else c.forEach(walk);
    };
    walk(geometry.coordinates);
    return { lng: (minX + maxX) / 2, lat: (minY + maxY) / 2 };
}

// ========== MAP SETUP ==========
function initMap() {
    for (const cfg of CATEGORIES) {
        layers[cfg.id] = { cfg, status: 'idle', items: [], visible: !!cfg.defaultOn, markers: [] };
    }

    map = new maplibregl.Map({
        container: 'map',
        style: STYLES[prefs.theme],
        center: [TEMPE_CENTER.lng, TEMPE_CENTER.lat],
        zoom: 16.2,
        ...(view === '3d' ? VIEW_3D : VIEW_2D),
        maxPitch: 75,
        attributionControl: false,
    });
    map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');
    map.addControl(new maplibregl.ScaleControl({ unit: 'imperial' }), 'bottom-left');
    map.addControl(
        new maplibregl.AttributionControl({
            compact: true,
            customAttribution: `Campus data &copy; <a href="${OFFICIAL_MAP_URL}" target="_blank">Arizona State University</a> · Imagery &copy; Esri`,
        }),
        'bottom-right',
    );
    popup = new maplibregl.Popup({ closeButton: true, maxWidth: '300px', offset: 18 });
    // Start the attribution collapsed to the (i) button so it doesn't cover the map.
    map.once('load', () => document.querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show'));

    // The OpenFreeMap styles reference a few pattern images they don't ship; use a blank image.
    map.on('styleimagemissing', (e) => {
        if (!map.hasImage(e.id)) map.addImage(e.id, { width: 1, height: 1, data: new Uint8Array(4) });
    });
    // Runs on the first load and again after every theme (style) change.
    map.on('style.load', addAppLayers);
    bindLayerEvents();

    if (navigator.geolocation) {
        navigator.geolocation.getCurrentPosition(
            (pos) => {
                userPosition = { lat: pos.coords.latitude, lng: pos.coords.longitude };
                userLocated = true;
                addUserMarker();
            },
            () => addUserMarker(),
        );
    } else {
        addUserMarker();
    }

    applyViewControls();
    updateThemeButton();
    initTabs();
    initSearch();
    initCampusPicker();
}

// ========== CAMPUSES ==========
async function initCampusPicker() {
    try {
        const data = await getJson('/api/campuses');
        campuses = data.campuses?.length ? data.campuses : [FALLBACK_CAMPUS];
    } catch (error) {
        showToast('warning', 'Campus list unavailable', `Showing Tempe only. ${esc(error.message)}`);
    }
    const select = document.getElementById('campusSelect');
    const groups = {};
    for (const c of campuses) (groups[c.group] ||= []).push(c);
    select.innerHTML = Object.entries(groups)
        .map(([group, list]) => `<optgroup label="${esc(group)}">${list.map((c) => `<option value="${esc(c.id)}">${esc(c.label)}</option>`).join('')}</optgroup>`)
        .join('');
    select.addEventListener('change', () => selectCampus(select.value));
    // Always start on Tempe unless the link names a campus (?campus=downtown).
    const requested = new URLSearchParams(location.search).get('campus');
    selectCampus(campuses.some((c) => c.id === requested) ? requested : FALLBACK_CAMPUS.id, { first: true });
}

async function selectCampus(id, { first = false } = {}) {
    campus = campuses.find((c) => c.id === id) || campuses[0];
    const seq = ++campusSeq;
    document.getElementById('campusSelect').value = campus.id;
    document.getElementById('searchInput').placeholder = `Search ${campus.label}: buildings, codes, events...`;
    const url = new URL(location.href);
    if (campus.id === FALLBACK_CAMPUS.id) url.searchParams.delete('campus');
    else url.searchParams.set('campus', campus.id);
    history.replaceState(null, '', url);

    // Forget the previous campus's data. Shuttles cover every campus, so they stay.
    popup?.remove();
    closeDirections();
    for (const layer of Object.values(layers)) {
        if (layer.cfg.id === 'shuttle') continue;
        clearPins(layer);
        Object.assign(layer, { items: [], status: 'idle', error: null, geojson: null });
        if (layer.cfg.dense) setSourceData(`cat-${layer.cfg.id}`, emptyFc());
    }
    setSourceData('asu-buildings', emptyFc());
    dining = null;
    campusArea = null;
    renderLegend();
    renderSidebar();
    updateStats();

    campusReady = loadCampusArea(campus);
    try {
        const area = await campusReady;
        if (seq !== campusSeq) return;
        campusArea = area;
        const angles = view === '3d' ? VIEW_3D : VIEW_2D;
        const camera = map.cameraForBounds(area.fitBox, { padding: 60, maxZoom: 17, ...angles }) || {};
        // Open close enough to see buildings, even on a spread-out campus.
        const target = { ...camera, ...angles, zoom: Math.max(camera.zoom ?? 16, 15) };
        if (first) map.jumpTo(target);
        else map.flyTo({ ...target, duration: 1800 });
    } catch (error) {
        if (seq !== campusSeq) return;
        showToast('warning', `${esc(campus.label)} unavailable`, `Couldn't load its buildings: ${esc(error.message)}`);
    }
    for (const lid of Object.keys(layers)) if (layers[lid].visible) showCategory(lid);
    loadDining();
}

/** Building points of the campus, and the area they cover (for layer queries and the camera). */
async function loadCampusArea(c) {
    const src = layers.building.cfg.source;
    const data = await getJson(arcgisUrl(src.centersUrl, { where: c.where, outFields: src.outFields }));
    const buildings = (data.features || []).filter(inCampus);
    if (!buildings.length) throw new Error('no mapped buildings');
    const xs = buildings.map((f) => f.geometry.coordinates[0]).sort((a, b) => a - b);
    const ys = buildings.map((f) => f.geometry.coordinates[1]).sort((a, b) => a - b);
    // Trim the outer 2% so a stray building doesn't stretch the campus area.
    const trim = buildings.length >= 50 ? Math.floor(buildings.length * 0.02) : 0;
    const [w, e] = [xs[trim], xs[xs.length - 1 - trim]];
    const [s, n] = [ys[trim], ys[ys.length - 1 - trim]];
    const pad = 0.004; // about 400 m, to take in parking, stops and fountains around the edge
    // The camera frames the central 80% of buildings.
    const core = buildings.length >= 10 ? Math.floor(buildings.length * 0.1) : 0;
    const fitBox = [[xs[core], ys[core]], [xs[xs.length - 1 - core], ys[ys.length - 1 - core]]];
    return {
        buildings,
        bbox: [w - pad, s - pad, e + pad, n + pad],
        fitBox,
        center: { lng: (fitBox[0][0] + fitBox[1][0]) / 2, lat: (fitBox[0][1] + fitBox[1][1]) / 2 },
    };
}

function nearCampus(lat, lng) {
    if (!campusArea) return false;
    const [w, s, e, n] = campusArea.bbox;
    return lng >= w && lng <= e && lat >= s && lat <= n;
}

function addUserMarker() {
    if (!userMarker) {
        const el = document.createElement('div');
        el.className = 'user-dot';
        el.title = 'You are here';
        userMarker = new maplibregl.Marker({ element: el });
    }
    userMarker.setLngLat([userPosition.lng, userPosition.lat]).addTo(map);
}

/** Base-map tweaks and app layers; called whenever the style (re)loads. */
function addAppLayers() {
    const style = map.getStyle();
    const firstSymbol = style.layers.find((l) => l.type === 'symbol')?.id;
    const light = prefs.theme === 'light';

    // Satellite imagery: under the labels for "hybrid", over everything for "satellite".
    map.addSource('esri-imagery', { type: 'raster', tiles: [ESRI_IMAGERY], tileSize: 256, maxzoom: 19 });
    map.addLayer({ id: 'imagery-hybrid', type: 'raster', source: 'esri-imagery', layout: { visibility: 'none' } }, firstSymbol);
    map.addLayer({ id: 'imagery-satellite', type: 'raster', source: 'esri-imagery', layout: { visibility: 'none' } });

    // OpenStreetMap buildings as context: extruded in 3D, flat in 2D.
    map.addLayer({
        id: 'context-3d',
        type: 'fill-extrusion',
        source: 'openmaptiles',
        'source-layer': 'building',
        minzoom: 13,
        paint: {
            'fill-extrusion-color': light ? '#d9d9de' : '#2a2a30',
            'fill-extrusion-height': ['coalesce', ['get', 'render_height'], 6],
            'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
            'fill-extrusion-opacity': 0.85,
        },
    });

    // ASU buildings (official footprints and heights).
    map.addSource('asu-buildings', { type: 'geojson', data: layers.building.geojson || emptyFc(), promoteId: 'key' });
    const maroonToGold = ['interpolate', ['linear'], ['get', 'height_ft'], 0, light ? '#b4426a' : '#5b1a33', 60, '#8C1D40', 120, '#FFC627'];
    map.addLayer({
        id: 'asu-buildings-fill',
        type: 'fill',
        source: 'asu-buildings',
        paint: { 'fill-color': '#8C1D40', 'fill-opacity': light ? 0.35 : 0.3 },
    });
    map.addLayer({
        id: 'asu-buildings-line',
        type: 'line',
        source: 'asu-buildings',
        paint: { 'line-color': '#8C1D40', 'line-width': 1.4 },
    });
    map.addLayer({
        id: 'asu-buildings-3d',
        type: 'fill-extrusion',
        source: 'asu-buildings',
        paint: {
            'fill-extrusion-color': maroonToGold,
            'fill-extrusion-height': ['*', ['get', 'height_ft'], FT_TO_M],
            'fill-extrusion-base': 0,
            'fill-extrusion-opacity': 0.95,
        },
    });

    // Walking route.
    map.addSource('route', { type: 'geojson', data: routeGeojson || emptyFc() });
    map.addLayer({
        id: 'route-line',
        type: 'line',
        source: 'route',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#FFC627', 'line-width': 5, 'line-opacity': 0.9 },
    });

    // Dense point categories as circle layers (hundreds of points).
    for (const layer of Object.values(layers)) {
        if (!layer.cfg.dense) continue;
        map.addSource(`cat-${layer.cfg.id}`, { type: 'geojson', data: pointsFc(layer) });
        map.addLayer({
            id: `cat-${layer.cfg.id}`,
            type: 'circle',
            source: `cat-${layer.cfg.id}`,
            paint: {
                'circle-radius': ['interpolate', ['linear'], ['zoom'], 14, 3, 18, 7],
                'circle-color': layer.cfg.color,
                'circle-stroke-color': light ? '#ffffff' : '#111111',
                'circle-stroke-width': 1.5,
            },
        });
    }

    applyMapType();
    applyLayerVisibility();
}

const emptyFc = () => ({ type: 'FeatureCollection', features: [] });
const pointsFc = (layer) => ({
    type: 'FeatureCollection',
    features: layer.items
        .filter((i) => Number.isFinite(i.lat))
        .map((i) => ({ type: 'Feature', properties: { key: i.key }, geometry: { type: 'Point', coordinates: [i.lng, i.lat] } })),
});

function setSourceData(id, data) {
    const source = map.getSource(id);
    if (source) source.setData(data);
}

function setVisibility(layerId, visible) {
    if (map.getLayer(layerId)) map.setLayoutProperty(layerId, 'visibility', visible ? 'visible' : 'none');
}

/** Show or hide map layers and markers to match the categories, the view and the map type. */
function applyLayerVisibility() {
    const is3d = view === '3d';
    const buildings = layers.building.visible;
    setVisibility('asu-buildings-3d', buildings && is3d);
    setVisibility('asu-buildings-fill', buildings && !is3d);
    setVisibility('asu-buildings-line', buildings && !is3d);
    setVisibility('context-3d', is3d && mapType !== 'satellite');
    setVisibility('building', !is3d); // the style's flat OSM buildings
    for (const layer of Object.values(layers)) {
        if (layer.cfg.dense) setVisibility(`cat-${layer.cfg.id}`, layer.visible);
    }
}

function applyMapType() {
    setVisibility('imagery-hybrid', mapType === 'hybrid');
    setVisibility('imagery-satellite', mapType === 'satellite');
    applyLayerVisibility();
}

/** Clicks on GeoJSON layers; registered once and kept across style changes. */
function bindLayerEvents() {
    const clickable = ['asu-buildings-3d', 'asu-buildings-fill', ...CATEGORIES.filter((c) => c.dense).map((c) => `cat-${c.id}`)];
    for (const id of clickable) {
        map.on('click', id, (e) => {
            const key = e.features?.[0]?.properties?.key;
            const cat = id.startsWith('asu-buildings') ? 'building' : id.slice(4);
            const item = findItem(cat, key);
            if (item) openPopup(item, e.lngLat);
        });
        map.on('mouseenter', id, () => (map.getCanvas().style.cursor = 'pointer'));
        map.on('mouseleave', id, () => (map.getCanvas().style.cursor = ''));
    }
}

function pinElement(icon, color, size = 30) {
    const el = document.createElement('div');
    el.className = 'asu-pin-bubble';
    el.style.cssText = `background:${color};width:${size}px;height:${size}px;font-size:${Math.round(size / 2)}px`;
    el.textContent = icon;
    return el;
}

function addPin(layer, item, icon, color, size) {
    const el = pinElement(icon, color, size);
    el.title = item.name;
    el.addEventListener('click', (e) => {
        e.stopPropagation();
        openPopup(item);
    });
    const marker = new maplibregl.Marker({ element: el }).setLngLat([item.lng, item.lat]);
    if (layer.visible) marker.addTo(map);
    layer.markers.push(marker);
    return marker;
}

function clearPins(layer) {
    layer.markers.forEach((m) => m.remove());
    layer.markers = [];
}

// ========== CATEGORY LOADING ==========
async function loadCategory(id) {
    const layer = layers[id];
    if (layer.status === 'loading' || layer.status === 'ready') return;
    layer.status = 'loading';
    renderLegend();
    const seq = campusSeq;
    try {
        const { source } = layer.cfg;
        let load;
        if (id === 'shuttle') load = getJson(source.url);
        else if (id === 'event') load = campus.hasEvents ? getJson(`${source.url}?campus=${encodeURIComponent(campus.id)}`) : Promise.resolve({ events: [] });
        else {
            const area = await campusReady;
            if (seq !== campusSeq) return;
            load =
                source.type === 'buildings'
                    ? getJson(arcgisUrl(source.footprintsUrl, { where: campus.where, outFields: 'BLDG_CODE,BLDG_NAME' }))
                    : getJson(arcgisUrl(source.url, { where: source.where, bbox: area.bbox }));
        }
        const data = await load;
        if (seq !== campusSeq && id !== 'shuttle') return; // the campus changed while loading
        if (source.type === 'buildings') buildBuildingItems(layer, campusArea?.buildings || [], (data.features || []).filter(inCampus));
        else if (source.type === 'arcgis') buildArcgisItems(layer, data.features || []);
        else if (id === 'event') buildEventItems(layer, data);
        else if (id === 'shuttle') {
            shuttles = data;
            buildShuttleItems(layer);
        }
        layer.status = 'ready';
    } catch (error) {
        if (seq !== campusSeq && id !== 'shuttle') return;
        layer.status = 'error';
        layer.error = error.message;
        showToast('warning', `${esc(layer.cfg.label)} unavailable`, esc(error.message));
    }
    renderLegend();
    renderSidebar();
    updateStats();
}

function buildArcgisItems(layer, features) {
    const { cfg } = layer;
    const toItem = cfg.toItem || defaultItem;
    const seen = new Set();
    clearPins(layer);
    layer.items = [];
    for (const f of features) {
        const p = f.properties || {};
        if (String(p.Private) === '1' || String(p.Visible) === '0' || !f.geometry) continue;
        const info = toItem(p);
        const item = {
            key: `${cfg.id}-${layer.items.length}`,
            cat: cfg.id,
            name: plain(info.name) || cfg.label,
            code: info.code,
            subtitle: plain(info.subtitle),
            description: plain(info.description),
            details: (info.details || []).filter(Boolean).map(plain),
        };
        const [lng, lat] = f.geometry.coordinates || [];
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) < 1) continue;
        const dedupe = `${item.name.toLowerCase()}|${lat.toFixed(5)}|${lng.toFixed(5)}`;
        if (seen.has(dedupe)) continue;
        seen.add(dedupe);
        Object.assign(item, { lat, lng });
        if (!cfg.dense) addPin(layer, item, cfg.icon, cfg.color, 30);
        layer.items.push(item);
    }
    layer.items.sort((a, b) => a.name.localeCompare(b.name));
    if (cfg.dense) setSourceData(`cat-${cfg.id}`, pointsFc(layer));
}

/** Buildings: one item per building point; footprints drawn where ASU has one, else a small square. */
function buildBuildingItems(layer, points, footprints) {
    const { cfg } = layer;
    const byCode = new Map();
    layer.items = points.map((f, i) => {
        const p = f.properties || {};
        const info = cfg.toItem(p);
        const [lng, lat] = f.geometry.coordinates;
        const ft = Number(p.BLDG_HEIGHT_FT) || 0;
        const item = {
            key: `building-${i}`,
            cat: 'building',
            name: plain(info.name) || 'ASU building',
            code: info.code,
            subtitle: plain(info.subtitle),
            description: '',
            details: info.details.filter(Boolean).map(plain),
            lat,
            lng,
            heightFt: ft > 0 ? ft : BUILDING_DEFAULT_FT,
        };
        if (item.code) byCode.set(item.code.toUpperCase(), item);
        return item;
    });
    const drawn = new Set();
    const shapes = [];
    for (const f of footprints) {
        const item = byCode.get(String(f.properties?.BLDG_CODE || '').trim().toUpperCase());
        if (!item) continue;
        drawn.add(item.key);
        shapes.push({ type: 'Feature', geometry: f.geometry, properties: { key: item.key, height_ft: item.heightFt } });
    }
    const d = 0.00012; // about 12 m: stand-in footprint for buildings ASU hasn't drawn
    for (const item of layer.items) {
        if (drawn.has(item.key)) continue;
        const ring = [[item.lng - d, item.lat - d], [item.lng + d, item.lat - d], [item.lng + d, item.lat + d], [item.lng - d, item.lat + d], [item.lng - d, item.lat - d]];
        shapes.push({ type: 'Feature', geometry: { type: 'Polygon', coordinates: [ring] }, properties: { key: item.key, height_ft: item.heightFt } });
    }
    layer.items.sort((a, b) => a.name.localeCompare(b.name));
    layer.geojson = { type: 'FeatureCollection', features: shapes };
    setSourceData('asu-buildings', layer.geojson);
}

function buildEventItems(layer, data) {
    const { cfg } = layer;
    clearPins(layer);
    layer.items = (data.events || []).filter((e) => !eventOver(e)).map((e, i) => {
        const item = {
            key: `event-${e.id}-${i}`,
            cat: 'event',
            name: plain(e.title),
            subtitle: [eventWhen(e), e.location].filter(Boolean).join(' · '),
            details: [e.cost && `Cost: ${e.cost}`, e.types?.length && e.types.join(', '), e.when].filter(Boolean).map(plain),
            url: safeUrl(e.url),
            registerUrl: safeUrl(e.registerUrl),
            event: e,
        };
        if (Number.isFinite(e.lat) && Number.isFinite(e.lng)) {
            Object.assign(item, { lat: e.lat, lng: e.lng });
            addPin(layer, item, cfg.icon, cfg.color, 32);
        }
        return item;
    });
}

function eventWhen(e) {
    if (eventStarted(e) && e.end) return `Until ${eventTime(e, e.end, { month: 'short', day: 'numeric' })}`;
    return eventTime(e, e.start, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function buildShuttleItems(layer) {
    const { cfg } = layer;
    clearPins(layer);
    busMarkers.forEach((m) => m.remove());
    busMarkers = [];
    const routes = new Map((shuttles.routes || []).map((r) => [r.id, r]));
    layer.items = (shuttles.stops || []).map((s) => {
        const item = {
            key: `stop-${s.id}`,
            cat: 'shuttle',
            name: s.name,
            subtitle: s.routes.map((id) => routes.get(id)?.name).filter(Boolean).join(', '),
            details: s.closed ? ['Stop closed'] : arrivalLines(s, routes),
            lat: s.lat,
            lng: s.lng,
        };
        addPin(layer, item, '🚏', cfg.color, 26);
        return item;
    });
    for (const b of shuttles.buses || []) {
        const route = routes.get(b.route);
        const lines = [
            b.nextStop && `Next stop: ${b.nextStop}`,
            b.minutesLate && `${Math.abs(b.minutesLate)} min ${b.minutesLate > 0 ? 'late' : 'early'}`,
            Number.isFinite(b.percentFull) && `${b.percentFull}% full`,
            b.updated && `Position as of ${phoenixTime(b.updated, { hour: 'numeric', minute: '2-digit' })}`,
        ].filter(Boolean);
        const el = pinElement('🚌', route?.color || cfg.color, 28);
        el.title = route?.name || 'ASU shuttle';
        el.addEventListener('click', (e) => {
            e.stopPropagation();
            popup
                .setLngLat([b.lng, b.lat])
                .setHTML(
                    `<div class="info-window"><h3>🚌 ${esc(route?.name || 'ASU shuttle')}</h3><div class="code">Bus ${esc(b.name)}</div>${lines.map((l) => `<p>${esc(l)}</p>`).join('')}<a class="btn secondary" href="${esc(safeUrl(shuttles.trackerUrl))}" target="_blank" rel="noopener">Live tracker</a></div>`,
                )
                .addTo(map);
        });
        const marker = new maplibregl.Marker({ element: el }).setLngLat([b.lng, b.lat]);
        if (layer.visible) marker.addTo(map);
        busMarkers.push(marker);
    }
}

function arrivalLines(stop, routes) {
    if (!stop.arrivals?.length) return ['No live arrival estimate. Check the route schedule.'];
    return stop.arrivals.map((a) => {
        const times = a.times.map((t) => phoenixTime(t, { hour: 'numeric', minute: '2-digit' })).join(', ');
        return `${routes.get(a.route)?.name || 'Route'}: ${times}`;
    });
}

async function refreshShuttles() {
    const layer = layers.shuttle;
    if (!layer.visible) return;
    if (layer.status === 'error') return loadCategory('shuttle'); // retry after a failed load; skips in-flight loads itself
    if (layer.status !== 'ready') return;
    try {
        shuttles = await getJson(layer.cfg.source.url);
        buildShuttleItems(layer);
        if (activeTab() === 'shuttles') renderSidebar();
        updateStats();
    } catch {
        // Keep the last positions; the next refresh tries again.
    }
}

async function loadDining() {
    const seq = campusSeq;
    try {
        const data = campus.hasDiningHalls ? await getJson(`/api/dining?campus=${encodeURIComponent(campus.id)}`) : { halls: [] };
        if (seq !== campusSeq) return;
        dining = { ...data, loadedAt: Date.now() };
    } catch (error) {
        if (seq !== campusSeq) return; // an old campus's request failed after the user moved on
        dining = { error: error.message, halls: [], loadedAt: Date.now() };
    }
    updateStats();
    if (activeTab() === 'dining') renderSidebar();
}

// Dining hours and events change during the day; refresh them while the page stays open.
setInterval(() => loadDining(), 10 * 60_000);
setInterval(() => {
    const layer = layers.event;
    if (!layer?.visible || !['ready', 'error'].includes(layer.status)) return; // errored layers retry too
    layer.status = 'idle';
    loadCategory('event');
}, 15 * 60_000);
/** Refresh dining when the Dining tab opens and the data is more than 5 minutes old. */
function refreshDiningIfStale() {
    if (!dining || Date.now() - (dining.loadedAt || 0) > 5 * 60_000) loadDining();
}

/** Sun Devil Dining hall whose name matches a dining point, if any. */
function hallFor(item) {
    if (!dining?.halls?.length || item.cat !== 'dining') return null;
    const name = words(item.name);
    return dining.halls.find((h) => {
        const key = [...words(h.name)].filter((w) => !['dining', 'hall', 'center'].includes(w));
        return key.length && key.every((w) => name.has(w));
    });
}

// ========== CATEGORY VISIBILITY ==========
function setMarkersVisible(layer, visible) {
    const all = layer.cfg.id === 'shuttle' ? [...layer.markers, ...busMarkers] : layer.markers;
    all.forEach((m) => (visible ? m.addTo(map) : m.remove()));
}

function showCategory(id) {
    const layer = layers[id];
    layer.visible = true;
    setMarkersVisible(layer, true);
    applyLayerVisibility();
    loadCategory(id);
    if (id === 'shuttle' && !shuttleTimer) shuttleTimer = setInterval(refreshShuttles, SHUTTLE_REFRESH_MS);
}

function hideCategory(id) {
    const layer = layers[id];
    layer.visible = false;
    setMarkersVisible(layer, false);
    applyLayerVisibility();
    if (id === 'shuttle' && shuttleTimer) {
        clearInterval(shuttleTimer);
        shuttleTimer = null;
    }
}

function toggleCategory(id) {
    if (layers[id].visible) hideCategory(id);
    else showCategory(id);
    renderLegend();
    renderSidebar();
}

// ========== 3D / 2D AND THEME ==========
function applyViewControls() {
    const is3d = view === '3d';
    if (is3d) {
        map.dragRotate.enable();
        map.touchZoomRotate.enableRotation();
    } else {
        map.dragRotate.disable();
        map.touchZoomRotate.disableRotation();
    }
    const btn = document.getElementById('viewBtn');
    btn.textContent = is3d ? '2D' : '3D';
    btn.title = is3d ? 'Switch to the flat 2D map' : 'Switch to the 3D view';
}

function toggleView() {
    view = view === '3d' ? '2d' : '3d';
    localStorage.setItem('asu-map-view', view);
    const url = new URL(location.href);
    url.searchParams.delete('view');
    history.replaceState(null, '', url);
    map.easeTo({ ...(view === '3d' ? VIEW_3D : VIEW_2D), duration: 900 });
    applyViewControls();
    applyLayerVisibility();
}

function updateThemeButton() {
    const btn = document.getElementById('themeBtn');
    const light = prefs.theme === 'light';
    btn.textContent = light ? '🌙' : '☀️';
    btn.title = light ? 'Switch to dark mode' : 'Switch to light mode';
}

function toggleTheme() {
    const next = prefs.theme === 'light' ? 'dark' : 'light';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('asu-map-theme', next);
    updateThemeButton();
    popup.remove();
    // A new style drops the app's sources and layers; style.load adds them back.
    map.setStyle(STYLES[next], { diff: false });
}

// ========== POPUPS & DETAILS ==========
function popupHtml(item) {
    const cfg = layers[item.cat].cfg;
    const hall = hallFor(item);
    const lines = [...item.details];
    if (hall) lines.unshift(hall.meals.length ? hall.meals.map((m) => `${m.meal} ${m.hours}`).join(' · ') : 'Closed today');
    const status = hall ? `<span class="status ${hall.openNow ? 'open' : 'closed'}">${hall.openNow ? 'Open now' : 'Closed now'}</span>` : '';
    const links = [
        item.url && `<a class="btn secondary" href="${esc(item.url)}" target="_blank" rel="noopener">Event page</a>`,
        item.registerUrl && `<a class="btn secondary" href="${esc(item.registerUrl)}" target="_blank" rel="noopener">Register</a>`,
        hall && `<a class="btn secondary" href="${esc(safeUrl(hall.url))}" target="_blank" rel="noopener">Menu</a>`,
    ].filter(Boolean);
    return `<div class="info-window">
        <h3>${cfg.icon} ${esc(item.name)}</h3>
        ${item.code ? `<div class="code">${esc(item.code)}</div>` : ''}
        ${status}
        ${item.subtitle ? `<p>${esc(item.subtitle)}</p>` : ''}
        ${lines.map((l) => `<p>${esc(l)}</p>`).join('')}
        ${Number.isFinite(item.lat) ? `<button class="btn" onclick="getDirections('${item.cat}','${esc(item.key)}')">Directions</button>` : ''}
        ${item.description ? `<button class="btn secondary" onclick="showDetailModal('${item.cat}','${esc(item.key)}')">Details</button>` : ''}
        ${links.join('')}
    </div>`;
}

function openPopup(item, lngLat) {
    popup.setLngLat(lngLat || [item.lng, item.lat]).setHTML(popupHtml(item)).addTo(map);
}

function findItem(cat, key) {
    return layers[cat]?.items.find((i) => i.key === key);
}

function showDetailModal(cat, key) {
    const item = findItem(cat, key);
    if (!item) return;
    popup.remove();
    const cfg = layers[cat].cfg;
    document.getElementById('detailModalContent').innerHTML = `
        <div class="modal-header">
            <button class="modal-close" onclick="closeDetailModal()">✕</button>
            <div class="modal-type">${esc(cfg.label)}</div>
            <div class="modal-title">${cfg.icon} ${esc(item.name)}</div>
            ${item.subtitle ? `<div class="modal-subtitle">📍 ${esc(item.subtitle)}</div>` : ''}
        </div>
        <div class="modal-body">
            ${item.description ? `<div class="modal-section"><div class="modal-section-title">About</div><p class="modal-text">${esc(item.description)}</p></div>` : ''}
            ${item.details.length ? `<div class="modal-section"><div class="modal-section-title">Details</div><div class="modal-amenities">${item.details.map((d) => `<span class="modal-amenity">${esc(d)}</span>`).join('')}</div></div>` : ''}
            <div class="modal-actions">
                ${Number.isFinite(item.lat) ? `<button class="modal-btn primary" onclick="getDirections('${cat}','${esc(key)}');closeDetailModal()">Navigate</button>` : ''}
                <button class="modal-btn secondary" onclick="closeDetailModal()">Close</button>
            </div>
        </div>`;
    document.getElementById('detailModal').classList.add('active');
}

function closeDetailModal() {
    document.getElementById('detailModal').classList.remove('active');
}

function focusItem(cat, key) {
    const item = findItem(cat, key);
    if (!item) return;
    if (!Number.isFinite(item.lat)) {
        if (item.url) window.open(item.url, '_blank', 'noopener');
        return;
    }
    if (!layers[cat].visible) {
        showCategory(cat);
        renderLegend();
    }
    map.flyTo({ center: [item.lng, item.lat], zoom: 18, ...(view === '3d' ? { pitch: VIEW_3D.pitch } : {}), speed: 1.2 });
    openPopup(item);
}

// ========== LEGEND (layer toggles) ==========
function renderLegend() {
    // Re-rendering replaces the buttons; keep keyboard focus on the same toggle (also after async loads).
    const focusedToggle = document.activeElement?.closest?.('#legendItems button')?.getAttribute('onclick');
    const groups = {};
    for (const { cfg } of Object.values(layers)) (groups[cfg.group] ||= []).push(cfg);
    document.getElementById('legendItems').innerHTML = Object.entries(groups)
        .map(
            ([group, cfgs]) =>
                `<div class="legend-group">${esc(group)}</div>` +
                cfgs
                    .map((cfg) => {
                        const layer = layers[cfg.id];
                        const state = layer.status === 'loading' ? '…' : layer.status === 'error' ? '⚠' : layer.status === 'ready' ? layer.items.length : '';
                        return `<button type="button" class="legend-item ${layer.visible ? '' : 'disabled'}" aria-pressed="${layer.visible}" onclick="toggleCategory('${cfg.id}')" title="${esc(layer.error || '')}">
                            <span class="legend-dot" style="background:${cfg.color}"></span>
                            <span>${esc(cfg.label)}</span><span class="legend-count">${state}</span>
                        </button>`;
                    })
                    .join(''),
        )
        .join('');
    if (focusedToggle) document.querySelector(`#legendItems [onclick="${focusedToggle}"]`)?.focus();
}

// ========== SIDEBAR ==========
function activeTab() {
    return document.querySelector('.sidebar-tab.active')?.dataset.tab || 'explore';
}

function initTabs() {
    document.querySelectorAll('.sidebar-tab').forEach((tab) => {
        tab.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                tab.click();
            }
        });
        tab.addEventListener('click', () => {
            document.querySelectorAll('.sidebar-tab').forEach((t) => {
                t.classList.toggle('active', t === tab);
                t.setAttribute('aria-selected', String(t === tab));
            });
            if (tab.dataset.tab === 'dining') refreshDiningIfStale();
            const needs = { events: 'event', shuttles: 'shuttle', dining: 'dining' }[tab.dataset.tab];
            if (needs && !layers[needs].visible) toggleCategory(needs);
            renderSidebar();
        });
    });
}

const expanded = new Set();
function toggleExpanded(cat) {
    expanded.has(cat) ? expanded.delete(cat) : expanded.add(cat);
    renderSidebar();
}

function renderSidebar() {
    const tab = activeTab();
    document.getElementById('sidebarContent').innerHTML =
        tab === 'events' ? eventsTab() : tab === 'dining' ? diningTab() : tab === 'shuttles' ? shuttlesTab() : exploreTab();
}

/** Enter or Space on a focused card activates it, like a button. */
function cardKey(e) {
    if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) {
        e.preventDefault();
        e.currentTarget.click();
    }
}
function card(item, { badge = '', meta = [] } = {}) {
    const cfg = layers[item.cat].cfg;
    return `<div class="location-card" role="button" tabindex="0" onclick="focusItem('${item.cat}','${esc(item.key)}')" onkeydown="cardKey(event)">
        <div class="card-top">
            <div class="card-info">
                <div class="card-icon" style="background:${cfg.color}22">${cfg.icon}</div>
                <div>
                    <div class="card-title">${esc(item.name)}</div>
                    ${item.subtitle ? `<div class="card-subtitle">${esc(item.subtitle)}</div>` : ''}
                    ${item.code ? `<div class="card-code">${esc(item.code)}</div>` : ''}
                </div>
            </div>
            ${badge}
        </div>
        ${meta.length ? `<div class="card-meta">${meta.map((m) => `<div class="card-meta-item">${esc(m)}</div>`).join('')}</div>` : ''}
    </div>`;
}

const emptyState = (text) => `<p class="empty-state">${esc(text)}</p>`;

function exploreTab() {
    const visible = Object.values(layers).filter((l) => l.visible && l.cfg.id !== 'event' && l.cfg.id !== 'shuttle');
    if (!visible.length) return emptyState('Turn on a category in the map legend to list its places.');
    return (
        visible
            .map((layer) => {
                const { cfg } = layer;
                let body;
                if (layer.status === 'loading' || layer.status === 'idle') body = emptyState('Loading live data…');
                else if (layer.status === 'error') body = emptyState(`Couldn't load: ${layer.error}`);
                else if (!layer.items.length) body = emptyState(`Nothing listed at ${campus.label}.`);
                else {
                    const shown = expanded.has(cfg.id) ? layer.items : layer.items.slice(0, 5);
                    body = shown
                        .map((item) => {
                            const hall = hallFor(item);
                            const badge = hall ? `<span class="status-badge ${hall.openNow ? 'open' : 'busy'}">${hall.openNow ? 'Open' : 'Closed'}</span>` : '';
                            return card(item, { badge });
                        })
                        .join('');
                }
                const more =
                    layer.items.length > 5
                        ? `<div class="section-link" onclick="toggleExpanded('${cfg.id}')">${expanded.has(cfg.id) ? 'Show fewer' : `See all ${layer.items.length}`}</div>`
                        : '';
                return `<div class="section"><div class="section-header"><div class="section-title">${cfg.icon} ${esc(cfg.label)}</div>${more}</div>${body}</div>`;
            })
            .join('') +
        `<p class="source-note">Places from the official <a href="${OFFICIAL_MAP_URL}" target="_blank" rel="noopener">ASU campus map</a>, loaded live.</p>`
    );
}

function eventsTab() {
    const layer = layers.event;
    if (layer.status !== 'ready') return emptyState(layer.status === 'error' ? `Couldn't load events: ${layer.error}` : 'Loading ASU events…');
    if (!campus.hasEvents) return emptyState(`ASU Events doesn't list events for ${campus.label}.`);
    if (!layer.items.length || layer.items.every((i) => eventOver(i.event))) return emptyState(`No ${campus.label} events in the next 30 days.`);
    const byDay = new Map();
    for (const item of layer.items) {
        const e = item.event;
        if (eventOver(e)) continue; // ended since the feed loaded
        const day = eventOver(e) ? null : eventStarted(e) ? 'Happening now' : eventTime(e, e.start, { weekday: 'long', month: 'long', day: 'numeric' });
        if (!byDay.has(day)) byDay.set(day, []);
        byDay.get(day).push(item);
    }
    return (
        [...byDay.entries()]
            .map(([day, items]) => {
                const cards = items
                    .map((item) => {
                        const e = item.event;
                        const time = eventStarted(e) ? eventWhen(e) : eventTime(e, e.start, { hour: 'numeric', minute: '2-digit' });
                        const meta = [`🕐 ${time}`, e.cost && `🎟️ ${e.cost}`, !Number.isFinite(e.lat) && 'Not on map: opens event page'].filter(Boolean);
                        return card({ ...item, subtitle: e.location || 'Location TBA' }, { meta });
                    })
                    .join('');
                return `<div class="section"><div class="section-header"><div class="section-title">${esc(day)}</div></div>${cards}</div>`;
            })
            .join('') + `<p class="source-note">From <a href="https://asuevents.asu.edu" target="_blank" rel="noopener">ASU Events</a>, next 30 days.</p>`
    );
}

function diningTab() {
    if (!dining) return emptyState('Loading dining hours…');
    if (dining.error) return emptyState(`Couldn't load dining hours: ${dining.error}`);
    const points = layers.dining.items;
    const halls = dining.halls
        .map((h) => {
            const point = points.find((p) => hallFor(p) === h);
            const badge = `<span class="status-badge ${h.openNow ? 'open' : 'busy'}">${h.openNow ? 'Open now' : 'Closed now'}</span>`;
            const meta = h.meals.length ? h.meals.map((m) => `${m.meal} ${m.hours}`) : ['Closed today'];
            const url = esc(safeUrl(h.url));
            const mapButton = point ? `<button class="card-btn" onclick="focusItem('dining','${esc(point.key)}')">Show on map<span class="sr-only">: ${esc(h.name)}</span></button>` : '';
            return `<div class="location-card">
                <div class="card-top"><div class="card-info"><div class="card-icon" style="background:#06b6d422">🍽️</div>
                <div><div class="card-title">${esc(h.name)}</div>${h.schedule && h.schedule !== 'Standard' ? `<div class="card-subtitle">${esc(h.schedule)} hours</div>` : ''}</div></div>${badge}</div>
                <div class="card-meta">${meta.map((m) => `<div class="card-meta-item">🕐 ${esc(m)}</div>`).join('')}</div>
                <div class="card-actions">${mapButton}<a class="card-btn secondary" href="${url}" target="_blank" rel="noopener">Today's menu</a></div>
            </div>`;
        })
        .join('');
    const others = layers.dining.status === 'ready' ? points.filter((p) => !hallFor(p)) : [];
    const hallsSection = campus.hasDiningHalls
        ? `<div class="section"><div class="section-header"><div class="section-title">🍽️ Dining halls today</div></div>${halls}</div>`
        : emptyState(`Sun Devil Dining has no dining hall at ${campus.label}.`);
    return (
        hallsSection +
        (others.length ? `<div class="section"><div class="section-header"><div class="section-title">☕ Other places to eat</div></div>${others.map((p) => card(p)).join('')}</div>` : '') +
        `<p class="source-note">Hours from <a href="https://asu.mydininghub.com/en" target="_blank" rel="noopener">Sun Devil Dining</a>.</p>`
    );
}

function shuttlesTab() {
    const layer = layers.shuttle;
    if (layer.status !== 'ready') return emptyState(layer.status === 'error' ? `Couldn't load shuttles: ${layer.error}` : 'Loading live shuttles…');
    const routes = (shuttles.routes || [])
        .map(
            (r) => `<div class="location-card route-card">
                <div class="card-top"><div class="card-info"><div class="route-swatch" style="background:${esc(r.color)}"></div>
                <div><div class="card-title">${esc(r.name)}</div><div class="card-subtitle">${r.liveBuses} bus${r.liveBuses === 1 ? '' : 'es'} reporting live</div></div></div></div>
                ${r.scheduleUrl ? `<div class="card-actions"><a class="card-btn secondary" href="${esc(safeUrl(r.scheduleUrl))}" target="_blank" rel="noopener">Schedule</a></div>` : ''}
            </div>`,
        )
        .join('');
    const here = layer.items.filter((s) => nearCampus(s.lat, s.lng));
    const stops = here.map((s) => card(s, { meta: s.details })).join('') || emptyState(`No ASU shuttle stops at ${campus.label}.`);
    return (
        `<div class="section"><div class="section-header"><div class="section-title">🚌 Routes</div></div>${routes}</div>` +
        `<div class="section"><div class="section-header"><div class="section-title">🚏 ${esc(campus.label)} stops: next arrivals</div></div>${stops}</div>` +
        `<p class="source-note">Live from the <a href="${esc(safeUrl(shuttles.trackerUrl))}" target="_blank" rel="noopener">ASU shuttle tracker</a>, as of ${esc(phoenixTime(shuttles.asOf, { hour: 'numeric', minute: '2-digit', second: '2-digit' }))}. Updates every 20 seconds.</p>`
    );
}

// ========== STATS ==========
function updateStats() {
    const set = (id, value) => (document.getElementById(id).textContent = value);
    set('statBuildings', layers.building.status === 'ready' ? layers.building.items.length : '–');
    const soon = Date.now() + 7 * 86_400_000;
    set('statEvents', layers.event.status === 'ready' ? layers.event.items.filter((i) => new Date(i.event.start) < soon).length : '–');
    set('statBuses', shuttles ? (shuttles.buses || []).length : '–');
    set('statDining', dining && !dining.error ? `${dining.halls.filter((h) => h.openNow).length}/${dining.halls.length}` : '–');
}

// ========== SEARCH ==========
function initSearch() {
    const input = document.getElementById('searchInput');
    const results = document.getElementById('searchResults');
    input.addEventListener('input', () => {
        const q = input.value.trim().toLowerCase();
        if (!q) return results.classList.remove('active');
        const matches = [];
        for (const layer of Object.values(layers)) {
            for (const item of layer.items) {
                if (`${item.name} ${item.code || ''} ${item.subtitle}`.toLowerCase().includes(q)) matches.push(item);
            }
        }
        // Exact building codes first.
        matches.sort((a, b) => (b.code?.toLowerCase() === q) - (a.code?.toLowerCase() === q));
        results.innerHTML = matches.length
            ? matches
                  .slice(0, 10)
                  .map((item) => {
                      const cfg = layers[item.cat].cfg;
                      return `<div class="search-result-item" role="button" tabindex="0" onkeydown="cardKey(event)" onclick="focusItem('${item.cat}','${esc(item.key)}');closeSearch()">
                        <div class="search-result-icon" style="background:${cfg.color}22">${cfg.icon}</div>
                        <div class="search-result-info"><h4>${esc(item.name)}</h4><p>${esc([item.code, cfg.label].filter(Boolean).join(' • '))}</p></div>
                    </div>`;
                  })
                  .join('')
            : '<div class="search-empty">No results. Turn on more categories in the legend to search them.</div>';
        results.classList.add('active');
    });
    document.addEventListener('click', (e) => {
        if (!e.target.closest('.search-container')) results.classList.remove('active');
    });
}

function closeSearch() {
    document.getElementById('searchResults').classList.remove('active');
    document.getElementById('searchInput').value = '';
}

// ========== DIRECTIONS ==========
// Walking routes from the free OSRM foot-routing server run by FOSSGIS (OpenStreetMap data).
const ROUTING_URL = 'https://routing.openstreetmap.de/routed-foot/route/v1/foot';

function formatDuration(sec) {
    const mins = Math.max(1, Math.round(sec / 60));
    return mins < 60 ? `${mins} min` : `${Math.floor(mins / 60)} hr ${mins % 60} min`;
}

function formatDistance(m) {
    const ft = m * 3.28084;
    return ft < 1000 ? `${Math.round(ft)} ft` : `${(m / 1609.344).toFixed(1)} mi`;
}

const compass = (b) => ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'][Math.round(b / 45) % 8];

function describeStep(step) {
    const m = step.maneuver || {};
    const road = step.name ? ` onto ${step.name}` : '';
    const dist = step.distance ? ` (${formatDistance(step.distance)})` : '';
    switch (m.type) {
        case 'depart':
            return `Head ${m.bearing_after !== undefined ? compass(m.bearing_after) : ''}${step.name ? ' on ' + step.name : ''}${dist}`;
        case 'arrive':
            return 'Arrive at your destination';
        case 'turn': case 'end of road': case 'fork':
            return `Turn ${m.modifier || ''}${road}${dist}`;
        case 'continue': case 'new name':
            return `Continue ${m.modifier && m.modifier !== 'straight' ? m.modifier : 'straight'}${road}${dist}`;
        case 'roundabout': case 'rotary':
            return `Take the roundabout${road}${dist}`;
        default:
            return `${m.modifier ? 'Go ' + m.modifier : 'Continue'}${road}${dist}`;
    }
}

/** Where routes start: the user's real location, or else the center of the selected campus (never a stale Tempe default). */
function routeStart() {
    return userLocated ? userPosition : campusArea?.center || TEMPE_CENTER;
}
async function getDirections(cat, key) {
    const dest = findItem(cat, key);
    if (!dest || !Number.isFinite(dest.lat)) return;
    popup.remove();
    const seq = ++directionsSeq;
    const start = routeStart();
    const url = `${ROUTING_URL}/${start.lng},${start.lat};${dest.lng},${dest.lat}?overview=full&geometries=geojson&steps=true`;
    try {
        const data = await getJson(url);
        if (seq !== directionsSeq) return; // the campus changed or a newer request replaced this one
        if (data.code !== 'Ok' || !data.routes?.length) throw new Error(data.message || 'No route');
        const route = data.routes[0];
        routeGeojson = { type: 'Feature', properties: {}, geometry: route.geometry };
        setSourceData('route', routeGeojson);
        const bounds = route.geometry.coordinates.reduce((b, c) => b.extend(c), new maplibregl.LngLatBounds(route.geometry.coordinates[0], route.geometry.coordinates[0]));
        map.fitBounds(bounds, { padding: 80, maxZoom: 18 });
        document.getElementById('dirDuration').textContent = formatDuration(route.duration);
        document.getElementById('dirDistance').textContent = formatDistance(route.distance);
        document.getElementById('dirSteps').innerHTML = route.legs[0].steps
            .map((s, i) => `<div class="direction-step"><div class="step-num">${i + 1}</div><div class="step-text">${esc(describeStep(s))}</div></div>`)
            .join('');
        document.getElementById('directionsPanel').classList.add('active');
        showToast('success', 'Route found', `Walking from ${userLocated ? 'your location' : `the center of ${esc(campus.label)}`} to ${esc(dest.name)}: ${formatDuration(route.duration)}`);
    } catch {
        if (seq !== directionsSeq) return;
        showToast('warning', 'No route', 'Could not calculate a walking route');
    }
}

let directionsSeq = 0;
function closeDirections() {
    directionsSeq++; // drop any route request still in flight
    document.getElementById('directionsPanel').classList.remove('active');
    routeGeojson = null;
    setSourceData('route', emptyFc());
}

// ========== MAP CONTROLS ==========
function setMapType(type, button) {
    mapType = type;
    applyMapType();
    document.querySelectorAll('.map-type-btn').forEach((b) => b.classList.remove('active'));
    button.classList.add('active');
}

function centerOnUser() {
    map.flyTo({ center: [userPosition.lng, userPosition.lat], zoom: 17.5 });
}

// ========== TOAST ==========
// `title` and `message` are HTML: callers escape any remote text.
function showToast(type, title, message) {
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.innerHTML = `
        <div class="toast-icon">${type === 'success' ? '✓' : type === 'info' ? 'ℹ' : '⚠'}</div>
        <div class="toast-content"><div class="toast-title">${title}</div><div class="toast-message">${message}</div></div>
        <button class="toast-close" onclick="this.parentElement.remove()">✕</button>`;
    document.getElementById('toastContainer').appendChild(toast);
    setTimeout(() => {
        toast.style.opacity = '0';
        setTimeout(() => toast.remove(), 300);
    }, 5000);
}

// ========== START ==========
document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('detailModal').addEventListener('click', (e) => {
        if (e.target.id === 'detailModal') closeDetailModal();
    });
});

window.addEventListener('load', () => {
    if (typeof maplibregl === 'undefined') {
        document.getElementById('map').innerHTML =
            '<div class="api-notice"><h2>🗺️ Map failed to load</h2><p>Check your internet connection and reload the page.</p></div>';
        return;
    }
    initMap();
});
