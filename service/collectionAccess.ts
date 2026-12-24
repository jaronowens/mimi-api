/*
 * Who may see and change a collection. Apart from collectionService so that the media search and the matchup pool can check
 * a `collection` filter: collectionService imports mediaService, so they can't import it back.
 */
import createError from 'http-errors';
import { CurrentUser } from '../entity/user';
import { CollectionRow, getCollectionByID } from '../repository/collections';

/**
 * The collection if the caller may see it, else a 404 (a private collection of someone else's is never confirmed to
 * exist). With `forWrite`, someone else's public collection is a 403 instead: they can already see it.
 */
const findCollection = async (db, user: CurrentUser, id: number, forWrite: boolean): Promise<CollectionRow> => {
    const row = await getCollectionByID(db, id);
    if (!row || (row.userID !== user.id && !row.isPublic)) {
        throw createError(404, `Collection ${id} not found`);
    }
    if (forWrite && row.userID !== user.id) {
        throw createError(403, `Collection ${id} belongs to another user`);
    }
    return row;
}

export { findCollection };
