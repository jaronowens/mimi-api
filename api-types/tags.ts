/* Response types for the /tags routes. */

/* GET /tags/:tagName: a tag and how many media items (mounted or not) have it, stored or displayed. */
export interface TagDetail {
    name: string;
    count: number;
}

/* POST and PUT /tags/:tagName: the tag's name and where to GET it. */
export interface TagRef {
    name: string;
    url: string;
}

/* GET /namespaces: one namespace in use (specs/20-tag-namespaces). mediaCount counts media items, mounted or not, with
 * at least one tag in it. */
export interface NamespaceSummary {
    namespace: string;
    tagCount: number;
    mediaCount: number;
}

/* PUT /namespaces/:namespace: the new namespace, how many tags were renamed, how many merged into existing tags, and how
 * many were left alone because they only come from Hydrus's siblings or parents (specs/26-display-tags). */
export interface NamespaceRename {
    namespace: string;
    renamed: number;
    merged: number;
    skipped: number;
}

/* GET /tags?search= (specs/21-tag-suggestions): one suggested tag, and how many media items with a file (what GET /media
 * can return) have it. Tags no such item has aren't suggested, so count is at least 1. */
export interface TagSuggestion {
    name: string;
    count: number;
}
