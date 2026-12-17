// ========== CONFIGURATION ==========
// Map uses Leaflet + OpenStreetMap data (no API key required)

// ========== GLOBAL VARIABLES ==========
let map, markers = {}, userMarker, userPosition = ASU_CENTER;
let routeLayer, heatmap, userCircle;
let baseLayers = {}, currentBase;
let activeFilters = new Set(['all']);
let visibleCategories = new Set(['library', 'building', 'food', 'room', 'event', 'meetup', 'restroom', 'parking', 'fitness']);

// ========== INITIALIZE MAP ==========
const toLatLng = p => [p.lat, p.lng];

function initMap() {
    map = L.map('map', { zoomControl: false }).setView(toLatLng(ASU_CENTER), 16);
    L.control.zoom({ position: 'bottomright' }).addTo(map);

    const esriAttr = 'Imagery &copy; Esri, Maxar, Earthstar Geographics';
    const esri = path => L.tileLayer(`https://server.arcgisonline.com/ArcGIS/rest/services/${path}/MapServer/tile/{z}/{y}/{x}`, { maxZoom: 19, attribution: esriAttr });
    baseLayers = {
        // Dark vector basemap from OpenFreeMap (OpenStreetMap data, no API key)
        roadmap: L.maplibreGL({
            style: 'https://tiles.openfreemap.org/styles/dark',
            attribution: '<a href="https://openfreemap.org" target="_blank">OpenFreeMap</a> &copy; <a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap</a> contributors'
        }),
        satellite: esri('World_Imagery'),
        hybrid: L.layerGroup([
            esri('World_Imagery'),
            esri('Reference/World_Transportation'),
            esri('Reference/World_Boundaries_and_Places')
        ])
    };
    currentBase = baseLayers.roadmap.addTo(map);

    // Add all markers
    Object.keys(campusLocations).forEach(id => addMarker(id, campusLocations[id]));

    // User location
    if (navigator.geolocation) {
        navigator.geolocation.getCurrentPosition(
            pos => {
                userPosition = { lat: pos.coords.latitude, lng: pos.coords.longitude };
                addUserMarker(userPosition);
            },
            () => addUserMarker(ASU_CENTER)
        );
    } else {
        addUserMarker(ASU_CENTER);
    }

    initHeatmap();
    renderSidebar();
    renderActivityFeed();
    showToast('info', 'Welcome!', 'ASU Tempe Campus map loaded');
}

function addMarker(id, loc) {
    const marker = L.marker(toLatLng(loc.position), {
        title: loc.name,
        icon: L.icon({
            iconUrl: createMarkerSVG(loc.icon, loc.color),
            iconSize: [36, 44],
            iconAnchor: [18, 44],
            popupAnchor: [0, -40]
        })
    }).addTo(map);

    marker.bindPopup(() => createInfoWindowContent(id, loc));
    markers[id] = marker;
}

function createMarkerSVG(emoji, color) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="36" height="44" viewBox="0 0 36 44">
        <path d="M18 0C8 0 0 8 0 18c0 14 18 26 18 26s18-12 18-26c0-10-8-18-18-18z" fill="${color}"/>
        <text x="18" y="22" text-anchor="middle" font-size="14">${emoji}</text>
    </svg>`;
    return 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(svg);
}

function createInfoWindowContent(id, loc) {
    let statusClass = loc.status === 'open' || loc.status === 'available' || loc.status === 'low' ? 'open' : 'closed';
    let statusText = loc.status.charAt(0).toUpperCase() + loc.status.slice(1);
    if (loc.status === 'live') statusText = '🔴 Live Now';
    if (loc.status === 'soon') statusText = '⏰ Starting Soon';

    return `<div class="info-window">
        <h3>${loc.icon} ${loc.name}</h3>
        <div class="code">${loc.code}</div>
        <span class="status ${statusClass}">${statusText}</span>
        <p>${loc.address || loc.location || loc.hours || ''}</p>
        ${loc.capacity ? `<p>Capacity: ${loc.capacity}%</p>` : ''}
        ${loc.attendees ? `<p>👥 ${loc.attendees} attending</p>` : ''}
        <button class="btn" onclick="getDirections('${id}')">Directions</button>
        <button class="btn secondary" onclick="showDetailModal('${id}')">Details</button>
    </div>`;
}

function addUserMarker(pos) {
    if (userMarker) {
        userMarker.setLatLng(toLatLng(pos));
        userCircle.setLatLng(toLatLng(pos));
        return;
    }
    userCircle = L.circle(toLatLng(pos), { radius: 40, color: '#FFC627', opacity: 0.3, weight: 1, fillColor: '#FFC627', fillOpacity: 0.15 }).addTo(map);
    userMarker = L.circleMarker(toLatLng(pos), { radius: 10, color: '#fff', weight: 3, fillColor: '#FFC627', fillOpacity: 1 })
        .bindTooltip('You').addTo(map);
}

function initHeatmap() {
    const data = [
        [33.4177, -111.9341, 0.9],
        [33.4189, -111.9343, 0.7],
        [33.4198, -111.9336, 0.6],
        [33.4231, -111.9396, 0.5],
        [33.4261, -111.9279, 0.45]
    ];
    heatmap = L.heatLayer(data, {
        radius: 50, blur: 35, minOpacity: 0.4, max: 1,
        gradient: { 0.25: 'rgba(34,197,94,0.4)', 0.5: 'rgba(245,158,11,0.6)', 0.75: 'rgba(239,68,68,0.8)', 1: 'rgba(140,29,64,1)' }
    });
}

// ========== DIRECTIONS ==========
// Walking routes from the free OSRM foot-routing server run by FOSSGIS (OpenStreetMap data)
const ROUTING_URL = 'https://routing.openstreetmap.de/routed-foot/route/v1/foot';

function formatDuration(sec) {
    const mins = Math.max(1, Math.round(sec / 60));
    return mins < 60 ? `${mins} min` : `${Math.floor(mins / 60)} hr ${mins % 60} min`;
}

function formatDistance(m) {
    const ft = m * 3.28084;
    return ft < 1000 ? `${Math.round(ft)} ft` : `${(m / 1609.344).toFixed(1)} mi`;
}

function describeStep(step) {
    const m = step.maneuver || {};
    const road = step.name ? ` onto ${step.name}` : '';
    const dist = step.distance ? ` (${formatDistance(step.distance)})` : '';
    switch (m.type) {
        case 'depart': return `Head ${m.bearing_after !== undefined ? compass(m.bearing_after) : ''}${step.name ? ' on ' + step.name : ''}${dist}`;
        case 'arrive': return 'Arrive at your destination';
        case 'turn': case 'end of road': case 'fork':
            return `Turn ${m.modifier || ''}${road}${dist}`;
        case 'continue': case 'new name':
            return `Continue ${m.modifier && m.modifier !== 'straight' ? m.modifier : 'straight'}${road}${dist}`;
        case 'roundabout': case 'rotary': return `Take the roundabout${road}${dist}`;
        default: return `${m.modifier ? 'Go ' + m.modifier : 'Continue'}${road}${dist}`;
    }
}

function compass(b) {
    return ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'][Math.round(b / 45) % 8];
}

async function getDirections(id) {
    const dest = campusLocations[id];
    if (!dest) return;
    map.closePopup();

    const url = `${ROUTING_URL}/${userPosition.lng},${userPosition.lat};${dest.position.lng},${dest.position.lat}?overview=full&geometries=geojson&steps=true`;
    try {
        const res = await fetch(url);
        const data = await res.json();
        if (!res.ok || data.code !== 'Ok' || !data.routes?.length) throw new Error(data.message || 'No route');

        const route = data.routes[0];
        if (routeLayer) map.removeLayer(routeLayer);
        routeLayer = L.geoJSON(route.geometry, { style: { color: '#FFC627', weight: 5, opacity: 0.8 } }).addTo(map);
        map.fitBounds(routeLayer.getBounds(), { padding: [60, 60] });

        const steps = route.legs[0].steps;
        document.getElementById('dirDuration').textContent = formatDuration(route.duration);
        document.getElementById('dirDistance').textContent = formatDistance(route.distance);
        document.getElementById('dirSteps').innerHTML = steps.map((s, i) => `
            <div class="direction-step"><div class="step-num">${i + 1}</div><div class="step-text">${describeStep(s)}</div></div>
        `).join('');
        document.getElementById('directionsPanel').classList.add('active');
        showToast('success', 'Route Found', `Walking to ${dest.name}: ${formatDuration(route.duration)}`);
    } catch (err) {
        console.error('Routing failed:', err);
        showToast('warning', 'Error', 'Could not calculate route');
    }
}

function closeDirections() {
    document.getElementById('directionsPanel').classList.remove('active');
    if (routeLayer) { map.removeLayer(routeLayer); routeLayer = null; }
}

// ========== MAP CONTROLS ==========
function setMapType(type) {
    if (!baseLayers[type]) return;
    map.removeLayer(currentBase);
    currentBase = baseLayers[type].addTo(map);
    document.querySelectorAll('.map-type-btn').forEach(b => b.classList.remove('active'));
    event.target.classList.add('active');
}

function centerOnUser() { map.setView(toLatLng(userPosition), 17); }

let heatmapOn = false;
function toggleHeatmap() {
    heatmapOn = !heatmapOn;
    if (heatmapOn) heatmap.addTo(map); else map.removeLayer(heatmap);
    showToast('info', 'Crowd Heatmap', heatmapOn ? 'Showing busy areas' : 'Hidden');
}

function toggleCategory(cat) {
    const item = event.target.closest('.legend-item');
    item.classList.toggle('disabled');
    const disabled = item.classList.contains('disabled');
    Object.keys(campusLocations).forEach(id => {
        if (campusLocations[id].type === cat && markers[id]) {
            if (disabled) map.removeLayer(markers[id]); else markers[id].addTo(map);
        }
    });
    if (disabled) visibleCategories.delete(cat); else visibleCategories.add(cat);
    renderSidebar();
}

// ========== SIDEBAR ==========
function renderSidebar() {
    const container = document.getElementById('sidebarContent');
    const activeFilter = document.querySelector('.filter-chip.active')?.dataset.filter || 'all';

    const filtered = Object.entries(campusLocations).filter(([id, loc]) => {
        if (activeFilter !== 'all' && loc.type !== activeFilter) return false;
        return visibleCategories.has(loc.type);
    });

    const grouped = {};
    filtered.forEach(([id, loc]) => {
        if (!grouped[loc.type]) grouped[loc.type] = [];
        grouped[loc.type].push([id, loc]);
    });

    const typeLabels = {
        library: '📚 Libraries', building: '🏛️ Buildings', food: '🍕 Food & Dining',
        room: '🚪 Study Rooms', event: '🎉 Events', meetup: '👥 Meetups',
        restroom: '🚻 Restrooms', parking: '🅿️ Parking', fitness: '🏋️ Recreation'
    };

    let html = '';
    Object.entries(grouped).forEach(([type, items]) => {
        html += `<div class="section">
            <div class="section-header">
                <div class="section-title">${typeLabels[type] || type}</div>
                <div class="section-link">See all ${items.length}</div>
            </div>`;
        items.slice(0, 5).forEach(([id, loc]) => {
            html += renderLocationCard(id, loc);
        });
        html += '</div>';
    });

    container.innerHTML = html || '<p style="text-align:center;color:var(--text-muted);padding:40px;">No locations match your filters</p>';
}

function renderLocationCard(id, loc) {
    const statusClass = loc.status === 'open' || loc.status === 'available' || loc.status === 'low' ? 'open' : loc.status === 'live' ? 'live' : loc.status === 'soon' ? 'soon' : 'busy';
    const statusText = loc.status.charAt(0).toUpperCase() + loc.status.slice(1);

    let meta = '';
    if (loc.hours) meta += `<div class="card-meta-item">🕐 ${loc.hours}</div>`;
    if (loc.capacity !== undefined) meta += `<div class="card-meta-item">👥 ${loc.capacity}% full</div>`;
    if (loc.waitTime !== undefined) meta += `<div class="card-meta-item">⏱️ ~${loc.waitTime} min</div>`;
    if (loc.attendees) meta += `<div class="card-meta-item">👥 ${loc.attendees} attending</div>`;
    if (loc.time) meta += `<div class="card-meta-item">🕐 ${loc.time}</div>`;

    let occupancy = '';
    if (loc.capacity !== undefined && loc.type !== 'room') {
        const level = loc.capacity < 40 ? 'low' : loc.capacity < 70 ? 'medium' : 'high';
        occupancy = `<div class="occupancy-bar"><div class="occupancy-fill ${level}" style="width:${loc.capacity}%"></div></div>`;
    }

    let tags = '';
    if (loc.topics) {
        tags = `<div class="tags">${loc.topics.map(t => `<span class="tag">${t}</span>`).join('')}</div>`;
    }

    let attendees = '';
    if (loc.attendees && loc.type === 'meetup') {
        attendees = `<div class="attendees">
            <div class="attendee-stack">
                <div class="attendee-avatar" style="background:#4ADE80;">JD</div>
                <div class="attendee-avatar" style="background:#3b82f6;">MK</div>
                <div class="attendee-avatar more">+${loc.attendees - 2}</div>
            </div>
            <span class="attendee-count">${loc.attendees} going</span>
        </div>`;
    }

    return `<div class="location-card" onclick="focusLocation('${id}')">
        <div class="card-top">
            <div class="card-info">
                <div class="card-icon ${loc.type}">${loc.icon}</div>
                <div>
                    <div class="card-title">${loc.name}</div>
                    <div class="card-subtitle">${loc.address || loc.location || ''}</div>
                    <div class="card-code">${loc.code}</div>
                </div>
            </div>
            <span class="status-badge ${statusClass}">${statusText}</span>
        </div>
        ${occupancy}
        <div class="card-meta">${meta}</div>
        ${tags}
        ${attendees}
        <div class="card-actions">
            <button class="card-btn primary" onclick="event.stopPropagation();getDirections('${id}')">Navigate</button>
            <button class="card-btn secondary" onclick="event.stopPropagation();showDetailModal('${id}')">Details</button>
        </div>
    </div>`;
}

function focusLocation(id) {
    const loc = campusLocations[id];
    if (!loc) return;
    map.setView(toLatLng(loc.position), 18);
    if (markers[id] && map.hasLayer(markers[id])) markers[id].openPopup();
}

// ========== FILTERS ==========
document.addEventListener('DOMContentLoaded', () => {
    document.querySelectorAll('.filter-chip').forEach(chip => {
        chip.addEventListener('click', () => {
            document.querySelectorAll('.filter-chip').forEach(c => c.classList.remove('active'));
            chip.classList.add('active');
            renderSidebar();
        });
    });
});

// ========== ACTIVITY FEED ==========
const activities = [
    { name: 'Jessica M.', action: 'booked Study Room 204', avatar: '#22c55e', time: 'Just now', actionBtn: 'Join' },
    { name: 'Alex K.', action: 'joined AI & ML Workshop', avatar: '#3b82f6', time: '2 min ago' },
    { name: 'Sarah P.', action: 'created Coffee & Code meetup', avatar: '#a855f7', time: '5 min ago', actionBtn: 'RSVP' },
    { name: 'Mike T.', action: 'checked into Hayden Library', avatar: '#FFC627', time: '8 min ago' },
    { name: 'Lisa R.', action: 'started Physics Study Group', avatar: '#ec4899', time: '12 min ago', actionBtn: 'Join' }
];

function renderActivityFeed() {
    const list = document.getElementById('activityList');
    list.innerHTML = activities.map(a => `
        <div class="activity-item">
            <div class="activity-avatar" style="background:${a.avatar};${a.avatar === '#FFC627' ? 'color:#000;' : ''}">${a.name.split(' ').map(n => n[0]).join('')}</div>
            <div class="activity-content">
                <div class="activity-text"><strong>${a.name}</strong> ${a.action}</div>
                <div class="activity-time">${a.time}</div>
            </div>
            ${a.actionBtn ? `<button class="activity-action">${a.actionBtn}</button>` : ''}
        </div>
    `).join('');
}

// ========== MODALS ==========
function showDetailModal(id) {
    const loc = campusLocations[id];
    if (!loc) return;
    map.closePopup();

    const statusClass = loc.status === 'open' || loc.status === 'available' ? 'open' : loc.status === 'live' ? 'live' : 'busy';
    document.getElementById('detailModalContent').innerHTML = `
        <div class="modal-header">
            <button class="modal-close" onclick="closeDetailModal()">✕</button>
            <div class="modal-type">${loc.type}</div>
            <div class="modal-title">${loc.icon} ${loc.name}</div>
            <div class="modal-subtitle">📍 ${loc.address || loc.location || 'ASU Tempe Campus'}</div>
        </div>
        <div class="modal-body">
            <div class="modal-section">
                <div class="modal-section-title">Details</div>
                <div class="modal-grid">
                    <div class="modal-grid-item">
                        <div class="modal-grid-label">Status</div>
                        <div class="modal-grid-value" style="color:var(--${statusClass === 'open' ? 'success' : statusClass === 'live' ? 'asu-gold' : 'warning'})">
                            ${loc.status.charAt(0).toUpperCase() + loc.status.slice(1)}
                        </div>
                    </div>
                    <div class="modal-grid-item">
                        <div class="modal-grid-label">Building Code</div>
                        <div class="modal-grid-value">${loc.code}</div>
                    </div>
                    ${loc.hours ? `<div class="modal-grid-item"><div class="modal-grid-label">Hours</div><div class="modal-grid-value">${loc.hours}</div></div>` : ''}
                    ${loc.capacity !== undefined ? `<div class="modal-grid-item"><div class="modal-grid-label">Capacity</div><div class="modal-grid-value">${loc.capacity}%</div></div>` : ''}
                    ${loc.attendees ? `<div class="modal-grid-item"><div class="modal-grid-label">Attendees</div><div class="modal-grid-value">${loc.attendees}</div></div>` : ''}
                    ${loc.time ? `<div class="modal-grid-item"><div class="modal-grid-label">Time</div><div class="modal-grid-value">${loc.time}</div></div>` : ''}
                </div>
            </div>
            ${loc.amenities ? `<div class="modal-section"><div class="modal-section-title">Amenities</div><div class="modal-amenities">${loc.amenities.map(a => `<span class="modal-amenity">${a}</span>`).join('')}</div></div>` : ''}
            <div class="modal-actions">
                <button class="modal-btn primary" onclick="getDirections('${id}');closeDetailModal()">Navigate</button>
                <button class="modal-btn secondary" onclick="closeDetailModal()">Close</button>
            </div>
        </div>
    `;
    document.getElementById('detailModal').classList.add('active');
}

function closeDetailModal() { document.getElementById('detailModal').classList.remove('active'); }
function openCreateMeetup() { document.getElementById('createMeetupModal').classList.add('active'); }
function closeCreateMeetup() { document.getElementById('createMeetupModal').classList.remove('active'); }
function submitMeetup(e) { e.preventDefault(); closeCreateMeetup(); showToast('success', 'Meetup Created!', 'Students can now RSVP'); }

function openStudyBuddy() {
    document.getElementById('studyBuddyList').innerHTML = [
        { name: 'Kevin Lee', major: 'Computer Science • Junior', courses: ['CSE 310', 'MAT 343'], location: 'Hayden Library', color: '#22c55e' },
        { name: 'Amanda R.', major: 'Software Engineering • Senior', courses: ['CSE 310', 'CSE 360'], location: 'Noble Library', color: '#3b82f6' },
        { name: 'James T.', major: 'Data Science • Sophomore', courses: ['MAT 343', 'STP 420'], location: 'Coor Hall', color: '#a855f7' }
    ].map(b => `
        <div style="background:var(--dark-hover);border-radius:10px;padding:14px;margin-bottom:10px;display:flex;gap:14px;align-items:center;">
            <div style="width:44px;height:44px;border-radius:50%;background:${b.color};display:flex;align-items:center;justify-content:center;font-weight:600;font-size:16px;">${b.name.split(' ').map(n => n[0]).join('')}</div>
            <div style="flex:1;">
                <div style="font-weight:600;margin-bottom:2px;">${b.name}</div>
                <div style="font-size:12px;color:var(--text-secondary);margin-bottom:6px;">${b.major} • at ${b.location}</div>
                <div class="tags">${b.courses.map(c => `<span class="tag">${c}</span>`).join('')}</div>
            </div>
            <button class="card-btn primary" style="flex:none;width:auto;">Connect</button>
        </div>
    `).join('');
    document.getElementById('studyBuddyModal').classList.add('active');
}
function closeStudyBuddy() { document.getElementById('studyBuddyModal').classList.remove('active'); }

// Close modals on overlay click
document.addEventListener('DOMContentLoaded', () => {
    ['detailModal', 'createMeetupModal', 'studyBuddyModal'].forEach(id => {
        const modal = document.getElementById(id);
        if (modal) {
            modal.addEventListener('click', e => {
                if (e.target.id === id) document.getElementById(id).classList.remove('active');
            });
        }
    });
});

// ========== SEARCH ==========
document.addEventListener('DOMContentLoaded', () => {
    const searchInput = document.getElementById('searchInput');
    if (searchInput) {
        searchInput.addEventListener('input', e => {
            const q = e.target.value.toLowerCase();
            const results = document.getElementById('searchResults');
            if (!q) { results.classList.remove('active'); return; }

            const matches = Object.entries(campusLocations).filter(([id, loc]) =>
                loc.name.toLowerCase().includes(q) || loc.code.toLowerCase().includes(q)
            ).slice(0, 8);

            if (matches.length) {
                results.innerHTML = matches.map(([id, loc]) => `
                    <div class="search-result-item" onclick="focusLocation('${id}');document.getElementById('searchResults').classList.remove('active');document.getElementById('searchInput').value='';">
                        <div class="search-result-icon" style="background:${loc.color}20;">${loc.icon}</div>
                        <div class="search-result-info">
                            <h4>${loc.name}</h4>
                            <p>${loc.code} • ${loc.type}</p>
                        </div>
                    </div>
                `).join('');
                results.classList.add('active');
            } else {
                results.innerHTML = '<div style="padding:16px;text-align:center;color:var(--text-muted);">No results found</div>';
                results.classList.add('active');
            }
        });
    }

    document.addEventListener('click', e => {
        if (!e.target.closest('.search-container')) {
            const results = document.getElementById('searchResults');
            if (results) results.classList.remove('active');
        }
    });
});

// ========== TOAST ==========
function showToast(type, title, message) {
    const container = document.getElementById('toastContainer');
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.innerHTML = `
        <div class="toast-icon">${type === 'success' ? '✓' : type === 'info' ? 'ℹ' : '⚠'}</div>
        <div class="toast-content"><div class="toast-title">${title}</div><div class="toast-message">${message}</div></div>
        <button class="toast-close" onclick="this.parentElement.remove()">✕</button>
    `;
    container.appendChild(toast);
    setTimeout(() => { toast.style.opacity = '0'; setTimeout(() => toast.remove(), 300); }, 4000);
}

// ========== LOAD MAP ==========
window.addEventListener('load', () => {
    if (typeof L === 'undefined') {
        document.getElementById('map').innerHTML = '<div class="api-notice"><h2>🗺️ Map failed to load</h2><p>Check your internet connection and reload the page.</p></div>';
        renderSidebar();
        renderActivityFeed();
        return;
    }
    initMap();
});
