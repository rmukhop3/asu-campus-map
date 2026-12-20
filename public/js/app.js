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
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
/** Move the camera, without animation when the user prefers reduced motion. */
function moveCamera(options, animate = true) {
    if (!animate || reducedMotion.matches) map.jumpTo(options);
    else map.flyTo({ speed: 1.2, ...options });
}
/** Read a short message to screen readers. */
function announce(text) {
    const el = document.getElementById('srStatus');
    el.textContent = '';
    setTimeout(() => (el.textContent = text), 50);
}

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

/** Rough center of a GeoJSON polygon or multipolygon (bounding-box midpoint). */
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
    initSidebar();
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
    document.title = `ASU Campus Map - ${campus.label}`;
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
        moveCamera({ ...target, duration: 1800 }, !first);
    } catch (error) {
        if (seq !== campusSeq) return;
        showToast('warning', `${esc(campus.label)} unavailable`, `Couldn't load its buildings: ${esc(error.message)}`);
    }
    for (const lid of Object.keys(layers)) if (layers[lid].visible) showCategory(lid);
    loadDining();
    if (!first) announce(`Showing ${campus.label}.`);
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
        el.setAttribute('role', 'img');
        el.setAttribute('aria-label', 'Your location');
        userMarker = new maplibregl.Marker({ element: el });
    }
    userMarker.setLngLat([userPosition.lng, userPosition.lat]).addTo(map);
    userMarker.getElement().setAttribute('aria-label', 'Your location');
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

    // Cycleways and bike-designated paths from the OpenStreetMap tiles.
    map.addLayer({
        id: 'bike-paths',
        type: 'line',
        source: 'openmaptiles',
        'source-layer': 'transportation',
        filter: ['any', ['==', ['get', 'subclass'], 'cycleway'], ['==', ['get', 'bicycle'], 'designated']],
        layout: { 'line-cap': 'round', 'line-join': 'round', visibility: 'none' },
        paint: {
            'line-color': '#22c55e',
            'line-width': ['interpolate', ['linear'], ['zoom'], 13, 1.5, 18, 5],
            'line-opacity': 0.9,
        },
    });

    // Walking or cycling route.
    map.addSource('route', { type: 'geojson', data: routeGeojson || emptyFc() });
    map.addLayer({
        id: 'route-line',
        type: 'line',
        source: 'route',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': ROUTING[directionsMode].color, 'line-width': 5, 'line-opacity': 0.9 },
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
    setVisibility('bike-paths', layers.bikepath?.visible);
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

/** A map pin that works with a mouse, a keyboard (Tab, then Enter or Space) and screen readers. */
function pinElement(icon, color, size, label, onActivate) {
    const el = document.createElement('div');
    el.className = 'asu-pin-bubble';
    el.style.cssText = `background:${color};width:${size}px;height:${size}px;font-size:${Math.round(size / 2)}px`;
    el.textContent = icon;
    el.title = label;
    el.setAttribute('role', 'button');
    el.setAttribute('tabindex', '0');
    el.dataset.label = label;
    el.addEventListener('click', (e) => {
        e.stopPropagation();
        onActivate(false);
    });
    el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onActivate(true);
        }
    });
    return el;
}

function pinMarker(el, lngLat) {
    return new maplibregl.Marker({ element: el }).setLngLat(lngLat);
}

/** Add a pin to the map. MapLibre sets a generic "Map marker" label on add, so put the place name back. */
function showMarker(marker) {
    marker.addTo(map);
    const el = marker.getElement();
    if (el.dataset.label) el.setAttribute('aria-label', el.dataset.label);
}

function addPin(layer, item, icon, color, size) {
    const el = pinElement(icon, color, size, `${item.name}, ${layer.cfg.label}`, (fromKeyboard) => openPopup(item, null, { focus: fromKeyboard }));
    const marker = pinMarker(el, [item.lng, item.lat]);
    if (layer.visible) showMarker(marker);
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
        if (source.type === 'tiles') {
            // Drawn straight from the map tiles; nothing to fetch.
            layer.status = 'ready';
            applyLayerVisibility();
            renderLegend();
            return;
        }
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
            key: `event-${e.id}`,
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
    // Pins are rebuilt on every refresh; remember which one had focus or opened the popup, by label.
    const labelOf = (el) => (el && [...layer.markers, ...busMarkers].some((m) => m.getElement() === el) ? el.dataset.label : null);
    const focusLabel = labelOf(document.activeElement);
    const openerLabel = labelOf(popupOpener);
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
        const html = `<div class="info-window"><h3 tabindex="-1"><span aria-hidden="true">🚌</span> ${esc(route?.name || 'ASU shuttle')}</h3><div class="code">Bus ${esc(b.name)}</div>${lines.map((l) => `<p>${esc(l)}</p>`).join('')}<a class="btn secondary" href="${esc(safeUrl(shuttles.trackerUrl))}" target="_blank" rel="noopener">Live tracker</a></div>`;
        const el = pinElement('🚌', route?.color || cfg.color, 28, `${route?.name || 'ASU shuttle'} bus ${b.name}`, (fromKeyboard) =>
            showPopupHtml([b.lng, b.lat], html, fromKeyboard),
        );
        const marker = pinMarker(el, [b.lng, b.lat]);
        if (layer.visible) showMarker(marker);
        busMarkers.push(marker);
    }
    const byLabel = (label) => label && [...layer.markers, ...busMarkers].map((m) => m.getElement()).find((el) => el.dataset.label === label);
    const newOpener = byLabel(openerLabel);
    if (newOpener) popupOpener = newOpener;
    byLabel(focusLabel)?.focus();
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
    if (layer.status === 'error') return loadCategory('shuttle'); // retry after a failed load; in-flight loads are skipped there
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
const DINING_REFRESH_MS = 10 * 60_000;
const EVENTS_REFRESH_MS = 15 * 60_000;
setInterval(() => loadDining(), DINING_REFRESH_MS);
setInterval(() => {
    const layer = layers.event;
    if (!layer?.visible || !['ready', 'error'].includes(layer.status)) return; // errored layers retry too
    layer.status = 'idle';
    loadCategory('event');
}, EVENTS_REFRESH_MS);
/** Refresh dining when the Dining tab opens and the data is more than 5 minutes old. */
function refreshDiningIfStale() {
    if (!dining || Date.now() - (dining.loadedAt || 0) > 5 * 60_000) loadDining();
}

// Sun Devil Dining hall -> words of its point's name on ASU's map, where they differ.
// HIDA is inside the Hassayampa building, so it shares that point.
const HALL_POINT_ALIASES = { 'Manzanita Dining Hall': ['manzy'], 'HIDA Dining Hall': ['hassayampa'] };

function hallKeyWords(h) {
    return HALL_POINT_ALIASES[h.name] || [...words(h.name)].filter((w) => !['dining', 'hall', 'center'].includes(w));
}

/** Sun Devil Dining hall whose name matches a dining point, if any (the first match for a shared point). */
function hallFor(item) {
    if (!dining?.halls?.length || item.cat !== 'dining') return null;
    const name = words(item.name);
    return dining.halls.find((h) => {
        const key = hallKeyWords(h);
        return key.length && key.every((w) => name.has(w));
    });
}

/** The map point for a dining hall, if any. */
function pointForHall(h) {
    const key = hallKeyWords(h);
    return layers.dining.items.find((p) => key.length && key.every((w) => words(p.name).has(w)));
}

/** "11:00–14:00" -> "11 AM–2 PM". */
function clock12(range) {
    return String(range).replace(/(\d{1,2}):(\d{2})/g, (_, h, m) => {
        const hour = Number(h) % 24;
        const suffix = hour < 12 ? 'AM' : 'PM';
        const h12 = hour % 12 || 12;
        return m === '00' ? `${h12} ${suffix}` : `${h12}:${m} ${suffix}`;
    });
}

// ========== CATEGORY VISIBILITY ==========
function setMarkersVisible(layer, visible) {
    const all = layer.cfg.id === 'shuttle' ? [...layer.markers, ...busMarkers] : layer.markers;
    all.forEach((m) => (visible ? showMarker(m) : m.remove()));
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

function toggleLegend() {
    const legend = document.querySelector('.map-legend');
    const collapsed = legend.classList.toggle('collapsed');
    document.getElementById('legendTitle').setAttribute('aria-expanded', String(!collapsed));
}

// ========== LIST PANEL (sidebar) ==========
// Wide screens: the panel is shown by default and collapses so the map takes the full width.
// Narrow screens: it slides over the map and starts hidden. The wide-screen choice is remembered.
const narrowScreen = matchMedia('(max-width: 768px)');

function sidebarOpen() {
    return narrowScreen.matches
        ? document.getElementById('sidebar').classList.contains('open')
        : !document.getElementById('main').classList.contains('sidebar-collapsed');
}

function syncSidebarButtons() {
    const open = sidebarOpen();
    const label = open ? 'Hide the list panel' : 'Show the list panel';
    for (const id of ['sidebarToggle', 'sidebarEdge']) {
        const btn = document.getElementById(id);
        btn.setAttribute('aria-expanded', String(open));
        btn.title = label;
        if (id === 'sidebarEdge') btn.setAttribute('aria-label', label);
    }
}

function setSidebarOpen(open, { focus = true } = {}) {
    if (narrowScreen.matches) {
        document.getElementById('sidebar').classList.toggle('open', open);
    } else {
        document.getElementById('main').classList.toggle('sidebar-collapsed', !open);
        localStorage.setItem('asu-map-sidebar', open ? 'open' : 'collapsed');
        // The map's size changes; let MapLibre redraw at the new width.
        const sidebar = document.getElementById('sidebar');
        const done = () => map?.resize();
        if (reducedMotion.matches) done();
        else {
            sidebar.addEventListener('transitionend', done, { once: true });
            setTimeout(done, 400);
        }
    }
    syncSidebarButtons();
    if (!focus) return;
    // On phones the panel covers the map, so move focus into it; elsewhere focus stays on the toggle.
    if (narrowScreen.matches) (open ? document.querySelector('.sidebar-tab.active') : document.getElementById('sidebarToggle'))?.focus();
    announce(open ? 'List panel shown' : 'List panel hidden');
}

function toggleSidebar() {
    setSidebarOpen(!sidebarOpen());
}

/** The places list may be hidden (phone, or collapsed on desktop): open it before moving focus there. */
function skipToList(e) {
    e.preventDefault();
    if (!sidebarOpen()) setSidebarOpen(true, { focus: false });
    document.getElementById('sidebarContent').focus();
}
function initSidebar() {
    // On phones the legend starts collapsed so it doesn't cover the map.
    if (narrowScreen.matches && !document.querySelector('.map-legend').classList.contains('collapsed')) toggleLegend();
    if (!narrowScreen.matches && localStorage.getItem('asu-map-sidebar') === 'collapsed') {
        document.getElementById('main').classList.add('sidebar-collapsed');
        map.resize();
    }
    syncSidebarButtons();
    narrowScreen.addEventListener('change', () => {
        document.getElementById('sidebar').classList.remove('open');
        syncSidebarButtons();
        map?.resize();
    });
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
    btn.setAttribute('aria-label', btn.title);
}

function toggleView() {
    view = view === '3d' ? '2d' : '3d';
    localStorage.setItem('asu-map-view', view);
    const url = new URL(location.href);
    url.searchParams.delete('view');
    history.replaceState(null, '', url);
    const angles = view === '3d' ? VIEW_3D : VIEW_2D;
    reducedMotion.matches ? map.jumpTo(angles) : map.easeTo({ ...angles, duration: 900 });
    applyViewControls();
    applyLayerVisibility();
    announce(view === '3d' ? '3D view' : '2D view');
}

function updateThemeButton() {
    const btn = document.getElementById('themeBtn');
    const light = prefs.theme === 'light';
    btn.textContent = light ? '🌙' : '☀️';
    btn.title = light ? 'Switch to dark mode' : 'Switch to light mode';
    btn.setAttribute('aria-label', btn.title);
}

function toggleTheme() {
    const next = prefs.theme === 'light' ? 'dark' : 'light';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('asu-map-theme', next);
    updateThemeButton();
    popup.remove();
    announce(next === 'light' ? 'Light mode' : 'Dark mode');
    // A new style drops the app's sources and layers; style.load adds them back.
    map.setStyle(STYLES[next], { diff: false });
}

// ========== POPUPS & DETAILS ==========
function popupHtml(item) {
    const cfg = layers[item.cat].cfg;
    const hall = hallFor(item);
    const lines = [...item.details];
    if (hall) lines.unshift(hall.meals.length ? hall.meals.map((m) => `${m.meal} ${clock12(m.hours)}`).join(' · ') : 'Closed today');
    const status = hall ? `<span class="status ${hall.openNow ? 'open' : 'closed'}">${hall.openNow ? 'Open now' : 'Closed now'}</span>` : '';
    const links = [
        item.url && `<a class="btn secondary" href="${esc(item.url)}" target="_blank" rel="noopener">Event page</a>`,
        item.registerUrl && `<a class="btn secondary" href="${esc(item.registerUrl)}" target="_blank" rel="noopener">Register</a>`,
        hall && `<a class="btn secondary" href="${esc(safeUrl(hall.url))}" target="_blank" rel="noopener">Menu</a>`,
    ].filter(Boolean);
    return `<div class="info-window">
        <h3 tabindex="-1"><span aria-hidden="true">${cfg.icon}</span> ${esc(item.name)}</h3>
        ${item.code ? `<div class="code">${esc(item.code)}</div>` : ''}
        ${status}
        ${item.subtitle ? `<p>${esc(item.subtitle)}</p>` : ''}
        ${lines.map((l) => `<p>${esc(l)}</p>`).join('')}
        ${Number.isFinite(item.lat) ? `<button class="btn" onclick="getDirections('${item.cat}','${esc(item.key)}')">Directions</button>` : ''}
        ${item.description ? `<button class="btn secondary" onclick="showDetailModal('${item.cat}','${esc(item.key)}')">Details</button>` : ''}
        ${links.join('')}
    </div>`;
}

let popupOpener = null; // element to refocus when a keyboard-opened popup closes

function showPopupHtml(lngLat, html, focus) {
    popupOpener = focus ? document.activeElement : null;
    popup.setLngLat(lngLat).setHTML(html).addTo(map);
    const el = popup.getElement();
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', el.querySelector('h3')?.textContent.trim() || 'Details');
    if (focus) el.querySelector('h3')?.focus();
}

function openPopup(item, lngLat, { focus = false } = {}) {
    showPopupHtml(lngLat || [item.lng, item.lat], popupHtml(item), focus);
}

function findItem(cat, key) {
    return layers[cat]?.items.find((i) => i.key === key);
}

function showDetailModal(cat, key) {
    const item = findItem(cat, key);
    if (!item) return;
    // Opened from a popup button: return focus to whatever opened the popup (pin, card or result).
    const active = document.activeElement;
    modalOpener = active?.closest?.('.maplibregl-popup') ? popupOpener || document.getElementById('map') : active;
    popup.remove();
    const cfg = layers[cat].cfg;
    document.getElementById('detailModalContent').innerHTML = `
        <div class="modal-header">
            <button class="modal-close" onclick="closeDetailModal()" aria-label="Close details">✕</button>
            <div class="modal-type">${esc(cfg.label)}</div>
            <h2 class="modal-title" id="detailTitle"><span aria-hidden="true">${cfg.icon}</span> ${esc(item.name)}</h2>
            ${item.subtitle ? `<div class="modal-subtitle"><span aria-hidden="true">📍</span> ${esc(item.subtitle)}</div>` : ''}
        </div>
        <div class="modal-body">
            ${item.description ? `<div class="modal-section"><h3 class="modal-section-title">About</h3><p class="modal-text">${esc(item.description)}</p></div>` : ''}
            ${item.details.length ? `<div class="modal-section"><h3 class="modal-section-title">Details</h3><ul class="modal-amenities">${item.details.map((d) => `<li class="modal-amenity">${esc(d)}</li>`).join('')}</ul></div>` : ''}
            <div class="modal-actions">
                ${Number.isFinite(item.lat) ? `<button class="modal-btn primary" onclick="getDirections('${cat}','${esc(key)}');closeDetailModal()">Navigate</button>` : ''}
                <button class="modal-btn secondary" onclick="closeDetailModal()">Close</button>
            </div>
        </div>`;
    document.getElementById('detailModal').classList.add('active');
    document.querySelector('#detailModalContent .modal-close').focus();
}

let modalOpener = null;
function closeDetailModal() {
    const modal = document.getElementById('detailModal');
    if (!modal.classList.contains('active')) return;
    modal.classList.remove('active');
    if (modalOpener?.isConnected) modalOpener.focus();
    modalOpener = null;
}

/** Keep Tab inside the open dialog, and let Escape close dialogs and popups. */
document.addEventListener('keydown', (e) => {
    const modal = document.getElementById('detailModal');
    if (modal?.classList.contains('active')) {
        if (e.key === 'Escape') return closeDetailModal();
        if (e.key === 'Tab') {
            const focusable = [...modal.querySelectorAll('button, a[href]')];
            const [first, last] = [focusable[0], focusable[focusable.length - 1]];
            if (e.shiftKey && document.activeElement === first) {
                e.preventDefault();
                last.focus();
            } else if (!e.shiftKey && document.activeElement === last) {
                e.preventDefault();
                first.focus();
            }
        }
        return;
    }
    if (e.key === 'Escape' && popup?.isOpen()) {
        popup.remove();
        if (popupOpener?.isConnected) popupOpener.focus();
        popupOpener = null;
    }
});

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
    // On phones the list covers the map; close it so the place is visible.
    // The card that was activated is now hidden, so the List toggle becomes the popup's return-focus target.
    if (narrowScreen.matches && sidebarOpen()) {
        setSidebarOpen(false, { focus: false });
        document.getElementById('sidebarToggle')?.focus();
    }
    moveCamera({ center: [item.lng, item.lat], zoom: 18, ...(view === '3d' ? { pitch: VIEW_3D.pitch } : {}) });
    openPopup(item, null, { focus: true });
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
                `<div class="legend-group" role="presentation">${esc(group)}</div>` +
                cfgs
                    .map((cfg) => {
                        const layer = layers[cfg.id];
                        // Visible label and count, plus words only screen readers hear.
                        const count = cfg.source.type === 'tiles' ? '' : layer.status === 'ready' ? `${layer.items.length}<span class="sr-only"> on this campus</span>` : layer.status === 'loading' ? '…<span class="sr-only">loading</span>' : layer.status === 'error' ? `⚠<span class="sr-only">failed to load: ${esc(layer.error)}</span>` : '';
                        return `<button class="legend-item ${layer.visible ? '' : 'disabled'}" aria-pressed="${layer.visible}" onclick="toggleCategory('${cfg.id}')" title="${esc(layer.error || '')}">
                            <span class="legend-dot" style="background:${cfg.color}" aria-hidden="true"></span>
                            <span>${esc(cfg.label)}</span> <span class="legend-count">${count}</span>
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

function selectTab(tab, focus = false) {
    const tabs = [...document.querySelectorAll('.sidebar-tab')];
    for (const t of tabs) {
        const selected = t === tab;
        t.classList.toggle('active', selected);
        t.setAttribute('aria-selected', String(selected));
        t.tabIndex = selected ? 0 : -1;
    }
    document.getElementById('sidebarContent').setAttribute('aria-labelledby', tab.id);
    if (focus) tab.focus();
    const needs = { events: 'event', shuttles: 'shuttle', dining: 'dining' }[tab.dataset.tab];
    if (needs && !layers[needs].visible) toggleCategory(needs);
    if (tab.dataset.tab === 'dining') refreshDiningIfStale();
    renderSidebar();
}

/** Tabs follow the ARIA tabs pattern: arrow keys, Home and End move between them. */
function initTabs() {
    const tabs = [...document.querySelectorAll('.sidebar-tab')];
    tabs.forEach((tab, i) => {
        tab.addEventListener('click', () => selectTab(tab));
        tab.addEventListener('keydown', (e) => {
            const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
            if (next === undefined) return;
            e.preventDefault();
            selectTab(tabs[(next + tabs.length) % tabs.length], true);
        });
    });
}

const expanded = new Set();
function toggleExpanded(cat) {
    expanded.has(cat) ? expanded.delete(cat) : expanded.add(cat);
    renderSidebar();
    // The list re-rendered; keep focus on this section's See all / Show fewer button.
    document.querySelector(`#sidebarContent [onclick="toggleExpanded('${cat}')"]`)?.focus();
}

function renderSidebar() {
    const tab = activeTab();
    document.getElementById('sidebarContent').innerHTML =
        tab === 'events' ? eventsTab() : tab === 'dining' ? diningTab() : tab === 'shuttles' ? shuttlesTab() : exploreTab();
}

/** A list card. Its title is a button stretched over the card: one click target, one tab stop. */
function card(item, { badge = '', meta = [] } = {}) {
    const cfg = layers[item.cat].cfg;
    const offMap = !Number.isFinite(item.lat);
    const hint = offMap ? (item.url ? ' (opens the event page)' : '') : ' (show on map)';
    return `<div class="location-card">
        <div class="card-top">
            <div class="card-info">
                <div class="card-icon" style="background:${cfg.color}22" aria-hidden="true">${cfg.icon}</div>
                <div>
                    <h3 class="card-title"><button class="card-link" onclick="focusItem('${item.cat}','${esc(item.key)}')">${esc(item.name)}<span class="sr-only">${esc(hint)}</span></button></h3>
                    ${item.subtitle ? `<div class="card-subtitle">${esc(item.subtitle)}</div>` : ''}
                    ${item.code ? `<div class="card-code">${esc(item.code)}</div>` : ''}
                </div>
            </div>
            ${badge}
        </div>
        ${meta.length ? `<ul class="card-meta">${meta.map((m) => `<li class="card-meta-item">${esc(m)}</li>`).join('')}</ul>` : ''}
    </div>`;
}

const emptyState = (text) => `<p class="empty-state">${esc(text)}</p>`;

function exploreTab() {
    const visible = Object.values(layers).filter((l) => l.visible && !['event', 'shuttle'].includes(l.cfg.id) && l.cfg.source.type !== 'tiles');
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
                        ? `<button class="section-link" aria-expanded="${expanded.has(cfg.id)}" onclick="toggleExpanded('${cfg.id}')">${expanded.has(cfg.id) ? 'Show fewer' : `See all ${layer.items.length}`}<span class="sr-only"> ${esc(cfg.label)}</span></button>`
                        : '';
                return `<section class="section" aria-labelledby="sec-${cfg.id}"><div class="section-header"><h2 class="section-title" id="sec-${cfg.id}"><span aria-hidden="true">${cfg.icon}</span> ${esc(cfg.label)}</h2>${more}</div>${body}</section>`;
            })
            .join('') +
        `<p class="source-note">Places from the official <a href="${OFFICIAL_MAP_URL}" target="_blank" rel="noopener">ASU campus map</a>, loaded live.</p>`
    );
}

function eventsTab() {
    const layer = layers.event;
    if (layer.status !== 'ready') return emptyState(layer.status === 'error' ? `Couldn't load events: ${layer.error}` : 'Loading ASU events…');
    if (!campus.hasEvents) return emptyState(`ASU Events doesn't list events for ${campus.label}.`);
    if (!layer.items.length) return emptyState(`No ${campus.label} events in the next 30 days.`);
    const byDay = new Map();
    const now = Date.now();
    const upcoming = layer.items.filter((item) => !eventOver(item.event, now));
    if (!upcoming.length) return emptyState(`No ${campus.label} events in the next 30 days.`);
    for (const item of upcoming) {
        const e = item.event;
        const day = eventStarted(e, now) ? 'Happening now' : eventTime(e, e.start, { weekday: 'long', month: 'long', day: 'numeric' });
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
                return `<section class="section"><div class="section-header"><h2 class="section-title">${esc(day)}</h2></div>${cards}</section>`;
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
            const point = pointForHall(h);
            const badge = `<span class="status-badge ${h.openNow ? 'open' : 'busy'}">${h.openNow ? 'Open now' : 'Closed now'}</span>`;
            const meta = h.meals.length ? h.meals.map((m) => `${m.meal} ${clock12(m.hours)}`) : ['Closed today'];
            const url = esc(safeUrl(h.url));
            const title = point
                ? `<button class="card-link" onclick="focusItem('dining','${esc(point.key)}')">${esc(h.name)}<span class="sr-only"> (show on map)</span></button>`
                : esc(h.name);
            return `<div class="location-card">
                <div class="card-top"><div class="card-info"><div class="card-icon" style="background:#06b6d422" aria-hidden="true">🍽️</div>
                <div><h3 class="card-title">${title}</h3>${h.schedule && h.schedule !== 'Standard' ? `<div class="card-subtitle">${esc(h.schedule)} hours</div>` : ''}</div></div>${badge}</div>
                <ul class="card-meta">${meta.map((m) => `<li class="card-meta-item"><span aria-hidden="true">🕐</span> ${esc(m)}</li>`).join('')}</ul>
                <div class="card-actions"><a class="card-btn secondary" href="${url}" target="_blank" rel="noopener">Today's menu<span class="sr-only"> at ${esc(h.name)} (opens in a new tab)</span></a></div>
            </div>`;
        })
        .join('');
    const others = layers.dining.status === 'ready' ? points.filter((p) => !hallFor(p)) : [];
    const hallsSection = campus.hasDiningHalls
        ? `<section class="section"><div class="section-header"><h2 class="section-title"><span aria-hidden="true">🍽️</span> Dining halls today</h2></div>${halls}</section>`
        : emptyState(`Sun Devil Dining has no dining hall at ${campus.label}.`);
    return (
        hallsSection +
        (others.length ? `<section class="section"><div class="section-header"><h2 class="section-title"><span aria-hidden="true">☕</span> Other places to eat</h2></div>${others.map((p) => card(p)).join('')}</section>` : '') +
        `<p class="source-note">Hours from <a href="https://asu.mydininghub.com/en" target="_blank" rel="noopener">Sun Devil Dining</a>.</p>`
    );
}

function shuttlesTab() {
    const layer = layers.shuttle;
    if (layer.status !== 'ready') return emptyState(layer.status === 'error' ? `Couldn't load shuttles: ${layer.error}` : 'Loading live shuttles…');
    const routes = (shuttles.routes || [])
        .map(
            (r) => `<div class="location-card route-card">
                <div class="card-top"><div class="card-info"><div class="route-swatch" style="background:${esc(r.color)}" aria-hidden="true"></div>
                <div><h3 class="card-title">${esc(r.name)}</h3><div class="card-subtitle">${r.liveBuses} bus${r.liveBuses === 1 ? '' : 'es'} reporting live</div></div></div></div>
                ${r.scheduleUrl ? `<div class="card-actions"><a class="card-btn secondary" href="${esc(safeUrl(r.scheduleUrl))}" target="_blank" rel="noopener">Schedule<span class="sr-only"> for ${esc(r.name)} (opens in a new tab)</span></a></div>` : ''}
            </div>`,
        )
        .join('');
    const here = layer.items.filter((s) => nearCampus(s.lat, s.lng));
    const stops = here.map((s) => card(s, { meta: s.details })).join('') || emptyState(`No ASU shuttle stops at ${campus.label}.`);
    return (
        `<section class="section"><div class="section-header"><h2 class="section-title"><span aria-hidden="true">🚌</span> Routes</h2></div>${routes}</section>` +
        `<section class="section"><div class="section-header"><h2 class="section-title"><span aria-hidden="true">🚏</span> ${esc(campus.label)} stops: next arrivals</h2></div>${stops}</section>` +
        `<p class="source-note">Live from the <a href="${esc(safeUrl(shuttles.trackerUrl))}" target="_blank" rel="noopener">ASU shuttle tracker</a>, as of ${esc(phoenixTime(shuttles.asOf, { hour: 'numeric', minute: '2-digit', second: '2-digit' }))}. Updates every 20 seconds.</p>`
    );
}

// ========== STATS ==========
function updateStats() {
    const set = (id, value) => (document.getElementById(id).textContent = value);
    set('statBuildings', layers.building.status === 'ready' ? layers.building.items.length : '–');
    const soon = Date.now() + 7 * 86_400_000;
    set('statEvents', layers.event.status === 'ready' ? layers.event.items.filter((i) => !eventOver(i.event) && Date.parse(i.event.start) < soon).length : '–');
    set('statBuses', shuttles ? (shuttles.buses || []).length : '–');
    set('statDining', dining && !dining.error ? `${dining.halls.filter((h) => h.openNow).length}/${dining.halls.length}` : '–');
}

// ========== SEARCH ==========
// ARIA combobox: type to filter, Up/Down to move through results, Enter to open one, Escape to close.
let searchMatches = [];
let searchActive = -1;

function setSearchOpen(open) {
    document.getElementById('searchResults').classList.toggle('active', open);
    document.getElementById('searchInput').setAttribute('aria-expanded', String(open));
    if (!open) setSearchActive(-1);
}

function setSearchActive(index) {
    searchActive = index;
    const input = document.getElementById('searchInput');
    document.querySelectorAll('#searchResults [role="option"]').forEach((el, i) => el.setAttribute('aria-selected', String(i === index)));
    if (index >= 0) {
        input.setAttribute('aria-activedescendant', `search-opt-${index}`);
        document.getElementById(`search-opt-${index}`)?.scrollIntoView({ block: 'nearest' });
    } else input.removeAttribute('aria-activedescendant');
}

function chooseSearchResult(index) {
    const item = searchMatches[index];
    if (!item) return;
    closeSearch();
    if (narrowScreen.matches) {
        toggleSearchBar(false);
        // The search input is now hidden; the Search button is the popup's return-focus target.
        document.getElementById('searchToggle')?.focus();
    }
    focusItem(item.cat, item.key);
}

function initSearch() {
    const input = document.getElementById('searchInput');
    const results = document.getElementById('searchResults');
    input.addEventListener('input', () => {
        const q = input.value.trim().toLowerCase();
        if (!q) return setSearchOpen(false);
        const matches = [];
        for (const layer of Object.values(layers)) {
            for (const item of layer.items) {
                if (`${item.name} ${item.code || ''} ${item.subtitle}`.toLowerCase().includes(q)) matches.push(item);
            }
        }
        // Exact building codes first.
        matches.sort((a, b) => (b.code?.toLowerCase() === q) - (a.code?.toLowerCase() === q));
        searchMatches = matches.slice(0, 10);
        results.innerHTML = searchMatches.length
            ? searchMatches
                  .map((item, i) => {
                      const cfg = layers[item.cat].cfg;
                      return `<div class="search-result-item" role="option" id="search-opt-${i}" aria-selected="false" onclick="chooseSearchResult(${i})">
                        <div class="search-result-icon" style="background:${cfg.color}22" aria-hidden="true">${cfg.icon}</div>
                        <div class="search-result-info"><div class="search-result-name">${esc(item.name)}</div><p>${esc([item.code, cfg.label].filter(Boolean).join(' • '))}</p></div>
                    </div>`;
                  })
                  .join('')
            : '<div class="search-empty" role="option" aria-disabled="true" aria-selected="false">No results. Turn on more categories in the legend to search them.</div>';
        setSearchOpen(true);
        setSearchActive(-1);
        announce(searchMatches.length ? `${searchMatches.length} result${searchMatches.length === 1 ? '' : 's'}` : 'No results');
    });
    input.addEventListener('keydown', (e) => {
        const open = results.classList.contains('active');
        if (e.key === 'ArrowDown' && open && searchMatches.length) {
            e.preventDefault();
            setSearchActive((searchActive + 1) % searchMatches.length);
        } else if (e.key === 'ArrowUp' && open && searchMatches.length) {
            e.preventDefault();
            setSearchActive(searchActive <= 0 ? searchMatches.length - 1 : searchActive - 1);
        } else if (e.key === 'Enter' && open) {
            e.preventDefault();
            chooseSearchResult(searchActive >= 0 ? searchActive : 0);
        } else if (e.key === 'Escape' && open) {
            e.stopPropagation();
            setSearchOpen(false);
        }
    });
    document.addEventListener('click', (e) => {
        if (!e.target.closest('.search-container') && !e.target.closest('#searchToggle')) setSearchOpen(false);
    });
}

/** Phones: show or hide the search bar under the header. */
function toggleSearchBar(force) {
    const header = document.querySelector('.header');
    const open = force ?? !header.classList.contains('search-open');
    // The search bar sits under the list's stacking level, so close the phone list first.
    if (open && narrowScreen.matches && sidebarOpen()) setSidebarOpen(false, { focus: false });
    header.classList.toggle('search-open', open);
    document.getElementById('searchToggle').setAttribute('aria-expanded', String(open));
    if (open) document.getElementById('searchInput').focus();
    else setSearchOpen(false);
}

function closeSearch() {
    setSearchOpen(false);
    document.getElementById('searchInput').value = '';
}

// ========== DIRECTIONS ==========
// Walking and cycling routes from the free OSRM servers run by FOSSGIS (OpenStreetMap data).
const ROUTING = {
    walk: { url: 'https://routing.openstreetmap.de/routed-foot/route/v1/foot', label: 'Walk', verb: 'Walking', icon: '🚶', color: '#FFC627' },
    bike: { url: 'https://routing.openstreetmap.de/routed-bike/route/v1/bike', label: 'Bike', verb: 'Cycling', icon: '🚲', color: '#22c55e' },
    drive: { url: 'https://routing.openstreetmap.de/routed-car/route/v1/driving', label: 'Drive', verb: 'Driving', icon: '🚗', color: '#60a5fa' },
};
// Beyond this straight-line distance, directions start in Drive mode unless the user picked a mode.
const DRIVE_THRESHOLD_M = 3000;
let directionsModeChosen = false;

function metersBetween(a, b) {
    const rad = Math.PI / 180;
    const dLat = (b.lat - a.lat) * rad;
    const dLng = (b.lng - a.lng) * rad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
    return 12_742_000 * Math.asin(Math.sqrt(h));
}

/** Where routes start: the user's location, or the campus center if the browser didn't share one. */
function routeStart() {
    return userLocated ? userPosition : campusArea?.center || TEMPE_CENTER;
}
let directionsMode = 'walk';
let directionsTarget = null; // { cat, key } of the current destination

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

async function getDirections(cat, key) {
    const dest = findItem(cat, key);
    if (!dest || !Number.isFinite(dest.lat)) return;
    popup.remove();
    const newTarget = directionsTarget?.cat !== cat || directionsTarget?.key !== key;
    directionsTarget = { cat, key };
    const start = routeStart();
    const far = metersBetween(start, dest) > DRIVE_THRESHOLD_M;
    // A new destination far away starts in Drive mode, unless the user chose a mode.
    if (newTarget && !directionsModeChosen) directionsMode = far ? 'drive' : 'walk';
    const mode = ROUTING[directionsMode];
    const seq = ++directionsSeq;
    const url = `${mode.url}/${start.lng},${start.lat};${dest.lng},${dest.lat}?overview=full&geometries=geojson&steps=true`;
    try {
        const data = await getJson(url);
        if (seq !== directionsSeq) return; // a newer request replaced this one
        if (data.code !== 'Ok' || !data.routes?.length) throw new Error(data.message || 'No route');
        const route = data.routes[0];
        routeGeojson = { type: 'Feature', properties: {}, geometry: route.geometry };
        setSourceData('route', routeGeojson);
        if (map.getLayer('route-line')) map.setPaintProperty('route-line', 'line-color', mode.color);
        const bounds = route.geometry.coordinates.reduce((b, c) => b.extend(c), new maplibregl.LngLatBounds(route.geometry.coordinates[0], route.geometry.coordinates[0]));
        document.getElementById('dirIcon').textContent = mode.icon;
        document.getElementById('dirModeLabel').textContent = mode.label;
        const from = userLocated ? 'your location' : `the center of ${campus.label}`;
        const farNote = far && directionsMode !== 'drive' ? ' It is far, so you may want to drive.' : '';
        document.getElementById('dirTo').textContent = `From ${from} to ${dest.name}.${farNote}`;
        document.getElementById('dirDuration').textContent = formatDuration(route.duration);
        document.getElementById('dirDistance').textContent = formatDistance(route.distance);
        document.getElementById('dirSteps').innerHTML = route.legs[0].steps
            .map((s, i) => `<li class="direction-step"><div class="step-num" aria-hidden="true">${i + 1}</div><div class="step-text">${esc(describeStep(s))}</div></li>`)
            .join('');
        document.querySelectorAll('.directions-mode').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mode === directionsMode)));
        const panel = document.getElementById('directionsPanel');
        const wasOpen = panel.classList.contains('active');
        panel.classList.add('active');
        // Fit the route into the part of the map the panel, legend and stats don't cover.
        map.fitBounds(bounds, { padding: clearPadding(), maxZoom: 18, animate: !reducedMotion.matches });
        // On a narrow map the panel would cover the legend, so collapse the legend while directions are open.
        const legend = document.querySelector('.map-legend');
        if (map.getContainer().clientWidth < 640 && !legend.classList.contains('collapsed')) toggleLegend();
        // Don't pull focus out of a Details dialog that opened while the route was loading.
        const modalOpen = document.getElementById('detailModal').classList.contains('active');
        if (!wasOpen && !modalOpen) document.getElementById('directionsTitle').focus();
        lastRouteMode = directionsMode;
        routeShownFor = { cat, key };
        showToast('success', 'Route found', `${mode.verb} to ${esc(dest.name)}: ${formatDuration(route.duration)}`);
    } catch {
        if (seq !== directionsSeq) return;
        // A failed route to a new destination must not leave the old destination's route on screen.
        if (routeShownFor?.cat !== cat || routeShownFor?.key !== key) closeDirections();
        // Keep the mode buttons matching the route still on screen.
        else if (lastRouteMode && routeGeojson) directionsMode = lastRouteMode;
        document.querySelectorAll('.directions-mode').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mode === directionsMode)));
        showToast('warning', 'No route', `Could not calculate a ${mode.verb.toLowerCase()} route`);
    }
}
let lastRouteMode = null;
let routeShownFor = null; // { cat, key } of the route currently on screen, so overlapping requests can't keep another place's route

/** Map padding that keeps fitted content clear of the overlays actually on screen. */
function clearPadding() {
    const m = map.getContainer().getBoundingClientRect();
    const pad = { top: 40, bottom: 40, left: 40, right: 40 };
    // Each overlay is anchored to a known edge: stats at the top, legend at the left, and the
    // directions panel at the bottom on phones (<= 768 px viewport) or the right otherwise.
    const overlays = [
        ['#directionsPanel.active', narrowScreen.matches ? 'bottom' : 'right'],
        ['.map-legend:not(.collapsed)', 'left'],
        ['.map-stats', 'top'],
    ];
    for (const [sel, edge] of overlays) {
        const el = document.querySelector(sel);
        if (!el || !el.checkVisibility()) continue;
        const r = el.getBoundingClientRect();
        const need = { top: r.bottom - m.top, bottom: m.bottom - r.top, left: r.right - m.left, right: m.right - r.left }[edge] + 20;
        pad[edge] = Math.max(pad[edge], need);
    }
    // Leave at least a 120 px window for the route.
    const fit = (a, b, size) => {
        const over = pad[a] + pad[b] + 120 - size;
        if (over > 0) { pad[a] = Math.max(20, pad[a] - over / 2); pad[b] = Math.max(20, pad[b] - over / 2); }
    };
    fit('left', 'right', m.width);
    fit('top', 'bottom', m.height);
    return pad;
}
let directionsSeq = 0;

/** Switch between walking and cycling; re-routes to the same destination. */
function setDirectionsMode(mode) {
    if (!ROUTING[mode]) return;
    directionsMode = mode;
    directionsModeChosen = true;
    document.querySelectorAll('.directions-mode').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mode === mode)));
    if (directionsTarget) getDirections(directionsTarget.cat, directionsTarget.key);
}

function closeDirections() {
    document.getElementById('directionsPanel').classList.remove('active');
    directionsTarget = null;
    routeShownFor = null;
    directionsSeq++;
    routeGeojson = null;
    setSourceData('route', emptyFc());
}

// ========== MAP CONTROLS ==========
function setMapType(type, button) {
    mapType = type;
    applyMapType();
    document.querySelectorAll('.map-type-btn').forEach((b) => {
        b.classList.toggle('active', b === button);
        b.setAttribute('aria-pressed', String(b === button));
    });
}

function centerOnUser() {
    moveCamera({ center: [userPosition.lng, userPosition.lat], zoom: 17.5 });
}

// ========== TOAST ==========
// `title` and `message` are HTML: callers escape any remote text.
function showToast(type, title, message) {
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.innerHTML = `
        <div class="toast-icon" aria-hidden="true">${type === 'success' ? '✓' : type === 'info' ? 'ℹ' : '⚠'}</div>
        <div class="toast-content"><div class="toast-title">${title}</div><div class="toast-message">${message}</div></div>
        <button class="toast-close" onclick="this.parentElement.remove()" aria-label="Dismiss notification">✕</button>`;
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
