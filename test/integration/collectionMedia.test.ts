import * as assert from 'node:assert/strict';
import request from 'supertest';
import {
    createTestApp, createTestDb, createFixtureUsers, insertLoanedTestMedia, insertTagLink, insertTestUser, loginAs, bearer, tagFixtures,
} from '../helpers';
import { FakeHydrus } from '../helpers/fakeHydrus';
import { FIXTURE_USERS } from '../fixtures/users';
import { markStale } from '../../repository/rank';
import { addMediaToCollection, createCollection } from '../../service/collectionService';

const KEY = 'ab'.repeat(32);
const tagsParam = (tags: unknown[]) => encodeURIComponent(JSON.stringify(tags));

/* Adding, removing and moving a collection's media, and reading it with GET /media (specs/27-collection-membership). */
describe('/collection/:id/media', () => {
    let app, db, ids: number[], id: number;

    beforeEach(async () => {
        ({ app, db } = await createTestApp({ hydrus: new FakeHydrus() }));
        ids = (await db.all('SELECT id FROM Media WHERE isMounted = 1 ORDER BY id')).map(row => row.id);
        id = await create(ids.slice(0, 3), { coverMediaID: ids[1] });
    });
    afterEach(async () => {
        await app.locals.hydrusSync.whenIdle();
        await db.close();
    });

    const create = async (media: number[], fields = {}): Promise<number> =>
        (await request(app).post('/api/collection').send({ media, ...fields }).expect(201)).body.id;
    const add = (body: object, to = id) => request(app).post(`/api/collection/${to}/media`).send(body);
    const remove = (body: object) => request(app).delete(`/api/collection/${id}/media`).send(body);
    const move = (mediaID: number, body: object) => request(app).put(`/api/collection/${id}/media/${mediaID}`).send(body);
    const summary = async (of = id) => (await request(app).get(`/api/collection/${of}?media=ids`).expect(200)).body;
    const order = async (of = id): Promise<number[]> => (await summary(of)).mediaIDs;
    const page = async (qs: string) => (await request(app).get(`/api/media?${qs}`).expect(200)).body;
    const pageIDs = async (qs: string): Promise<number[]> => (await page(qs)).items.map(node => node.id);

    it('runs the worked example', async () => {
        const [m3, m7, m8, m9, m12, m20, m21] = ids;
        id = await create([m3, m8, m9], { name: 'Elves', coverMediaID: m8 });
        await add({ media: [m12] }).expect(200);
        await add({ media: [m7] }).expect(200);
        assert.deepEqual(await order(), [m3, m8, m9, m12, m7]);

        for (const mediaID of [m9, m20, m21]) {
            await insertTagLink(db, mediaID, 'worked example');
        }
        const { body } = await add({ query: { tags: ['worked example'] } }).expect(200);
        assert.deepEqual({ added: body.added, skipped: body.skipped, mediaCount: body.mediaCount }, { added: [m20, m21], skipped: 1, mediaCount: 7 });
        assert.deepEqual(await order(), [m3, m8, m9, m12, m7, m20, m21]);

        await remove({ media: body.added }).expect(200);
        await move(m7, { before: m3 }).expect(204);
        assert.deepEqual(await order(), [m7, m3, m8, m9, m12]);

        const result = await page(`collection=${id}&sort=collection&count=2&offset=2`);
        assert.equal(result.total, 5);
        assert.deepEqual(result.items.map(node => node.id), [m8, m9]);
        assert.equal((await remove({ media: [m8] }).expect(200)).body.coverMediaID, null);
    });

    describe('adding', () => {
        it('keeps every one of ten adds sent at once', async () => {
            const more = ids.slice(3, 13);
            await Promise.all(more.map(mediaID => add({ media: [mediaID] }).expect(200)));
            const after = await order();
            assert.deepEqual(after.slice(0, 3), ids.slice(0, 3));
            assert.deepEqual([...after].sort((a, b) => a - b), ids.slice(0, 13));
        });

        it('adds at the end in the order given, and leaves items already there in place', async () => {
            const { body } = await add({ media: [ids[5], ids[0], ids[4]] }).expect(200);
            assert.deepEqual(body.added, [ids[5], ids[4]]);
            assert.equal(body.skipped, 1);
            assert.equal(body.mediaCount, 5);
            assert.deepEqual(await order(), [ids[0], ids[1], ids[2], ids[5], ids[4]]);
            assert.equal((await summary()).updatedAt, body.updatedAt);
        });

        it('adds every match of a query, past the 500 a page holds, in the order of its sort', async () => {
            await request(app).put('/api/hydrus').send({ accessKey: KEY }).expect(201);
            const loaned = (await insertLoanedTestMedia(db, 620)).map(row => row.id);
            const { body } = await add({ query: { fileSource: 'hydrus', sort: 'newest' } }).expect(200);
            assert.deepEqual(body.added, [...loaned].reverse());
            assert.equal((await order()).length, 623);
        });

        it('adds in rating and rank order, rebuilding stale affinities first', async () => {
            await tagFixtures(app);
            await request(app).patch('/api/user/media').send([{ mediaID: ids[6], rating: 2 }, { mediaID: ids[4], rating: 5 }, { mediaID: ids[8], rating: 3 }]).expect(200);
            const rated = await create([]);
            assert.deepEqual((await add({ query: { rating: '1-', sort: 'rating' } }, rated).expect(200)).body.added, [ids[4], ids[8], ids[6]]);

            const [left, right] = await pageIDs(`tags=${tagsParam([['roxanne', 'mina (deadlock)']])}`);
            await request(app).post('/api/rank/comparisons').send({ left, right, result: 'right' }).expect(201);
            const { userID } = await db.get('SELECT userID FROM Collections WHERE id = ?', [id]);
            await markStale(db, [userID], 1);
            const ranked = await create([]);
            const { body } = await add({ query: { sort: 'rank' } }, ranked).expect(200);
            assert.deepEqual(body.added, await pageIDs('sort=rank&count=500'));
            assert.equal((await db.get('SELECT stale FROM RankState WHERE userID = ?', [userID])).stale, 0);
            assert.notDeepEqual(body.added, ids);
        });

        it('copies another collection, in its order', async () => {
            await move(ids[2], { before: ids[0] }).expect(204);
            const copy = await create([]);
            await add({ query: { collection: String(id), sort: 'collection' } }, copy).expect(200);
            assert.deepEqual(await order(copy), [ids[2], ids[0], ids[1]]);
        });

        it('accepts an empty query, and answers added: [] when nothing matches', async () => {
            const { body } = await add({ query: { tags: ['no such tag'] } }).expect(200);
            assert.deepEqual(body.added, []);
            assert.equal((await add({ query: {} }).expect(200)).body.mediaCount, ids.length);
        });

        it('answers 400 for a bad body, and adds nothing', async () => {
            const bad: object[] = [
                {}, { media: [ids[4]], query: {} }, { media: [] }, { media: [ids[4], ids[4]] }, { media: ['1'] }, { media: [ids[4], 999999] },
                { query: [] }, { query: { tags: 'elf' } }, { query: { count: '5' } }, { query: { offset: '1' } }, { query: { include: 'user' } },
                { query: { sort: 'collection' } }, { query: { bogus: '1' } }, { other: 1 },
            ];
            for (const body of bad) {
                await add(body).expect(400);
            }
            await add({ query: { collection: '999' } }).expect(404);
            assert.deepEqual(await order(), ids.slice(0, 3));
        });

        it('answers 409 past 10,000 items, says how many fit, and adds nothing', async () => {
            // rows with no file fill the collection to 9,999: only the number of links matters here
            await db.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 9996)
                INSERT INTO Media (id, type, isMounted, imageHash) SELECT 100000 + i, 'Hydrus', 0, 'filler ' || i FROM n`);
            await db.run('INSERT INTO Collections_Media (collectionID, mediaID, position) SELECT ?, id, id FROM Media WHERE id > 100000', [id]);
            const { body } = await add({ media: [ids[3], ids[4]] }).expect(409);
            assert.match(body.error, /room for 1 more/);
            assert.equal((await add({ media: [ids[3]] }).expect(200)).body.mediaCount, 10000);
        });
    });

    describe('removing', () => {
        it('is harmless to repeat, and keeps the order and the cover', async () => {
            const { body } = await remove({ media: [ids[0], 999999, ids[0]] }).expect(200);
            assert.deepEqual(body.removed, [ids[0]]);
            assert.equal(body.mediaCount, 2);
            assert.equal(body.coverMediaID, ids[1]);
            const again = (await remove({ media: [ids[0]] }).expect(200)).body;
            assert.deepEqual(again, { ...body, removed: [] });
            assert.deepEqual(await order(), [ids[1], ids[2]]);
        });

        it('clears a removed cover', async () => {
            assert.equal((await remove({ media: [ids[1]] }).expect(200)).body.coverMediaID, null);
            assert.equal((await summary()).coverMediaID, null);
        });

        it('answers 400 for a bad body', async () => {
            for (const body of [{}, { media: [] }, { media: ['1'] }, { media: 1 }, { other: [1] }]) {
                await remove(body).expect(400);
            }
        });
    });

    describe('moving', () => {
        it('moves to the start, the middle and the end, with gaps in the positions', async () => {
            const [a, b, c, d, e] = ids;
            await add({ media: [ids[3], ids[4], ids[5]] }).expect(200);
            await remove({ media: [ids[5]] }).expect(200);
            await db.run('UPDATE Collections_Media SET position = position * 10 WHERE collectionID = ?', [id]);
            await move(d, { before: a }).expect(204);
            assert.deepEqual(await order(), [d, a, b, c, e]);
            await move(d, { before: c }).expect(204);
            assert.deepEqual(await order(), [a, b, d, c, e]);
            await move(a, { before: null }).expect(204);
            assert.deepEqual(await order(), [b, d, c, e, a]);
        });

        it('changes only this collection', async () => {
            const other = await create(ids.slice(0, 3));
            await move(ids[2], { before: ids[0] }).expect(204);
            assert.deepEqual(await order(other), ids.slice(0, 3));
        });

        it('answers 400 or 404 for a move that can\'t be made', async () => {
            await move(ids[0], {}).expect(400);
            await move(ids[0], { before: ids[0] }).expect(400);
            await move(ids[0], { before: ids[7] }).expect(400);
            await move(ids[0], { before: '1' }).expect(400);
            await move(ids[7], { before: ids[0] }).expect(404);
            await request(app).put(`/api/collection/${id}/media/abc`).send({ before: null }).expect(400);
            assert.deepEqual(await order(), ids.slice(0, 3));
        });
    });

    it('leaves updatedAt alone when nothing changes, and moves it forward when something does', async () => {
        const { updatedAt } = await summary();
        assert.equal((await add({ media: [ids[0]] }).expect(200)).body.updatedAt, updatedAt);
        assert.equal((await remove({ media: [ids[9]] }).expect(200)).body.updatedAt, updatedAt);
        await move(ids[0], { before: ids[1] }).expect(204);
        await move(ids[2], { before: null }).expect(204);
        assert.equal((await summary()).updatedAt, updatedAt);
        let last = updatedAt;
        for (const change of [() => add({ media: [ids[5]] }), () => remove({ media: [ids[5]] }), () => move(ids[0], { before: null })]) {
            await change();
            const next = (await summary()).updatedAt;
            assert.ok(next > last);
            last = next;
        }
    });

    describe('GET /media?collection=', () => {
        it('filters, combines with the other parameters, and sorts by the collection\'s order only when asked', async () => {
            await tagFixtures(app);
            const reversed = [...ids].reverse();
            const all = await create(reversed);
            assert.deepEqual(await pageIDs(`collection=${id}`), ids.slice(0, 3));
            assert.deepEqual(await pageIDs(`collection=${all}&sort=collection`), reversed);
            // every kind of bound parameter at once: rank score, user join, collection join and filters
            const tags = tagsParam(['claude']);
            const claude = new Set(await pageIDs(`tags=${tags}`));
            const body = await page(`collection=${all}&sort=collection&include=user,rank&tags=${tags}&rating=none&count=2&offset=1`);
            assert.deepEqual(body.items.map(node => node.id), reversed.filter(mediaID => claude.has(mediaID)).slice(1, 3));
            assert.equal(body.total, claude.size);
            assert.deepEqual(await pageIDs(`collection=${all}&sort=rank&include=user,rank&tags=${tags}`), await pageIDs(`sort=rank&tags=${tags}`));
        });

        it('answers 400 for a bad ID or sort=collection alone, and 404 for a missing collection', async () => {
            for (const qs of ['collection=0', 'collection=x', 'collection=', 'collection=1,2', 'sort=collection']) {
                await request(app).get(`/api/media?${qs}`).expect(400);
            }
            await request(app).get('/api/media?collection=999').expect(404);
        });

        it('keeps loaned items while Hydrus is offline, but not items with no file', async () => {
            await request(app).put('/api/hydrus').send({ accessKey: KEY }).expect(201);
            const [loaned] = await insertLoanedTestMedia(db, 1);
            const [gone] = await insertLoanedTestMedia(db, 1, { inHydrus: false });
            await add({ media: [loaned.id, gone.id] }).expect(200);
            app.locals.hydrusAvailability.markOffline('test');
            const body = await page(`collection=${id}&sort=collection`);
            assert.deepEqual(body.items.map(node => node.id), [...ids.slice(0, 3), loaned.id]);
            assert.equal(body.total, 4);
            assert.equal(body.items[3].fileSource, 'hydrus');
            assert.equal((await summary()).mediaCount, 5);
            assert.ok(!(await pageIDs('count=500')).includes(loaned.id));
        });

        it('works on a saved search\'s results and the matchup pool, but can\'t be saved', async () => {
            const saved = (await request(app).post('/api/search').send({ name: 'all', query: { sort: 'newest' } }).expect(201)).body;
            const run = await request(app).get(`/api/search/${saved.id}/media?collection=${id}`).expect(200);
            assert.deepEqual(run.body.items.map(node => node.id), [ids[2], ids[1], ids[0]]);
            for (const query of [{ collection: String(id) }, { collection: String(id), sort: 'collection' }, { sort: 'collection' }]) {
                const res = await request(app).post('/api/search').send({ name: 'bad', query }).expect(400);
                assert.match(res.body.error, /saved search/);
                await request(app).put(`/api/search/${saved.id}`).send({ query }).expect(400);
            }

            const pair = await pageIDs('name=.jpg&count=2');
            for (const [i, mediaID] of ids.entries()) {
                for (const tag of ['a', 'b', 'c']) {
                    await insertTagLink(db, mediaID, `pool ${tag} ${i}`);
                }
            }
            const pool = await create(pair);
            const { body } = await request(app).get(`/api/rank/matchup?collection=${pool}`).expect(200);
            assert.deepEqual([body.left.id, body.right.id].sort((a, b) => a - b), pair);
            await request(app).get('/api/rank/matchup?collection=999').expect(404);
        });
    });

    it('answers with IDs in place of nodes for ?media=ids on GET, POST and PUT', async () => {
        const full = (await request(app).get(`/api/collection/${id}`).expect(200)).body;
        const { media, ...rest } = full;
        const expected = { ...rest, mediaIDs: media.map(node => node.id) };
        assert.deepEqual(await summary(), expected);
        const put = (await request(app).put(`/api/collection/${id}?media=ids`).send({ name: 'Renamed' }).expect(200)).body;
        assert.deepEqual(put, { ...expected, name: 'Renamed', updatedAt: put.updatedAt });
        const post = (await request(app).post('/api/collection?media=ids').send({ media: [ids[4], ids[3]] }).expect(201)).body;
        assert.deepEqual(post.mediaIDs, [ids[4], ids[3]]);
        assert.ok(!('media' in post));
        assert.equal((await request(app).get(`/api/collection/${id}?media=ids&thumbnails=true`).expect(200)).body.thumbnails.length > 0, true);
        const before = (await request(app).get('/api/collection').expect(200)).body.length;
        await request(app).get(`/api/collection/${id}?media=nodes`).expect(400);
        await request(app).put(`/api/collection/${id}?media=`).send({ name: 'No' }).expect(400);
        await request(app).post('/api/collection?media=x').send({}).expect(400);
        await request(app).get('/api/collection?media=ids').expect(400);
        assert.equal((await request(app).get('/api/collection').expect(200)).body.length, before);
        assert.equal((await summary()).name, 'Renamed');
    });
});

describe('/collection/:id/media and other users', () => {
    let app, db, owner: string, other: string, media: number[], privateID: number, publicID: number;

    before(async () => {
        ({ app, db } = await createTestApp());
        await createFixtureUsers(app);
        [owner, other] = [await loginAs(app, FIXTURE_USERS[0].username), await loginAs(app, FIXTURE_USERS[1].username)];
        media = (await db.all('SELECT id FROM Media WHERE isMounted = 1 ORDER BY id LIMIT 3')).map(row => row.id);
        const create = async (isPublic: boolean) => (await request(app).post('/api/collection').set('Authorization', bearer(owner))
            .send({ media: media.slice(0, 2), isPublic }).expect(201)).body.id;
        [privateID, publicID] = [await create(false), await create(true)];
    });
    after(async () => { await db.close(); });

    const writes = (id: number) => [
        request(app).post(`/api/collection/${id}/media`).send({ media: [media[2]] }),
        request(app).post(`/api/collection/${id}/media`).send({ query: {} }),
        request(app).delete(`/api/collection/${id}/media`).send({ media: [media[0]] }),
        request(app).put(`/api/collection/${id}/media/${media[0]}`).send({ before: null }),
    ];

    it('needs a token', async () => {
        for (const test of writes(publicID)) {
            await test.expect(401).expect('WWW-Authenticate', 'Bearer');
        }
    });

    it('answers 403 for a public collection, 404 for a private or missing one, and changes nothing', async () => {
        for (const [id, status] of [[publicID, 403], [privateID, 404], [9999, 404]]) {
            for (const test of writes(id)) {
                await test.set('Authorization', bearer(other)).expect(status);
            }
        }
        const links = await db.all('SELECT mediaID FROM Collections_Media WHERE collectionID IN (?, ?) ORDER BY collectionID, position', [privateID, publicID]);
        assert.deepEqual(links.map(row => row.mediaID), [media[0], media[1], media[0], media[1]]);
    });

    it('lets another user filter by a public collection, but not a private one', async () => {
        const as = (path: string) => request(app).get(path).set('Authorization', bearer(other));
        assert.equal((await as(`/api/media?collection=${publicID}`).expect(200)).body.total, 2);
        await as(`/api/media?collection=${privateID}`).expect(404);
        await as(`/api/rank/matchup?collection=${privateID}`).expect(404);
        const mine = (await request(app).post('/api/collection').set('Authorization', bearer(other)).send({}).expect(201)).body.id;
        const copy = (id: number) => request(app).post(`/api/collection/${mine}/media`).set('Authorization', bearer(other)).send({ query: { collection: String(id) } });
        await copy(privateID).expect(404);
        assert.equal((await copy(publicID).expect(200)).body.mediaCount, 2);
    });
});

describe('addMediaToCollection', () => {
    it('doesn\'t wait forever when the affinities are stale', async () => {
        const db = await createTestDb();
        const user = await insertTestUser(db, 'ranker');
        const { id } = await createCollection(db, user, {});
        await markStale(db, [user.id], 1);
        assert.deepEqual((await addMediaToCollection(db, user, id, { query: { sort: 'rank' } })).added, []);
        await db.close();
    });
});
