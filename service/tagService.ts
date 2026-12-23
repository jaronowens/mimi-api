import createError from 'http-errors';
import { TagDetail, TagRef, TagSuggestion } from '../entity/tag';
import {
    getTagNames, suggestTags as suggestTagRows, getTagByName, countMediaForTag, insertTag, renameTag, deleteTag, moveTagLinks,
    getTagIDsForMedia, linkTag, unlinkTag, isImpliedOnly, getDisplayTagIDsForMedia, linkDisplayTag, unlinkDisplayTag, TagRow,
} from '../repository/tags';
import { mediaExists, markTagsEdited } from '../repository/media';
import { withTransaction } from '../util/transaction';
import { API_PREFIX } from '../util/requestURL';
import { isHydrusOnline } from './fileSource';
import { normalizeTag, checkNewTagName, assertAllowedTagName } from '../util/tags';
import { renameTagInSavedSearches } from './savedSearchService';
import { onTagRenamed, beforeTagMerged, beforeTagDeleted, onMediaTagsChanged } from './rankService';

/* Where a tag can be fetched: a path on the API's host, under API_PREFIX. */
const tagURL = (name: string): string => `${API_PREFIX}/tags/${encodeURIComponent(name)}`;

const tagRef = (name: string): TagRef => ({ name, url: tagURL(name) });

/* The tag with this (normalized) name, or a 404. */
const findTag = async (db, name: string): Promise<TagRow> => {
    const tag = await getTagByName(db, name);
    if (!tag) {
        throw createError(404, `Tag "${name}" not found`);
    }
    return tag;
}

/*
 * Throws a 409 for a tag that media display but none has stored (specs/26-display-tags): it comes from Hydrus's siblings
 * or parents, so the next sync would undo any change made to it here.
 */
const refuseImpliedOnly = async (db, tag: TagRow): Promise<void> => {
    if (await isImpliedOnly(db, tag.id)) {
        throw createError(409, `Tag "${tag.name}" only comes from Hydrus's tag siblings or parents: change it in Hydrus`);
    }
}

/* The id of the tag with this (normalized) name, creating the tag if needed. Call inside a transaction. */
const findOrCreateTagID = async (db, name: string): Promise<number> => {
    const tag = await getTagByName(db, name);
    return tag ? tag.id : insertTag(db, name);
}

/*
 * Every tag name, sorted. With `rawNamespace` (GET /tags?namespace=, specs/20-tag-namespaces), only the tags in that
 * namespace, normalized like a name; an empty string gives the tags with no namespace. Anything but one string is a 400.
 */
const listTags = async (db, rawNamespace?: unknown): Promise<string[]> => {
    return getTagNames(db, { namespace: parseNamespaceFilter(rawNamespace) });
}

/* GET /tags's namespace filter: undefined for none, null for "no namespace" (empty), or the normalized namespace. */
const parseNamespaceFilter = (rawNamespace: unknown): string | null | undefined => {
    if (rawNamespace === undefined) {
        return undefined;
    }
    if (typeof rawNamespace !== 'string') {
        throw createError(400, 'namespace must be a single string');
    }
    return rawNamespace.trim() === '' ? null : normalizeTag(rawNamespace);
}

const DEFAULT_SUGGESTION_COUNT = 10;
const MAX_SUGGESTION_COUNT = 100;

/*
 * GET /tags?search= (specs/21-tag-suggestions): up to `count` tags whose name contains the normalized search text, each
 * with how many media items with a file have it, best first. `query` is the request's query; GET /tags only calls this
 * when `search` is present.
 */
const suggestTags = async (db, query: Record<string, unknown>): Promise<TagSuggestion[]> => {
    const { search: rawSearch, count: rawCount, namespace: rawNamespace } = query;
    if (typeof rawSearch !== 'string') {
        throw createError(400, 'search must be a single string');
    }
    if (rawSearch.trim() === '') {
        throw createError(400, 'search can\'t be empty');
    }
    let count = DEFAULT_SUGGESTION_COUNT;
    if (rawCount !== undefined) {
        count = typeof rawCount === 'string' && /^[1-9]\d*$/.test(rawCount) ? Number(rawCount) : NaN;
        if (!(count <= MAX_SUGGESTION_COUNT)) {
            throw createError(400, `count must be a whole number from 1 to ${MAX_SUGGESTION_COUNT}`);
        }
    }
    const namespace = parseNamespaceFilter(rawNamespace);
    const hydrusActive = await isHydrusOnline(db);
    return suggestTagRows(db, normalizeTag(rawSearch), { namespace, count, hydrusActive });
}

const getTagDetail = async (db, rawName: unknown): Promise<TagDetail> => {
    const tag = await findTag(db, normalizeTag(rawName));
    return { name: tag.name, count: await countMediaForTag(db, tag.id) };
}

/* Adds a tag. An existing tag is left as it is and reported with created: false. */
const createTag = async (db, rawName: unknown): Promise<{ tag: TagRef, created: boolean }> => {
    const name = normalizeTag(rawName);
    assertAllowedTagName(name);
    return withTransaction(db, async () => {
        // checked inside the lock, so two requests for the same tag can't both insert it
        const created = !(await getTagByName(db, name));
        if (created) {
            await insertTag(db, name);
        }
        return { tag: tagRef(name), created };
    });
}

/**
 * Renames a tag. If another tag already has the new name, the two merge: every Media row linked to the old tag
 * is linked to the existing one instead, and the old tag is deleted. Saved searches and rank tag rules that use the
 * old name follow it, and a merge marks the tag ranking of every user it affects for a rebuild.
 * Returns the tag the links end up on. Throws a 409 for a tag that only Hydrus's siblings or parents give.
 */
const renameOrMergeTag = async (db, rawName: unknown, rawNewName: unknown): Promise<TagRef> => {
    const name = normalizeTag(rawName);
    if (rawNewName === undefined) {
        throw createError(400, 'name is required: { "name": "<new name>" }');
    }
    const newName = normalizeTag(rawNewName);
    assertAllowedTagName(newName);
    return withTransaction(db, async () => {
        const tag = await findTag(db, name);
        await refuseImpliedOnly(db, tag);
        await renameOrMergeInTransaction(db, tag, newName);
        return tagRef(newName);
    });
}

/**
 * renameOrMergeTag's work, inside the caller's transaction (it's also the namespace rename's, once per tag).
 * `newName` must already be normalized and allowed. Says what happened.
 */
const renameOrMergeInTransaction = async (db, tag: TagRow, newName: string): Promise<'renamed' | 'merged' | 'unchanged'> => {
    if (newName === tag.name) {
        return 'unchanged';
    }
    const existing = await getTagByName(db, newName);
    if (existing) {
        // before the links move: it finds the users whose comparisons involve either tag
        await beforeTagMerged(db, tag.id, tag.name, existing.id, newName);
        await moveTagLinks(db, tag.id, existing.id);
        await deleteTag(db, tag.id);
    } else {
        await renameTag(db, tag.id, newName);
        await onTagRenamed(db, tag.id, tag.name, newName);
    }
    // in the same transaction, so saved searches never name a tag that the rename or merge removed
    await renameTagInSavedSearches(db, tag.name, newName);
    return existing ? 'merged' : 'renamed';
}

/*
 * Deletes a tag and unlinks every Media row from it. Users whose tag ranking involved it rebuild on next use. Throws a 409
 * for a tag that only Hydrus's siblings or parents give.
 */
const removeTag = async (db, rawName: unknown): Promise<void> => {
    const name = normalizeTag(rawName);
    await withTransaction(db, async () => {
        const tag = await findTag(db, name);
        await refuseImpliedOnly(db, tag);
        // before the links go: it finds the users whose comparisons involve the tag
        await beforeTagDeleted(db, tag.id);
        await deleteTag(db, tag.id);
    });
}

/**
 * Makes `names` the Media row's complete set of stored tags: missing tags are created, links not in `names` are removed.
 * The same change is made to its display tags; the next Hydrus sync works out siblings and parents
 * (specs/26-display-tags). Names are normalized and de-duplicated. A change sets Media.tagsEditedAt. Throws a 404 if there's no such Media row.
 */
const setMediaTags = async (db, mediaID: number, rawNames: unknown[]): Promise<void> => {
    const names = [...new Set(rawNames.map(normalizeTag))];
    await withTransaction(db, async () => {
        // a name a new tag can't have is still fine if the tag already exists (a legacy name, specs/20-tag-namespaces).
        // Checked inside the transaction, so a throw rolls back any tags created for earlier names
        for (const name of names) {
            if (checkNewTagName(name) !== null && !(await getTagByName(db, name))) {
                assertAllowedTagName(name);
            }
        }
        // an edit to this one item's tags keeps a mirrored row (specs/19-hydrus-mirror). Only here: the sync and the
        // bulk tag routes also change tags, and neither counts
        const change = await writeStoredTags(db, mediaID, names);
        await changeDisplayTags(db, mediaID, change);
        if (change.added.length > 0 || change.removed.length > 0) {
            await markTagsEdited(db, mediaID);
        }
    });
}

/**
 * Makes `names` the Media row's stored tags, inside the caller's transaction. `names` must already be normalized and
 * allowed. Returns the tag IDs linked and unlinked. Throws a 404 if there's no such Media row.
 * Writes Media_Tags only: the caller must bring the display tags in line (specs/26-display-tags), as setMediaTags does
 * for an edit and the Hydrus sync does with setDisplayTagsInTransaction.
 */
const writeStoredTags = async (db, mediaID: number, names: string[]): Promise<{ added: number[], removed: number[] }> => {
    if (!(await mediaExists(db, mediaID))) {
        throw createError(404, `Media ${mediaID} not found`);
    }
    const wanted = await tagIDsFor(db, names);
    const current = new Set(await getTagIDsForMedia(db, mediaID));
    const added = [...wanted].filter(tagID => !current.has(tagID));
    const removed = [...current].filter(tagID => !wanted.has(tagID));
    for (const tagID of removed) {
        await unlinkTag(db, mediaID, tagID);
    }
    for (const tagID of added) {
        await linkTag(db, mediaID, tagID);
    }
    return { added, removed };
}

/**
 * Makes `names` (normalized) the Media row's complete display tags, inside the caller's transaction. If any link changes,
 * users whose tag-ranking comparisons involve this media rebuild before their next read. Returns whether any did.
 */
const setDisplayTagsInTransaction = async (db, mediaID: number, names: string[]): Promise<boolean> => {
    const wanted = await tagIDsFor(db, names);
    const current = new Set(await getDisplayTagIDsForMedia(db, mediaID));
    return changeDisplayTags(db, mediaID, {
        added: [...wanted].filter(tagID => !current.has(tagID)),
        removed: [...current].filter(tagID => !wanted.has(tagID)),
    });
}

/* Adds and removes display links, and marks the rankings they affect stale. Returns whether any link changed. */
const changeDisplayTags = async (db, mediaID: number, { added, removed }: { added: number[], removed: number[] }): Promise<boolean> => {
    let changed = false;
    for (const tagID of removed) {
        changed = await unlinkDisplayTag(db, mediaID, tagID) || changed;
    }
    for (const tagID of added) {
        changed = await linkDisplayTag(db, mediaID, tagID) || changed;
    }
    if (changed) {
        await onMediaTagsChanged(db, [mediaID]);
    }
    return changed;
}

/* The IDs of the tags with these (normalized) names, creating the missing ones. */
const tagIDsFor = async (db, names: string[]): Promise<Set<number>> => {
    const ids = new Set<number>();
    for (const name of new Set(names)) {
        ids.add(await findOrCreateTagID(db, name));
    }
    return ids;
}

export { tagURL, listTags, suggestTags, getTagDetail, createTag, renameOrMergeTag, renameOrMergeInTransaction, removeTag, setMediaTags, writeStoredTags, setDisplayTagsInTransaction };
