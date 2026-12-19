import createError from 'http-errors';

/**
 * The form every tag is stored and looked up in: trimmed, inner whitespace collapsed to one space, lowercased, and no
 * whitespace on either side of the first colon (specs/20-tag-namespaces), so `creator : owler` is `creator:owler`.
 * Colons after the first belong to the subtag and are left alone (`series:honkai: star rail`).
 * Throws a 400 for anything that isn't a string, or is empty once normalized.
 * Its own module, with no service imports, so query parsing can use it without importing the tag service.
 * Migration 6 (repository/schema.ts) has its own frozen copy of the colon rule: keep the two in step on purpose only.
 */
const normalizeName = (raw: unknown): string => {
    if (typeof raw !== 'string') {
        throw createError(400, 'A tag must be a string');
    }
    const name = raw.trim().replace(/\s+/g, ' ').toLowerCase().replace(/^([^:]*?) ?: ?/, '$1:');
    if (name === '') {
        throw createError(400, 'A tag can\'t be empty');
    }
    return name;
}

/* The same as normalizeName: the name most callers already import. */
const normalizeTag = normalizeName;

/**
 * Why a new tag can't have this (normalized) name, or null if it can. Only names being created are checked, so a legacy
 * tag that breaks these rules can still be looked up, renamed and deleted.
 * - a leading "-" would read as negation in tag searches;
 * - an empty subtag (`creator:`) would read as a rank-exclusion namespace pattern;
 * - `*`, `…:*` and `*:…` would read as namespace or subtag wildcards.
 */
const checkNewTagName = (name: string): string | null => {
    if (name.startsWith('-')) {
        return 'A tag can\'t start with "-"';
    }
    if (name.endsWith(':') && name.indexOf(':') === name.length - 1) {
        return 'A tag can\'t end with its first ":" (an empty subtag)';
    }
    if (name === '*' || name.endsWith(':*') || name.startsWith('*:')) {
        return 'A tag can\'t be "*", end with ":*" or start with "*:" (they\'re search wildcards)';
    }
    return null;
}

/* Throws a 400 for a (normalized) name a new tag can't have (see checkNewTagName). */
const assertAllowedTagName = (name: string): void => {
    const reason = checkNewTagName(name);
    if (reason !== null) {
        throw createError(400, reason);
    }
}

export { normalizeName, normalizeTag, checkNewTagName, assertAllowedTagName };
