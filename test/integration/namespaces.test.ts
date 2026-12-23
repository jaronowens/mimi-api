import * as assert from 'node:assert/strict';
import request from 'supertest';
import { createTestApp, createMultiUserApp, insertTagLink, insertTestMedia, bearer } from '../helpers';

/* Tag namespaces (specs/20-tag-namespaces): GET /tags?namespace=, GET /namespaces and PUT /namespaces/:namespace. */

const nsPath = (namespace: string) => `/api/namespaces/${encodeURIComponent(namespace)}`;

/* An app with no fixture files, and media rows tagged by hand: `tags[i]` are the tags of the i-th row. */
const createNamespacedApp = async (tags: string[][]) => {
    const { app, db } = await createTestApp({ directories: [] });
    const ids = await insertTestMedia(db, tags.length);
    for (const [i, names] of tags.entries()) {
        for (const name of names) {
            await insertTagLink(db, ids[i], name);
        }
    }
    return { app, db, ids };
};

describe('GET /tags?namespace=', () => {
    let app, db;
    before(async () => {
        ({ app, db } = await createNamespacedApp([
            ['creator:owler', 'creator:incase', 'series:nier:automata', 'owler', ':)'],
            ['character:2b', 'elf'],
        ]));
    });
    after(async () => { await db.close(); });

    it('lists only the tags in the namespace, normalized like a name', async () => {
        await request(app).get('/api/tags?namespace=creator').expect(200, ['creator:incase', 'creator:owler']);
        await request(app).get('/api/tags?namespace=%20Creator%20').expect(200, ['creator:incase', 'creator:owler']);
        await request(app).get('/api/tags?namespace=series').expect(200, ['series:nier:automata']);
    });

    it('lists the tags with no namespace for an empty value, a leading colon included', async () => {
        await request(app).get('/api/tags?namespace=').expect(200, [':)', 'elf', 'owler']);
    });

    it('answers [] for a namespace no tag has, and lists everything without the parameter', async () => {
        await request(app).get('/api/tags?namespace=nobody').expect(200, []);
        const all = (await request(app).get('/api/tags').expect(200)).body;
        assert.equal(all.length, 7);
    });

    it('answers 400 for more than one value', async () => {
        await request(app).get('/api/tags?namespace=a&namespace=b').expect(400);
    });
});

describe('GET /namespaces', () => {
    let app, db;
    before(async () => {
        ({ app, db } = await createNamespacedApp([
            ['creator:owler', 'creator:incase', 'elf'],
            ['creator:owler'],
            ['series:nier:automata', ':)'],
            ['owler'],
        ]));
        // a tag with no media still counts as a tag in its namespace
        await db.run(`INSERT INTO Tags (name) VALUES ('meta:unused')`);
        // an unmounted item still counts
        await db.run('UPDATE Media SET isMounted = 0 WHERE id = (SELECT MAX(id) FROM Media)');
        const [unmounted] = await insertTestMedia(db, 1);
        await db.run('UPDATE Media SET isMounted = 0 WHERE id = ?', [unmounted]);
        await insertTagLink(db, unmounted, 'meta:gone');
    });
    after(async () => { await db.close(); });

    it('lists every namespace in use, sorted, with tag and distinct media counts', async () => {
        await request(app).get('/api/namespaces').expect(200, [
            { namespace: 'creator', tagCount: 2, mediaCount: 2 },
            { namespace: 'meta', tagCount: 2, mediaCount: 1 },
            { namespace: 'series', tagCount: 1, mediaCount: 1 },
        ]);
    });

    it('answers [] when no tag has a namespace', async () => {
        const empty = await createNamespacedApp([['elf']]);
        try {
            await request(empty.app).get('/api/namespaces').expect(200, []);
        } finally {
            await empty.db.close();
        }
    });
});

describe('PUT /namespaces/:namespace', () => {
    let app, db, ids: number[], userID: number;
    beforeEach(async () => {
        ({ app, db, ids } = await createNamespacedApp([
            ['artist:owler', 'artist:incase', 'elf'],
            ['creator:incase', 'creator:legoman'],
            ['artist:incase', 'creator:incase'],
            ['series:x'],
        ]));
        ({ id: userID } = await db.get('SELECT id FROM Users ORDER BY id LIMIT 1'));
    });
    afterEach(async () => { await db.close(); });

    const rename = (from: string, to: unknown) => request(app).put(nsPath(from)).send({ name: to });
    const tagsOf = async (mediaID: number) => (await request(app).get(`/api/media/${mediaID}`).expect(200)).body.tags;

    it('renames each tag, merging those whose new name exists, and reports the counts', async () => {
        await rename('artist', 'Creator').expect(200, { namespace: 'creator', renamed: 1, merged: 1, skipped: 0 });
        await request(app).get('/api/tags?namespace=artist').expect(200, []);
        await request(app).get('/api/tags?namespace=creator').expect(200, ['creator:incase', 'creator:legoman', 'creator:owler']);
        assert.deepEqual(await tagsOf(ids[0]), ['creator:incase', 'creator:owler', 'elf']);
        assert.deepEqual(await tagsOf(ids[2]), ['creator:incase']);
        await request(app).get(`/api/tags/${encodeURIComponent('creator:incase')}`).expect(200, { name: 'creator:incase', count: 3 });
    });

    it('moves the rank tag rule, and keeps the one the user already has', async () => {
        await db.run(`INSERT INTO RankTagRules (userID, pattern, kind) VALUES (?, 'artist:', 'excluded'), (?, 'artist:owler', 'content')`,
            [userID, userID]);
        await rename('artist', 'creator').expect(200);
        const rules = (await request(app).get('/api/rank/tag-kinds').expect(200)).body.rules;
        assert.deepEqual(rules, [{ pattern: 'creator:', kind: 'excluded' }, { pattern: 'creator:owler', kind: 'content' }]);
        assert.equal((await db.get('SELECT stale FROM RankState WHERE userID = ?', [userID]))?.stale, 1);

        await db.run(`INSERT INTO Tags (name) VALUES ('series:y')`);
        await db.run(`INSERT INTO RankTagRules (userID, pattern, kind) VALUES (?, 'series:', 'identity')`, [userID]);
        await rename('creator', 'series').expect(200);
        const after = (await request(app).get('/api/rank/tag-kinds').expect(200)).body.rules;
        assert.deepEqual(after, [{ pattern: 'series:', kind: 'identity' }, { pattern: 'series:owler', kind: 'content' }]);
    });

    it('marks users whose comparisons involve a merged tag for a rebuild', async () => {
        await db.run('INSERT INTO RankState (userID, modelVersion, stale) VALUES (?, 1, 0)', [userID]);
        await db.run(`INSERT INTO Comparisons (userID, leftMediaID, rightMediaID, result, createdAt) VALUES (?, ?, ?, 'left', 0)`,
            [userID, ids[1], ids[3]]);
        await rename('artist', 'creator').expect(200);
        assert.equal((await db.get('SELECT stale FROM RankState WHERE userID = ?', [userID])).stale, 1);
    });

    it('rewrites saved searches: namespace terms and exact terms in it', async () => {
        const created = await request(app).post('/api/search')
            .send({ name: 'Artists', query: { tags: ['artist:*', ['-artist:*', 'artist:owler', '*:artist'], 'artist:incase'] } }).expect(201);
        await rename('artist', 'creator').expect(200);
        const { body } = await request(app).get(`/api/search/${created.body.id}`).expect(200);
        assert.deepEqual(body.query, { tags: ['creator:*', ['-creator:*', 'creator:owler', '*:artist'], 'creator:incase'] });
        assert.deepEqual(body.unknownTags, ['*:artist']);
    });

    it('answers 404 for a namespace no tag has, and 400 for a bad new name', async () => {
        await rename('nobody', 'creator').expect(404);
        for (const bad of ['', '   ', 'a:b', 'a*', '-a', 'artist', ' Artist ', 3, null]) {
            await rename('artist', bad).expect(400);
        }
        await request(app).put(nsPath('artist')).send({}).expect(400);
        await request(app).get('/api/tags?namespace=artist').expect(200, ['artist:incase', 'artist:owler']);
    });

    it('rolls everything back when a rename fails partway', async () => {
        await db.run(`CREATE TRIGGER fail_rename BEFORE UPDATE ON Tags WHEN NEW.name = 'creator:owler'
            BEGIN SELECT RAISE(ABORT, 'boom'); END`);
        const created = await request(app).post('/api/search').send({ name: 'A', query: { tags: ['artist:*'] } }).expect(201);
        await rename('artist', 'creator').expect(500);
        await request(app).get('/api/tags?namespace=artist').expect(200, ['artist:incase', 'artist:owler']);
        assert.deepEqual(await tagsOf(ids[2]), ['artist:incase', 'creator:incase']);
        assert.deepEqual((await request(app).get(`/api/search/${created.body.id}`).expect(200)).body.query, { tags: ['artist:*'] });
    });
});

describe('/namespaces while the database is starting', () => {
    it('answers 503', async () => {
        const { app, db } = await createTestApp({ directories: [], ready: new Promise(() => {}) });
        try {
            await request(app).get('/api/namespaces').expect(503);
        } finally {
            await db.close();
        }
    });
});

describe('/namespaces and the token', () => {
    let app, db, tokens: Record<string, string>;
    before(async () => {
        ({ app, db, tokens } = await createMultiUserApp({ directories: [] }));
        await db.run(`INSERT INTO Tags (name) VALUES ('artist:owler')`);
    });
    after(async () => { await db.close(); });

    it('answers 401 without a token, and changes nothing', async () => {
        await request(app).get('/api/namespaces').expect(401);
        await request(app).put('/api/namespaces/artist').send({ name: 'creator' }).expect(401);
        const token = bearer(Object.values(tokens)[0]);
        await request(app).get('/api/namespaces').set('Authorization', token)
            .expect(200, [{ namespace: 'artist', tagCount: 1, mediaCount: 0 }]);
    });
});
