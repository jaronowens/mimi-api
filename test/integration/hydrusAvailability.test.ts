import * as assert from 'node:assert/strict';
import request from 'supertest';
import { createTestApp, insertLoanedTestMedia, insertTagLink } from '../helpers';
import { FakeHydrus } from '../helpers/fakeHydrus';
import { createThumbnailJob } from '../../service/thumbnailJob';

const KEY = 'ab'.repeat(32);

/* Loaned media while Hydrus is offline (specs/22-hydrus-availability). */
describe('loaned media while Hydrus is offline', () => {
    let app, db, fake: FakeHydrus;
    let localIDs: number[];

    beforeEach(async () => {
        fake = new FakeHydrus();
        ({ app, db } = await createTestApp({ hydrus: fake }));
        localIDs = (await db.all('SELECT id FROM Media WHERE isMounted = 1 ORDER BY id')).map(row => row.id);
        // PUT /hydrus verifies the key, which marks Hydrus online
        await request(app).put('/api/hydrus').send({ accessKey: KEY }).expect(201);
    });
    afterEach(async () => {
        await app.locals.hydrusSync.whenIdle();
        await db.close();
    });

    const availability = () => app.locals.hydrusAvailability;
    const goOffline = () => availability().markOffline('test');
    const page = async (qs = '') => (await request(app).get(`/api/media${qs ? `?${qs}` : ''}`).expect(200)).body;
    const tagsParam = (tags: string[]) => encodeURIComponent(JSON.stringify(tags));

    it('leaves loaned items out of GET /media and its total, and brings them back', async () => {
        const loaned = await insertLoanedTestMedia(db, 2);
        assert.equal(availability().isOnline(), true);
        let body = await page();
        assert.equal(body.total, localIDs.length + 2);

        goOffline();
        body = await page();
        assert.equal(body.total, localIDs.length);
        assert.deepEqual(body.items.map(node => node.id), localIDs);
        assert.deepEqual((await page('fileSource=hydrus')).items, []);
        await request(app).get(`/api/media?hash=${loaned[0].hash}`).expect(404);

        availability().markOnline();
        body = await page('fileSource=hydrus');
        assert.deepEqual(body.items.map(node => node.id), loaned.map(row => row.id));
    });

    it('keeps tag suggestion counts equal to GET /media totals both ways', async () => {
        const loaned = await insertLoanedTestMedia(db, 3);
        const [local] = localIDs;
        for (const { id } of loaned) {
            await insertTagLink(db, id, 'offline check');
        }
        await insertTagLink(db, local, 'offline check');
        for (const online of [true, false]) {
            if (!online) {
                goOffline();
            }
            const [suggestion] = (await request(app).get('/api/tags?search=offline%20check').expect(200)).body;
            const { total } = await page(`tags=${tagsParam(['offline check'])}`);
            assert.equal(suggestion.count, online ? 4 : 1);
            assert.equal(suggestion.count, total);
        }
    });

    it('still answers GET /media/:id for a loaned item, with null file fields, tags and user data', async () => {
        const [loaned] = await insertLoanedTestMedia(db, 1);
        await insertTagLink(db, loaned.id, 'kept');
        await request(app).patch('/api/user/media').send([{ mediaID: loaned.id, rating: 4 }]).expect(200);
        goOffline();
        const res = await request(app).get(`/api/media/${loaned.id}?include=user`).expect(200);
        assert.equal(res.body.fileSource, null);
        assert.equal(res.body.imageURL, null);
        assert.equal(res.body.previewURL, null);
        assert.equal(res.body.isMounted, false);
        assert.deepEqual(res.body.tags, ['kept']);
        assert.equal(res.body.user.rating, 4);
    });

    it('keeps file fields for loaned items in collections', async () => {
        const [loaned] = await insertLoanedTestMedia(db, 1);
        const created = (await request(app).post('/api/collection')
            .send({ name: 'mixed', media: [loaned.id, localIDs[0]], coverMediaID: loaned.id }).expect(201)).body;
        const online = (await request(app).get(`/api/collection/${created.id}`).expect(200)).body;
        goOffline();
        const offline = (await request(app).get(`/api/collection/${created.id}`).expect(200)).body;
        assert.deepEqual(offline, online);
        assert.equal(offline.media[0].fileSource, 'hydrus');
        assert.ok(offline.coverURL ?? offline.media[0].previewURL);
        const list = (await request(app).get('/api/collection').expect(200)).body;
        assert.ok(list.some(summary => summary.id === created.id && summary.coverURL !== null));
    });

    it('leaves loaned items out of the rank pool without changing affinities', async () => {
        const loaned = await insertLoanedTestMedia(db, 2);
        const tagSets = [['avail a', 'avail b', 'avail c', 'avail d'], ['avail a', 'avail e', 'avail f', 'avail g']];
        for (const [i, { id }] of loaned.entries()) {
            for (const tag of tagSets[i]) {
                await insertTagLink(db, id, tag);
            }
        }
        const tags = tagsParam(['avail a']);
        const matchup = (await request(app).get(`/api/rank/matchup?tags=${tags}`).expect(200)).body;
        await request(app).post('/api/rank/comparisons').send({ left: matchup.left.id, right: matchup.right.id, result: 'left' }).expect(201);
        const before = (await request(app).get('/api/rank/tags').expect(200)).body;

        goOffline();
        await request(app).get(`/api/rank/matchup?tags=${tags}`).expect(409);
        assert.deepEqual((await request(app).get('/api/rank/tags').expect(200)).body, before);
        // a rebuild replays the comparisons whatever the pool holds
        await request(app).put('/api/rank/exclusions').send({ patterns: [] }).expect(204);
        assert.deepEqual((await request(app).get('/api/rank/tags').expect(200)).body, before);
    });

    it('reports the flag on GET /status, and null with no connection', async () => {
        let status = (await request(app).get('/api/status').expect(200)).body;
        assert.equal(status.hydrus.online, true);
        assert.ok(!Number.isNaN(Date.parse(status.hydrus.checkedAt)));
        goOffline();
        status = (await request(app).get('/api/status').expect(200)).body;
        assert.equal(status.hydrus.online, false);

        availability().markOnline();
        await request(app).delete('/api/hydrus').expect(204);
        assert.equal(availability().isOnline(), false, 'DELETE /hydrus marks it offline');
        status = (await request(app).get('/api/status').expect(200)).body;
        assert.equal(status.hydrus, null);
    });

    it('follows real traffic: a file fetch that can\'t reach Hydrus marks it offline, one that works marks it online', async () => {
        const [loaned] = await insertLoanedTestMedia(db, 1);
        fake.addFile(loaned.hash);
        fake.unreachable = true;
        await request(app).get(`/api/hydrus/files/${loaned.hash}`).expect(502);
        assert.equal(availability().isOnline(), false);
        assert.equal((await page()).total, localIDs.length);

        fake.unreachable = false;
        await request(app).get(`/api/hydrus/files/${loaned.hash}`).expect(200);
        assert.equal(availability().isOnline(), true);
        assert.equal((await page()).total, localIDs.length + 1);
    });

    it('a file Hydrus answers 404 for leaves the flag online', async () => {
        const [loaned] = await insertLoanedTestMedia(db, 1);
        await request(app).get(`/api/hydrus/files/${loaned.hash}`).expect(502);
        assert.equal(availability().isOnline(), true);
    });
});

describe('the thumbnail job while Hydrus is offline', () => {
    let app, db, fake: FakeHydrus, thumbnailJob;

    beforeEach(async () => {
        fake = new FakeHydrus();
        ({ app, db, thumbnailJob } = await createTestApp({
            hydrus: fake,
            thumbnailJob: (db, thumbnails) => createThumbnailJob(db, thumbnails, { hydrusClientFactory: () => fake.client() }),
        }));
        await request(app).put('/api/hydrus').send({ accessKey: KEY }).expect(201);
    });
    afterEach(async () => {
        await thumbnailJob.whenIdle();
        await app.locals.hydrusSync.whenIdle();
        await db.close();
    });

    it('skips loaned images while offline and makes them once Hydrus is back', async () => {
        const [loaned] = await insertLoanedTestMedia(db, 1);
        fake.addFile(loaned.hash);
        app.locals.hydrusAvailability.markOffline('test');
        thumbnailJob.trigger();
        await thumbnailJob.whenIdle();
        assert.equal(fake.callsTo('getFile').length, 0);

        app.locals.hydrusAvailability.markOnline();
        thumbnailJob.trigger();
        await thumbnailJob.whenIdle();
        assert.equal(fake.callsTo('getFile').length, 1);
    });
});
