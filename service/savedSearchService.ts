/*
 * Saved searches (specs/13-user-data; decisions are in specs/13-user-data/implementation.md).
 * A saved search is a named GET /media query, stored as normalized JSON. Every function takes the caller, which the
 * authenticate middleware puts on res.locals.user, and every lookup is scoped to them: another user's search is a 404.
 */
import createError from 'http-errors';
import { MediaNode } from '../entity/mediaNode';
import { TagQuery, TagTerm } from '../entity/mediaSearch';
import { CurrentUser } from '../entity/user';
import { SavedQuery, SavedSearch } from '../entity/userData';
import {
    SavedSearchRow, getSavedSearch, getSavedSearchesForUser, insertSavedSearch, updateSavedSearchRow,
    deleteSavedSearchRow, savedSearchNameTaken, getNextSavedSearchPosition, getSavedSearchIDsForUser,
    setSavedSearchPositions, getAllSavedQueriesWithTags, setSavedSearchQuery,
} from '../repository/savedSearches';
import { getExistingTagNames, getExistingNamespaces, getExistingSubtags } from '../repository/tags';
import { parseBody } from '../util/body';
import { parseMediaSearch, parseTagQuery, termString, savedQueryToRaw, storedQueryToRaw, serializeMediaSearch } from '../util/queryParams';
import { withTransaction } from '../util/transaction';
import { parseName, parseDescription, parseID } from './collectionService';
import { searchMediaNodes, Page } from './mediaService';

const MAX_REPORTED_BAD_IDS = 20;
const FIELDS = ['name', 'description', 'query'];

/**
 * Validates a saved query and returns its normalized form (what's stored). It must be a JSON object whose keys are
 * GET /media filters or `sort`: `tags` an array, every other value a string. Then it goes through parseMediaSearch (which
 * refuses `include` and `apps` here) and back out through serializeMediaSearch. Throws a 400.
 */
const parseQuery = (raw: unknown): SavedQuery => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        throw createError(400, 'query must be a JSON object');
    }
    for (const [key, value] of Object.entries(raw)) {
        if (key === 'tags') {
            if (!Array.isArray(value)) {
                throw createError(400, 'query.tags must be a JSON array');
            }
        } else if (typeof value !== 'string') {
            throw createError(400, `query.${key} must be a string`);
        }
    }
    const { search } = parseMediaSearch(savedQueryToRaw(raw as SavedQuery), { allowIncludes: false });
    return serializeMediaSearch(search);
}

/* The distinct terms a (normalized) saved query mentions, negated ones as their positive form. */
const queryTerms = (query: SavedQuery): TagTerm[] => {
    if (!Array.isArray(query.tags)) {
        return [];
    }
    const terms = new Map<string, TagTerm>();
    for (const term of parseTagQuery(JSON.stringify(query.tags)).flat()) {
        const positive = { ...term, negated: false };
        terms.set(termString(positive), positive);
    }
    return [...terms.values()];
}

const toSavedSearch = (row: SavedSearchRow): SavedSearch => ({
    id: row.id,
    name: row.name,
    description: row.description,
    query: JSON.parse(row.query),
    position: row.position,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
});

/*
 * The search with `unknownTags` added: the query's terms that match no tag, written as in a query without the `-`.
 * An exact tag that isn't in Tags (deleted, or never created), a `ns:*` whose namespace no tag has, a `*:sub` whose
 * subtag no tag has (specs/20-tag-namespaces). One lookup per kind.
 */
const withUnknownTags = async (db, row: SavedSearchRow): Promise<SavedSearch> => {
    const search = toSavedSearch(row);
    const terms = queryTerms(search.query);
    const namesOf = (kind: TagTerm['kind']) => terms.filter(term => term.kind === kind).map(term => term.name);
    const existing = {
        tag: await getExistingTagNames(db, namesOf('tag')),
        namespace: await getExistingNamespaces(db, namesOf('namespace')),
        subtag: await getExistingSubtags(db, namesOf('subtag')),
    };
    search.unknownTags = terms.filter(term => !existing[term.kind].has(term.name)).map(termString);
    return search;
}

/* The caller's search, or a 404 (the same for a missing one and someone else's). */
const findSearch = async (db, user: CurrentUser, id: number): Promise<SavedSearchRow> => {
    const row = await getSavedSearch(db, user.id, id);
    if (!row) {
        throw createError(404, `Saved search ${id} not found`);
    }
    return row;
}

const assertNameFree = async (db, user: CurrentUser, name: string, exceptID?: number): Promise<void> => {
    if (await savedSearchNameTaken(db, user.id, name, exceptID)) {
        throw createError(409, `You already have a saved search named "${name}"`);
    }
}

/* The caller's saved searches in their order. */
const listSearches = async (db, user: CurrentUser): Promise<SavedSearch[]> => {
    return (await getSavedSearchesForUser(db, user.id)).map(toSavedSearch);
}

const getSearch = async (db, user: CurrentUser, id: number): Promise<SavedSearch> => {
    return withUnknownTags(db, await findSearch(db, user, id));
}

/* Creates a search at the end of the caller's list. `name` and `query` are required (`{}` is a valid query). */
const createSearch = async (db, user: CurrentUser, body: unknown): Promise<SavedSearch> => {
    const fields = parseBody(body, FIELDS);
    for (const required of ['name', 'query']) {
        if (fields[required] === undefined) {
            throw createError(400, `${required} is required`);
        }
    }
    const name = parseName(fields.name);
    const description = fields.description === undefined ? null : parseDescription(fields.description);
    const query = parseQuery(fields.query);
    const id = await withTransaction(db, async () => {
        // checked inside the lock, so two creates with one name can't both pass
        await assertNameFree(db, user, name);
        return insertSavedSearch(db, {
            userID: user.id,
            name,
            description,
            query: JSON.stringify(query),
            position: await getNextSavedSearchPosition(db, user.id),
            now: Date.now(),
        });
    });
    return getSearch(db, user, id);
}

/* Changes the fields present in the body and leaves the rest. `query` replaces the whole stored query. */
const updateSearch = async (db, user: CurrentUser, id: number, body: unknown): Promise<SavedSearch> => {
    const fields = parseBody(body, FIELDS);
    if (Object.keys(fields).length === 0) {
        throw createError(400, `Provide at least one of: ${FIELDS.join(', ')}`);
    }
    const name = fields.name === undefined ? undefined : parseName(fields.name);
    const description = fields.description === undefined ? undefined : parseDescription(fields.description);
    const query = fields.query === undefined ? undefined : parseQuery(fields.query);
    await withTransaction(db, async () => {
        const row = await findSearch(db, user, id);
        if (name !== undefined) {
            await assertNameFree(db, user, name, id);
        }
        await updateSavedSearchRow(db, user.id, id, {
            name,
            description,
            query: query === undefined ? undefined : JSON.stringify(query),
            // always moves forward, so two edits in the same millisecond still change it
            updatedAt: Math.max(Date.now(), row.updatedAt + 1),
        });
    });
    return getSearch(db, user, id);
}

/* Sets the order of the caller's list. `order` must be exactly their search IDs, each once. */
const reorderSearches = async (db, user: CurrentUser, body: unknown): Promise<void> => {
    const fields = parseBody(body, ['order']);
    if (!Array.isArray(fields.order)) {
        throw createError(400, 'order must be an array of saved search IDs');
    }
    const order = fields.order.map(id => parseID(id, 'order: each ID'));
    await withTransaction(db, async () => {
        const owned = await getSavedSearchIDsForUser(db, user.id);
        const ownedSet = new Set(owned);
        if (new Set(order).size !== order.length) {
            throw createError(400, 'order lists a saved search more than once');
        }
        const unknown = order.filter(id => !ownedSet.has(id));
        if (unknown.length > 0) {
            throw createError(400, `order contains IDs that aren't your saved searches: ${unknown.slice(0, MAX_REPORTED_BAD_IDS).join(', ')}`);
        }
        if (order.length !== owned.length) {
            throw createError(400, 'order must include every one of your saved searches');
        }
        await setSavedSearchPositions(db, user.id, order);
    });
}

const deleteSearch = async (db, user: CurrentUser, id: number): Promise<void> => {
    await withTransaction(db, async () => {
        if (!(await deleteSavedSearchRow(db, user.id, id))) {
            throw createError(404, `Saved search ${id} not found`);
        }
    });
}

/**
 * Runs a saved search as GET /media would, answering one page as { total, items } (specs/19-hydrus-mirror). The
 * request's own query parameters are laid over the saved ones: a key on the request replaces the saved key whole (`tags`
 * included), so `?include=user`, `?count=20` or `?offset=100` apply to this run only.
 */
const runSearch = async (db, user: CurrentUser, id: number, rawQuery: Record<string, unknown>): Promise<Page<MediaNode>> => {
    return searchMediaNodes(db, user, await mergedSearchQuery(db, user, id, rawQuery));
}

/*
 * The caller's saved search `id` as raw GET /media parameters, with `rawQuery` laid over it: a key in `rawQuery`
 * replaces the saved key whole. Throws a 404 for a search that isn't the caller's. Also used for the matchup pool.
 */
const mergedSearchQuery = async (db, user: CurrentUser, id: number, rawQuery: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const row = await findSearch(db, user, id);
    return { ...storedQueryToRaw(JSON.parse(row.query)), ...rawQuery };
}

/* A stable key for an OR group: its terms in any order give the same key. */
const groupKey = (group: TagQuery[number]): string => {
    return JSON.stringify(group.map(termString).sort());
}

/**
 * Rewrites the tag terms of every saved search (of every user: tags are global) through `rewrite`, which returns the
 * term unchanged or its replacement. Terms that become duplicates within an OR group are merged, and so are groups that
 * become identical. Only searches with a changed term are written. `updatedAt` is left alone, since the user didn't edit
 * the search. A merge can leave a contradiction (`a` and `-a`); that's what the merge means, so it stays.
 *
 * Doesn't open a transaction: it runs inside the caller's, so the change and the rewrite commit together.
 */
const rewriteSavedSearchTerms = async (db, rewrite: (term: TagTerm) => TagTerm): Promise<void> => {
    for (const { id, query: json } of await getAllSavedQueriesWithTags(db)) {
        const query: SavedQuery = JSON.parse(json);
        if (!Array.isArray(query.tags)) {
            continue;
        }
        const groups = parseTagQuery(JSON.stringify(query.tags));
        const rewritten = groups.map(group => group.map(rewrite));
        if (!rewritten.some((group, i) => group.some((term, j) => term !== groups[i][j]))) {
            continue;
        }
        const seenGroups = new Set<string>();
        const deduplicated: TagQuery = [];
        for (const group of rewritten) {
            const seenTerms = new Set<string>();
            const terms = group.filter(term => {
                const key = termString(term);
                return seenTerms.has(key) ? false : !!seenTerms.add(key);
            });
            const key = groupKey(terms);
            if (!seenGroups.has(key)) {
                seenGroups.add(key);
                deduplicated.push(terms);
            }
        }
        // the same serializer as stored queries, so the format stays one
        const { tags } = serializeMediaSearch({ tags: deduplicated });
        await setSavedSearchQuery(db, id, JSON.stringify({ ...query, tags }));
    }
}

/**
 * Rewrites every saved search that uses the tag `oldName` as an exact term, plain or negated, to use `newName`.
 * Namespace and subtag terms are left alone. Runs inside the caller's transaction (renameOrMergeTag).
 */
const renameTagInSavedSearches = async (db, oldName: string, newName: string): Promise<void> => {
    await rewriteSavedSearchTerms(db, term => term.kind === 'tag' && term.name === oldName ? { ...term, name: newName } : term);
}

/**
 * Rewrites every `oldNamespace:*` term, plain or negated, to `newNamespace:*` (specs/20-tag-namespaces). Exact terms in
 * the namespace are rewritten by the rename of each tag. Runs inside the caller's transaction (renameNamespace).
 */
const renameNamespaceInSavedSearches = async (db, oldNamespace: string, newNamespace: string): Promise<void> => {
    await rewriteSavedSearchTerms(db, term =>
        term.kind === 'namespace' && term.name === oldNamespace ? { ...term, name: newNamespace } : term);
}

export {
    mergedSearchQuery,
    listSearches,
    getSearch,
    createSearch,
    updateSearch,
    reorderSearches,
    deleteSearch,
    runSearch,
    renameTagInSavedSearches,
    renameNamespaceInSavedSearches,
};
