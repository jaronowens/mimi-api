import * as assert from 'node:assert/strict';
import { normalizeName, checkNewTagName, assertAllowedTagName } from '../../util/tags';

describe('normalizeName', () => {
    it('trims, collapses whitespace and lowercases, as before', () => {
        assert.equal(normalizeName('  Big \t Cat  '), 'big cat');
    });

    it('removes whitespace on either side of the first colon', () => {
        assert.equal(normalizeName('creator : owler'), 'creator:owler');
        assert.equal(normalizeName('Creator:  Owler'), 'creator:owler');
        assert.equal(normalizeName('creator  :owler'), 'creator:owler');
    });

    it('leaves colons after the first alone', () => {
        assert.equal(normalizeName('series:honkai: star rail'), 'series:honkai: star rail');
        assert.equal(normalizeName('series : the legend of zelda: ocarina of time'), 'series:the legend of zelda: ocarina of time');
    });

    it('leaves names with no colon, or a leading colon, alone', () => {
        assert.equal(normalizeName('owler'), 'owler');
        assert.equal(normalizeName(':)'), ':)');
        assert.equal(normalizeName(': x'), ':x');
    });

    it('throws a 400 for a non-string or an empty name', () => {
        assert.throws(() => normalizeName(3), (err: any) => err.status === 400);
        assert.throws(() => normalizeName('   '), (err: any) => err.status === 400);
    });
});

describe('checkNewTagName', () => {
    it('allows ordinary, namespaced and multi-colon names', () => {
        for (const name of ['owler', 'creator:owler', 'series:nier:automata', ':)', 'x-y', 'a*b', 'a::', '**']) {
            assert.equal(checkNewTagName(name), null, name);
        }
    });

    it('refuses a leading "-", an empty subtag and the wildcard forms', () => {
        for (const name of ['-x', 'creator:', ':', '*', 'creator:*', '*:owler', '*:']) {
            assert.notEqual(checkNewTagName(name), null, name);
            assert.throws(() => assertAllowedTagName(name), (err: any) => err.status === 400, name);
        }
    });
});
