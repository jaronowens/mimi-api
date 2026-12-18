import * as fs from 'node:fs';
import * as path from 'node:path';
import { Directory } from '../service/startupService';

/*
 * Settings that say where the server's files are. Each can be set in the environment or in .env at the repo root
 * (npm start loads it; see .env.example). Relative paths resolve against the folder the server is started from.
 */

const DEFAULT_DATABASE_PATH = './db/media.sqlite3';
const DEFAULT_DIRECTORIES_FILE = './directories.json';

/* The SQLite database file: DATABASE_PATH, or db/media.sqlite3. */
const databasePathFromEnv = (env = process.env): string => env.DATABASE_PATH || DEFAULT_DATABASE_PATH;

/* The file listing the directories to serve: DIRECTORIES_FILE, or directories.json. */
const directoriesFileFromEnv = (env = process.env): string => env.DIRECTORIES_FILE || DEFAULT_DIRECTORIES_FILE;

/* Creates the folder the database file goes in, since SQLite creates the file but not its folder. */
const ensureDatabaseFolder = (databasePath: string): void => {
    if (databasePath === ':memory:') {
        return;
    }
    fs.mkdirSync(path.dirname(path.resolve(databasePath)), { recursive: true });
};

/*
 * Reads the directories file: a JSON array of { name, path } entries. Throws if the file is missing, isn't JSON,
 * or has the wrong shape, so the server stops at startup instead of serving nothing. Names are checked later, by
 * createApp and startup, which skip an invalid one with a message.
 */
const readDirectories = (file: string): Directory[] => {
    let text: string;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (err) {
        throw new Error(`Couldn't read the directories file ${path.resolve(file)} (DIRECTORIES_FILE): ${err.message}`);
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch (err) {
        throw new Error(`The directories file ${path.resolve(file)} isn't valid JSON: ${err.message}`);
    }
    const isDirectory = (entry: unknown): entry is Directory =>
        typeof entry === 'object' && entry !== null &&
        typeof (entry as Directory).name === 'string' && typeof (entry as Directory).path === 'string';
    if (!Array.isArray(parsed) || !parsed.every(isDirectory)) {
        throw new Error(`The directories file ${path.resolve(file)} must be a JSON array of { "name": string, "path": string } entries`);
    }
    return parsed.map(({ name, path }) => ({ name, path }));
};

export { databasePathFromEnv, directoriesFileFromEnv, ensureDatabaseFolder, readDirectories };
