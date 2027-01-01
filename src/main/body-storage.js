import { MAX_BODY_STORAGE_BYTES } from '../constant/constant.js';

export const EVICTED_BODY_NOTICE = '[Checkout-Proxy]Body evicted from memory cache (exceeded 2GB storage budget)...';

/**
 * Compute byte footprint of a stored body value (raw Buffer descriptor, UTF-8 Buffer wrapper, or plain string).
 */
export function estimateStoredBodyBytes(payload) {
    if (payload === null || payload === undefined) return 0;
    if (typeof payload === 'string') return Buffer.byteLength(payload, 'utf8');
    if (Buffer.isBuffer(payload)) return payload.byteLength;
    if (typeof payload === 'object' && Number.isInteger(payload.byteLength) && payload.byteLength >= 0) {
        return payload.byteLength;
    }
    if (typeof payload === 'object' && Buffer.isBuffer(payload.buffer)) {
        return payload.buffer.byteLength;
    }
    return 0;
}

/**
 * Bounded storage for recorded Request Console request/response bodies.
 * Enforces a global byte budget (`maxBytes`, defaulting to 2 GB) via FIFO/LRU-by-write eviction
 * while keeping body buffers outside V8's JS string heap until an entry is actually inspected.
 */
export function createBodyStorage({ maxBytes = MAX_BODY_STORAGE_BYTES } = {}) {
    const entries = new Map(); // entryId -> { reqBody, resBody, reqBytes, resBytes, reqEvicted, resEvicted }
    const liveIds = new Set(); // insertion-ordered entryIds that currently hold > 0 bytes
    let totalBytes = 0;

    const evictEntryBodies = (targetId, record, preserveField = null) => {
        if (!record) return;
        if (preserveField !== 'reqBody' && record.reqBytes > 0) {
            totalBytes -= record.reqBytes;
            record.reqBody = undefined;
            record.reqBytes = 0;
            record.reqEvicted = true;
        }
        if (preserveField !== 'resBody' && record.resBytes > 0) {
            totalBytes -= record.resBytes;
            record.resBody = undefined;
            record.resBytes = 0;
            record.resEvicted = true;
        }
        if (record.reqBytes === 0 && record.resBytes === 0) {
            liveIds.delete(targetId);
        }
    };

    const set = (entryId, type, payload) => {
        if (entryId === undefined || entryId === null) return;
        if (type !== 'reqBody' && type !== 'resBody') return;

        const bytesKey = type === 'reqBody' ? 'reqBytes' : 'resBytes';
        const evictedKey = type === 'reqBody' ? 'reqEvicted' : 'resEvicted';
        let record = entries.get(entryId);
        if (!record) {
            record = {
                reqBody: undefined,
                resBody: undefined,
                reqBytes: 0,
                resBytes: 0,
                reqEvicted: false,
                resEvicted: false
            };
            entries.set(entryId, record);
        }

        // Remove previous byte contribution for this field if overwritten
        if (record[bytesKey] > 0) {
            totalBytes -= record[bytesKey];
            record[bytesKey] = 0;
        }

        const newBytes = estimateStoredBodyBytes(payload);
        // Single payload larger than entire budget cannot fit
        if (newBytes > maxBytes) {
            record[type] = undefined;
            record[bytesKey] = 0;
            record[evictedKey] = true;
            if (record.reqBytes === 0 && record.resBytes === 0) {
                liveIds.delete(entryId);
            }
            return;
        }

        record[type] = payload;
        record[bytesKey] = newBytes;
        record[evictedKey] = false;
        totalBytes += newBytes;

        // Refresh recency in liveIds when holding non-zero bytes
        liveIds.delete(entryId);
        if (record.reqBytes + record.resBytes > 0) {
            liveIds.add(entryId);
        }

        // Evict oldest live entries until within global byte budget
        for (const oldestId of liveIds) {
            if (totalBytes <= maxBytes) break;
            const oldestRecord = entries.get(oldestId);
            if (oldestId === entryId) {
                // Only evict the sibling field on the same entry if needed to fit `type`
                evictEntryBodies(oldestId, oldestRecord, type);
            } else {
                evictEntryBodies(oldestId, oldestRecord, null);
            }
        }
    };

    const get = (entryId) => {
        if (entryId === undefined || entryId === null) return null;
        const record = entries.get(entryId);
        if (!record) return null;
        return {
            reqBody: record.reqEvicted ? EVICTED_BODY_NOTICE : record.reqBody,
            resBody: record.resEvicted ? EVICTED_BODY_NOTICE : record.resBody
        };
    };

    const deleteEntry = (entryId) => {
        const record = entries.get(entryId);
        if (!record) return false;
        totalBytes -= record.reqBytes + record.resBytes;
        if (totalBytes < 0) totalBytes = 0;
        liveIds.delete(entryId);
        return entries.delete(entryId);
    };

    const clear = () => {
        entries.clear();
        liveIds.clear();
        totalBytes = 0;
    };

    return {
        set,
        get,
        has: (entryId) => entries.has(entryId),
        delete: deleteEntry,
        clear,
        get size() {
            return entries.size;
        },
        get liveSize() {
            return liveIds.size;
        },
        get totalBytes() {
            return totalBytes;
        },
        get maxBytes() {
            return maxBytes;
        }
    };
}
