import * as assert from 'node:assert/strict';
import request from 'supertest';
import { createTestApp, insertMountedTestMedia, insertTagLink, insertDisplayLink, tagsQuery } from '../helpers';
import { FakeHydrus, HYDRUS_KEYS as K } from '../helpers/fakeHydrus';
import { getRankScores } from '../../repository/rank';

/*
 * Display tags (specs/26-display-tags): Media_Tags has the stored tags, which are edited and synced, and
 * Media_DisplayTags what's shown and ranked, after Hydrus's siblings and parents.
 */

const CAMMY = 'character:cammy white';
const SERIES = 'series:street fighter';
const SPEC = {
    tags: { [K.myTags]: [CAMMY, 'breasts'] },
    siblings: { [K.myTags]: { breasts: 'boobs' } },
    parents: { [K.myTags]: [SERIES] },
};

describe('display tags', () => {
    let app, db, fake: FakeHydrus, ids: number[], hashes: string[], userID: number;

    beforeEach(async () => {
        fake = new FakeHydrus();
        ({ app, db } = await createTestApp({ directories: [], hydrus: fake }));
        ids = await insertMountedTestMedia(db, 3);
        hashes = [];
        for (const id of ids) {
            hashes.push((await db.get('SELECT imageHash FROM Media WHERE id = ?', [id])).imageHash);
        }
        ({ id: userID } = await db.get('SELECT id FROM Users ORDER BY id LIMIT 1'));
    });
    afterEach(async () => {
        await app.locals.hydrusSync.whenIdle();
        await db.close();
    });

    const connect = (body: object = {}) => request(app).put('/api/hydrus').send({ accessKey: 'ab'.repeat(32), ...body });
    const sync = async (body: object = {}) => {
        await request(app).post('/api/hydrus/sync').send(body).expect(202);
        await app.locals.hydrusSync.whenIdle();
        const { report } = (await request(app).get('/api/hydrus/sync').expect(200)).body;
        assert.equal(report.state, 'done', report.error);
        return report;
    };
    const tags = async (id: number) => {
        const { body } = await request(app).get(`/api/media/${id}`).expect(200);
        return { stored: body.tags, shown: body.displayTags };
    };
    const put = (id: number, names: string[]) => request(app).put(`/api/media/${id}?${tagsQuery(names)}`).expect(200);
    const search = async (query: unknown[]): Promise<number[]> =>
        (await request(app).get(`/api/media?tags=${encodeURIComponent(JSON.stringify(query))}`).expect(200)).body.items.map(item => item.id);
    const writes = () => fake.callsTo('addTags').length;
    const setStale = (stale: number) => db.run(
        'INSERT INTO RankState (userID, modelVersion, stale) VALUES (?, 2, ?) ON CONFLICT (userID) DO UPDATE SET stale = excluded.stale', [userID, stale]);
    const isStale = async () => !!(await db.get('SELECT stale FROM RankState WHERE userID = ?', [userID])).stale;
    const compare = (left: number, right: number) =>
        request(app).post('/api/rank/comparisons').send({ left, right, result: 'left' }).expect(201);
    const mismatches = async () => (await db.get(`SELECT COUNT(*) AS n FROM (
        SELECT * FROM (SELECT mediaID, tagID FROM Media_Tags EXCEPT SELECT mediaID, tagID FROM Media_DisplayTags)
        UNION ALL SELECT * FROM (SELECT mediaID, tagID FROM Media_DisplayTags EXCEPT SELECT mediaID, tagID FROM Media_Tags))`)).n;

    it('the worked example', async () => {
        await insertTagLink(db, ids[0], CAMMY);
        await insertTagLink(db, ids[0], 'breasts');
        fake.addFile(hashes[0], SPEC);
        await connect().expect(201);
        assert.deepEqual(await tags(ids[0]), { stored: ['breasts', CAMMY], shown: ['breasts', CAMMY] });

        // 2: a sync shows siblings and parents, and sends Hydrus nothing
        const report = await sync();
        assert.equal(report.totals.displayTagsChanged, 1);
        assert.deepEqual(await tags(ids[0]), { stored: ['breasts', CAMMY], shown: ['boobs', CAMMY, SERIES] });
        assert.equal(writes(), 0);

        // 3: found by the stored name, the shown name and the implied tag
        for (const term of ['breasts', 'boobs', SERIES, 'series:*', '*:street fighter']) {
            assert.deepEqual(await search([term]), [ids[0]], term);
        }

        // 5: an edit shows at once, and the next sync pushes only it
        await put(ids[0], ['breasts', CAMMY, 'leotard']);
        assert.deepEqual((await tags(ids[0])).shown, ['boobs', CAMMY, 'leotard', SERIES]);
        await sync();
        assert.deepEqual(fake.callsTo('addTags').map(call => call.args[1]), [{ [K.myTags]: { add: ['leotard'] } }]);

        // 6: removing the stored tag leaves its sibling until the next sync
        await put(ids[0], [CAMMY, 'leotard']);
        assert.deepEqual(await tags(ids[0]), { stored: [CAMMY, 'leotard'], shown: ['boobs', CAMMY, 'leotard', SERIES] });
        await sync();
        assert.deepEqual((await tags(ids[0])).shown, [CAMMY, 'leotard', SERIES]);
        assert.deepEqual(fake.tagsOf(hashes[0]), [CAMMY, 'leotard']);

        // 7: disconnecting goes back to the stored tags, and reconnecting pushes no implied tag
        await request(app).delete('/api/hydrus').expect(204);
        assert.deepEqual(await tags(ids[0]), { stored: [CAMMY, 'leotard'], shown: [CAMMY, 'leotard'] });
        const before = writes();
        await connect().expect(201);
        await sync();
        assert.deepEqual((await tags(ids[0])).shown, [CAMMY, 'leotard', SERIES]);
        assert.equal(writes(), before);
        assert.deepEqual(fake.tagsOf(hashes[0]), [CAMMY, 'leotard']);
    });

    it('a second sync changes nothing, and a dry run writes nothing', async () => {
        fake.addFile(hashes[0], SPEC);
        await connect().expect(201);
        const dry = await sync({ dryRun: true });
        assert.equal(dry.totals.displayTagsChanged, 1);
        assert.deepEqual(await tags(ids[0]), { stored: [], shown: [] });
        await sync();
        await compare(ids[0], ids[1]);
        await setStale(0);
        const again = await sync();
        assert.equal(again.totals.displayTagsChanged, 0);
        assert.deepEqual(again.items, []);
        assert.equal(await isStale(), false);
        assert.equal(writes(), 0);
    });

    it('a dry run doesn\'t count a tag it would delete from Hydrus, already gone in Mimi, as a change', async () => {
        fake.addFile(hashes[0], { tags: { [K.myTags]: ['a', 'b'] } });
        await connect().expect(201);
        await sync();
        await put(ids[0], ['a', 'c']);
        const dry = await sync({ dryRun: true });
        assert.deepEqual([dry.totals.hydrusTagsAdded, dry.totals.hydrusTagsRemoved, dry.totals.displayTagsChanged], [1, 1, 0]);
    });

    it('only a display change marks rankings stale', async () => {
        fake.addFile(hashes[0], SPEC);
        await connect().expect(201);
        await sync();
        await compare(ids[0], ids[1]);
        await setStale(0);
        // stored in Hydrus now, but it was displayed already
        fake.files.get(hashes[0])!.tags.get(K.myTags)!.add(SERIES);
        const report = await sync();
        assert.equal(report.totals.mimiTagsAdded, 1);
        assert.equal(await isStale(), false);
        // a new parent in Hydrus, with no stored change
        fake.files.get(hashes[0])!.parents.set(K.myTags, [SERIES, 'series:capcom']);
        await sync();
        assert.equal(await isStale(), true);
    });

    it('takes the union of the synced services, leaves out other services and names Mimi can\'t hold', async () => {
        fake.addFile(hashes[0], {
            tags: { [K.myTags]: ['breasts'], [K.downloaderTags]: ['breasts', 'cat'] },
            siblings: { [K.myTags]: { breasts: 'boobs' } },
            parents: { [K.downloaderTags]: ['animal', '-bad'] },
        });
        await connect().expect(201);
        await sync();
        assert.deepEqual((await tags(ids[0])).shown, ['animal', 'boobs', 'breasts', 'cat']);
        await connect({ tagServices: [K.myTags] }).expect(200);
        await sync();
        assert.deepEqual((await tags(ids[0])).shown.includes('animal'), false);
    });

    it('keeps the display tags of a file that has left Hydrus, and fills them for new mirrored files', async () => {
        fake.addFile(hashes[0], SPEC);
        const loaned = 'c'.repeat(64);
        fake.addFile(loaned, SPEC);
        await connect().expect(201);
        await sync();
        const { id } = await db.get('SELECT id FROM Media WHERE imageHash = ?', [loaned]);
        assert.deepEqual((await tags(id)).shown, ['boobs', CAMMY, SERIES]);
        fake.files.delete(hashes[0]);
        await sync();
        assert.deepEqual((await tags(ids[0])).shown, ['boobs', CAMMY, SERIES]);
        // the mirrored one is pruned with its display links once its file goes
        fake.files.delete(loaned);
        await sync();
        assert.equal((await db.get('SELECT COUNT(*) AS n FROM Media_DisplayTags WHERE mediaID = ?', [id])).n, 0);
    });

    it('search, suggestions and counts take a tag in either set, once', async () => {
        await insertTagLink(db, ids[0], 'breasts');
        await db.run('DELETE FROM Media_DisplayTags WHERE mediaID = ?', [ids[0]]);
        await insertDisplayLink(db, ids[0], 'boobs');
        await insertTagLink(db, ids[1], 'boobs');
        await insertDisplayLink(db, ids[2], SERIES);
        assert.deepEqual(await search(['boobs']), [ids[0], ids[1]]);
        assert.deepEqual(await search(['-boobs']), [ids[2]]);
        assert.deepEqual(await search(['-breasts']), [ids[1], ids[2]]);
        assert.deepEqual(await search([['breasts', 'series:*']]), [ids[0], ids[2]]);
        assert.deepEqual(await search(['-series:*']), [ids[0], ids[1]]);
        await request(app).get('/api/tags?search=b').expect(200, [{ name: 'boobs', count: 2 }, { name: 'breasts', count: 1 }]);
        await request(app).get('/api/tags/boobs').expect(200, { name: 'boobs', count: 2 });
        await request(app).get('/api/namespaces').expect(200, [{ namespace: 'series', tagCount: 1, mediaCount: 1 }]);
    });

    it('ranking reads display tags only', async () => {
        await insertTagLink(db, ids[0], 'breasts');
        await db.run('DELETE FROM Media_DisplayTags WHERE mediaID = ?', [ids[0]]);
        await insertDisplayLink(db, ids[0], 'boobs');
        await insertTagLink(db, ids[1], 'cake');
        await insertTagLink(db, ids[2], 'boobs');
        await compare(ids[0], ids[1]);
        const { body } = await request(app).get('/api/rank/tags').expect(200);
        assert.deepEqual(body.map(tag => tag.name), ['boobs', 'cake']);
        const scores = new Map(await getRankScores(db, userID, ids) as any);
        assert.equal(scores.get(ids[0]), scores.get(ids[2]));
        assert.deepEqual((await request(app).get('/api/rank/tag-kinds').expect(200)).body.namespaces.map(row => row.tags), [2]);
    });

    it('refuses to rename or delete a tag that\'s only implied', async () => {
        await insertDisplayLink(db, ids[0], 'implied');
        await insertTagLink(db, ids[0], 'own');
        await request(app).put('/api/tags/implied').send({ name: 'other' }).expect(409);
        await request(app).delete('/api/tags/implied').expect(409);
        // merging a stored tag into it is fine: the item stores it from then on
        await request(app).put('/api/tags/own').send({ name: 'implied' }).expect(200);
        assert.deepEqual(await tags(ids[0]), { stored: ['implied'], shown: ['implied'] });
        // stored on one item and implied on another, or on none at all
        await insertDisplayLink(db, ids[1], 'implied');
        await request(app).delete('/api/tags/implied').expect(204);
        assert.deepEqual(await tags(ids[1]), { stored: [], shown: [] });
        await request(app).post('/api/tags/unused').expect(201);
        await request(app).delete('/api/tags/unused').expect(204);
    });

    it('a namespace rename skips implied tags and keeps their rule', async () => {
        await insertTagLink(db, ids[0], 'source:site');
        await insertDisplayLink(db, ids[0], 'source:collection');
        await request(app).put('/api/rank/tag-kinds').send({ rules: [{ pattern: 'source:', kind: 'excluded' }] }).expect(204);
        await request(app).put('/api/namespaces/source').send({ name: 'from' })
            .expect(200, { namespace: 'from', renamed: 1, merged: 0, skipped: 1 });
        assert.deepEqual(await tags(ids[0]), { stored: ['from:site'], shown: ['from:site', 'source:collection'] });
        assert.deepEqual((await request(app).get('/api/rank/tag-kinds').expect(200)).body.rules,
            [{ pattern: 'from:', kind: 'excluded' }, { pattern: 'source:', kind: 'excluded' }]);
        await request(app).put('/api/namespaces/source').send({ name: 'from' }).expect(409);
    });

    it('without Hydrus the two sets always match, through edits, renames, merges and deletes', async () => {
        await put(ids[0], ['a', 'b', 'ns:c']);
        await put(ids[1], ['b', 'd']);
        await put(ids[0], ['a', 'ns:c', 'e']);
        await request(app).put('/api/tags/a').send({ name: 'd' }).expect(200);
        await request(app).put('/api/tags/e').send({ name: 'f' }).expect(200);
        await request(app).put('/api/namespaces/ns').send({ name: 'other' }).expect(200);
        await request(app).delete('/api/tags/b').expect(204);
        assert.equal(await mismatches(), 0);
        assert.deepEqual(await tags(ids[0]), { stored: ['d', 'f', 'other:c'], shown: ['d', 'f', 'other:c'] });
    });
});
