import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { databasePathFromEnv, directoriesFileFromEnv, ensureDatabaseFolder, readDirectories } from '../../util/config';

describe('config', () => {
    let tmp: string;
    beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mimi-config-')); });
    afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

    const write = (name: string, text: string): string => {
        const file = path.join(tmp, name);
        fs.writeFileSync(file, text);
        return file;
    };

    describe('databasePathFromEnv', () => {
        it('uses DATABASE_PATH, or db/media.sqlite3 when unset or empty', () => {
            assert.equal(databasePathFromEnv({ DATABASE_PATH: 'D:/scratch/test.sqlite3' }), 'D:/scratch/test.sqlite3');
            assert.equal(databasePathFromEnv({}), './db/media.sqlite3');
            assert.equal(databasePathFromEnv({ DATABASE_PATH: '' }), './db/media.sqlite3');
        });
    });

    describe('directoriesFileFromEnv', () => {
        it('uses DIRECTORIES_FILE, or directories.json when unset', () => {
            assert.equal(directoriesFileFromEnv({ DIRECTORIES_FILE: 'scratch-directories.json' }), 'scratch-directories.json');
            assert.equal(directoriesFileFromEnv({}), './directories.json');
        });
    });

    describe('ensureDatabaseFolder', () => {
        it('creates missing parent folders, and leaves existing ones alone', () => {
            const databasePath = path.join(tmp, 'a', 'b', 'media.sqlite3');
            ensureDatabaseFolder(databasePath);
            assert.ok(fs.statSync(path.join(tmp, 'a', 'b')).isDirectory());
            ensureDatabaseFolder(databasePath);
            assert.equal(fs.existsSync(databasePath), false);
        });

        it('does nothing for :memory:', () => {
            assert.doesNotThrow(() => ensureDatabaseFolder(':memory:'));
        });
    });

    describe('readDirectories', () => {
        it('reads { name, path } entries and drops other keys', () => {
            const file = write('dirs.json', JSON.stringify([{ name: 'pics', path: 'C:/pics', note: 'x' }]));
            assert.deepEqual(readDirectories(file), [{ name: 'pics', path: 'C:/pics' }]);
        });

        it('accepts an empty list', () => {
            assert.deepEqual(readDirectories(write('dirs.json', '[]')), []);
        });

        it('throws on a missing file, naming DIRECTORIES_FILE', () => {
            assert.throws(() => readDirectories(path.join(tmp, 'nope.json')), /Couldn't read the directories file .*nope\.json \(DIRECTORIES_FILE\)/);
        });

        it('throws on invalid JSON', () => {
            assert.throws(() => readDirectories(write('dirs.json', '[{')), /isn't valid JSON/);
        });

        it('throws on the wrong shape', () => {
            for (const text of ['{}', '[{"name":"pics"}]', '[{"name":1,"path":"C:/pics"}]', '[null]']) {
                assert.throws(() => readDirectories(write('dirs.json', text)), /must be a JSON array/, text);
            }
        });
    });
});
