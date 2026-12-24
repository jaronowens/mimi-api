/* Response types for the /collection routes. */
import type { MediaNode } from './media';
import type { SavedQuery } from './user';

/* Who a collection belongs to. */
export interface CollectionOwner {
    username: string;
    displayName: string;
}

/* What every collection response has. */
export interface CollectionBase {
    id: number;
    name: string;
    description: string | null;
    coverMediaID: number | null;
    coverImage: string | null; // the cover's previewURL; null with no cover, or an unmounted one
    tags: string[];
    isPublic: boolean;
    owner: CollectionOwner;
    createdAt: number; // ms since epoch
    updatedAt: number;
    mediaCount: number;
    thumbnails?: string[]; // only with ?thumbnails=true: up to 3 URLs, the cover's first, then the first items' in collection order
}

/* GET /collection, and the /collection/:id routes with ?media=ids: media as IDs, in collection order. */
export interface CollectionSummary extends CollectionBase {
    mediaIDs: number[];
}

/* GET /collection/:id, POST /collection and PUT /collection/:id: media as full nodes, in collection order. */
export interface CollectionDetail extends CollectionBase {
    media: MediaNode[];
}

/*
 * POST /collection/:id/media (specs/27-collection-membership): adds the listed media, or everything a search matches, to
 * the end. `query` is written like a saved search's, and may also have `collection`; `count` isn't allowed.
 */
export type AddCollectionMediaBody = { media: number[] } | { query: SavedQuery };

export interface AddCollectionMediaResponse {
    added: number[]; // the IDs that were new, in the order added
    skipped: number; // how many were already in the collection
    mediaCount: number;
    updatedAt: number;
}

/* DELETE /collection/:id/media. IDs that aren't in the collection are ignored. */
export interface RemoveCollectionMediaBody {
    media: number[];
}

export interface RemoveCollectionMediaResponse {
    removed: number[];
    mediaCount: number;
    coverMediaID: number | null; // null if the cover's media was removed
    updatedAt: number;
}

/* PUT /collection/:id/media/:mediaID: moves the item directly before another one, or to the end with null. */
export interface MoveCollectionMediaBody {
    before: number | null;
}
