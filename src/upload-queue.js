// In-memory queue between polling and the archive. Uploads run one at a time in
// the background, oldest first, and are retried with backoff until they succeed,
// so a slow or failing archive never holds up whoever calls push().
export class UploadQueue {
    constructor({
        put,
        maxPending,
        minRetryMs = 1000,
        maxRetryMs = 30000,
        onArchived = () => {},
        onError = () => {},
        onDropped = () => {},
    }) {
        Object.assign(this, { put, maxPending, minRetryMs, maxRetryMs, onArchived, onError, onDropped });
        this.items = [];
        this.running = null;
        this.stopped = false;
        this.wake = null;
    }

    // Snapshots not yet confirmed by the archive, including the one being uploaded.
    get size() {
        return this.items.length;
    }

    push(item) {
        this.items.push(item);
        if (this.items.length > this.maxPending) {
            this.items.shift();
            this.onDropped();
        }
        this.start();
    }

    // Keeps uploading until the queue is empty or timeoutMs has passed, then stops.
    async drain(timeoutMs) {
        // The archive may be back already: don't sit out a long backoff.
        this.maxRetryMs = Math.min(this.maxRetryMs, 2000);
        this.wake?.();
        this.start();
        let timer;
        const timeout = new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); });
        await Promise.race([this.running, timeout]);
        clearTimeout(timer);
        this.stopped = true;
        this.wake?.();
    }

    start() {
        if (this.running || this.stopped) return;
        this.running = this.run();
    }

    async run() {
        let retryMs = this.minRetryMs;
        while (this.items.length && !this.stopped) {
            const item = this.items[0];
            try {
                await this.put(item.key, item.body);
            } catch (error) {
                this.onError(error);
                if (this.stopped) break;
                await this.sleep(Math.min(retryMs, this.maxRetryMs));
                retryMs = Math.min(retryMs * 2, this.maxRetryMs);
                continue;
            }
            retryMs = this.minRetryMs;
            // push() may have dropped this item while it was uploading.
            if (this.items[0] === item) this.items.shift();
            this.onArchived();
        }
        // Cleared in the same step as the last check, so push() can't miss a restart.
        this.running = null;
    }

    sleep(ms) {
        return new Promise((resolve) => {
            const timer = setTimeout(resolve, ms);
            this.wake = () => {
                clearTimeout(timer);
                resolve();
            };
        }).finally(() => { this.wake = null; });
    }
}
