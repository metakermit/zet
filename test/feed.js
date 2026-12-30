// A small synthetic GTFS-RT feed shaped like ZET's: vehicle positions mixed with trip updates.
export const TIMESTAMP = 1798628400;

export const FEED = {
    header: { gtfsRealtimeVersion: '2.0', timestamp: TIMESTAMP },
    entity: [
        {
            id: 'v1',
            vehicle: {
                trip: { tripId: '0_1_601_6_10001', routeId: '6', startDate: '20261230' },
                vehicle: { id: '2301' },
                position: { latitude: 45.8131, longitude: 15.9775 },
                timestamp: TIMESTAMP - 5,
            },
        },
        {
            id: 't1',
            tripUpdate: { trip: { tripId: '0_1_601_6_10001', routeId: '6' }, stopTimeUpdate: [] },
        },
        {
            id: 'v2',
            vehicle: {
                trip: { tripId: '0_1_26801_268_10002', routeId: '268', startDate: '20261230' },
                vehicle: { id: '541' },
                position: { latitude: 45.8009, longitude: 15.9795 },
                timestamp: TIMESTAMP - 12,
            },
        },
    ],
};

export function encodeFeed(FeedMessage, feed = FEED) {
    return Buffer.from(FeedMessage.encode(FeedMessage.fromObject(feed)).finish());
}
