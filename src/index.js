import protobuf from 'protobufjs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Decodes GTFS-RT feeds. Fetching them is src/live-feed.js's job.
class ZagrebGTFSClient {
    constructor() {
        this.protoRoot = null;
        this.FeedMessage = null;
    }

    async initialize() {
        try {
            // Load the GTFS real-time protocol buffer definition from local file
            const protoPath = join(__dirname, '..', 'proto', 'gtfs-realtime.proto');
            this.protoRoot = await protobuf.load(protoPath);
            this.FeedMessage = this.protoRoot.lookupType('transit_realtime.FeedMessage');
        } catch (error) {
            console.error('Failed to initialize GTFS client:', error);
            throw new Error(`GTFS initialization failed: ${error.message}`);
        }
    }

    // Raw feed bytes to the flat vehicle objects /api/vehicles serves. Call initialize() first.
    decodeVehicles(bytes) {
        const message = this.FeedMessage.decode(bytes);
        const object = this.FeedMessage.toObject(message, {
            longs: String,
            enums: String,
            bytes: String,
        });
        return this.processVehiclePositions(object);
    }

    processVehiclePositions(feed) {
        if (!feed.entity) {
            return [];
        }

        return feed.entity.map(entity => {
            const vehicle = entity.vehicle;
            if (!vehicle) return null;

            return {
                id: entity.id,
                vehicleId: vehicle.vehicle?.id,
                label: vehicle.vehicle?.label,
                licensePlate: vehicle.vehicle?.licensePlate,
                trip: {
                    tripId: vehicle.trip?.tripId,
                    routeId: vehicle.trip?.routeId,
                    scheduleRelationship: vehicle.trip?.scheduleRelationship
                },
                position: {
                    latitude: vehicle.position?.latitude,
                    longitude: vehicle.position?.longitude,
                    bearing: vehicle.position?.bearing,
                    speed: vehicle.position?.speed,
                },
                currentStatus: vehicle.currentStatus,
                timestamp: vehicle.timestamp,
                congestionLevel: vehicle.congestionLevel,
                occupancyStatus: vehicle.occupancyStatus,
            };
        }).filter(Boolean);
    }
}

export default ZagrebGTFSClient;
