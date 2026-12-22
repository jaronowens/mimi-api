/* Response types for the /rank routes (tag ranking). */
import type { MediaNode } from './media';

export type ComparisonResult = 'left' | 'right' | 'draw';

/* POST /rank/comparisons (201), GET /rank/comparisons, and DELETE /rank/comparisons/latest (undo). */
export interface Comparison {
    id: number;
    left: number; // media ID
    right: number;
    result: ComparisonResult;
    createdAt: number; // ms since epoch
}

/*
 * A tag's kind for a user (specs/25-tag-kinds): content (what's in the picture), identity (who or what it is), or
 * excluded from ranking.
 */
export type TagKind = 'content' | 'identity' | 'excluded';

/* One entry of GET /rank/tags. */
export interface TagAffinityView {
    name: string;
    kind: 'content' | 'identity'; // excluded tags are never listed
    affinity: number;
    sigma: number;
    lowerBound: number; // affinity - 3 sigma: orders tag lists, never scores media
    comparisons: number; // updates from this tag's own kind's model
}

/* A rule giving one tag (`series:nier:automata`) or a whole namespace (`series:`) a kind. */
export interface TagRule {
    pattern: string;
    kind: TagKind;
}

/* One namespace of GET /rank/tag-kinds. */
export interface NamespaceKind {
    namespace: string | null; // null: tags with no namespace
    kind: TagKind;
    source: 'rule' | 'default' | 'fallback'; // the caller's rule, Mimi's default table, or neither (content)
    tags: number; // tags in the namespace that are on at least one media item
}

/* GET /rank/tag-kinds: the caller's rules, and the kind each namespace in the library gets. */
export interface TagKinds {
    rules: TagRule[];
    namespaces: NamespaceKind[];
}

/* GET /rank/matchup. */
export interface Matchup {
    left: MediaNode;
    right: MediaNode;
    winProbability: number; // the predicted chance that left wins
}

export interface AgreementItem {
    mediaID: number;
    rating: number;
    rankScore: number;
    residual: number; // rating percentile minus rank score percentile, from -1 to 1
}

/* GET /rank/agreement: how well rank scores follow the user's star ratings. */
export interface Agreement {
    items: number;
    correlation: number | null; // Spearman; null with fewer than 10 items
    aboveModel: AgreementItem[]; // rated higher than their tags predict
    belowModel: AgreementItem[]; // rated lower than their tags predict
}
