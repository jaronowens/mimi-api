/*
 * Tag namespaces (specs/20-tag-namespaces). A tag's namespace is the text before its first colon (Tags.namespace,
 * generated from the name by migration 6), so there's nothing to create or delete: a namespace exists while a tag has it.
 */
import createError from 'http-errors';
import { NamespaceRename, NamespaceSummary } from '../entity/tag';
import { getTagsInNamespace, isImpliedOnly, listNamespaces as listNamespaceRows } from '../repository/tags';
import { normalizeTag } from '../util/tags';
import { withTransaction } from '../util/transaction';
import { renameOrMergeInTransaction } from './tagService';
import { renameNamespaceInSavedSearches } from './savedSearchService';
import { onNamespaceRenamed } from './rankService';

/* GET /namespaces: every namespace in use, sorted, with its tag and media counts. */
const listNamespaces = async (db): Promise<NamespaceSummary[]> => listNamespaceRows(db);

/*
 * A namespace as given in a path or body, normalized like a tag name. Throws a 400 for one no tag could have: empty,
 * containing ":" (the namespace is everything before the first colon) or "*", or starting with "-".
 */
const parseNamespace = (raw: unknown, label: string): string => {
    if (typeof raw !== 'string' || raw.trim() === '') {
        throw createError(400, `${label} must be a non-empty string`);
    }
    const namespace = normalizeTag(raw);
    if (namespace.includes(':') || namespace.includes('*') || namespace.startsWith('-')) {
        throw createError(400, `${label} can't contain ":" or "*", or start with "-"`);
    }
    return namespace;
}

/**
 * PUT /namespaces/:namespace: renames every tag in the namespace, `old:sub` to `new:sub`, in one transaction. Each goes
 * through the same rename-or-merge as PUT /tags/:tagName, so links, saved searches and rank data follow it, and a tag
 * whose new name exists merges into it. Then the `old:` rank tag rule and `old:*` saved-search terms follow.
 * Tags that only Hydrus's siblings or parents give (specs/26-display-tags) are skipped, since the next sync would bring
 * them back; if any are, the `old:` rule is kept as well as copied, so they keep their kind.
 * Throws a 404 if no tag has the namespace, a 400 for a bad new name or the same one, and a 409 if every tag is skipped.
 */
const renameNamespace = async (db, rawNamespace: unknown, rawNewName: unknown): Promise<NamespaceRename> => {
    if (rawNewName === undefined) {
        throw createError(400, 'name is required: { "name": "<new namespace>" }');
    }
    // the path's namespace is only looked up, so it isn't held to the new-name rules beyond normalizing
    const namespace = normalizeTag(rawNamespace);
    const newNamespace = parseNamespace(rawNewName, 'name');
    if (newNamespace === namespace) {
        throw createError(400, `The namespace is already "${namespace}"`);
    }
    return withTransaction(db, async () => {
        const tags = await getTagsInNamespace(db, namespace);
        if (tags.length === 0) {
            throw createError(404, `No tag has the namespace "${namespace}"`);
        }
        // before any rename: a merge can change which tags are only implied
        const own: typeof tags = [];
        for (const tag of tags) {
            if (!(await isImpliedOnly(db, tag.id))) {
                own.push(tag);
            }
        }
        const skipped = tags.length - own.length;
        if (own.length === 0) {
            throw createError(409, `Every tag in "${namespace}" only comes from Hydrus's tag siblings or parents: change them in Hydrus`);
        }
        let renamed = 0;
        let merged = 0;
        for (const tag of own) {
            const outcome = await renameOrMergeInTransaction(db, tag, `${newNamespace}:${tag.subtag}`);
            if (outcome === 'renamed') {
                renamed++;
            } else if (outcome === 'merged') {
                merged++;
            }
        }
        await onNamespaceRenamed(db, namespace, newNamespace, { keepOldRule: skipped > 0 });
        await renameNamespaceInSavedSearches(db, namespace, newNamespace);
        return { namespace: newNamespace, renamed, merged, skipped };
    });
}

export { listNamespaces, renameNamespace };
