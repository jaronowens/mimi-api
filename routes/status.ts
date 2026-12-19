import { Router } from 'express';
import { IDLE_STATUS } from '../service/jobStatus';
import { hasHydrusConnection } from '../service/fileSource';
import type { HydrusAvailabilityStatus, ServerStatus } from '../api-types/status';

const router = Router();

/*
 * Whether Hydrus is online (specs/22-hydrus-availability): null with no connection. Read from the in-memory flag, so
 * it never waits on Hydrus. Outside requireDatabase, so it answers null rather than waiting while the database starts,
 * and null if the connection can't be read: GET /status itself should never fail.
 */
const hydrusStatus = async (req): Promise<HydrusAvailabilityStatus | null> => {
    if (req.app.locals.dbStatus !== 'ready') {
        return null;
    }
    try {
        if (!(await hasHydrusConnection(await req.app.locals.db))) {
            return null;
        }
    } catch {
        return null;
    }
    const availability = req.app.locals.hydrusAvailability;
    return { online: availability.isOnline(), checkedAt: availability.checkedAt()?.toISOString() ?? null };
}

/*
 * GET the server's readiness, so the front end can wait for startup sync to finish, the progress of the background
 * perceptual hashing, thumbnail and Hydrus sync jobs, and whether Hydrus is online.
 */
router.get('/', async (req, res) => {
    res.json({
        database: req.app.locals.dbStatus,
        perceptualHashing: req.app.locals.perceptualHashing?.status() ?? IDLE_STATUS,
        thumbnails: req.app.locals.thumbnailJob?.status() ?? IDLE_STATUS,
        hydrusSync: req.app.locals.hydrusSync?.status() ?? IDLE_STATUS,
        hydrus: await hydrusStatus(req),
    } satisfies ServerStatus);
});

export default router;
