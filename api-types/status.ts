/* Response types for GET /status and errors. */

/* The progress of a background job. */
export interface JobStatus {
    state: 'idle' | 'running' | 'failed';
    done: number;
    total: number;
}

/*
 * Whether Hydrus is online, as Mimi last saw it: loaned media are only listed while it is. `checkedAt` is when the
 * flag was last set (ISO 8601), null before the first check.
 */
export interface HydrusAvailabilityStatus {
    online: boolean;
    checkedAt: string | null;
}

/*
 * GET /status: whether startup sync has finished (routes behind it answer 503 until then), background job progress,
 * and whether Hydrus is online (null with no Hydrus connection, or while the database is starting).
 */
export interface ServerStatus {
    database: 'starting' | 'ready' | 'failed';
    perceptualHashing: JobStatus;
    thumbnails: JobStatus;
    hydrusSync: JobStatus;
    hydrus: HydrusAvailabilityStatus | null;
}

/* The body of every error response. stack is only sent in development. */
export interface ApiError {
    error: string;
    stack?: string;
}
