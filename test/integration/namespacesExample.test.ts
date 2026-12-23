import * as assert from 'node:assert/strict';
import request from 'supertest';
import { createTestApp, insertTagLink, insertMountedTestMedia } from '../helpers';

/*
 * specs/20-tag-namespaces, "Worked example: tidying creators", step by step, on data shaped like the live database:
 * seven artist: tags (six of them also exist as creator: tags), two typo namespaces, a stray "2b (nier" namespace, and
 * media with and without a creator tag. The Hydrus step (6) is covered by the planner and tag-rename tests.
 */
describe('worked example: tidying creators (specs/20-tag-namespaces)', () => {
    const DUPLICATED = ['animeflux', 'cheshire', 'incase', 'legoman', 'lilushandjobs', 'manyakis'];
    let app, db, ids: number[];

    before(async () => {
        ({ app, db } = await createTestApp({ directories: [] }));
        ids = await insertMountedTestMedia(db, 12);
        // 0-5: one artist and the matching creator tag each; 6: artist:owler only
        for (const [i, name] of DUPLICATED.entries()) {
            await insertTagLink(db, ids[i], `artist:${name}`);
            await insertTagLink(db, ids[i], `creator:${name}`);
        }
        await insertTagLink(db, ids[6], 'artist:owler');
        await insertTagLink(db, ids[7], 'creator:other');
        await insertTagLink(db, ids[8], 'chacter:geralt of rivia');
        await insertTagLink(db, ids[8], 'character:geralt of rivia');
        await insertTagLink(db, ids[9], 'chracter:trixie (huffslove)');
        await insertTagLink(db, ids[10], '2b (nier:automata) (cosplay)');
        await insertTagLink(db, ids[10], 'character:2b (nier:automata)');
        await insertTagLink(db, ids[11], 'character:alfie');
        await insertTagLink(db, ids[11], 'series:alfie');
    });
    after(async () => { await db.close(); });

    const byTags = async (tags: unknown): Promise<number[]> =>
        (await request(app).get(`/api/media?tags=${encodeURIComponent(JSON.stringify(tags))}`).expect(200)).body.items.map(item => item.id);

    it('1. GET /namespaces shows artist next to creator, the typos and the stray namespace', async () => {
        const { body } = await request(app).get('/api/namespaces').expect(200);
        assert.deepEqual(body.map(row => row.namespace), ['2b (nier', 'artist', 'chacter', 'character', 'chracter', 'creator', 'series']);
        assert.deepEqual(body.find(row => row.namespace === 'artist'), { namespace: 'artist', tagCount: 7, mediaCount: 7 });
        assert.deepEqual(body.find(row => row.namespace === 'creator'), { namespace: 'creator', tagCount: 7, mediaCount: 7 });
    });

    it('2. GET /tags?namespace=artist lists the seven artist tags', async () => {
        const { body } = await request(app).get('/api/tags?namespace=artist').expect(200);
        assert.deepEqual(body, [...DUPLICATED, 'owler'].map(name => `artist:${name}`).sort());
    });

    it('3. PUT /namespaces/artist renames one tag and merges six', async () => {
        await request(app).put('/api/namespaces/artist').send({ name: 'creator' }).expect(200, { namespace: 'creator', renamed: 1, merged: 6, skipped: 0 });
        await request(app).get('/api/tags?namespace=artist').expect(200, []);
        const creators = (await request(app).get('/api/tags?namespace=creator').expect(200)).body;
        assert.deepEqual(creators, [...DUPLICATED, 'other', 'owler'].map(name => `creator:${name}`).sort());
        assert.deepEqual((await request(app).get(`/api/media/${ids[6]}`).expect(200)).body.tags, ['creator:owler']);
        assert.deepEqual((await request(app).get(`/api/media/${ids[0]}`).expect(200)).body.tags, ['creator:animeflux']);
    });

    it('4. the typo namespaces and the stray tag fold into character', async () => {
        await request(app).put('/api/namespaces/chacter').send({ name: 'character' }).expect(200, { namespace: 'character', renamed: 0, merged: 1, skipped: 0 });
        await request(app).put('/api/namespaces/chracter').send({ name: 'character' }).expect(200, { namespace: 'character', renamed: 1, merged: 0, skipped: 0 });
        await request(app).put(`/api/tags/${encodeURIComponent('2b (nier:automata) (cosplay)')}`)
            .send({ name: 'character:2b (nier:automata)' }).expect(200);
        const { body } = await request(app).get('/api/namespaces').expect(200);
        assert.deepEqual(body.map(row => row.namespace), ['character', 'creator', 'series']);
        assert.deepEqual((await request(app).get(`/api/media/${ids[10]}`).expect(200)).body.tags, ['character:2b (nier:automata)']);
    });

    it('5. "-creator:*" finds the items with no creator tag, and "*:alfie" finds alfie in any namespace', async () => {
        assert.deepEqual(await byTags(['-creator:*']), ids.slice(8));
        assert.deepEqual(await byTags([['*:alfie']]), [ids[11]]);
        assert.deepEqual(await byTags(['character:*', 'series:*']), [ids[11]]);
    });
});
