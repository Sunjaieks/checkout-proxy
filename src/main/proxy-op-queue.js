// Runs operations one after another in the order they were queued. A failing operation does not
// stop the ones queued after it; its own caller still sees the rejection.
export const createSerialQueue = () => {
    let tail = Promise.resolve();
    return (op) => {
        const run = tail.then(() => op());
        tail = run.catch(() => undefined);
        return run;
    };
};
