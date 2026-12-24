import { Router } from 'express';
import { authenticate, parseId } from './middleware';
import {
    listCollections,
    reorderCollections,
    getCollection,
    createCollection,
    updateCollection,
    deleteCollection,
    addMediaToCollection,
    removeMediaFromCollection,
    moveMediaInCollection,
} from '../service/collectionService';
import { API_PREFIX } from '../util/requestURL';

// Behind requireDatabase (see app.ts). Authentication is per-route (not router.use), so a route can't become
// protected or open by accident because of where it sits.
//
// Open routes: none.
// Protected routes (authenticate): all of them. Collections belong to the current user.
// - GET /: list the user's collections.
// - PUT /order: reorder the collections. Registered before /:id so "order" is not read as an id.
// - GET /:id, PUT /:id, DELETE /:id: act on one collection.
// - POST /:id/media, DELETE /:id/media, PUT /:id/media/:mediaID: add, remove and move media in one collection.
// - POST /: create a collection.
const router = Router();

/* GET a list of the current user's collections. */
router.get('/', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    res.json(await listCollections(db, res.locals.user, req.query));
});

/* Reorder the current user's collections. Before /:id on purpose. */
router.put('/order', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    await reorderCollections(db, res.locals.user, req.body);
    res.sendStatus(204);
});

/* GET a specific collection by its ID. */
router.get('/:id', authenticate, async (req, res) => {
    const id = parseId(req.params.id as string);
    const db = await req.app.locals.db;
    res.json(await getCollection(db, res.locals.user, id, req.query));
});

/* Create a new collection with the incoming data: 201 with a Location header. */
router.post('/', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    // req.body is undefined without a JSON body; the service rejects it with a 400
    const result = await createCollection(db, res.locals.user, req.body, req.query);
    res.location(`${API_PREFIX}/collection/${result.id}`).status(201).json(result);
});

/* Update a collection with the incoming data. */
router.put('/:id', authenticate, async (req, res) => {
    const id = parseId(req.params.id as string);
    const db = await req.app.locals.db;
    res.json(await updateCollection(db, res.locals.user, id, req.body, req.query));
});

/* Add media to the end of a collection: { media: [ids] }, or { query } for everything a search matches. */
router.post('/:id/media', authenticate, async (req, res) => {
    const id = parseId(req.params.id as string);
    const db = await req.app.locals.db;
    res.json(await addMediaToCollection(db, res.locals.user, id, req.body));
});

/* Remove media from a collection: { media: [ids] }. */
router.delete('/:id/media', authenticate, async (req, res) => {
    const id = parseId(req.params.id as string);
    const db = await req.app.locals.db;
    res.json(await removeMediaFromCollection(db, res.locals.user, id, req.body));
});

/* Move one item within a collection: { before: <mediaID> }, or { before: null } for the end. */
router.put('/:id/media/:mediaID', authenticate, async (req, res) => {
    const id = parseId(req.params.id as string);
    const mediaID = parseId(req.params.mediaID as string);
    const db = await req.app.locals.db;
    await moveMediaInCollection(db, res.locals.user, id, mediaID, req.body);
    res.sendStatus(204);
});

/* Delete a collection. */
router.delete('/:id', authenticate, async (req, res) => {
    const id = parseId(req.params.id as string);
    const db = await req.app.locals.db;
    await deleteCollection(db, res.locals.user, id);
    res.sendStatus(204);
});

export default router;
