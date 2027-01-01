const { createBodyStorage, estimateStoredBodyBytes, EVICTED_BODY_NOTICE } = require('../body-storage.js');
const { MAX_BODY_STORAGE_BYTES } = require('../../constant/constant.js');

describe('body-storage (2GB bounded Request Console body cache)', () => {
    test('defaults maxBytes to 2 GB (MAX_BODY_STORAGE_BYTES)', () => {
        const storage = createBodyStorage();
        expect(MAX_BODY_STORAGE_BYTES).toBe(2 * 1024 * 1024 * 1024);
        expect(storage.maxBytes).toBe(MAX_BODY_STORAGE_BYTES);
        expect(storage.totalBytes).toBe(0);
        expect(storage.size).toBe(0);
        expect(storage.liveSize).toBe(0);
    });

    test('estimateStoredBodyBytes measures strings, raw Buffers, lazy descriptors, and nullish values', () => {
        expect(estimateStoredBodyBytes(null)).toBe(0);
        expect(estimateStoredBodyBytes(undefined)).toBe(0);
        expect(estimateStoredBodyBytes('hello')).toBe(5);
        expect(estimateStoredBodyBytes('日本語')).toBe(9);
        expect(estimateStoredBodyBytes(Buffer.alloc(128))).toBe(128);
        expect(estimateStoredBodyBytes({ __lazyBody: true, raw: Buffer.alloc(64), byteLength: 64 })).toBe(64);
        expect(estimateStoredBodyBytes({ __lazyUtf8: true, buffer: Buffer.alloc(256) })).toBe(256);
    });

    test('tracks exact bytes across set, field overwrite, delete, and clear', () => {
        const storage = createBodyStorage({ maxBytes: 1024 });

        storage.set('req-1', 'reqBody', Buffer.from('1234567890')); // 10B
        storage.set('req-1', 'resBody', { __lazyBody: true, raw: Buffer.alloc(40), byteLength: 40 }); // +40B = 50B
        expect(storage.totalBytes).toBe(50);
        expect(storage.size).toBe(1);
        expect(storage.liveSize).toBe(1);

        // Overwriting resBody with a smaller payload subtracts old 40B and adds 15B -> 25B
        storage.set('req-1', 'resBody', '123456789012345');
        expect(storage.totalBytes).toBe(25);
        expect(storage.get('req-1').resBody).toBe('123456789012345');

        storage.set('req-2', 'resBody', Buffer.alloc(75)); // +75B = 100B
        expect(storage.totalBytes).toBe(100);
        expect(storage.liveSize).toBe(2);

        expect(storage.delete('req-1')).toBe(true);
        expect(storage.totalBytes).toBe(75);
        expect(storage.get('req-1')).toBeNull();
        expect(storage.liveSize).toBe(1);

        storage.clear();
        expect(storage.totalBytes).toBe(0);
        expect(storage.size).toBe(0);
        expect(storage.liveSize).toBe(0);
    });

    test('evicts oldest live entries FIFO when global byte budget is exceeded and returns EVICTED_BODY_NOTICE', () => {
        const storage = createBodyStorage({ maxBytes: 100 });

        storage.set('e1', 'reqBody', 'a'.repeat(30)); // 30B
        storage.set('e1', 'resBody', 'b'.repeat(30)); // 60B total
        storage.set('e2', 'resBody', 'c'.repeat(35)); // 95B total
        expect(storage.totalBytes).toBe(95);

        // Adding 40B pushes total to 135B > 100B -> evicts oldest entry e1 (-60B) -> 75B
        storage.set('e3', 'resBody', 'd'.repeat(40));
        expect(storage.totalBytes).toBe(75);
        expect(storage.liveSize).toBe(2);

        // e1 metadata remains so UI shows explicit eviction notice instead of blank body
        expect(storage.get('e1')).toEqual({
            reqBody: EVICTED_BODY_NOTICE,
            resBody: EVICTED_BODY_NOTICE
        });
        expect(storage.get('e2').resBody).toBe('c'.repeat(35));
        expect(storage.get('e2').reqBody).toBeUndefined(); // never stored, not evicted
        expect(storage.get('e3').resBody).toBe('d'.repeat(40));
    });

    test('evicts sibling reqBody on the same entry if needed to fit resBody within budget', () => {
        const storage = createBodyStorage({ maxBytes: 100 });

        storage.set('same', 'reqBody', Buffer.alloc(60));
        expect(storage.totalBytes).toBe(60);

        storage.set('same', 'resBody', Buffer.alloc(70));
        expect(storage.totalBytes).toBe(70);

        const entry = storage.get('same');
        expect(entry.reqBody).toBe(EVICTED_BODY_NOTICE);
        expect(Buffer.isBuffer(entry.resBody)).toBe(true);
        expect(entry.resBody.byteLength).toBe(70);
    });

    test('marks single payload exceeding entire maxBytes as evicted without evicting existing entries', () => {
        const storage = createBodyStorage({ maxBytes: 100 });

        storage.set('keep', 'resBody', 'k'.repeat(50));
        storage.set('huge', 'resBody', Buffer.alloc(250));

        expect(storage.totalBytes).toBe(50);
        expect(storage.get('keep').resBody).toBe('k'.repeat(50));
        expect(storage.get('huge').resBody).toBe(EVICTED_BODY_NOTICE);
    });
});
