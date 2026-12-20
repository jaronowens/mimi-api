import * as assert from 'node:assert/strict';
import { previewURL, thumbnailRelativePath, THUMBNAIL_SIZE } from '../../service/thumbnailSettings';
import { API_PREFIX, currentBase } from '../../util/requestURL';

const HEX = 'ab' + 'cd'.repeat(31);
const HASH = HEX;
/* A stored path; previewURL makes it absolute on the current base (the fallback, outside a request), under API_PREFIX. */
const BASE = `${currentBase()}${API_PREFIX}`;
const PATH = '/pics/file';

describe('thumbnailRelativePath', () => {
    it('uses the first two hex characters as the folder', () => {
        assert.equal(thumbnailRelativePath(HEX, 900), `ab/${HEX}-900.webp`);
        assert.equal(thumbnailRelativePath('0f' + '1'.repeat(62), 450), `0f/0f${'1'.repeat(62)}-450.webp`);
    });
});

describe('previewURL', () => {
    for (const extension of ['jpg', 'jpeg', 'png', 'webp']) {
        it(`gives the thumbnail form for ${extension}`, () => {
            assert.equal(
                previewURL(`${PATH}.${extension}`, HASH, extension),
                `${BASE}/thumbnails/ab/${HEX}-${THUMBNAIL_SIZE}.webp`
            );
        });
    }

    for (const extension of ['gif', 'mp4', 'webm']) {
        it(`gives imageURL for ${extension}`, () => {
            assert.equal(previewURL(`${PATH}.${extension}`, HASH, extension), `${BASE}${PATH}.${extension}`);
        });
    }

    it('gives imageURL for a malformed hash', () => {
        assert.equal(previewURL(`${PATH}.png`, `sha256:${HEX}`, 'png'), `${BASE}${PATH}.png`);
        assert.equal(previewURL(`${PATH}.png`, HEX.toUpperCase(), 'png'), `${BASE}${PATH}.png`);
        assert.equal(previewURL(`${PATH}.png`, HEX.slice(2), 'png'), `${BASE}${PATH}.png`);
        assert.equal(previewURL(`${PATH}.png`, '', 'png'), `${BASE}${PATH}.png`);
        assert.equal(previewURL(`${PATH}.png`, null, 'png'), `${BASE}${PATH}.png`);
    });

    it('gives null for unmounted media', () => {
        assert.equal(previewURL(null, HASH, 'png'), null);
        assert.equal(previewURL(null, null, null), null);
    });
});
