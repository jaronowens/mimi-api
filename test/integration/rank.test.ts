import * as assert from 'node:assert/strict';
import request from 'supertest';
import { createMultiUserApp, createTestApp, insertTagLink, bearer, tagsQuery } from '../helpers';
import { FIXTURE_TAGS } from '../fixtures/tags';

const NODE_KEYS = ['displayTags', 'extension', 'fileSource', 'height', 'id', 'imageHash', 'imageURL', 'isVideo', 'name', 'previewURL', 'source', 'tags', 'width'];
const COMPARISON_KEYS = ['createdAt', 'id', 'left', 'result', 'right'];

/* Asserts a 401 with the Bearer challenge. */
const expectUnauthorized = (test: request.Test) => test.expect(401).expect('WWW-Authenticate', 'Bearer');

describe('/rank', () => {
    let app, db, tokens: Record<string, string>, media: any[];
    const alice = 'screenshot-lover';
    const bob = 'photo_taker91';
    const carol = 'hopeless_degen';
    const call = (method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, user = alice) =>
        request(app)[method](path).set('Authorization', bearer(tokens[user]));
    const byName = (name: string) => media.find(entry => entry.name === name).id;
    let beidou: number, variant1: number, variant2: number, roxanne: number, video: number;
    // the images with at least 3 content tags: the default pool. meta: is excluded and series: is identity by default
    // (specs/25-tag-kinds), so three fixtures get one more content tag here to keep a pool to draw from
    let pool: number[];
    const contentTags = (tags: string[]) => tags.filter(tag => !tag.startsWith('meta:') && !tag.startsWith('series:'));
    const EXTRA_TAGS: Record<string, string[]> = {
        '__beidou_genshin_impact_drawn_by_packge__26d9f313e83b566da8a9116ec71be5d4.jpg': ['smile'],
        'image-variant-2.jpg': ['smile'],
        'image-variant-1-resized.jpg': ['smile'],
    };

    before(async () => {
        ({ app, db, tokens, media } = await createMultiUserApp());
        // tag the fixtures straight in the database: PUT /media/:id needs a token now, and these tests are about /rank
        for (const entry of media) {
            for (const tag of [...FIXTURE_TAGS[entry.name] ?? [], ...EXTRA_TAGS[entry.name] ?? []]) {
                await insertTagLink(db, entry.id, tag);
            }
        }
        media = (await call('get', '/api/media').expect(200)).body.items;
        beidou = byName('__beidou_genshin_impact_drawn_by_packge__26d9f313e83b566da8a9116ec71be5d4.jpg');
        variant1 = byName('image-variant-1.jpg');
        variant2 = byName('image-variant-2.jpg');
        roxanne = byName('Roxanne.webp');
        video = byName('RsniFBN.mp4');
        pool = media.filter(entry => !entry.isVideo && contentTags(entry.tags).length >= 3).map(entry => entry.id);
        assert.ok(pool.includes(beidou) && pool.includes(variant1) && pool.includes(variant2));
        assert.ok(!pool.includes(roxanne) && !pool.includes(video));
    });
    after(async () => { await db.close(); });

    it('answers 401 without a token on every route', async () => {
        for (const test of [
            request(app).get('/api/rank/matchup'), request(app).post('/api/rank/comparisons').send({}), request(app).get('/api/rank/comparisons'),
            request(app).delete('/api/rank/comparisons/latest'), request(app).get('/api/rank/tags'), request(app).get('/api/rank/tag-kinds'),
            request(app).put('/api/rank/tag-kinds').send({ rules: [] }), request(app).post('/api/rank/rebuild'), request(app).get('/api/rank/agreement'),
        ]) {
            await expectUnauthorized(test);
        }
    });

    describe('GET /rank/matchup', () => {
        it('returns two media nodes from the pool and the first one\'s chance of winning', async () => {
            for (let i = 0; i < 5; i++) {
                const { body } = await call('get', '/api/rank/matchup').expect(200);
                assert.deepEqual(Object.keys(body).sort(), ['left', 'right', 'winProbability']);
                assert.deepEqual(Object.keys(body.left).sort(), NODE_KEYS);
                assert.ok(pool.includes(body.left.id) && pool.includes(body.right.id));
                assert.notEqual(body.left.id, body.right.id);
                assert.ok(body.winProbability >= 0 && body.winProbability <= 1);
            }
        });

        it('adds user data, rank scores and app data on request', async () => {
            const { body } = await call('get', '/api/rank/matchup?include=user,rank&apps=session').expect(200);
            for (const node of [body.left, body.right]) {
                assert.deepEqual(node.user, { rating: null, reaction: null, views: 0, chances: 0, picks: 0 });
                assert.ok('rankScore' in node);
                assert.deepEqual(node.apps, { session: {} });
            }
            await call('get', '/api/rank/matchup?include=bogus').expect(400);
            await call('get', '/api/rank/matchup?bogus=1').expect(400);
        });

        it('narrows the pool with GET /media filters or a saved search, which the filters override', async () => {
            const elf = tagsQuery(['elf']);
            for (let i = 0; i < 3; i++) {
                const { body } = await call('get', `/api/rank/matchup?${elf}`).expect(200);
                assert.ok([body.left.id, body.right.id].every(id => id !== beidou));
            }
            const saved = await call('post', '/api/search').send({ name: 'Elves', query: { tags: ['elf'], sort: 'picks', count: '1' } }).expect(201);
            const { body } = await call('get', `/api/rank/matchup?search=${saved.body.id}`).expect(200);
            assert.ok([body.left.id, body.right.id].every(id => id !== beidou), 'sort and count in the saved query are ignored');
            await call('get', `/api/rank/matchup?search=${saved.body.id}&${tagsQuery(['beidou'])}`).expect(409);
            await call('get', `/api/rank/matchup?search=${saved.body.id}`, bob).expect(404);
            await call('get', '/api/rank/matchup?search=abc').expect(400);
        });

        it('draws from a pool filtered by a namespace wildcard (specs/20-tag-namespaces)', async () => {
            for (let i = 0; i < 10; i++) {
                const { body } = await call('get', `/api/rank/matchup?${tagsQuery(['meta:*'])}`).expect(200);
                assert.ok([body.left, body.right].every(item => item.tags.some(tag => tag.startsWith('meta:'))));
            }
            await call('get', `/api/rank/matchup?${tagsQuery(['nobody:*'])}`).expect(409);
        });

        it('409s when no pair can be made', async () => {
            await call('get', `/api/rank/matchup?${tagsQuery(['beidou'])}`).expect(409);
            await call('get', '/api/rank/matchup?isVideo=true').expect(409);
        });
    });

    describe('comparisons', () => {
        it('records, lists and undoes the caller\'s comparisons', async () => {
            const first = await call('post', '/api/rank/comparisons', carol).send({ left: beidou, right: variant1, result: 'left' }).expect(201);
            assert.deepEqual(Object.keys(first.body).sort(), COMPARISON_KEYS);
            assert.deepEqual([first.body.left, first.body.right, first.body.result], [beidou, variant1, 'left']);
            const second = await call('post', '/api/rank/comparisons', carol).send({ left: variant2, right: beidou, result: 'draw' }).expect(201);
            assert.deepEqual((await call('get', '/api/rank/comparisons', carol).expect(200)).body, [second.body, first.body]);
            assert.deepEqual((await call('get', '/api/rank/comparisons?count=1', carol).expect(200)).body, [second.body]);
            assert.deepEqual((await call('get', '/api/rank/comparisons', bob).expect(200)).body, []);
            assert.deepEqual((await call('delete', '/api/rank/comparisons/latest', carol).expect(200)).body, second.body);
            await call('delete', '/api/rank/comparisons/latest', bob).expect(404);
            assert.deepEqual((await call('get', '/api/rank/comparisons', carol).expect(200)).body, [first.body]);
        });

        it('answers 400 for a bad body and 404 for unknown media', async () => {
            for (const body of [{}, { left: beidou, right: beidou, result: 'left' }, { left: beidou, right: variant1, result: 'win' }, []]) {
                await call('post', '/api/rank/comparisons').send(body).expect(400);
            }
            await call('post', '/api/rank/comparisons').send({ left: beidou, right: 999999, result: 'left' }).expect(404);
            await call('get', '/api/rank/comparisons?count=0').expect(400);
        });

        it('never changes views, chances or picks', async () => {
            await call('post', '/api/rank/comparisons', 'lenny_face').send({ left: variant1, right: variant2, result: 'right' }).expect(201);
            await call('get', '/api/rank/matchup', 'lenny_face').expect(200);
            const { body } = await call('get', `/api/user/media?ids=${variant1},${variant2}`, 'lenny_face').expect(200);
            assert.ok(body.every(row => row.views === 0 && row.chances === 0 && row.picks === 0));
        });
    });

    describe('tags, tag kinds, rebuild and agreement', () => {
        before(async () => {
            await call('post', '/api/rank/comparisons', bob).send({ left: variant1, right: variant2, result: 'left' }).expect(201);
            await call('post', '/api/rank/comparisons', bob).send({ left: beidou, right: variant2, result: 'right' }).expect(201);
        });

        it('lists the caller\'s tag affinities', async () => {
            const { body } = await call('get', '/api/rank/tags', bob).expect(200);
            assert.ok(body.length > 0);
            for (const tag of body) {
                assert.deepEqual(Object.keys(tag).sort(), ['affinity', 'comparisons', 'kind', 'lowerBound', 'name', 'sigma']);
            }
            // beidou's series tag is identity, and variant 2 has no identity tags, so the identity model learned nothing;
            // meta: tags are excluded by default
            assert.ok(body.every(tag => tag.kind === 'content'));
            assert.ok(!body.some(tag => tag.name.startsWith('series:') || tag.name.startsWith('meta:')));
            assert.deepEqual((await call('get', '/api/rank/tags?kind=identity', bob).expect(200)).body, []);
            await call('get', '/api/rank/tags?kind=excluded', bob).expect(400);
            const names = body.map(tag => tag.name);
            assert.ok(names.includes('nsfw') && names.includes('sfw'));
            // elf was on both sides of the first comparison, so only the second (beidou against variant 2) moved it
            assert.equal(body.find(tag => tag.name === 'elf').comparisons, 1);
            assert.equal(body.find(tag => tag.name === 'nsfw').comparisons, 2);
            await call('get', '/api/rank/tags?order=affinity&reverse=true&count=1', bob).expect(200);
            await call('get', '/api/rank/tags?order=best', bob).expect(400);
        });

        it('reads and replaces tag rules, which exclude tags and follow tag renames', async () => {
            const rulesOf = async (user: string) => (await call('get', '/api/rank/tag-kinds', user).expect(200)).body.rules;
            assert.deepEqual(await rulesOf(bob), []);
            await call('put', '/api/rank/tag-kinds', bob)
                .send({ rules: [{ pattern: 'Series:', kind: 'excluded' }, { pattern: 'high-resolution', kind: 'excluded' }] }).expect(204);
            assert.deepEqual(await rulesOf(bob), [{ pattern: 'high-resolution', kind: 'excluded' }, { pattern: 'series:', kind: 'excluded' }]);
            const names = (await call('get', '/api/rank/tags?count=1000', bob).expect(200)).body.map(tag => tag.name);
            assert.ok(!names.includes('high-resolution') && !names.some(name => name.startsWith('series:')));
            await call('put', '/api/tags/high-resolution', bob).send({ name: 'hi-res' }).expect(200);
            assert.deepEqual(await rulesOf(bob), [{ pattern: 'hi-res', kind: 'excluded' }, { pattern: 'series:', kind: 'excluded' }]);
            for (const rules of ['-x', [{ pattern: '-x', kind: 'excluded' }], [{ pattern: 'a', kind: 'liked' }], [{ pattern: 'series:nier:', kind: 'content' }],
                [{ pattern: 'a', kind: 'content' }, { pattern: 'A', kind: 'identity' }], [{ pattern: 'a' }], [{ pattern: 'a', kind: 'content', extra: 1 }]]) {
                await call('put', '/api/rank/tag-kinds', bob).send({ rules }).expect(400);
            }
            await call('put', '/api/rank/tag-kinds', bob).send({ rules: [] }).expect(204);
        });

        it('lists each namespace on some media with its kind and where it came from', async () => {
            await db.run(`INSERT INTO Tags (name) VALUES ('chacter:unused')`);
            // on the video, so the matchup pool doesn't change
            await insertTagLink(db, video, 'vibe:calm');
            await call('put', '/api/rank/tag-kinds', carol).send({ rules: [{ pattern: 'source:', kind: 'excluded' }] }).expect(204);
            const { body } = await call('get', '/api/rank/tag-kinds', carol).expect(200);
            assert.deepEqual(body.rules, [{ pattern: 'source:', kind: 'excluded' }]);
            const byNamespace = Object.fromEntries(body.namespaces.map(row => [row.namespace, row]));
            assert.deepEqual(byNamespace.series, { namespace: 'series', kind: 'identity', source: 'default', tags: 3 });
            assert.deepEqual(byNamespace.meta, { namespace: 'meta', kind: 'excluded', source: 'default', tags: 3 });
            assert.deepEqual(byNamespace.source, { namespace: 'source', kind: 'excluded', source: 'rule', tags: 1 });
            assert.equal(byNamespace.null.kind, 'content');
            assert.equal(byNamespace.null.source, 'default');
            assert.deepEqual(byNamespace.vibe, { namespace: 'vibe', kind: 'content', source: 'fallback', tags: 1 });
            assert.equal(body.namespaces.at(-1).namespace, null, 'general tags come last');
            // a namespace whose only tags are on no media isn't listed
            assert.ok(!('chacter' in byNamespace));
            await db.run(`DELETE FROM Media_DisplayTags WHERE mediaID = ? AND tagID = (SELECT id FROM Tags WHERE name = 'vibe:calm')`, [video]);
            await call('put', '/api/rank/tag-kinds', carol).send({ rules: [] }).expect(204);
        });

        it('rebuilds on request, and reports agreement with ratings', async () => {
            await call('post', '/api/rank/rebuild', bob).expect(204);
            await call('patch', '/api/user/media', bob).send([{ mediaID: variant1, rating: 5 }, { mediaID: variant2, rating: 1 }]).expect(200);
            const { body } = await call('get', '/api/rank/agreement', bob).expect(200);
            assert.deepEqual(Object.keys(body).sort(), ['aboveModel', 'belowModel', 'correlation', 'items']);
            assert.equal(body.items, 2);
            assert.equal(body.correlation, null);
            await call('get', '/api/rank/agreement?count=x', bob).expect(400);
        });
    });

    describe('GET /media with rank', () => {
        let user: string;
        before(async () => {
            user = 'lenny_face';
            await call('post', '/api/rank/comparisons', user).send({ left: beidou, right: variant1, result: 'left' }).expect(201);
            await call('post', '/api/rank/comparisons', user).send({ left: beidou, right: variant2, result: 'left' }).expect(201);
        });

        it('sort=rank orders by rank score, unscored last, and include=rank adds rankScore', async () => {
            const body = (await call('get', '/api/media?sort=rank&include=rank', user).expect(200)).body.items;
            const scores = body.map(node => node.rankScore);
            assert.equal(body[0].id, beidou);
            const scored = scores.filter(score => score !== null);
            assert.deepEqual(scored, [...scored].sort((a, b) => b - a));
            assert.ok(scores.slice(scored.length).every(score => score === null), 'unscored media come last');
            assert.equal(body.find(node => node.id === roxanne).rankScore, null);
            // without include=rank there's no rankScore, even when sorting by it
            assert.ok(!('rankScore' in (await call('get', '/api/media?sort=rank&count=1', user).expect(200)).body.items[0]));
        });

        it('combines include=user,rank, and gives each user their own scores', async () => {
            const body = (await call('get', `/api/media?include=rank,user&${tagsQuery(['beidou'])}`, user).expect(200)).body.items;
            assert.ok(body[0].rankScore > 0);
            assert.ok('user' in body[0]);
            const other = (await call('get', `/api/media?include=rank&${tagsQuery(['beidou'])}`, carol).expect(200)).body.items;
            assert.notEqual(other[0].rankScore, body[0].rankScore);
        });

        it('works through a saved search and on GET /media/:id', async () => {
            const saved = await call('post', '/api/search', user).send({ name: 'By rank', query: { sort: 'rank' } }).expect(201);
            const viaSearch = (await call('get', `/api/search/${saved.body.id}/media?include=rank`, user).expect(200)).body.items;
            const direct = (await call('get', '/api/media?sort=rank&include=rank', user).expect(200)).body.items;
            assert.deepEqual(viaSearch, direct);
            const detail = (await call('get', `/api/media/${beidou}?include=rank`, user).expect(200)).body;
            assert.equal(detail.rankScore, direct[0].rankScore);
        });
    });
});

describe('/rank in single-user mode', () => {
    it('works without a token, as the default user', async () => {
        const { app, db } = await createTestApp();
        try {
            await request(app).get('/api/rank/comparisons').expect(200, []);
            await request(app).get('/api/rank/tag-kinds').expect(200).expect(res => assert.deepEqual(res.body.rules, []));
            await request(app).get('/api/rank/matchup').expect(409);
        } finally {
            await db.close();
        }
    });
});
