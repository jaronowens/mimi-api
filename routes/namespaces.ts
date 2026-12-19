import { Router } from 'express';
import { authenticate } from './middleware';
import { listNamespaces, renameNamespace } from '../service/namespaceService';

// Tag namespaces (specs/20-tag-namespaces). Their own router, not /tags/namespaces, which would shadow a tag with that
// name. Behind requireDatabase (see app.ts), like /tags, and every route authenticates, as /tags does.
//
// The namespace in the path is percent-encoded by the client (Express decodes it) and normalized by the service.
const router = Router();

/* GET every namespace in use, sorted: [{ namespace, tagCount, mediaCount }]. */
router.get('/', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    res.json(await listNamespaces(db));
});

/* Rename a namespace: { "name": "<new namespace>" }. Tags whose new name exists merge. Answers { namespace, renamed, merged }. */
router.put('/:namespace', authenticate, async (req, res) => {
    const db = await req.app.locals.db;
    res.json(await renameNamespace(db, req.params.namespace, req.body?.name));
});

export default router;
