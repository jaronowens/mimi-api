import * as assert from 'node:assert/strict';
import request from 'supertest';
import { randomBytes } from 'node:crypto';
import {
    createTestApp, createMultiUserApp, insertMountedTestMedia, insertLoanedTestMedia, insertTagLink, tagsQuery,
} from '../helpers';
import { FakeHydrus } from '../helpers/fakeHydrus';

const KEY = 'ab'.repeat(32);

/* GET /tags?search= with the given query string (already encoded where needed). */
const suggest = (app, query: string, status = 200) => request(app).get(`/api/tags?${query}`).expect(status);

/* `search` encoded for a URL. */
const search = (text: string) => `search=${encodeURIComponent(text)}`;

/* An unmounted Media row with no file anywhere (GET /media/unmounted lists it). */
const insertUnmountedMedia = async (db): Promise<number> => {
    const { lastID } = await db.run(
        `INSERT INTO Media (type, isMounted, imageHash) VALUES ('Local', 0, ?)`, [randomBytes(32).toString('hex')]
    );
    return lastID;
};

/* Links each of `ids` to the tag `name`. */
const tagAll = async (db, ids: number[], name: string) => {
    for (const id of ids) {
        await insertTagLink(db, id, name);
    }
};

/* `total` from GET /media for one exact tag. */
const mediaTotal = async (app, tag: string): Promise<number> =>
    (await request(app).get(`/api/media?${tagsQuery([tag])}`).expect(200)).body.total;

/* specs/21-tag-suggestions */
describe('GET /tags?search= (tag suggestions)', () => {
    let app, db, fake: FakeHydrus;

    beforeEach(async () => {
        fake = new FakeHydrus();
        // no fixture files: every row is seeded by hand, so counts are exact
        ({ app, db } = await createTestApp({ hydrus: fake, directories: [] }));
    });
    afterEach(async () => {
        await app.locals.hydrusSync.whenIdle();
        await db.close();
    });

    const connect = () => request(app).put('/api/hydrus').send({ accessKey: KEY }).expect(201);

    describe('matching', () => {
        it('matches the text anywhere in the name, answering { name, count }', async () => {
            const [a, b] = await insertMountedTestMedia(db, 2);
            await tagAll(db, [a, b], 'elf');
            await tagAll(db, [a], 'bookshelf');
            await tagAll(db, [b], 'dwarf');
            const res = await suggest(app, search('elf'));
            assert.deepEqual(res.body, [{ name: 'elf', count: 2 }, { name: 'bookshelf', count: 1 }]);
        });

        it('normalizes the text like a tag name', async () => {
            const [a] = await insertMountedTestMedia(db, 1);
            await tagAll(db, [a], 'creator:owler');
            for (const text of ['Creator : Ow', '  CREATOR:OW  ', 'creator:ow']) {
                const res = await suggest(app, search(text));
                assert.deepEqual(res.body.map(s => s.name), ['creator:owler'], text);
            }
        });

        it('matches %, _ and * literally', async () => {
            const [a] = await insertMountedTestMedia(db, 1);
            await tagAll(db, [a], '100%');
            await tagAll(db, [a], 'a_b');
            await tagAll(db, [a], 'star*');
            await tagAll(db, [a], 'plain');
            assert.deepEqual((await suggest(app, search('%'))).body.map(s => s.name), ['100%']);
            assert.deepEqual((await suggest(app, search('_'))).body.map(s => s.name), ['a_b']);
            assert.deepEqual((await suggest(app, search('*'))).body.map(s => s.name), ['star*']);
        });

        it('answers [] when nothing matches', async () => {
            const [a] = await insertMountedTestMedia(db, 1);
            await tagAll(db, [a], 'elf');
            assert.deepEqual((await suggest(app, search('dragon'))).body, []);
        });
    });

    describe('order', () => {
        it('puts a name prefix first, then a subtag prefix, then any other match', async () => {
            const ids = await insertMountedTestMedia(db, 5);
            await tagAll(db, ids.slice(0, 1), 'owl');
            await tagAll(db, ids.slice(0, 2), 'creator:owler');
            // more media than either, but only a match in the middle
            await tagAll(db, ids, 'growl');
            const res = await suggest(app, search('owl'));
            assert.deepEqual(res.body, [
                { name: 'owl', count: 1 },
                { name: 'creator:owler', count: 2 },
                { name: 'growl', count: 5 },
            ]);
        });

        it('orders within a tier by count, highest first, then by name', async () => {
            const ids = await insertMountedTestMedia(db, 3);
            await tagAll(db, ids.slice(0, 1), 'elf b');
            await tagAll(db, ids.slice(0, 1), 'elf a');
            await tagAll(db, ids, 'elf ears');
            const res = await suggest(app, search('elf'));
            assert.deepEqual(res.body.map(s => s.name), ['elf ears', 'elf a', 'elf b']);
        });

        it('treats a tag with no namespace as having no subtag tier', async () => {
            const [a] = await insertMountedTestMedia(db, 1);
            // a leading colon means no namespace (specs/20-tag-namespaces), so this is a tier-3 match for "x"
            await tagAll(db, [a], ':x');
            await tagAll(db, [a], 'meta:x');
            const res = await suggest(app, search('x'));
            assert.deepEqual(res.body.map(s => s.name), ['meta:x', ':x']);
        });
    });

    describe('counts', () => {
        it('leaves out unmounted media, and tags only they have', async () => {
            const [mounted] = await insertMountedTestMedia(db, 1);
            const unmounted = await insertUnmountedMedia(db);
            await tagAll(db, [mounted, unmounted], 'elf');
            await tagAll(db, [unmounted], 'elf queen');
            const res = await suggest(app, search('elf'));
            assert.deepEqual(res.body, [{ name: 'elf', count: 1 }]);
        });

        it('leaves out a tag with no links at all', async () => {
            await db.run(`INSERT INTO Tags (name) VALUES ('elf')`);
            assert.deepEqual((await suggest(app, search('elf'))).body, []);
        });

        it('counts loaned media only while Hydrus is connected', async () => {
            const [mounted] = await insertMountedTestMedia(db, 1);
            const loaned = (await insertLoanedTestMedia(db, 2)).map(row => row.id);
            const [gone] = (await insertLoanedTestMedia(db, 1, { inHydrus: false })).map(row => row.id);
            await tagAll(db, [mounted, ...loaned, gone], 'elf');
            await tagAll(db, loaned, 'elf ears');

            assert.deepEqual((await suggest(app, search('elf'))).body, [{ name: 'elf', count: 1 }]);
            await connect();
            // the row Hydrus no longer has stays uncounted
            assert.deepEqual((await suggest(app, search('elf'))).body, [
                { name: 'elf', count: 3 },
                { name: 'elf ears', count: 2 },
            ]);
        });

        it('matches GET /media\'s total for the same tag, connected or not', async () => {
            const mounted = await insertMountedTestMedia(db, 2);
            const loaned = (await insertLoanedTestMedia(db, 3)).map(row => row.id);
            const unmounted = await insertUnmountedMedia(db);
            await tagAll(db, [...mounted, ...loaned, unmounted], 'elf');

            const check = async (label: string) => {
                const [suggestion] = (await suggest(app, search('elf'))).body;
                assert.equal(suggestion.count, await mediaTotal(app, 'elf'), label);
            };
            await check('disconnected');
            await connect();
            await check('connected');
        });
    });

    describe('namespace', () => {
        beforeEach(async () => {
            const [a] = await insertMountedTestMedia(db, 1);
            await tagAll(db, [a], 'creator:owler');
            await tagAll(db, [a], 'artist:owler');
            await tagAll(db, [a], 'owlbear');
        });

        it('searches one namespace', async () => {
            const res = await suggest(app, `namespace=creator&${search('ow')}`);
            assert.deepEqual(res.body.map(s => s.name), ['creator:owler']);
        });

        it('searches the tags with no namespace for an empty namespace', async () => {
            const res = await suggest(app, `namespace=&${search('ow')}`);
            assert.deepEqual(res.body.map(s => s.name), ['owlbear']);
        });

        it('normalizes the namespace', async () => {
            const res = await suggest(app, `namespace=Creator&${search('ow')}`);
            assert.deepEqual(res.body.map(s => s.name), ['creator:owler']);
        });
    });

    describe('count', () => {
        beforeEach(async () => {
            const [a] = await insertMountedTestMedia(db, 1);
            for (let i = 0; i < 120; i++) {
                await insertTagLink(db, a, `tag ${String(i).padStart(3, '0')}`);
            }
        });

        it('answers 10 by default', async () => {
            assert.equal((await suggest(app, search('tag'))).body.length, 10);
        });

        it('accepts 1 and 100', async () => {
            assert.equal((await suggest(app, `${search('tag')}&count=1`)).body.length, 1);
            assert.equal((await suggest(app, `${search('tag')}&count=100`)).body.length, 100);
        });

        it('answers 400 for 0, 101, a non-number, a fraction and a repeat', async () => {
            for (const count of ['count=0', 'count=101', 'count=abc', 'count=1.5', 'count=5&count=6', 'count=']) {
                const res = await suggest(app, `${search('tag')}&${count}`, 400);
                assert.match(res.body.error, /count/, count);
            }
        });
    });

    describe('errors', () => {
        it('answers 400 for an empty search', async () => {
            for (const query of ['search=', 'search=%20%20']) {
                const res = await suggest(app, query, 400);
                assert.match(res.body.error, /search can't be empty/, query);
            }
        });

        it('answers 400 for a repeated search', async () => {
            const res = await suggest(app, 'search=a&search=b', 400);
            assert.match(res.body.error, /search must be a single string/);
        });

        it('answers 400 for count without search', async () => {
            const res = await suggest(app, 'count=5', 400);
            assert.match(res.body.error, /count needs search/);
        });
    });

    describe('without search', () => {
        it('lists every tag name as before, including unused ones', async () => {
            const [a] = await insertMountedTestMedia(db, 1);
            await tagAll(db, [a], 'elf');
            await tagAll(db, [a], 'creator:owler');
            await db.run(`INSERT INTO Tags (name) VALUES ('unused')`);
            assert.deepEqual((await request(app).get('/api/tags').expect(200)).body, ['creator:owler', 'elf', 'unused']);
            assert.deepEqual((await request(app).get('/api/tags?namespace=creator').expect(200)).body, ['creator:owler']);
        });
    });
});

describe('GET /tags?search= in multi-user mode', () => {
    let app, db;
    before(async () => { ({ app, db } = await createMultiUserApp()); });
    after(async () => { await db.close(); });

    it('answers 401 without a token', async () => {
        await request(app).get('/api/tags?search=elf').expect(401);
    });
});
