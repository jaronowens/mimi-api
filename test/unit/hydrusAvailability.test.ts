import * as assert from 'node:assert/strict';
import { createHydrusAvailability, registerHydrusAvailability, hydrusAvailabilityFor } from '../../service/hydrusAvailability';
import { isHydrusOnline, hasHydrusConnection } from '../../service/fileSource';
import { setHydrusConnection } from '../../repository/hydrus';
import { HydrusAuthError, HydrusRequestError, HydrusUnreachableError } from '../../service/hydrusClient';
import { createTestDb } from '../helpers';
import { FakeHydrus } from '../helpers/fakeHydrus';

const CONNECTION = { url: 'http://localhost:45869', accessKey: 'ab'.repeat(32) };

/* The online flag (specs/22-hydrus-availability). */
describe('hydrus availability', () => {
    let db, fake: FakeHydrus;

    beforeEach(async () => {
        db = await createTestDb();
        fake = new FakeHydrus();
    });
    afterEach(async () => {
        await db.close();
    });

    const saveConnection = () => setHydrusConnection(db, CONNECTION as never);

    it('starts offline, with no check yet', () => {
        const availability = createHydrusAvailability();
        assert.equal(availability.isOnline(), false);
        assert.equal(availability.checkedAt(), null);
    });

    it('calls onChange once per flip, and records when and why', () => {
        const changes: boolean[] = [];
        const availability = createHydrusAvailability({ onChange: online => changes.push(online) });
        availability.markOnline();
        availability.markOnline();
        assert.ok(availability.checkedAt() instanceof Date);
        availability.markOffline('closed');
        availability.markOffline('still closed');
        assert.equal(availability.lastError(), 'still closed');
        availability.markOnline();
        assert.equal(availability.lastError(), null);
        assert.deepEqual(changes, [true, false, true]);
    });

    describe('probe', () => {
        it('marks offline without calling Hydrus when there is no connection', async () => {
            const availability = createHydrusAvailability();
            availability.markOnline();
            await availability.probe(db, fake.factory());
            assert.equal(availability.isOnline(), false);
            assert.equal(fake.calls.length, 0);
        });

        it('marks online when Hydrus answers, with the saved settings and the timeout', async () => {
            await saveConnection();
            const availability = createHydrusAvailability({ timeoutMs: 1234 });
            await availability.probe(db, fake.factory());
            assert.equal(availability.isOnline(), true);
            assert.deepEqual(fake.settings, [CONNECTION]);
            assert.deepEqual(fake.callsTo('verifyAccessKey')[0].args, [{ timeoutMs: 1234 }]);
        });

        it('marks offline when Hydrus is unreachable or refuses the key', async () => {
            await saveConnection();
            const availability = createHydrusAvailability();
            availability.markOnline();
            fake.unreachable = true;
            await availability.probe(db, fake.factory());
            assert.equal(availability.isOnline(), false);

            fake.unreachable = false;
            await availability.probe(db, fake.factory());
            assert.equal(availability.isOnline(), true);

            fake.unauthorized = true;
            await availability.probe(db, fake.factory());
            assert.equal(availability.isOnline(), false);
            assert.match(availability.lastError()!, /refused/);
        });

        it('shares one probe between concurrent calls', async () => {
            await saveConnection();
            const availability = createHydrusAvailability();
            const release = fake.blockNext('verifyAccessKey');
            const first = availability.probe(db, fake.factory());
            const second = availability.probe(db, fake.factory());
            // the probe reads the connection before calling Hydrus
            await new Promise(resolve => setTimeout(resolve, 20));
            release();
            await Promise.all([first, second]);
            assert.equal(fake.callsTo('verifyAccessKey').length, 1);
        });

        it('start probes now and on the interval, until stop', async () => {
            await saveConnection();
            const availability = createHydrusAvailability({ intervalMs: 20 });
            availability.start(db, fake.factory());
            await new Promise(resolve => setTimeout(resolve, 75));
            availability.stop();
            // a probe already running when stop() is called still finishes
            await new Promise(resolve => setTimeout(resolve, 10));
            const probes = fake.callsTo('verifyAccessKey').length;
            assert.ok(probes >= 3, `expected at least 3 probes, got ${probes}`);
            await new Promise(resolve => setTimeout(resolve, 50));
            assert.equal(fake.callsTo('verifyAccessKey').length, probes);
            assert.equal(availability.isOnline(), true);
        });
    });

    describe('wrapFactory', () => {
        const client = (availability) => availability.wrapFactory(fake.factory())(CONNECTION);

        it('marks online on success, and passes results and errors through', async () => {
            const availability = createHydrusAvailability();
            fake.addFile('cd'.repeat(32));
            const metadata = await client(availability).getMetadata(['cd'.repeat(32)]);
            assert.equal(metadata.length, 1);
            assert.equal(availability.isOnline(), true);
        });

        it('marks offline on unreachable and auth errors, and rethrows them', async () => {
            const availability = createHydrusAvailability();
            availability.markOnline();
            fake.failNext('getServices', new HydrusUnreachableError('down'));
            await assert.rejects(client(availability).getServices(), HydrusUnreachableError);
            assert.equal(availability.isOnline(), false);
            assert.equal(availability.lastError(), 'down');

            availability.markOnline();
            fake.failNext('getServices', new HydrusAuthError(403, 'refused'));
            await assert.rejects(client(availability).getServices(), HydrusAuthError);
            assert.equal(availability.isOnline(), false);
        });

        it('counts a request error as online: Hydrus answered', async () => {
            const availability = createHydrusAvailability();
            fake.failNext('getServices', new HydrusRequestError(404, 'no such thing'));
            await assert.rejects(client(availability).getServices(), HydrusRequestError);
            assert.equal(availability.isOnline(), true);
        });

        it("doesn't report a call the caller aborted", async () => {
            const availability = createHydrusAvailability();
            availability.markOnline();
            const controller = new AbortController();
            controller.abort();
            fake.failNext('getFile', new HydrusUnreachableError('aborted'));
            await assert.rejects(client(availability).getFile('cd'.repeat(32), { signal: controller.signal }));
            assert.equal(availability.isOnline(), true);
        });
    });

    describe('isHydrusOnline', () => {
        it('needs a registered availability that is online, and a saved connection', async () => {
            assert.equal(await isHydrusOnline(db), false, 'nothing registered');
            const availability = createHydrusAvailability();
            registerHydrusAvailability(db, availability);
            assert.equal(hydrusAvailabilityFor(db), availability);
            availability.markOnline();
            assert.equal(await isHydrusOnline(db), false, 'no connection');
            await saveConnection();
            assert.equal(await isHydrusOnline(db), true);
            availability.markOffline('closed');
            assert.equal(await isHydrusOnline(db), false);
            assert.equal(await hasHydrusConnection(db), true, 'the connected rule ignores the flag');
        });
    });
});
