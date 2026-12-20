import * as assert from 'node:assert/strict';
import request from 'supertest';
import { createTestApp, FIXTURES_PATH, TEST_BASE } from '../helpers';

/* Everything the API serves is under /api, and media directories under /api/files (specs/23-api-route-prefix). */
describe('the /api prefix', () => {
    it('gives a local item URLs under /api, and serves both', async () => {
        const { app, db } = await createTestApp();
        try {
            const items = (await request(app).get('/api/media').expect(200)).body.items;
            const checker = items.find(item => item.name === 'checker-b.jpg');
            assert.equal(checker.imageURL, `${TEST_BASE}/files/fixtures/checker-b.jpg`);
            assert.ok(checker.previewURL.startsWith(`${TEST_BASE}/thumbnails/`), checker.previewURL);
            await request(app).get(new URL(checker.imageURL).pathname).expect(200).expect('Content-Type', 'image/jpeg');
            await request(app).get(new URL(checker.previewURL).pathname).expect(200).expect('Content-Type', 'image/webp');
        } finally {
            await db.close();
        }
    });

    // The live directories.json once had a directory named hydrus, mounted at /hydrus ahead of the /hydrus router
    it('serves a directory named after a route without shadowing the route', async () => {
        const { app, db } = await createTestApp({ directories: [{ name: 'hydrus', path: FIXTURES_PATH }] });
        try {
            await request(app).get('/api/files/hydrus/checker-b.jpg').expect(200).expect('Content-Type', 'image/jpeg');
            // the router answers /api/hydrus (JSON, whatever its status), and the directory's files aren't there
            await request(app).get('/api/hydrus').expect('Content-Type', /json/);
            await request(app).get('/api/hydrus/checker-b.jpg').expect(404).expect('Content-Type', /json/);
        } finally {
            await db.close();
        }
    });

    it('serves a directory named thumbnails without shadowing the thumbnail cache', async () => {
        const { app, db } = await createTestApp({ directories: [{ name: 'thumbnails', path: FIXTURES_PATH }] });
        try {
            const items = (await request(app).get('/api/media').expect(200)).body.items;
            const checker = items.find(item => item.name === 'checker-b.jpg');
            assert.equal(checker.imageURL, `${TEST_BASE}/files/thumbnails/checker-b.jpg`);
            await request(app).get('/api/files/thumbnails/checker-b.jpg').expect(200).expect('Content-Type', 'image/jpeg');
            await request(app).get(new URL(checker.previewURL).pathname).expect(200).expect('Content-Type', 'image/webp');
        } finally {
            await db.close();
        }
    });
});
