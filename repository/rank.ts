/*
 * Tag ranking tables (specs/trueskill): Comparisons, TagAffinities, RankTagRules and RankState. Plain SQL with every
 * value bound; only fixed SQL text is interpolated. None of these open a transaction: service/rankService.ts runs
 * writes inside withTransaction.
 */
import { chunk } from '../util/chunk';
import { Affinity, ComparisonResult, TagRule } from '../entity/rank';
import { DEFAULT_KINDS, IDENTITY_WEIGHT, SCORE_PADDING, TagKind } from '../service/rankModel';

type ComparisonRow = {
    id: number,
    userID: number,
    leftMediaID: number,
    rightMediaID: number,
    result: ComparisonResult,
    createdAt: number,
};

type TagOrder = 'confident' | 'affinity' | 'uncertain';

/* A media item's eligible tag IDs, by kind (specs/25-tag-kinds). */
type KindedTags = { content: number[], identity: number[] };

/*
 * Tag kinds in SQL (specs/25-tag-kinds). service/rankModel.ts resolveKind is the same rule in TypeScript; the two must
 * stay in step. A query joins kindJoins for a Tags alias, then reads kindExpr for it:
 *   kindJoins('t') binds the user twice: the rule naming the tag exactly, and the rule for its namespace (`series:`).
 *   kindExpr('t') is the first of those, Mimi's default for the namespace, then 'content'.
 * The defaults' CASE is fixed text built from DEFAULT_KINDS, never from a request. Both joins use RankTagRules' primary key.
 */
const DEFAULT_KINDS_ENTRIES = Object.entries(DEFAULT_KINDS);
for (const [namespace, kind] of DEFAULT_KINDS_ENTRIES) {
    // they're interpolated, so make sure they can't break out of the string literal
    if (!/^[a-z]+$/.test(namespace) || !/^[a-z]+$/.test(kind)) {
        throw new Error(`DEFAULT_KINDS entries must be lowercase letters: ${namespace} -> ${kind}`);
    }
}
const defaultKindSQL = (namespaceExpr: string): string =>
    `CASE ${namespaceExpr} ${DEFAULT_KINDS_ENTRIES.map(([namespace, kind]) => `WHEN '${namespace}' THEN '${kind}'`).join(' ')} END`;

const kindJoins = (tagAlias: string): string => `
    LEFT JOIN RankTagRules ${tagAlias}_rx ON ${tagAlias}_rx.userID = ? AND ${tagAlias}_rx.pattern = ${tagAlias}.name
    LEFT JOIN RankTagRules ${tagAlias}_rn ON ${tagAlias}_rn.userID = ? AND ${tagAlias}_rn.pattern = ${tagAlias}.namespace || ':'`;

const kindExpr = (tagAlias: string): string =>
    `COALESCE(${tagAlias}_rx.kind, ${tagAlias}_rn.kind, ${defaultKindSQL(`${tagAlias}.namespace`)}, 'content')`;

/*
 * A media item's rank score: the padded mean affinity of its content tags, plus IDENTITY_WEIGHT times that of its
 * identity tags (specs/25-tag-kinds). A padded mean divides by the tag count + SCORE_PADDING, so a score resting on few
 * tags stays near 0. A tag with no affinity counts as 0 (neutral), and a kind the item has no tags of
 * adds 0. NULL when none of its non-excluded tags has an affinity. `mediaExpr` is fixed SQL naming the media ID. Binds
 * the user three times (rankScoreParams). The one definition of the rank score: GET /media and agreement use it.
 */
const rankScoreSQL = (mediaExpr: string): string => {
    const kind = kindExpr('rt');
    const paddedMean = (k: TagKind) => `COALESCE(
        SUM(CASE WHEN ${kind} = '${k}' THEN COALESCE(ta.mu, 0.0) END) / (SUM(CASE WHEN ${kind} = '${k}' THEN 1.0 END) + ${SCORE_PADDING}), 0.0)`;
    return `(
    SELECT CASE WHEN COUNT(ta.tagID) > 0 THEN ${paddedMean('content')} + ${IDENTITY_WEIGHT} * ${paddedMean('identity')} END
    FROM Media_DisplayTags rmt
    JOIN Tags rt ON rt.id = rmt.tagID
    ${kindJoins('rt')}
    LEFT JOIN TagAffinities ta ON ta.userID = ? AND ta.tagID = rmt.tagID
    WHERE rmt.mediaID = ${mediaExpr} AND ${kind} <> 'excluded')`;
}

/* The parameters rankScoreSQL binds, in order. */
const rankScoreParams = (userID: number): number[] => [userID, userID, userID];

const placeholders = (items: unknown[]): string => items.map(() => '?').join(', ');

// Comparisons

const insertComparison = async (db, userID: number, left: number, right: number, result: ComparisonResult, now: number): Promise<number> => {
    const { lastID } = await db.run(
        'INSERT INTO Comparisons (userID, leftMediaID, rightMediaID, result, createdAt) VALUES (?, ?, ?, ?, ?)',
        [userID, left, right, result, now]
    );
    return lastID;
}

const getComparison = async (db, id: number): Promise<ComparisonRow | undefined> => {
    return db.get('SELECT * FROM Comparisons WHERE id = ?', [id]);
}

/* The user's newest `count` comparisons, newest first. */
const getRecentComparisons = async (db, userID: number, count: number): Promise<ComparisonRow[]> => {
    return db.all('SELECT * FROM Comparisons WHERE userID = ? ORDER BY id DESC LIMIT ?', [userID, count]);
}

/* Every comparison of the user in replay order: oldest first. */
const getAllComparisons = async (db, userID: number): Promise<ComparisonRow[]> => {
    return db.all('SELECT * FROM Comparisons WHERE userID = ? ORDER BY id', [userID]);
}

const deleteComparison = async (db, id: number): Promise<void> => {
    await db.run('DELETE FROM Comparisons WHERE id = ?', [id]);
}

/* The media the user has compared `mediaID` with, on either side. */
const getComparedWith = async (db, userID: number, mediaID: number): Promise<Set<number>> => {
    const rows = await db.all(
        `SELECT rightMediaID AS other FROM Comparisons WHERE userID = ? AND leftMediaID = ?
         UNION SELECT leftMediaID FROM Comparisons WHERE userID = ? AND rightMediaID = ?`,
        [userID, mediaID, userID, mediaID]
    );
    return new Set(rows.map(row => row.other));
}

/* How many of the user's comparisons each media item is in, either side. Media in none are left out. */
const getExposure = async (db, userID: number): Promise<Map<number, number>> => {
    const rows = await db.all(
        `SELECT mediaID, COUNT(*) AS n FROM (
             SELECT leftMediaID AS mediaID FROM Comparisons WHERE userID = ?
             UNION ALL SELECT rightMediaID FROM Comparisons WHERE userID = ?)
         GROUP BY mediaID`,
        [userID, userID]
    );
    return new Map(rows.map(row => [row.mediaID, row.n]));
}

/* How many media in the library each of `tagIDs` is on. Tags on none are left out. */
const getTagMediaCounts = async (db, tagIDs: number[]): Promise<Map<number, number>> => {
    const counts = new Map<number, number>();
    for (const ids of chunk(tagIDs)) {
        const rows = await db.all(
            `SELECT tagID, COUNT(*) AS n FROM Media_DisplayTags WHERE tagID IN (${placeholders(ids)}) GROUP BY tagID`,
            ids
        );
        rows.forEach(row => counts.set(row.tagID, row.n));
    }
    return counts;
}

/* The users with a comparison that has any of `mediaIDs` on either side. */
const getUserIDsComparingMedia = async (db, mediaIDs: number[]): Promise<number[]> => {
    const users = new Set<number>();
    for (const ids of chunk(mediaIDs)) {
        const rows = await db.all(
            `SELECT DISTINCT userID FROM Comparisons
             WHERE leftMediaID IN (${placeholders(ids)}) OR rightMediaID IN (${placeholders(ids)})`,
            [...ids, ...ids]
        );
        rows.forEach(row => users.add(row.userID));
    }
    return [...users];
}

/* The users with a comparison where either item has a tag in `namespace`. */
const getUserIDsComparingNamespace = async (db, namespace: string): Promise<number[]> => {
    const rows = await db.all(
        `SELECT DISTINCT c.userID FROM Comparisons c
         WHERE EXISTS (SELECT 1 FROM Media_DisplayTags mt JOIN Tags t ON t.id = mt.tagID
                       WHERE t.namespace = ? AND mt.mediaID IN (c.leftMediaID, c.rightMediaID))`,
        [namespace]
    );
    return rows.map(row => row.userID);
}

/* The users with a comparison where either item has any of `tagIDs`. Call before the tag's links change. */
const getUserIDsComparingTags = async (db, tagIDs: number[]): Promise<number[]> => {
    const rows = await db.all(
        `SELECT DISTINCT c.userID FROM Comparisons c
         WHERE EXISTS (SELECT 1 FROM Media_DisplayTags mt
                       WHERE mt.tagID IN (${placeholders(tagIDs)}) AND mt.mediaID IN (c.leftMediaID, c.rightMediaID))`,
        tagIDs
    );
    return rows.map(row => row.userID);
}

/*
 * Points every comparison at `fromID` at `toID` instead, for a media merge. Comparisons between the two would compare
 * the survivor with itself, so they're deleted first (the CHECK would refuse the update otherwise).
 */
const repointComparisons = async (db, fromID: number, toID: number): Promise<void> => {
    await db.run(
        `DELETE FROM Comparisons
         WHERE (leftMediaID = ? AND rightMediaID = ?) OR (leftMediaID = ? AND rightMediaID = ?)`,
        [fromID, toID, toID, fromID]
    );
    await db.run('UPDATE Comparisons SET leftMediaID = ? WHERE leftMediaID = ?', [toID, fromID]);
    await db.run('UPDATE Comparisons SET rightMediaID = ? WHERE rightMediaID = ?', [toID, fromID]);
}

// Affinities

/* The user's affinities by tag ID: for `tagIDs`, or all of them when it's left out. */
const getAffinities = async (db, userID: number, tagIDs?: number[]): Promise<Map<number, Affinity>> => {
    const toMap = (rows) => new Map<number, Affinity>(
        rows.map(row => [row.tagID, { mu: row.mu, sigma: row.sigma, comparisons: row.comparisons }])
    );
    if (tagIDs === undefined) {
        return toMap(await db.all('SELECT tagID, mu, sigma, comparisons FROM TagAffinities WHERE userID = ?', [userID]));
    }
    const rows: { tagID: number, mu: number, sigma: number, comparisons: number }[] = [];
    for (const ids of chunk(tagIDs)) {
        rows.push(...await db.all(
            `SELECT tagID, mu, sigma, comparisons FROM TagAffinities WHERE userID = ? AND tagID IN (${placeholders(ids)})`,
            [userID, ...ids]
        ));
    }
    return toMap(rows);
}

/* Writes the given affinities, creating or replacing each row. */
const upsertAffinities = async (db, userID: number, affinities: Map<number, Affinity>, tagIDs: number[]): Promise<void> => {
    for (const tagID of tagIDs) {
        const a = affinities.get(tagID);
        if (!a) {
            throw new Error(`No affinity to write for tag ${tagID}`);
        }
        await db.run(
            `INSERT INTO TagAffinities (userID, tagID, mu, sigma, comparisons) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (userID, tagID) DO UPDATE SET mu = excluded.mu, sigma = excluded.sigma, comparisons = excluded.comparisons`,
            [userID, tagID, a.mu, a.sigma, a.comparisons]
        );
    }
}

const deleteAffinitiesForUser = async (db, userID: number): Promise<void> => {
    await db.run('DELETE FROM TagAffinities WHERE userID = ?', [userID]);
}

const deleteAffinitiesForTag = async (db, tagID: number): Promise<void> => {
    await db.run('DELETE FROM TagAffinities WHERE tagID = ?', [tagID]);
}

/* Fixed ORDER BY text per order, so nothing from the request is interpolated. Ties by name. */
const TAG_ORDER: Record<TagOrder, [string, string]> = {
    // [highest first, reversed]
    confident: ['(ta.mu - 3 * ta.sigma) DESC, t.name', '(ta.mu - 3 * ta.sigma) ASC, t.name'],
    affinity: ['ta.mu DESC, t.name', 'ta.mu ASC, t.name'],
    uncertain: ['ta.sigma DESC, t.name', 'ta.sigma ASC, t.name'],
};

/*
 * GET /rank/tags: the user's eligible tags that have an affinity, with their kind, in `order`, at most `count`. With
 * `kind`, only tags of that kind. Excluded tags never appear.
 */
const listAffinities = async (db, userID: number, order: TagOrder, reverse: boolean, count: number, kind?: TagKind) => {
    return db.all(
        `SELECT t.name AS name, ta.mu AS mu, ta.sigma AS sigma, ta.comparisons AS comparisons, ${kindExpr('t')} AS kind
         FROM TagAffinities ta JOIN Tags t ON t.id = ta.tagID
         ${kindJoins('t')}
         WHERE ta.userID = ? AND ${kindExpr('t')} <> 'excluded' ${kind ? `AND ${kindExpr('t')} = ?` : ''}
         ORDER BY ${TAG_ORDER[order][reverse ? 1 : 0]}
         LIMIT ?`,
        [userID, userID, userID, ...(kind ? [kind] : []), count]
    );
}

// Tag rules (specs/25-tag-kinds)

/* The user's rules, by pattern. */
const getRules = async (db, userID: number): Promise<TagRule[]> => {
    return db.all('SELECT pattern, kind FROM RankTagRules WHERE userID = ? ORDER BY pattern', [userID]);
}

/* The rules of each of `userIDs`, as pattern-to-kind maps. A user with no rules gets an empty map. */
const getRuleMaps = async (db, userIDs: number[]): Promise<Map<number, Map<string, TagKind>>> => {
    const maps = new Map<number, Map<string, TagKind>>(userIDs.map(id => [id, new Map()]));
    for (const ids of chunk(userIDs)) {
        const rows = await db.all(`SELECT userID, pattern, kind FROM RankTagRules WHERE userID IN (${placeholders(ids)})`, ids);
        // every ID is in the map from the start
        rows.forEach(row => maps.get(row.userID)!.set(row.pattern, row.kind));
    }
    return maps;
}

const replaceRules = async (db, userID: number, rules: TagRule[]): Promise<void> => {
    await db.run('DELETE FROM RankTagRules WHERE userID = ?', [userID]);
    for (const { pattern, kind } of rules) {
        await db.run('INSERT INTO RankTagRules (userID, pattern, kind) VALUES (?, ?, ?)', [userID, pattern, kind]);
    }
}

/*
 * Rewrites the pattern `oldPattern` to `newPattern` for every user, keeping its kind, for a tag or namespace rename or
 * a merge. A user who already has a rule for `newPattern` keeps that one. With `keepOld`, the old rule stays as well.
 * Returns the users whose rules changed.
 */
const renameRulePattern = async (
    db, oldPattern: string, newPattern: string, { keepOld = false }: { keepOld?: boolean } = {},
): Promise<number[]> => {
    const users = (await db.all('SELECT userID FROM RankTagRules WHERE pattern = ?', [oldPattern])).map(row => row.userID);
    if (users.length > 0) {
        await db.run(
            'INSERT OR IGNORE INTO RankTagRules (userID, pattern, kind) SELECT userID, ?, kind FROM RankTagRules WHERE pattern = ?',
            [newPattern, oldPattern]
        );
        if (!keepOld) {
            await db.run('DELETE FROM RankTagRules WHERE pattern = ?', [oldPattern]);
        }
    }
    return users;
}

/*
 * Each namespace with at least one tag on a media item, and how many such tags it has; `null` is the tags with no
 * namespace. Namespaces whose tags are all on no media are left out. Sorted, with null last.
 */
const getNamespaceTagCounts = async (db): Promise<{ namespace: string | null, tags: number }[]> => {
    return db.all(
        `SELECT t.namespace AS namespace, COUNT(*) AS tags FROM Tags t
         WHERE EXISTS (SELECT 1 FROM Media_DisplayTags mt WHERE mt.tagID = t.id)
         GROUP BY t.namespace ORDER BY t.namespace IS NULL, t.namespace`
    );
}

// State

const getRankState = async (db, userID: number): Promise<{ modelVersion: number, stale: number } | undefined> => {
    return db.get('SELECT modelVersion, stale FROM RankState WHERE userID = ?', [userID]);
}

const setRankState = async (db, userID: number, modelVersion: number, stale: boolean): Promise<void> => {
    await db.run(
        `INSERT INTO RankState (userID, modelVersion, stale) VALUES (?, ?, ?)
         ON CONFLICT (userID) DO UPDATE SET modelVersion = excluded.modelVersion, stale = excluded.stale`,
        [userID, modelVersion, stale ? 1 : 0]
    );
}

/* Marks these users' affinities stale, so they're rebuilt before they're next read. */
const markStale = async (db, userIDs: number[], modelVersion: number): Promise<void> => {
    for (const userID of new Set(userIDs)) {
        await db.run(
            `INSERT INTO RankState (userID, modelVersion, stale) VALUES (?, ?, 1)
             ON CONFLICT (userID) DO UPDATE SET stale = 1`,
            [userID, modelVersion]
        );
    }
}

// Tags and scores. Everything about ranking reads display tags (specs/26-display-tags), so siblings count as one tag.

/*
 * The eligible tags (not excluded for the user) of each of `mediaIDs`, as tag IDs split by kind. Media with no eligible
 * tags (or no Media row) map to empty lists.
 */
const getEligibleTags = async (db, userID: number, mediaIDs: number[]): Promise<Map<number, KindedTags>> => {
    const byMedia = new Map<number, KindedTags>(mediaIDs.map(id => [id, { content: [], identity: [] }]));
    for (const ids of chunk(mediaIDs)) {
        const rows = await db.all(
            `SELECT mediaID, tagID, kind FROM (
                 SELECT mt.mediaID AS mediaID, mt.tagID AS tagID, ${kindExpr('t')} AS kind
                 FROM Media_DisplayTags mt JOIN Tags t ON t.id = mt.tagID
                 ${kindJoins('t')}
                 WHERE mt.mediaID IN (${placeholders(ids)}))
             WHERE kind <> 'excluded'
             ORDER BY mediaID, tagID`,
            [userID, userID, ...ids]
        );
        // every ID is in the map from the start, and kind is content or identity
        rows.forEach(row => byMedia.get(row.mediaID)![row.kind as 'content' | 'identity'].push(row.tagID));
    }
    return byMedia;
}

/*
 * The kind of each tag named in `names` for the user, by name, straight from kindSQL. For tests that check it against
 * resolveKind; names with no Tags row are left out.
 */
const getTagKinds = async (db, userID: number, names: string[]): Promise<Map<string, TagKind>> => {
    const kinds = new Map<string, TagKind>();
    for (const batch of chunk(names)) {
        const rows = await db.all(
            `SELECT t.name AS name, ${kindExpr('t')} AS kind FROM Tags t ${kindJoins('t')} WHERE t.name IN (${placeholders(batch)})`,
            [userID, userID, ...batch]
        );
        rows.forEach(row => kinds.set(row.name, row.kind));
    }
    return kinds;
}

/* The rank score of each of `mediaIDs` that has a Media row: a number, or null. */
const getRankScores = async (db, userID: number, mediaIDs: number[]): Promise<Map<number, number | null>> => {
    const scores = new Map<number, number | null>();
    for (const ids of chunk(mediaIDs)) {
        const rows = await db.all(
            `SELECT Media.id AS id, ${rankScoreSQL('Media.id')} AS rankScore FROM Media WHERE Media.id IN (${placeholders(ids)})`,
            [...rankScoreParams(userID), ...ids]
        );
        rows.forEach(row => scores.set(row.id, row.rankScore));
    }
    return scores;
}

/* The user's rated media with a rank score, for GET /rank/agreement. */
const getRatedWithRankScores = async (db, userID: number): Promise<{ mediaID: number, rating: number, rankScore: number }[]> => {
    return db.all(
        `SELECT mediaID, rating, rankScore FROM (
             SELECT um.mediaID AS mediaID, um.rating AS rating, ${rankScoreSQL('um.mediaID')} AS rankScore
             FROM UserMedia um
             WHERE um.userID = ? AND um.rating IS NOT NULL)
         WHERE rankScore IS NOT NULL
         ORDER BY mediaID`,
        [...rankScoreParams(userID), userID]
    );
}

/* Removes all of a user's ranking data. */
const deleteRankDataForUser = async (db, userID: number): Promise<void> => {
    for (const table of ['Comparisons', 'TagAffinities', 'RankTagRules', 'RankState']) {
        await db.run(`DELETE FROM ${table} WHERE userID = ?`, [userID]);
    }
}

export {
    ComparisonRow, TagOrder, KindedTags,
    rankScoreSQL, rankScoreParams,
    insertComparison, getComparison, getRecentComparisons, getAllComparisons, deleteComparison, getComparedWith,
    getExposure, getTagMediaCounts,
    getUserIDsComparingMedia, getUserIDsComparingTags, getUserIDsComparingNamespace, repointComparisons,
    getAffinities, upsertAffinities, deleteAffinitiesForUser, deleteAffinitiesForTag, listAffinities,
    getRules, getRuleMaps, replaceRules, renameRulePattern, getNamespaceTagCounts,
    getRankState, setRankState, markStale,
    getEligibleTags, getTagKinds, getRankScores, getRatedWithRankScores, deleteRankDataForUser,
};
