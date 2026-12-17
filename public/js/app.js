// ASU Tempe campus map: live data from ASU's campus map layers, ASU Events,
// Sun Devil Dining and the ASU shuttle tracker. Category config lives in layers.js.

// ========== STATE ==========
let map, baseLayers = {}, currentBase, userMarker, userCircle, routeLayer;
let userPosition = ASU_CENTER;
const layers = {}; // category id -> { cfg, group, status: 'idle'|'loading'|'ready'|'error', items, error }
let dining = null; // /api/dining response
let shuttles = null; // /api/shuttles response
let shuttleTimer = null;
const SHUTTLE_REFRESH_MS = 20_000;

// ========== HELPERS ==========
const esc = (v) =>
    String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const plain = (v) => String(v ?? '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
const safeUrl = (u) => (/^https:\/\//i.test(String(u || '')) ? String(u) : '');
const toLatLng = (p) => [p.lat, p.lng];
const words = (s) => new Set((String(s || '').toLowerCase().match(/[a-z0-9]+/g) || []));
const phoenixTime = (iso, opts) =>
    new Date(iso).toLocaleString('en-US', { timeZone: 'America/Phoenix', ...opts });

async function getJson(url) {
    const res = await fetch(url, { signal: AbortSignal.timeout(25_000) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.error) throw new Error(body.error?.message || body.error || `HTTP ${res.status}`);
    return body;
}

function arcgisUrl(source) {
    const params = new URLSearchParams({
        where: source.where || '1=1',
        outFields: source.outFields || '*',
        outSR: '4326',
        f: 'geojson',
        resultRecordCount: '2000',
    });
    if (source.shape !== 'polygon') {
        params.set('geometry', TEMPE_BBOX);
        params.set('geometryType', 'esriGeometryEnvelope');
        params.set('inSR', '4326');
        params.set('spatialRel', 'esriSpatialRelIntersects');
    }
    return `${source.url}/query?${params}`;
}

// ========== MAP SETUP ==========
function initMap() {
    map = L.map('map', { zoomControl: false, preferCanvas: true }).setView(toLatLng(ASU_CENTER), 16);
    L.control.zoom({ position: 'bottomright' }).addTo(map);

    const esriAttr = 'Imagery &copy; Esri, Maxar, Earthstar Geographics';
    const esri = (path) =>
        L.tileLayer(`https://server.arcgisonline.com/ArcGIS/rest/services/${path}/MapServer/tile/{z}/{y}/{x}`, {
            maxZoom: 19,
            attribution: esriAttr,
        });
    baseLayers = {
        roadmap: L.maplibreGL({
            style: 'https://tiles.openfreemap.org/styles/dark',
            attribution:
                '<a href="https://openfreemap.org" target="_blank">OpenFreeMap</a> &copy; <a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap</a> contributors',
        }),
        satellite: esri('World_Imagery'),
        hybrid: L.layerGroup([esri('World_Imagery'), esri('Reference/World_Transportation'), esri('Reference/World_Boundaries_and_Places')]),
    };
    currentBase = baseLayers.roadmap.addTo(map);
    map.attributionControl.addAttribution(`Campus data &copy; <a href="${OFFICIAL_MAP_URL}" target="_blank">Arizona State University</a>`);

    // Buildings sit under the point layers.
    map.createPane('buildings').style.zIndex = 350;

    for (const cfg of CATEGORIES) {
        layers[cfg.id] = { cfg, group: L.layerGroup(), status: 'idle', items: [], visible: !!cfg.defaultOn };
    }

    if (navigator.geolocation) {
        navigator.geolocation.getCurrentPosition(
            (pos) => {
                userPosition = { lat: pos.coords.latitude, lng: pos.coords.longitude };
                addUserMarker(userPosition);
            },
            () => addUserMarker(ASU_CENTER),
        );
    } else {
        addUserMarker(ASU_CENTER);
    }

    renderLegend();
    for (const id of Object.keys(layers)) if (layers[id].visible) showCategory(id);
    // Dining hours feed the dining popups and the Dining tab.
    loadDining();
    initTabs();
    initSearch();
    renderSidebar();
}

function addUserMarker(pos) {
    if (userMarker) {
        userMarker.setLatLng(toLatLng(pos));
        userCircle.setLatLng(toLatLng(pos));
        return;
    }
    userCircle = L.circle(toLatLng(pos), { radius: 40, color: '#FFC627', opacity: 0.3, weight: 1, fillColor: '#FFC627', fillOpacity: 0.15 }).addTo(map);
    userMarker = L.circleMarker(toLatLng(pos), { radius: 9, color: '#fff', weight: 3, fillColor: '#FFC627', fillOpacity: 1 })
        .bindTooltip('You are here')
        .addTo(map);
}

function pinIcon(icon, color, size = 30) {
    return L.divIcon({
        className: 'asu-pin',
        html: `<div class="asu-pin-bubble" style="background:${color};width:${size}px;height:${size}px;font-size:${Math.round(size / 2)}px">${icon}</div>`,
        iconSize: [size, size],
        iconAnchor: [size / 2, size / 2],
        popupAnchor: [0, -size / 2],
    });
}

// ========== CATEGORY LOADING ==========
async function loadCategory(id) {
    const layer = layers[id];
    if (layer.status === 'loading' || layer.status === 'ready') return;
    layer.status = 'loading';
    renderLegend();
    try {
        const { source } = layer.cfg;
        if (source.type === 'arcgis') {
            const geojson = await getJson(arcgisUrl(source));
            buildArcgisItems(layer, geojson.features || []);
        } else if (id === 'event') {
            buildEventItems(layer, await getJson(source.url));
        } else if (id === 'shuttle') {
            shuttles = await getJson(source.url);
            buildShuttleItems(layer);
        }
        layer.status = 'ready';
    } catch (error) {
        layer.status = 'error';
        layer.error = error.message;
        showToast('warning', `${layer.cfg.label} unavailable`, esc(error.message));
    }
    renderLegend();
    renderSidebar();
    updateStats();
}

function buildArcgisItems(layer, features) {
    const { cfg } = layer;
    const toItem = cfg.toItem || defaultItem;
    const seen = new Set();
    layer.group.clearLayers();
    layer.items = [];
    for (const f of features) {
        const p = f.properties || {};
        if (String(p.Private) === '1' || String(p.Visible) === '0') continue;
        if (!f.geometry) continue;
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
        if (cfg.source.shape === 'polygon') {
            const shape = L.geoJSON(f, {
                pane: 'buildings',
                style: { color: cfg.color, weight: 1.5, fillColor: cfg.color, fillOpacity: 0.25 },
            });
            const center = shape.getBounds().getCenter();
            Object.assign(item, { lat: center.lat, lng: center.lng, marker: shape });
        } else {
            const [lng, lat] = f.geometry.coordinates || [];
            if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
            const dedupe = `${item.name.toLowerCase()}|${lat.toFixed(5)}|${lng.toFixed(5)}`;
            if (seen.has(dedupe)) continue;
            seen.add(dedupe);
            Object.assign(item, { lat, lng });
            item.marker = cfg.dense
                ? L.circleMarker([lat, lng], { radius: 6, color: '#fff', weight: 1.5, fillColor: cfg.color, fillOpacity: 0.95 })
                : L.marker([lat, lng], { icon: pinIcon(cfg.icon, cfg.color), title: item.name });
        }
        item.marker.bindPopup(() => popupHtml(item), { maxWidth: 300 });
        item.marker.addTo(layer.group);
        layer.items.push(item);
    }
    layer.items.sort((a, b) => a.name.localeCompare(b.name));
}

function buildEventItems(layer, data) {
    const { cfg } = layer;
    layer.group.clearLayers();
    layer.items = (data.events || []).map((e, i) => {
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
            item.marker = L.marker([e.lat, e.lng], { icon: pinIcon(cfg.icon, cfg.color, 32), title: item.name, zIndexOffset: 500 });
            item.marker.bindPopup(() => popupHtml(item), { maxWidth: 300 });
            item.marker.addTo(layer.group);
        }
        return item;
    });
}

function eventWhen(e) {
    const start = new Date(e.start);
    if (start < new Date() && e.end) return `Until ${phoenixTime(e.end, { month: 'short', day: 'numeric' })}`;
    return phoenixTime(e.start, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function buildShuttleItems(layer) {
    const { cfg } = layer;
    layer.group.clearLayers();
    const routes = new Map((shuttles.routes || []).map((r) => [r.id, r]));
    layer.items = [];
    for (const s of shuttles.stops || []) {
        const served = s.routes.map((id) => routes.get(id)).filter(Boolean);
        const item = {
            key: `stop-${s.id}`,
            cat: 'shuttle',
            name: s.name,
            subtitle: served.map((r) => r.name).join(', '),
            details: s.closed ? ['Stop closed'] : arrivalLines(s, routes),
            lat: s.lat,
            lng: s.lng,
        };
        item.marker = L.marker([s.lat, s.lng], { icon: pinIcon('🚏', cfg.color, 26), title: s.name });
        item.marker.bindPopup(() => popupHtml(item), { maxWidth: 300 });
        item.marker.addTo(layer.group);
        layer.items.push(item);
    }
    for (const b of shuttles.buses || []) {
        const route = routes.get(b.route);
        const color = route?.color || cfg.color;
        const marker = L.marker([b.lat, b.lng], { icon: pinIcon('🚌', color, 28), zIndexOffset: 800, title: route?.name });
        const lines = [
            b.nextStop && `Next stop: ${b.nextStop}`,
            b.minutesLate && `${b.minutesLate} min ${b.minutesLate > 0 ? 'late' : 'early'}`,
            Number.isFinite(b.percentFull) && `${b.percentFull}% full`,
            b.updated && `Position as of ${phoenixTime(b.updated, { hour: 'numeric', minute: '2-digit' })}`,
        ].filter(Boolean);
        marker.bindPopup(
            `<div class="info-window"><h3>🚌 ${esc(route?.name || 'ASU shuttle')}</h3><div class="code">Bus ${esc(b.name)}</div>${lines.map((l) => `<p>${esc(l)}</p>`).join('')}<a class="btn secondary" href="${esc(shuttles.trackerUrl)}" target="_blank" rel="noopener">Live tracker</a></div>`,
        );
        marker.addTo(layer.group);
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
    if (!layer.visible || layer.status !== 'ready') return;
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
    try {
        dining = await getJson('/api/dining');
    } catch (error) {
        dining = { error: error.message, halls: [] };
    }
    updateStats();
    if (activeTab() === 'dining') renderSidebar();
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

// ========== VISIBILITY ==========
function showCategory(id) {
    const layer = layers[id];
    layer.visible = true;
    layer.group.addTo(map);
    loadCategory(id);
    if (id === 'shuttle' && !shuttleTimer) shuttleTimer = setInterval(refreshShuttles, SHUTTLE_REFRESH_MS);
}

function hideCategory(id) {
    const layer = layers[id];
    layer.visible = false;
    map.removeLayer(layer.group);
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

// ========== POPUPS & DETAILS ==========
function popupHtml(item) {
    const cfg = layers[item.cat].cfg;
    const hall = hallFor(item);
    const lines = [...item.details];
    if (hall) {
        lines.unshift(hall.meals.length ? hall.meals.map((m) => `${m.meal} ${m.hours}`).join(' · ') : 'Closed today');
    }
    const status = hall ? `<span class="status ${hall.openNow ? 'open' : 'closed'}">${hall.openNow ? 'Open now' : 'Closed now'}</span>` : '';
    const links = [
        item.url && `<a class="btn secondary" href="${esc(item.url)}" target="_blank" rel="noopener">Event page</a>`,
        item.registerUrl && `<a class="btn secondary" href="${esc(item.registerUrl)}" target="_blank" rel="noopener">Register</a>`,
        hall && `<a class="btn secondary" href="${esc(hall.url)}" target="_blank" rel="noopener">Menu</a>`,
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

function findItem(cat, key) {
    return layers[cat]?.items.find((i) => i.key === key);
}

function showDetailModal(cat, key) {
    const item = findItem(cat, key);
    if (!item) return;
    map.closePopup();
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
    map.setView([item.lat, item.lng], 18);
    item.marker?.openPopup?.([item.lat, item.lng]);
}

// ========== LEGEND (layer toggles) ==========
function renderLegend() {
    const container = document.getElementById('legendItems');
    const groups = {};
    for (const { cfg } of Object.values(layers)) (groups[cfg.group] ||= []).push(cfg);
    container.innerHTML = Object.entries(groups)
        .map(
            ([group, cfgs]) => `<div class="legend-group">${esc(group)}</div>` +
                cfgs
                    .map((cfg) => {
                        const layer = layers[cfg.id];
                        const state = layer.status === 'loading' ? '…' : layer.status === 'error' ? '⚠' : layer.status === 'ready' ? layer.items.length : '';
                        return `<div class="legend-item ${layer.visible ? '' : 'disabled'}" onclick="toggleCategory('${cfg.id}')" title="${esc(layer.error || '')}">
                            <div class="legend-dot" style="background:${cfg.color}"></div>
                            <span>${esc(cfg.label)}</span><span class="legend-count">${state}</span>
                        </div>`;
                    })
                    .join(''),
        )
        .join('');
}

// ========== SIDEBAR ==========
function activeTab() {
    return document.querySelector('.sidebar-tab.active')?.dataset.tab || 'explore';
}

function initTabs() {
    document.querySelectorAll('.sidebar-tab').forEach((tab) =>
        tab.addEventListener('click', () => {
            document.querySelectorAll('.sidebar-tab').forEach((t) => t.classList.remove('active'));
            tab.classList.add('active');
            if (tab.dataset.tab === 'events' && !layers.event.visible) toggleCategory('event');
            if (tab.dataset.tab === 'shuttles' && !layers.shuttle.visible) toggleCategory('shuttle');
            if (tab.dataset.tab === 'dining' && !layers.dining.visible) toggleCategory('dining');
            renderSidebar();
        }),
    );
}

const expanded = new Set();
function toggleExpanded(cat) {
    expanded.has(cat) ? expanded.delete(cat) : expanded.add(cat);
    renderSidebar();
}

function renderSidebar() {
    const container = document.getElementById('sidebarContent');
    const tab = activeTab();
    container.innerHTML =
        tab === 'events' ? eventsTab() : tab === 'dining' ? diningTab() : tab === 'shuttles' ? shuttlesTab() : exploreTab();
}

function card(item, { badge = '', meta = [] } = {}) {
    const cfg = layers[item.cat].cfg;
    return `<div class="location-card" onclick="focusItem('${item.cat}','${esc(item.key)}')">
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

function emptyState(text) {
    return `<p class="empty-state">${esc(text)}</p>`;
}

function exploreTab() {
    const visible = Object.values(layers).filter((l) => l.visible);
    if (!visible.length) return emptyState('Turn on a category in the map legend to list its places.');
    return visible
        .filter((l) => l.cfg.id !== 'event' && l.cfg.id !== 'shuttle')
        .map((layer) => {
            const { cfg } = layer;
            let body;
            if (layer.status === 'loading' || layer.status === 'idle') body = emptyState('Loading live data…');
            else if (layer.status === 'error') body = emptyState(`Couldn't load: ${layer.error}`);
            else if (!layer.items.length) body = emptyState('Nothing listed on the Tempe campus.');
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
        .join('') + sourcesNote();
}

function eventsTab() {
    const layer = layers.event;
    if (layer.status !== 'ready') return emptyState(layer.status === 'error' ? `Couldn't load events: ${layer.error}` : 'Loading ASU events…');
    if (!layer.items.length) return emptyState('No Tempe campus events in the next 30 days.');
    const byDay = new Map();
    for (const item of layer.items) {
        const e = item.event;
        const day = new Date(e.start) < new Date() ? 'Happening now' : phoenixTime(e.start, { weekday: 'long', month: 'long', day: 'numeric' });
        if (!byDay.has(day)) byDay.set(day, []);
        byDay.get(day).push(item);
    }
    return (
        [...byDay.entries()]
            .map(([day, items]) => {
                const cards = items
                    .map((item) => {
                        const e = item.event;
                        const time = new Date(e.start) < new Date() ? eventWhen(e) : phoenixTime(e.start, { hour: 'numeric', minute: '2-digit' });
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
            const onclick = point ? `focusItem('dining','${esc(point.key)}')` : `window.open('${esc(h.url)}','_blank','noopener')`;
            return `<div class="location-card" onclick="${onclick}">
                <div class="card-top"><div class="card-info"><div class="card-icon" style="background:#06b6d422">🍽️</div>
                <div><div class="card-title">${esc(h.name)}</div>${h.schedule && h.schedule !== 'Standard' ? `<div class="card-subtitle">${esc(h.schedule)} hours</div>` : ''}</div></div>${badge}</div>
                <div class="card-meta">${meta.map((m) => `<div class="card-meta-item">🕐 ${esc(m)}</div>`).join('')}</div>
                <div class="card-actions"><a class="card-btn secondary" href="${esc(h.url)}" target="_blank" rel="noopener" onclick="event.stopPropagation()">Today's menu</a></div>
            </div>`;
        })
        .join('');
    const others = layers.dining.status === 'ready' ? layers.dining.items.filter((p) => !hallFor(p)) : [];
    return (
        `<div class="section"><div class="section-header"><div class="section-title">🍽️ Dining halls today</div></div>${halls}</div>` +
        (others.length
            ? `<div class="section"><div class="section-header"><div class="section-title">☕ Other places to eat</div></div>${others.map((p) => card(p)).join('')}</div>`
            : '') +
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
    const tempe = layer.items.filter((s) => Math.abs(s.lat - ASU_CENTER.lat) < 0.03 && Math.abs(s.lng - ASU_CENTER.lng) < 0.03);
    const stops = tempe.map((s) => card(s, { meta: s.details })).join('') || emptyState('No shuttle stops on the Tempe campus.');
    return (
        `<div class="section"><div class="section-header"><div class="section-title">🚌 Routes</div></div>${routes}</div>` +
        `<div class="section"><div class="section-header"><div class="section-title">🚏 Tempe stops: next arrivals</div></div>${stops}</div>` +
        `<p class="source-note">Live from the <a href="${esc(shuttles.trackerUrl)}" target="_blank" rel="noopener">ASU shuttle tracker</a>, as of ${esc(phoenixTime(shuttles.asOf, { hour: 'numeric', minute: '2-digit', second: '2-digit' }))}. Updates every 20 seconds.</p>`
    );
}

function sourcesNote() {
    return `<p class="source-note">Places from the official <a href="${OFFICIAL_MAP_URL}" target="_blank" rel="noopener">ASU campus map</a>, loaded live.</p>`;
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
                const hay = `${item.name} ${item.code || ''} ${item.subtitle}`.toLowerCase();
                if (hay.includes(q)) matches.push(item);
            }
        }
        matches.sort((a, b) => (a.code?.toLowerCase() === q ? -1 : 0) - (b.code?.toLowerCase() === q ? -1 : 0));
        results.innerHTML = matches.length
            ? matches
                  .slice(0, 10)
                  .map((item) => {
                      const cfg = layers[item.cat].cfg;
                      return `<div class="search-result-item" onclick="focusItem('${item.cat}','${esc(item.key)}');closeSearch()">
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

function compass(b) {
    return ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'][Math.round(b / 45) % 8];
}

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
    map.closePopup();
    const url = `${ROUTING_URL}/${userPosition.lng},${userPosition.lat};${dest.lng},${dest.lat}?overview=full&geometries=geojson&steps=true`;
    try {
        const data = await getJson(url);
        if (data.code !== 'Ok' || !data.routes?.length) throw new Error(data.message || 'No route');
        const route = data.routes[0];
        if (routeLayer) map.removeLayer(routeLayer);
        routeLayer = L.geoJSON(route.geometry, { style: { color: '#FFC627', weight: 5, opacity: 0.85 } }).addTo(map);
        map.fitBounds(routeLayer.getBounds(), { padding: [60, 60] });
        document.getElementById('dirDuration').textContent = formatDuration(route.duration);
        document.getElementById('dirDistance').textContent = formatDistance(route.distance);
        document.getElementById('dirSteps').innerHTML = route.legs[0].steps
            .map((s, i) => `<div class="direction-step"><div class="step-num">${i + 1}</div><div class="step-text">${esc(describeStep(s))}</div></div>`)
            .join('');
        document.getElementById('directionsPanel').classList.add('active');
        showToast('success', 'Route found', `Walking to ${esc(dest.name)}: ${formatDuration(route.duration)}`);
    } catch (err) {
        showToast('warning', 'No route', 'Could not calculate a walking route');
    }
}

function closeDirections() {
    document.getElementById('directionsPanel').classList.remove('active');
    if (routeLayer) {
        map.removeLayer(routeLayer);
        routeLayer = null;
    }
}

// ========== MAP CONTROLS ==========
function setMapType(type, button) {
    if (!baseLayers[type]) return;
    map.removeLayer(currentBase);
    currentBase = baseLayers[type].addTo(map);
    document.querySelectorAll('.map-type-btn').forEach((b) => b.classList.remove('active'));
    button.classList.add('active');
}

function centerOnUser() {
    map.setView(toLatLng(userPosition), 17);
}

// ========== TOAST ==========
// `title` and `message` are HTML: callers escape any remote text.
function showToast(type, title, message) {
    const container = document.getElementById('toastContainer');
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.innerHTML = `
        <div class="toast-icon">${type === 'success' ? '✓' : type === 'info' ? 'ℹ' : '⚠'}</div>
        <div class="toast-content"><div class="toast-title">${title}</div><div class="toast-message">${message}</div></div>
        <button class="toast-close" onclick="this.parentElement.remove()">✕</button>`;
    container.appendChild(toast);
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
    if (typeof L === 'undefined' || typeof L.maplibreGL !== 'function') {
        document.getElementById('map').innerHTML =
            '<div class="api-notice"><h2>🗺️ Map failed to load</h2><p>Check your internet connection and reload the page.</p></div>';
        return;
    }
    initMap();
});
