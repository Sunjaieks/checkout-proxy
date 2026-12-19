/**
 * Host name lookups for the proxy's outbound connections, with a short cache.
 *
 * dns.lookup() runs getaddrinfo on libuv's threadpool, and libuv lets only half of the pool's threads resolve
 * at the same time. A page opens many connections to the same few hosts; answering repeats from the cache and
 * merging concurrent lookups of one host keeps those resolver slots free, so a slow lookup delays only its own
 * host instead of every connection queued behind it.
 */
import dns from 'node:dns';
import net from 'node:net';

const POSITIVE_TTL_MS = 4_000;
const NEGATIVE_TTL_MS = 2_000;
const RETRY_AFTER_MS = 3_000;
const MAX_ENTRIES = 4000;
const answers = new Map(); // key -> { addresses?, err?, expiresAt, seq }, oldest first
const waiting = new Map(); // key -> { callers, inFlight, settledSeq }
let nextSeq = 0;

export const clearDnsCache = () => answers.clear();

// Every caller gets its own copies, so none can change the cached answer.
const copyAddress = (address) => ({ ...address });

// Same signature and results as dns.lookup(), for the `lookup` option of net, tls, http and https.
// Positive responses are cached for POSITIVE_TTL_MS (4s) and negative responses for NEGATIVE_TTL_MS (2s).
// Out-of-order responses from older superseded lookups never overwrite unexpired newer positive answers,
// extend or resurrect negative caches, or abort post-expiry lookups.
export const lookupCached = (hostname, options, callback) => {
    if (typeof options === 'function') {
        callback = options;
        options = {};
    } else if (typeof options === 'number') {
        options = { family: options };
    }
    const { all = false, ...lookupOptions } = options ?? {};
    if (!hostname || typeof hostname !== 'string' || net.isIP(hostname)) {
        return dns.lookup(hostname, options, callback);
    }

    const deliver = (err, addresses) => {
        if (err) return callback(err);
        if (all) return callback(null, addresses.map(copyAddress));
        callback(null, addresses[0].address, addresses[0].family);
    };
    const key = JSON.stringify([
        hostname.toLowerCase(),
        lookupOptions.family ?? 0,
        lookupOptions.hints ?? 0,
        lookupOptions.order ?? lookupOptions.verbatim ?? null
    ]);
    const now = Date.now();
    const cached = answers.get(key);
    if (cached && cached.expiresAt > now) {
        process.nextTick(deliver, cached.err ?? null, cached.addresses);
        return;
    }
    let entry = waiting.get(key);
    if (!entry) {
        entry = { callers: [], inFlight: [], settledSeq: 0 };
        waiting.set(key, entry);
    }
    const latest = entry.inFlight.at(-1);
    const needNewLookup = !latest || latest.seq < entry.settledSeq || now - latest.startedAt >= RETRY_AFTER_MS;
    entry.callers.push(deliver);
    if (!needNewLookup) {
        return;
    }
    const flight = { seq: ++nextSeq, startedAt: now };
    entry.inFlight.push(flight);
    try {
        dns.lookup(hostname, { ...lookupOptions, all: true }, (rawErr, addresses) => {
            const err =
                rawErr ||
                (!addresses?.length
                    ? Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), {
                          code: 'ENOTFOUND',
                          syscall: 'getaddrinfo',
                          hostname
                      })
                    : null);
            const idx = entry.inFlight.indexOf(flight);
            if (idx !== -1) entry.inFlight.splice(idx, 1);
            const settledAt = Date.now();
            const isStale = flight.seq < entry.settledSeq;
            if (!isStale) entry.settledSeq = flight.seq;

            const current = answers.get(key);
            const hasValidPositive = current && !current.err && current.expiresAt > settledAt;

            if (!err) {
                if (!isStale || !hasValidPositive) {
                    answers.delete(key);
                    answers.set(key, { addresses, expiresAt: settledAt + POSITIVE_TTL_MS, seq: flight.seq });
                    if (answers.size > MAX_ENTRIES) answers.delete(answers.keys().next().value);
                }
                const resolved = isStale && hasValidPositive ? current.addresses : addresses;
                const callers = entry.callers.splice(0);
                if (entry.inFlight.length === 0) waiting.delete(key);
                callers.forEach((cb) => cb(null, resolved));
                return;
            }

            if (isStale) {
                if (entry.inFlight.length === 0) {
                    const callers = entry.callers.splice(0);
                    waiting.delete(key);
                    callers.forEach((cb) => (hasValidPositive ? cb(null, current.addresses) : cb(err)));
                }
                return;
            }

            if (!hasValidPositive) {
                answers.delete(key);
                answers.set(key, { err, expiresAt: settledAt + NEGATIVE_TTL_MS, seq: flight.seq });
                if (answers.size > MAX_ENTRIES) answers.delete(answers.keys().next().value);
            }
            const callers = entry.callers.splice(0);
            if (entry.inFlight.length === 0) waiting.delete(key);
            if (hasValidPositive) {
                callers.forEach((cb) => cb(null, current.addresses));
                return;
            }
            callers.forEach((cb) => cb(err));
        });
    } catch (syncErr) {
        const flightIdx = entry.inFlight.indexOf(flight);
        if (flightIdx !== -1) entry.inFlight.splice(flightIdx, 1);
        const callerIdx = entry.callers.lastIndexOf(deliver);
        if (callerIdx !== -1) entry.callers.splice(callerIdx, 1);
        if (entry.inFlight.length === 0 && entry.callers.length === 0) {
            waiting.delete(key);
        }
        throw syncErr;
    }
};
