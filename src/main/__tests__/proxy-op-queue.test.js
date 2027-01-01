import { createSerialQueue } from '../proxy-op-queue';

const deferred = () => {
    let resolve;
    const promise = new Promise((r) => (resolve = r));
    return { promise, resolve };
};

describe('createSerialQueue', () => {
    test('an operation starts only after the previous one has settled', async () => {
        const run = createSerialQueue();
        const events = [];
        const gate = deferred();
        const first = run(async () => {
            events.push('first start');
            await gate.promise;
            events.push('first end');
            return 1;
        });
        const second = run(async () => {
            events.push('second start');
            return 2;
        });
        await Promise.resolve();
        await Promise.resolve();
        expect(events).toEqual(['first start']);
        gate.resolve();
        await expect(first).resolves.toBe(1);
        await expect(second).resolves.toBe(2);
        expect(events).toEqual(['first start', 'first end', 'second start']);
    });

    test('a failing or throwing operation does not block the next one', async () => {
        const run = createSerialQueue();
        const rejected = run(async () => {
            throw new Error('boom');
        });
        const thrown = run(() => {
            throw new Error('sync boom');
        });
        const after = run(async () => 'ran');
        await expect(rejected).rejects.toThrow('boom');
        await expect(thrown).rejects.toThrow('sync boom');
        await expect(after).resolves.toBe('ran');
    });
});
