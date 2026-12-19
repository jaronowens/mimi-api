/* Response types for the /tags routes. */

/* GET /tags/:tagName: a tag and how many media items (mounted or not) have it. */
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

/* PUT /namespaces/:namespace: the new namespace, how many tags were renamed, and how many merged into existing tags. */
export interface NamespaceRename {
    namespace: string;
    renamed: number;
    merged: number;
}
