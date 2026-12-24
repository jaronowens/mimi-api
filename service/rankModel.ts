/*
 * The rating model behind tag ranking (specs/trueskill): OpenSkill's Plackett-Luce model, with a media item as a team
 * whose players are its tags. Everything here is pure: no database. Incremental updates and full rebuilds both go
 * through applyComparison, so replaying the comparisons in order gives what applying them one by one gave.
 */
import { rate, predictWin } from 'openskill';
import createError from 'http-errors';
import { Affinity, ComparisonResult, TagKind } from '../entity/rank';
import { normalizeName } from '../util/tags';

// Changing any model constant (mu, sigma, beta, tau, DEFAULT_KINDS, and anything else that changes how comparisons
// replay) must bump MODEL_VERSION: every user's affinities are then rebuilt on next use. The matchmaking constants and
// SCORE_PADDING and IDENTITY_WEIGHT below are only read when a matchup is made or a score computed, and never stored, so changing them
// needs no bump. Version 2: tag kinds (specs/25-tag-kinds).
const MODEL_VERSION = 2;
// Every tag starts at mu 0 (decision J): a tag nobody has compared adds nothing to an item's strength, so tag count
// doesn't decide predictions. sigma, beta and tau are the package defaults, given explicitly so an upgrade can't move them.
const MU0 = 0;
const SIGMA0 = 25 / 3;
const BETA = SIGMA0 / 2;
const TAU = SIGMA0 / 100;
const MODEL_OPTIONS = { mu: MU0, sigma: SIGMA0, beta: BETA, tau: TAU };

/* Lower bound = affinity - LOWER_BOUND_Z * sigma. */
const LOWER_BOUND_Z = 3;

// Matchmaking
const EPSILON = 0.1; // chance of a uniformly random pair instead of a chosen one
const ANCHOR_SAMPLE = 200;
const OPPONENT_SAMPLE = 50;
const RECENT_MATCHUPS = 20;
const MATCHUP_TRIES = 5;
const MIN_POOL_TAGS = 3; // eligible tags an item needs to be in the matchup pool
// specs/24-matchmaking-exposure: an item's matchmaking scores are divided by 1 + EXPOSURE_WEIGHT x its comparisons, and
// only tags on at least MIN_TAG_MEDIA media count toward uncertainty (rarer ones teach nothing about other media)
const EXPOSURE_WEIGHT = 0.5;
const MIN_TAG_MEDIA = 3;

/*
 * Tag kinds (specs/25-tag-kinds). Every eligible tag is content (what's in the picture) or identity (who or what it is),
 * and each kind is its own model: a comparison updates the content tags of both sides, then, separately, the identity
 * tags. `excluded` tags take no part. A tag's kind comes from the user's rules, then DEFAULT_KINDS by namespace, then
 * content (resolveKind).
 */
const TAG_KINDS: TagKind[] = ['content', 'identity', 'excluded'];
/* Mimi's opinionated defaults, by namespace, from common Hydrus and booru conventions. Any user can override them. */
const DEFAULT_KINDS: Readonly<Record<string, TagKind>> = Object.freeze({
    character: 'identity',
    person: 'identity',
    creator: 'identity',
    artist: 'identity',
    series: 'identity',
    copyright: 'identity',
    meta: 'excluded',
    page: 'excluded',
});
/*
 * rankScore = content part + IDENTITY_WEIGHT x identity part, where each part is the sum of that kind's affinities over
 * its tag count + SCORE_PADDING: a mean, as if the item had that many more neutral tags. Without the padding, an item
 * with one well-liked tag outranks items with many. Only read when scoring.
 */
const SCORE_PADDING = 3;
const IDENTITY_WEIGHT = 0.5;

const MAX_TAG_RULES = 200;

const RANKS: Record<ComparisonResult, number[]> = { left: [0, 1], right: [1, 0], draw: [0, 0] };

const prior = (): Affinity => ({ mu: MU0, sigma: SIGMA0, comparisons: 0 });

/* The two sides with the tags they share removed: shared tags cancel out and say nothing about the result. */
const withoutShared = (left: number[], right: number[]): [number[], number[]] => {
    const leftSet = new Set(left);
    const rightSet = new Set(right);
    return [
        [...leftSet].filter(id => !rightSet.has(id)),
        [...rightSet].filter(id => !leftSet.has(id)),
    ];
}

/**
 * Applies one comparison to `affinities` (by tag ID), in place. `left` and `right` are the eligible tag IDs of the
 * two items. Tags on both sides are left out; if either side then has none, nothing changes. Tags without an entry
 * start at the prior. Returns the tag IDs it changed.
 */
const applyComparison = (affinities: Map<number, Affinity>, left: number[], right: number[], result: ComparisonResult): number[] => {
    const [l, r] = withoutShared(left, right);
    if (l.length === 0 || r.length === 0) {
        return [];
    }
    const team = (ids: number[]) => ids.map(id => {
        const a = affinities.get(id) ?? prior();
        return { mu: a.mu, sigma: a.sigma };
    });
    const [newLeft, newRight] = rate([team(l), team(r)], { ...MODEL_OPTIONS, rank: RANKS[result] });
    const write = (ids: number[], ratings: { mu: number, sigma: number }[]) => ids.forEach((id, i) => {
        const before = affinities.get(id) ?? prior();
        affinities.set(id, { mu: ratings[i].mu, sigma: ratings[i].sigma, comparisons: before.comparisons + 1 });
    });
    write(l, newLeft);
    write(r, newRight);
    return [...l, ...r];
}

/* The predicted chance that the item with tags `left` beats the one with tags `right`, on their non-shared tags. */
const winProbability = (affinities: Map<number, Affinity>, left: number[], right: number[]): number => {
    const [l, r] = withoutShared(left, right);
    const team = (ids: number[]) => ids.map(id => {
        const a = affinities.get(id) ?? prior();
        return { mu: a.mu, sigma: a.sigma };
    });
    if (l.length === 0 && r.length === 0) {
        return 0.5;
    }
    return predictWin([team(l), team(r)], MODEL_OPTIONS)[0];
}

/* The mean sigma squared of these tags, unknown tags at the prior's. 0 for no tags. */
const meanSigmaSq = (affinities: Map<number, Affinity>, ids: number[]): number => {
    if (ids.length === 0) {
        return 0;
    }
    return ids.reduce((sum, id) => sum + (affinities.get(id)?.sigma ?? SIGMA0) ** 2, 0) / ids.length;
}

/*
 * A tag name's namespace: the text before its first colon, or null when there is none or it's empty. The same rule as
 * the generated Tags.namespace column (migration 6).
 */
const namespaceOf = (name: string): string | null => {
    const colon = name.indexOf(':');
    return colon > 0 ? name.slice(0, colon) : null;
}

/*
 * A tag's kind for a user with these rules (pattern to kind). The first match wins: a rule naming the tag exactly, a
 * rule for its namespace (`series:`), Mimi's default for its namespace, then content. A colon in a subtag means nothing:
 * `series:nier:automata` is in namespace `series`. repository/rank.ts kindSQL is the same rule in SQL; the two must stay
 * in step.
 */
const resolveKind = (name: string, rules: Map<string, TagKind>): TagKind => {
    const exact = rules.get(name);
    if (exact) {
        return exact;
    }
    const namespace = namespaceOf(name);
    if (namespace === null) {
        return 'content';
    }
    return rules.get(`${namespace}:`) ?? DEFAULT_KINDS[namespace] ?? 'content';
}

/* Whether a rule pattern names a whole namespace (ends in ":") rather than one tag. */
const isNamespacePattern = (pattern: string): boolean => pattern.endsWith(':');

/*
 * A pattern as it's stored: normalized like a tag name (util/tags.ts normalizeName: trimmed, whitespace collapsed,
 * lowercase, no whitespace around the first colon, so `creator : ` is `creator:`). Throws a 400 for a non-string, an
 * empty pattern, or a leading "-", which a tag name can't have either, and for a namespace pattern that isn't exactly
 * one namespace: `series:nier:` (a colon in a subtag makes no sub-namespace) or `:`. An exact tag name such as
 * `series:nier:automata` is fine.
 */
const normalizePattern = (raw: unknown): string => {
    if (typeof raw !== 'string') {
        throw createError(400, 'Each pattern must be a string');
    }
    let pattern: string;
    try {
        pattern = normalizeName(raw);
    } catch {
        throw createError(400, 'A pattern can\'t be empty');
    }
    if (pattern.startsWith('-')) {
        throw createError(400, 'A pattern can\'t start with "-"');
    }
    if (isNamespacePattern(pattern) && pattern.indexOf(':') !== pattern.length - 1) {
        throw createError(400, `"${pattern}" isn't a namespace: a namespace pattern has one colon, at the end`);
    }
    if (pattern === ':') {
        throw createError(400, 'A namespace pattern needs a namespace before the ":"');
    }
    return pattern;
}

export {
    MODEL_VERSION, MU0, SIGMA0, BETA, TAU, LOWER_BOUND_Z,
    EPSILON, ANCHOR_SAMPLE, OPPONENT_SAMPLE, RECENT_MATCHUPS, MATCHUP_TRIES, MIN_POOL_TAGS, EXPOSURE_WEIGHT, MIN_TAG_MEDIA,
    TagKind, TAG_KINDS, DEFAULT_KINDS, SCORE_PADDING, IDENTITY_WEIGHT, MAX_TAG_RULES,
    prior, withoutShared, applyComparison, winProbability, meanSigmaSq,
    namespaceOf, resolveKind, isNamespacePattern, normalizePattern,
};
