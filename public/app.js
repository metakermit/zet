// Initialize the map centered on Zagreb
const map = L.map('map').setView([45.8150, 15.9819], 13);

// Add OpenStreetMap tiles
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '© OpenStreetMap contributors'
}).addTo(map);

// Create custom location control
L.Control.Locate = L.Control.extend({
    options: {
        position: 'topleft'
    },

    onAdd: function(map) {
        const container = L.DomUtil.create('div', 'leaflet-bar leaflet-control');
        const button = L.DomUtil.create('a', 'leaflet-control-locate', container);
        button.innerHTML = '📍';
        button.href = '#';
        button.title = 'Show my location';

        L.DomEvent.on(button, 'click', function(e) {
            L.DomEvent.preventDefault(e);
            this._toggleLocation(button);
        }, this);

        this._button = button;
        return container;
    },

    _toggleLocation: function(button) {
        if (!navigator.geolocation) {
            alert('Geolocation is not supported by your browser');
            return;
        }

        if (this._isWatchingLocation) {
            // Stop watching location
            navigator.geolocation.clearWatch(this._locationWatchId);
            if (this._locationMarker) {
                this._locationMarker.remove();
                this._locationMarker = null;
            }
            if (this._locationCircle) {
                this._locationCircle.remove();
                this._locationCircle = null;
            }
            this._isWatchingLocation = false;
            L.DomUtil.removeClass(button, 'active');
        } else {
            // Start watching location
            this._locationWatchId = navigator.geolocation.watchPosition(
                (position) => {
                    const { latitude, longitude, accuracy } = position.coords;
                    const latlng = [latitude, longitude];

                    // Create or update the marker
                    if (!this._locationMarker) {
                        this._locationMarker = L.marker(latlng).addTo(map);
                        this._locationCircle = L.circle(latlng, { radius: accuracy }).addTo(map);
                        map.setView(latlng, 16); // Zoom to location
                    } else {
                        this._locationMarker.setLatLng(latlng);
                        this._locationCircle.setLatLng(latlng);
                        this._locationCircle.setRadius(accuracy);
                    }
                },
                (error) => {
                    alert(`Error getting location: ${error.message}`);
                    this._isWatchingLocation = false;
                    L.DomUtil.removeClass(button, 'active');
                },
                {
                    enableHighAccuracy: true,
                    timeout: 5000,
                    maximumAge: 0
                }
            );
            this._isWatchingLocation = true;
            L.DomUtil.addClass(button, 'active');
        }
    }
});

// Add the location control to the map
new L.Control.Locate().addTo(map);

// Store vehicle markers
const vehicleMarkers = new Map();

// Custom vehicle icons
const vehicleIcons = {
    tram: (routeId) => L.divIcon({
        className: 'vehicle-icon',
        html: `<div style="display: flex; align-items: center; gap: 4px;">
            <span style="font-size: 24px;">🚃</span>
            <span style="background: white; padding: 2px 4px; border-radius: 4px; font-weight: bold;">${routeId}</span>
        </div>`,
        iconSize: [72, 72],
        iconAnchor: [36, 36]
    }),
    bus: (routeId) => L.divIcon({
        className: 'vehicle-icon',
        html: `<div style="display: flex; align-items: center; gap: 4px;">
            <span style="font-size: 24px;">🚌</span>
            <span style="background: white; padding: 2px 4px; border-radius: 4px; font-weight: bold;">${routeId}</span>
        </div>`,
        iconSize: [72, 72],
        iconAnchor: [36, 36]
    })
};

// Function to create popup content
function createPopupContent(vehicle) {
    const lineNumber = vehicle.trip?.routeId || vehicle.label || vehicle.vehicleId;
    
    // Format speed in km/h if available
    const speed = vehicle.position?.speed ? 
        Math.round(vehicle.position.speed * 3.6) + ' km/h' : 
        null;
    
    // Format bearing (direction) if available
    const bearing = vehicle.position?.bearing ? 
        Math.round(vehicle.position.bearing) + '°' : 
        null;
    
    // Format congestion level if available
    const congestionLevel = vehicle.congestionLevel ? 
        vehicle.congestionLevel.replace(/_/g, ' ').toLowerCase() : 
        null;
    
    // Format occupancy status if available
    const occupancyStatus = vehicle.occupancyStatus ? 
        vehicle.occupancyStatus.replace(/_/g, ' ').toLowerCase() : 
        null;

    // Build the popup content with only available fields
    const fields = [
        `<h3>${vehicle.type === 'tram' ? 'Tram' : 'Bus'} Line ${lineNumber}</h3>`,
        vehicle.vehicleId && `<p>Vehicle ID: ${vehicle.vehicleId}</p>`,
        vehicle.trip?.routeId && `<p>Route ID: ${vehicle.trip.routeId}</p>`,
        vehicle.trip?.tripId && `<p>Trip ID: ${vehicle.trip.tripId}</p>`,
        vehicle.licensePlate && `<p>License Plate: ${vehicle.licensePlate}</p>`,
        vehicle.currentStatus && `<p>Status: ${vehicle.currentStatus}</p>`,
        speed && `<p>Speed: ${speed}</p>`,
        bearing && `<p>Direction: ${bearing}</p>`,
        congestionLevel && `<p>Congestion: ${congestionLevel}</p>`,
        occupancyStatus && `<p>Occupancy: ${occupancyStatus}</p>`,
        vehicle.timestamp && `<p>Last Update: ${new Date(vehicle.timestamp * 1000).toLocaleTimeString()}</p>`
    ].filter(Boolean).join('');

    return `<div class="vehicle-popup">${fields}</div>`;
}

// Function to update vehicle positions
async function updateVehiclePositions() {
    try {
        const response = await fetch('/api/vehicles');
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const vehicles = await response.json();

        // Remove vehicles that are no longer in the feed
        const ids = new Set(vehicles.map(v => v.id));
        for (const [id, marker] of vehicleMarkers) {
            if (!ids.has(id)) {
                marker.remove();
                vehicleMarkers.delete(id);
            }
        }

        // Update or add vehicle markers
        vehicles.forEach(vehicle => {
            if (!vehicle.position?.latitude || !vehicle.position?.longitude) return;

            const position = [vehicle.position.latitude, vehicle.position.longitude];
            const popupContent = createPopupContent(vehicle);
            const label = vehicle.trip?.routeId || vehicle.label || vehicle.vehicleId;
            const iconKey = `${vehicle.type} ${label}`;

            let marker = vehicleMarkers.get(vehicle.id);
            if (marker) {
                marker.setLatLng(position);
                marker.getPopup().setContent(popupContent);
            } else {
                marker = L.marker(position, { icon: vehicleIcons[vehicle.type](label) })
                    .bindPopup(popupContent)
                    .addTo(map);
                marker.iconKey = iconKey;
                vehicleMarkers.set(vehicle.id, marker);
            }
            // Rebuilding an icon replaces its DOM element, so only do it when it looks different.
            if (marker.iconKey !== iconKey) {
                marker.setIcon(vehicleIcons[vehicle.type](label));
                marker.iconKey = iconKey;
            }
        });
    } catch (error) {
        console.error('Error updating vehicle positions:', error);
    }
}

// Poll every 5 seconds. The server re-reads the collector's newest snapshot at most that often;
// the collector asks ZET every 15 seconds or so.
updateVehiclePositions();
setInterval(updateVehiclePositions, 5000);
