/*
 * Tags and their links to Media rows (specs/09-tags). Names are stored already normalized (see normalizeTag in
 * util/tags.ts). None of these open a transaction: the caller runs writes inside withTransaction.
 */

type TagRow = { id: number, name: string };

/*
 * Tag names, sorted. With `namespace`, only that namespace's tags; `namespace: null` gives the tags with no namespace
 * (specs/20-tag-namespaces). Tags.namespace and Tags.subtag are generated from the name (migration 6).
 */
const getTagNames = async (db, filter: { namespace?: string | null } = {}): Promise<string[]> => {
    let rows;
    if (filter.namespace === undefined) {
        rows = await db.all('SELECT name FROM Tags ORDER BY name');
    } else if (filter.namespace === null) {
        rows = await db.all('SELECT name FROM Tags WHERE namespace IS NULL ORDER BY name');
    } else {
        rows = await db.all('SELECT name FROM Tags WHERE namespace = ? ORDER BY name', [filter.namespace]);
    }
    return rows.map(row => row.name);
}

type NamespacedTagRow = { id: number, name: string, subtag: string };

/* The tags in a namespace, by name. */
const getTagsInNamespace = async (db, namespace: string): Promise<NamespacedTagRow[]> => {
    return db.all('SELECT id, name, subtag FROM Tags WHERE namespace = ? ORDER BY name', [namespace]);
}

/* Every namespace in use, sorted, with how many tags it has and how many media items (mounted or not) have one of them. */
const listNamespaces = async (db): Promise<{ namespace: string, tagCount: number, mediaCount: number }[]> => {
    return db.all(`SELECT t.namespace AS namespace, COUNT(DISTINCT t.id) AS tagCount, COUNT(DISTINCT mt.mediaID) AS mediaCount
        FROM Tags t LEFT JOIN Media_Tags mt ON mt.tagID = t.id
        WHERE t.namespace IS NOT NULL
        GROUP BY t.namespace ORDER BY t.namespace`);
}

/* Which of `values` some tag has in `column` (namespace or subtag): one query, like getExistingTagNames. */
const getExistingValues = async (db, column: 'namespace' | 'subtag', values: string[]): Promise<Set<string>> => {
    if (values.length === 0) {
        return new Set();
    }
    const rows = await db.all(`SELECT DISTINCT ${column} AS value FROM Tags WHERE ${column} IN (${values.map(() => '?').join(', ')})`, values);
    return new Set(rows.map(row => row.value));
}

const getExistingNamespaces = (db, namespaces: string[]): Promise<Set<string>> => getExistingValues(db, 'namespace', namespaces);

const getExistingSubtags = (db, subtags: string[]): Promise<Set<string>> => getExistingValues(db, 'subtag', subtags);

const getTagByName = async (db, name: string): Promise<TagRow | undefined> => {
    return db.get('SELECT id, name FROM Tags WHERE name = ?', [name]);
}

/* Which of these (normalized) names exist as tags: one query. Callers pass a bounded list (a tag query has at most 100 terms). */
const getExistingTagNames = async (db, names: string[]): Promise<Set<string>> => {
    if (names.length === 0) {
        return new Set();
    }
    const rows = await db.all(`SELECT name FROM Tags WHERE name IN (${names.map(() => '?').join(', ')})`, names);
    return new Set(rows.map(row => row.name));
}

/* How many Media rows, mounted or not, are linked to the tag. */
const countMediaForTag = async (db, tagID: number): Promise<number> => {
    const { count } = await db.get('SELECT COUNT(*) AS count FROM Media_Tags WHERE tagID = ?', [tagID]);
    return count;
}

/* Returns the new tag's id. */
const insertTag = async (db, name: string): Promise<number> => {
    const result = await db.run('INSERT INTO Tags (name) VALUES (?)', [name]);
    return result.lastID;
}

const renameTag = async (db, tagID: number, name: string) => {
    await db.run('UPDATE Tags SET name = ? WHERE id = ?', [name, tagID]);
}

/* Deletes the tag and every link to it. */
const deleteTag = async (db, tagID: number) => {
    await db.run('DELETE FROM Media_Tags WHERE tagID = ?', [tagID]);
    await db.run('DELETE FROM Tags WHERE id = ?', [tagID]);
}

/* Re-links every Media row from one tag to another. Rows that already had both end up with one link. */
const moveTagLinks = async (db, fromTagID: number, toTagID: number) => {
    await db.run(
        'INSERT OR IGNORE INTO Media_Tags (mediaID, tagID) SELECT mediaID, ? FROM Media_Tags WHERE tagID = ?',
        [toTagID, fromTagID]
    );
    await db.run('DELETE FROM Media_Tags WHERE tagID = ?', [fromTagID]);
}

const getTagIDsForMedia = async (db, mediaID: number): Promise<number[]> => {
    const rows = await db.all('SELECT tagID FROM Media_Tags WHERE mediaID = ?', [mediaID]);
    return rows.map(row => row.tagID);
}

const linkTag = async (db, mediaID: number, tagID: number) => {
    await db.run('INSERT OR IGNORE INTO Media_Tags (mediaID, tagID) VALUES (?, ?)', [mediaID, tagID]);
}

const unlinkTag = async (db, mediaID: number, tagID: number) => {
    await db.run('DELETE FROM Media_Tags WHERE mediaID = ? AND tagID = ?', [mediaID, tagID]);
}

export {
    TagRow,
    NamespacedTagRow,
    getTagNames,
    getTagsInNamespace,
    listNamespaces,
    getExistingNamespaces,
    getExistingSubtags,
    getTagByName,
    getExistingTagNames,
    countMediaForTag,
    insertTag,
    renameTag,
    deleteTag,
    moveTagLinks,
    getTagIDsForMedia,
    linkTag,
    unlinkTag,
};
