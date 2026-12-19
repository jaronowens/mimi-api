/*
 * Whether Hydrus is online (specs/22-hydrus-availability): a connection is saved and Hydrus answered the last time Mimi
 * checked. Loaned media are only listed while it is, so GET /media never hands out file URLs that answer 502.
 *
 * The flag lives in memory. A background heartbeat keeps it (verify_access_key every HEARTBEAT_INTERVAL_MS), and so does
 * real traffic: every client made through wrapFactory reports its calls. A call that can't reach Hydrus, or whose key
 * Hydrus refuses, marks it offline; any call Hydrus answers marks it online. Requests only read the flag, so they never
 * wait on Hydrus. It starts offline and nothing is written when it flips: hiding loaned media is a read-time filter.
 *
 * Services reach the flag through the database connection they already have: the app registers its availability
 * against its connection (registerHydrusAvailability), and isHydrusOnline in service/fileSource.ts looks it up. A
 * connection with nothing registered counts as offline.
 */
import { HydrusClient, HydrusClientFactory, HydrusUnreachableError, HydrusAuthError } from './hydrusClient';
import { getHydrusConnection } from '../repository/hydrus';

const HEARTBEAT_INTERVAL_MS: number = 30_000;
/* How long a probe (and GET /hydrus's status check) waits for Hydrus before calling it unreachable. */
const STATUS_TIMEOUT_MS: number = 5000;

interface HydrusAvailability {
    isOnline(): boolean;
    /* When the flag was last set, by a probe or by real traffic. Null before the first check. */
    checkedAt(): Date | null;
    /* Why Hydrus is offline, if it is. */
    lastError(): string | null;
    markOnline(): void;
    markOffline(reason: string): void;
    /* `factory`, with every call of every client it makes reported to the flag. */
    wrapFactory(factory: HydrusClientFactory): HydrusClientFactory;
    /* Checks Hydrus once, with the saved connection. Resolves when the flag is set. Concurrent calls share one probe. */
    probe(db, factory: HydrusClientFactory): Promise<void>;
    /* Probes now, then every intervalMs, until stop(). The timer doesn't keep the process alive. */
    start(db, factory: HydrusClientFactory): void;
    stop(): void;
}

type AvailabilityOptions = {
    intervalMs?: number;
    timeoutMs?: number;
    /* Called once per flip, with the new state. */
    onChange?: (online: boolean) => void;
};

/* Whether an error says Hydrus can't be used at all: unreachable, or refusing the key. Other errors mean it answered. */
const isAvailabilityError = (err: unknown): boolean => err instanceof HydrusUnreachableError || err instanceof HydrusAuthError;

/* The AbortSignal among a client call's arguments, if any (getFile's options). */
const signalOf = (args: unknown[]): AbortSignal | undefined => {
    for (const arg of args) {
        if (arg && typeof arg === 'object' && 'signal' in arg) {
            return (arg as { signal?: AbortSignal }).signal;
        }
    }
    return undefined;
}

const createHydrusAvailability = ({ intervalMs = HEARTBEAT_INTERVAL_MS, timeoutMs = STATUS_TIMEOUT_MS, onChange }: AvailabilityOptions = {}): HydrusAvailability => {
    let online = false;
    let checkedAt: Date | null = null;
    let lastError: string | null = null;
    let timer: NodeJS.Timeout | null = null;
    let inFlight: Promise<void> | null = null;

    const set = (next: boolean, reason: string | null) => {
        checkedAt = new Date();
        lastError = next ? null : reason;
        if (next === online) {
            return;
        }
        online = next;
        if (next) {
            console.log('Hydrus is back online');
        } else {
            console.warn(`Hydrus is offline: ${reason}`);
        }
        onChange?.(next);
    };
    const markOnline = () => set(true, null);
    const markOffline = (reason: string) => set(false, reason);

    /* Reports a client call's outcome. A call the caller aborted says nothing about Hydrus, so it isn't reported. */
    const report = <T>(call: Promise<T>, signal: AbortSignal | undefined): Promise<T> => call.then(
        result => {
            markOnline();
            return result;
        },
        err => {
            if (!signal?.aborted) {
                if (isAvailabilityError(err)) {
                    markOffline((err as Error).message);
                } else {
                    markOnline();
                }
            }
            throw err;
        },
    );

    const wrapFactory = (factory: HydrusClientFactory): HydrusClientFactory => settings => {
        const client = factory(settings);
        // every method, so a client method added later is covered without touching this
        return new Proxy(client, {
            get(target, prop, receiver) {
                const value = Reflect.get(target, prop, receiver);
                if (typeof value !== 'function') {
                    return value;
                }
                return (...args: unknown[]) => {
                    const result = value.apply(target, args);
                    return result instanceof Promise ? report(result, signalOf(args)) : result;
                };
            },
        }) as HydrusClient;
    };

    const runProbe = async (db, factory: HydrusClientFactory) => {
        const connection = await getHydrusConnection(await db);
        if (!connection) {
            markOffline('there is no Hydrus connection');
            return;
        }
        try {
            await factory(connection).verifyAccessKey({ timeoutMs });
            markOnline();
        } catch (err) {
            // the probe has no caller to hand the error to, so every failure counts as offline
            markOffline((err as Error)?.message ?? String(err));
        }
    };

    const probe = (db, factory: HydrusClientFactory): Promise<void> => {
        inFlight ??= runProbe(db, factory)
            .catch(err => console.error('Hydrus availability check failed:', err))
            .finally(() => { inFlight = null; });
        return inFlight;
    };

    const start = (db, factory: HydrusClientFactory) => {
        stop();
        void probe(db, factory);
        timer = setInterval(() => void probe(db, factory), intervalMs);
        timer.unref();
    };

    const stop = () => {
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
    };

    return {
        isOnline: () => online,
        checkedAt: () => checkedAt,
        lastError: () => lastError,
        markOnline,
        markOffline,
        wrapFactory,
        probe,
        start,
        stop,
    };
}

/* Each app's availability, by its (resolved) database connection. Weak, so a closed test database lets go of it. */
const registry = new WeakMap<object, HydrusAvailability>();

const registerHydrusAvailability = (db: object, availability: HydrusAvailability): void => {
    registry.set(db, availability);
}

const hydrusAvailabilityFor = (db: object): HydrusAvailability | undefined => registry.get(db);

export {
    HydrusAvailability, createHydrusAvailability, registerHydrusAvailability, hydrusAvailabilityFor,
    HEARTBEAT_INTERVAL_MS, STATUS_TIMEOUT_MS,
};
