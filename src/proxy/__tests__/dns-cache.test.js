/**
 * Tests for lookupCached: positive cache 4s, negative cache 2s, concurrent lookups merged,
 * slow lookups hedged after 3s, and out-of-order responses from older superseded lookups protected.
 */
import dns from 'node:dns';
import { clearDnsCache, lookupCached } from '../dns-cache.js';

const ADDRESSES = [
    { address: '10.0.0.1', family: 4 },
    { address: '10.0.0.2', family: 4 }
];
const lookup = (host, options) =>
    new Promise((resolve, reject) => lookupCached(host, options, (err, ...result) => (err ? reject(err) : resolve(result))));

let resolver;
beforeEach(() => {
    clearDnsCache();
    resolver = jest.spyOn(dns, 'lookup').mockImplementation((host, options, cb) => {
        setImmediate(() => cb(null, ADDRESSES));
    });
});
afterEach(() => resolver.mockRestore());

test('concurrent lookups of one host share a single resolver call', async () => {
    const [list, single] = await Promise.all([lookup('a.example', { all: true }), lookup('a.example', {})]);
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(resolver.mock.calls[0][1]).toEqual({ all: true });
    expect(list).toEqual([ADDRESSES]);
    expect(single).toEqual(['10.0.0.1', 4]);
});

test('a resolved host is cached for 4s and re-queried after 4s', async () => {
    let now = 1_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
        expect(await lookup('b.example', {})).toEqual(['10.0.0.1', 4]);
        expect(resolver).toHaveBeenCalledTimes(1);

        now = 4_999;
        expect(await lookup('B.EXAMPLE', {})).toEqual(['10.0.0.1', 4]);
        expect(resolver).toHaveBeenCalledTimes(1);

        now = 5_000;
        expect(await lookup('b.example', {})).toEqual(['10.0.0.1', 4]);
        expect(resolver).toHaveBeenCalledTimes(2);
    } finally {
        nowSpy.mockRestore();
    }
});

test('different lookup options are resolved separately', async () => {
    await lookup('c.example', { family: 4 });
    await lookup('c.example', { family: 6 });
    expect(resolver).toHaveBeenCalledTimes(2);
});

test('a failed lookup is cached for 2s from response time and retried after 2s', async () => {
    let now = 1_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
        resolver.mockImplementationOnce((host, options, cb) => {
            now = 1_500; // DNS error arrives at t=1.5s -> negative cache valid until t=3.5s
            setImmediate(() => cb(new Error('ENOTFOUND')));
        });
        await expect(lookup('d.example', {})).rejects.toThrow('ENOTFOUND');
        expect(resolver).toHaveBeenCalledTimes(1);

        // Within 2s of response (t=3.499s): answered from negative cache without calling dns.lookup again.
        now = 3_499;
        await expect(lookup('d.example', {})).rejects.toThrow('ENOTFOUND');
        expect(resolver).toHaveBeenCalledTimes(1);

        // At 2s after response (t=3.5s): negative cache expired -> triggers fresh dns.lookup and succeeds.
        now = 3_500;
        expect(await lookup('d.example', {})).toEqual(['10.0.0.1', 4]);
        expect(resolver).toHaveBeenCalledTimes(2);
    } finally {
        nowSpy.mockRestore();
    }
});

test('clearDnsCache drops both resolved and failed cached answers', async () => {
    await lookup('e.example', {});
    clearDnsCache();
    await lookup('e.example', {});
    expect(resolver).toHaveBeenCalledTimes(2);

    resolver.mockImplementationOnce((host, options, cb) => setImmediate(() => cb(new Error('EAI_AGAIN'))));
    await expect(lookup('e2.example', {})).rejects.toThrow('EAI_AGAIN');
    clearDnsCache();
    expect(await lookup('e2.example', {})).toEqual(['10.0.0.1', 4]);
    expect(resolver).toHaveBeenCalledTimes(4);
});

test('hedges a lookup stuck for 3s: out-of-order older success does not overwrite unexpired newer positive cache, but refreshes once expired', async () => {
    const pending = [];
    resolver.mockImplementation((host, options, cb) => {
        pending.push(cb);
    });
    let now = 1_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
        const first = jest.fn();
        lookupCached('f.example', {}, first);
        expect(pending).toHaveLength(1);

        // Before 3s: merges with the first lookup.
        now = 3_999;
        const second = jest.fn();
        lookupCached('f.example', {}, second);
        expect(pending).toHaveLength(1);

        // At 3s: launches a fresh lookup; another caller right after shares it instead of stampeding.
        now = 4_000;
        const third = jest.fn();
        lookupCached('f.example', {}, third);
        expect(pending).toHaveLength(2);

        now = 4_100;
        const fourth = jest.fn();
        lookupCached('f.example', {}, fourth);
        expect(pending).toHaveLength(2);

        // Newer lookup (#2) responds first at t=4.1s -> caches '10.0.0.20' until t=8.1s and delivers to all 4 waiters.
        pending[1](null, [{ address: '10.0.0.20', family: 4 }]);
        for (const cb of [first, second, third, fourth]) {
            expect(cb).toHaveBeenCalledTimes(1);
            expect(cb).toHaveBeenCalledWith(null, '10.0.0.20', 4);
        }

        // If older lookup (#1) responds at t=5s while '10.0.0.20' is STILL unexpired, '10.0.0.20' is preserved.
        now = 5_000;
        pending[0](null, [{ address: '10.0.0.10', family: 4 }]);
        expect(await lookup('f.example', {})).toEqual(['10.0.0.20', 4]);

        // And if an older lookup responds AFTER the newer positive cache has expired, it refreshes the cache & waiters.
        now = 10_000;
        const a1 = lookup('f-expired.example', {});
        now = 13_000;
        const a2 = lookup('f-expired.example', {});
        expect(pending).toHaveLength(4);
        pending[3](null, [{ address: '10.0.0.22', family: 4 }]);
        expect(await Promise.all([a1, a2])).toEqual([
            ['10.0.0.22', 4],
            ['10.0.0.22', 4]
        ]);
        now = 17_500; // > 13s + 4s: cache expired
        const a3 = lookup('f-expired.example', {});
        expect(pending).toHaveLength(5);
        pending[2](null, [{ address: '10.0.0.11', family: 4 }]);
        expect(await a3).toEqual(['10.0.0.11', 4]);
        pending[4](null, [{ address: '10.0.0.33', family: 4 }]);
        expect(await lookup('f-expired.example', {})).toEqual(['10.0.0.33', 4]);
    } finally {
        nowSpy.mockRestore();
    }
});

test('hedges a lookup stuck for 3s: older response first, then newer response refreshes cache and new waiters', async () => {
    const pending = [];
    resolver.mockImplementation((host, options, cb) => {
        pending.push(cb);
    });
    let now = 1_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
        const first = lookup('g.example', {});
        now = 4_000;
        const second = lookup('g.example', {});
        expect(pending).toHaveLength(2);

        // Older lookup answers first -> resolves both waiters and caches.
        pending[0](null, [{ address: '10.0.1.1', family: 4 }]);
        expect(await Promise.all([first, second])).toEqual([
            ['10.0.1.1', 4],
            ['10.0.1.1', 4]
        ]);
        expect(await lookup('g.example', {})).toEqual(['10.0.1.1', 4]);

        // If cache is cleared and a new caller waits on the still-in-flight 2nd lookup, its answer delivers & caches.
        clearDnsCache();
        now = 4_500;
        const third = lookup('g.example', {});
        expect(pending).toHaveLength(2);

        pending[1](null, [{ address: '10.0.1.2', family: 4 }]);
        expect(await third).toEqual(['10.0.1.2', 4]);
        expect(await lookup('g.example', {})).toEqual(['10.0.1.2', 4]);
    } finally {
        nowSpy.mockRestore();
    }
});

test('in-order failures: newer hedged failure refreshes 2s negative cache, while in-flight success heals it', async () => {
    const pending = [];
    resolver.mockImplementation((host, options, cb) => {
        pending.push(cb);
    });
    let now = 0;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
        // t=0s: lookup #1; t=3s: hedged lookup #2.
        const c1 = lookup('h.example', {});
        now = 3_000;
        const c2 = lookup('h.example', {});
        expect(pending).toHaveLength(2);

        // t=3.5s: lookup #1 fails -> settles c1 & c2, caches error for 2s (until 5.5s).
        now = 3_500;
        pending[0](new Error('EAI_AGAIN_1'));
        await expect(c1).rejects.toThrow('EAI_AGAIN_1');
        await expect(c2).rejects.toThrow('EAI_AGAIN_1');

        now = 5_499;
        await expect(lookup('h.example', {})).rejects.toThrow('EAI_AGAIN_1');
        expect(pending).toHaveLength(2);

        // t=5.0s (or 5.499s): if newer lookup #2 also fails at t=5.499s, negative cache extends 2s to 7.499s.
        pending[1](new Error('EAI_AGAIN_2'));
        now = 7_498;
        await expect(lookup('h.example', {})).rejects.toThrow('EAI_AGAIN_2');
        expect(pending).toHaveLength(2);

        // At t=7.499s: negative cache expires -> fresh lookup #3 starts and heals cache when it succeeds.
        now = 7_499;
        const c3 = lookup('h.example', {});
        expect(pending).toHaveLength(3);
        pending[2](null, [{ address: '10.0.2.3', family: 4 }]);
        expect(await c3).toEqual(['10.0.2.3', 4]);
    } finally {
        nowSpy.mockRestore();
    }
});

test('out-of-order protection: an older hung lookup failing late does not overwrite positive cache, extend negative cache, resurrect expired negative cache, or abort post-expiry lookups', async () => {
    const pending = [];
    resolver.mockImplementation((host, options, cb) => {
        pending.push(cb);
    });
    let now = 0;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
        // Case A: #1 (t=0) hangs, #2 (t=3s) fails quickly at t=3.1s (negative cache until t=5.1s).
        const c1 = lookup('stale-neg.example', {});
        now = 3_000;
        const c2 = lookup('stale-neg.example', {});
        expect(pending).toHaveLength(2);

        now = 3_100;
        pending[1](new Error('ENOTFOUND_NEW'));
        await expect(c1).rejects.toThrow('ENOTFOUND_NEW');
        await expect(c2).rejects.toThrow('ENOTFOUND_NEW');

        // After 2s negative cache expires (t=5.2s), a new caller launches #3.
        now = 5_200;
        const c3 = lookup('stale-neg.example', {});
        expect(pending).toHaveLength(3);

        // At t=5.3s, ancient #1 finally times out -> MUST NOT kill c3 and MUST NOT resurrect negative cache!
        now = 5_300;
        pending[0](new Error('ETIMEDOUT_OLD'));

        // #3 succeeds at t=5.4s -> c3 resolves cleanly!
        now = 5_400;
        pending[2](null, [{ address: '10.0.8.8', family: 4 }]);
        expect(await c3).toEqual(['10.0.8.8', 4]);

        // Case B: #1 (t=10s) hangs, #2 (t=13s) fails at t=13.1s (negative cache until 15.1s),
        // #1 fails at t=14.5s -> MUST NOT extend negative cache beyond 15.1s!
        now = 10_000;
        const d1 = lookup('no-extend.example', {});
        now = 13_000;
        const d2 = lookup('no-extend.example', {});
        expect(pending).toHaveLength(5);

        now = 13_100;
        pending[4](new Error('ENOTFOUND_2'));
        await expect(d1).rejects.toThrow('ENOTFOUND_2');
        await expect(d2).rejects.toThrow('ENOTFOUND_2');

        now = 14_500;
        pending[3](new Error('ETIMEDOUT_1'));

        // At t=15.1s (2s after #2 failed, even though only 0.6s after #1 failed), negative cache is already expired!
        now = 15_100;
        const d3 = lookup('no-extend.example', {});
        expect(pending).toHaveLength(6);
        pending[5](null, [{ address: '10.0.9.9', family: 4 }]);
        expect(await d3).toEqual(['10.0.9.9', 4]);
    } finally {
        nowSpy.mockRestore();
    }
});

test('synchronous throw from dns.lookup rolls back waiting state without leaking in-flight entries', async () => {
    resolver.mockImplementationOnce(() => {
        throw new TypeError('ERR_INVALID_ARG_VALUE');
    });
    expect(() => lookupCached('sync-throw.example', {}, () => {})).toThrow('ERR_INVALID_ARG_VALUE');

    // Immediately after (< 3s RETRY_AFTER_MS), a valid call must start a fresh lookup instead of hanging on a leaked slot.
    expect(await lookup('sync-throw.example', {})).toEqual(['10.0.0.1', 4]);
    expect(resolver).toHaveBeenCalledTimes(2);
});

test('empty hostname delegates to dns.lookup and empty addresses array is treated as ENOTFOUND without TypeError', async () => {
    expect(await lookup('', {})).toEqual([ADDRESSES]);
    expect(resolver).toHaveBeenCalledTimes(1);

    // Simulate resolver returning (null, []) for a non-empty host: both concurrent callers get ENOTFOUND cleanly.
    resolver.mockImplementationOnce((host, options, cb) => {
        setImmediate(() => cb(null, []));
    });
    const [r1, r2] = await Promise.allSettled([lookup('empty-addr.example', {}), lookup('empty-addr.example', {})]);
    expect(r1.status).toBe('rejected');
    expect(r1.reason.code).toBe('ENOTFOUND');
    expect(r2.status).toBe('rejected');
    expect(r2.reason.code).toBe('ENOTFOUND');
});
