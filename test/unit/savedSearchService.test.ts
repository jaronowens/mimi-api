import * as assert from 'node:assert/strict';
import { createTestDb, insertTestUser } from '../helpers';
import { createSearch, getSearch, renameTagInSavedSearches, renameNamespaceInSavedSearches } from '../../service/savedSearchService';
import { withTransaction } from '../../util/transaction';

describe('renameTagInSavedSearches', () => {
    let db, alice, bob;
    beforeEach(async () => {
        db = await createTestDb();
        alice = await insertTestUser(db, 'alice');
        bob = await insertTestUser(db, 'bob');
    });
    afterEach(async () => { await db.close(); });

    const create = async (user, name: string, query: Record<string, unknown>): Promise<number> =>
        (await createSearch(db, user, { name, query })).id;
    const queryOf = async (user, id: number) => (await getSearch(db, user, id)).query;
    /* Runs the rename the way renameOrMergeTag does, inside the caller's transaction. */
    const rename = (from: string, to: string) => withTransaction(db, () => renameTagInSavedSearches(db, from, to));

    it('rewrites plain terms', async () => {
        const id = await create(alice, 'plain', { tags: ['elf', 'sfw'] });
        await rename('elf', 'elves');
        assert.deepEqual(await queryOf(alice, id), { tags: ['elves', 'sfw'] });
    });

    it('rewrites negated terms and keeps the dash', async () => {
        const id = await create(alice, 'negated', { tags: ['-elf', 'sfw'] });
        await rename('elf', 'elves');
        assert.deepEqual(await queryOf(alice, id), { tags: ['-elves', 'sfw'] });
    });

    it('rewrites terms inside OR groups, plain and negated', async () => {
        const id = await create(alice, 'groups', { tags: [['elf', '-sfw'], ['x', '-elf'], 'y'] });
        await rename('elf', 'elves');
        assert.deepEqual(await queryOf(alice, id), { tags: [['elves', '-sfw'], ['x', '-elves'], 'y'] });
    });

    it('rewrites every search that uses the tag and leaves the others unchanged', async () => {
        const a = await create(alice, 'a', { tags: ['elf'], sort: 'picks' });
        const b = await create(alice, 'b', { tags: ['dwarf'], rating: '3-' });
        const c = await create(alice, 'c', { reaction: 'like' });
        await rename('elf', 'elves');
        assert.deepEqual(await queryOf(alice, a), { tags: ['elves'], sort: 'picks' });
        assert.deepEqual(await queryOf(alice, b), { tags: ['dwarf'], rating: '3-' });
        assert.deepEqual(await queryOf(alice, c), { reaction: 'like' });
    });

    it('rewrites other users\' searches too, since tags are global', async () => {
        const mine = await create(alice, 'mine', { tags: ['elf'] });
        const theirs = await create(bob, 'theirs', { tags: [['elf', 'orc']], name: 'x' });
        await rename('elf', 'elves');
        assert.deepEqual(await queryOf(alice, mine), { tags: ['elves'] });
        assert.deepEqual(await queryOf(bob, theirs), { name: 'x', tags: [['elves', 'orc']] });
    });

    it('does not match part of another tag\'s name', async () => {
        const id = await create(alice, 'partial', { tags: ['elf', 'elf king', 'self'] });
        await rename('elf', 'elves');
        assert.deepEqual(await queryOf(alice, id), { tags: ['elves', 'elf king', 'self'] });
    });

    it('leaves updatedAt alone, since the user did not edit the search', async () => {
        const id = await create(alice, 'stamp', { tags: ['elf'] });
        await db.run('UPDATE SavedSearches SET updatedAt = 12345 WHERE id = ?', [id]);
        await rename('elf', 'elves');
        assert.equal((await getSearch(db, alice, id)).updatedAt, 12345);
        assert.deepEqual(await queryOf(alice, id), { tags: ['elves'] });
    });

    describe('when the new name is already in the search (a merge)', () => {
        it('merges two AND terms that become the same into one', async () => {
            const id = await create(alice, 'dup', { tags: ['a', 'b'] });
            await rename('b', 'a');
            assert.deepEqual(await queryOf(alice, id), { tags: ['a'] });
        });

        it('removes the duplicate inside an OR group and keeps the others', async () => {
            const id = await create(alice, 'group', { tags: [['a', 'b', '-c']] });
            await rename('b', 'a');
            assert.deepEqual(await queryOf(alice, id), { tags: [['a', '-c']] });
        });

        it('collapses a group that ends up with one term into a bare string', async () => {
            const id = await create(alice, 'collapse', { tags: [['a', 'b'], 'z'] });
            await rename('b', 'a');
            assert.deepEqual(await queryOf(alice, id), { tags: ['a', 'z'] });
        });

        it('removes groups that become identical, whatever the order of their terms', async () => {
            const id = await create(alice, 'groups', { tags: [['a', '-c'], ['b', '-c'], ['-c', 'a']] });
            await rename('b', 'a');
            assert.deepEqual(await queryOf(alice, id), { tags: [['a', '-c']] });
        });

        it('keeps a plain and a negated term of the same name apart', async () => {
            const id = await create(alice, 'contradiction', { tags: ['a', '-b'] });
            await rename('b', 'a');
            assert.deepEqual(await queryOf(alice, id), { tags: ['a', '-a'] });
        });

        it('treats the same name negated and plain in one group as different terms', async () => {
            const id = await create(alice, 'mixed', { tags: [['a', '-b', 'b']] });
            await rename('b', 'a');
            assert.deepEqual(await queryOf(alice, id), { tags: [['a', '-a']] });
        });
    });

    it('does nothing when no search uses the tag, or there are no searches', async () => {
        await rename('elf', 'elves');
        const id = await create(alice, 'other', { tags: ['dwarf'] });
        const before = await db.get('SELECT * FROM SavedSearches WHERE id = ?', [id]);
        await rename('elf', 'elves');
        assert.deepEqual(await db.get('SELECT * FROM SavedSearches WHERE id = ?', [id]), before);
    });

    it('rolls back with the caller\'s transaction', async () => {
        const id = await create(alice, 'rollback', { tags: ['elf'] });
        await assert.rejects(withTransaction(db, async () => {
            await renameTagInSavedSearches(db, 'elf', 'elves');
            throw new Error('abort');
        }), /abort/);
        assert.deepEqual(await queryOf(alice, id), { tags: ['elf'] });
    });

    it('handles many searches', async () => {
        const ids: number[] = [];
        for (let i = 0; i < 60; i++) {
            ids.push(await create(i % 2 ? alice : bob, `search ${i}`, { tags: [`t${i}`, 'elf'] }));
        }
        await rename('elf', 'elves');
        for (const [i, id] of ids.entries()) {
            assert.deepEqual(await queryOf(i % 2 ? alice : bob, id), { tags: [`t${i}`, 'elves'] });
        }
    });
});

describe('saved searches with namespace and subtag terms (specs/20-tag-namespaces)', () => {
    let db, alice;
    beforeEach(async () => {
        db = await createTestDb();
        alice = await insertTestUser(db, 'alice');
    });
    afterEach(async () => { await db.close(); });

    const create = async (name: string, query: Record<string, unknown>): Promise<number> =>
        (await createSearch(db, alice, { name, query })).id;
    const queryOf = async (id: number) => (await getSearch(db, alice, id)).query;
    const renameTag = (from: string, to: string) => withTransaction(db, () => renameTagInSavedSearches(db, from, to));
    const renameNamespace = (from: string, to: string) => withTransaction(db, () => renameNamespaceInSavedSearches(db, from, to));

    it('stores wildcard terms normalized', async () => {
        const id = await create('w', { tags: [' Creator : * ', ['-* : Owler', 'x']] });
        assert.deepEqual(await queryOf(id), { tags: ['creator:*', ['-*:owler', 'x']] });
    });

    it('a tag rename leaves namespace and subtag terms alone', async () => {
        const id = await create('w', { tags: ['creator:*', '*:creator', 'creator'] });
        await renameTag('creator', 'maker');
        assert.deepEqual(await queryOf(id), { tags: ['creator:*', '*:creator', 'maker'] });
    });

    it('a namespace rename rewrites namespace terms, plain and negated, and nothing else', async () => {
        const id = await create('w', { tags: ['artist:*', ['-artist:*', 'artist:owler', '*:artist'], 'artist'] });
        await renameNamespace('artist', 'creator');
        assert.deepEqual(await queryOf(id), { tags: ['creator:*', ['-creator:*', 'artist:owler', '*:artist'], 'artist'] });
    });

    it('a namespace rename onto one already in the search de-duplicates', async () => {
        const id = await create('w', { tags: ['artist:*', 'creator:*', ['artist:*', 'creator:*', 'x']] });
        await renameNamespace('artist', 'creator');
        assert.deepEqual(await queryOf(id), { tags: ['creator:*', ['creator:*', 'x']] });
    });

    it('unknownTags reports namespace and subtag terms that match no tag', async () => {
        await db.run(`INSERT INTO Tags (name) VALUES ('creator:owler'), ('elf')`);
        const id = await create('w', { tags: ['creator:*', '-nobody:*', '*:owler', '*:nothing', 'elf', 'gone', '*:elf'] });
        assert.deepEqual((await getSearch(db, alice, id)).unknownTags, ['nobody:*', '*:nothing', 'gone']);
    });
});
