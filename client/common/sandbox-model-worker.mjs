import { inspectModel } from './sandbox-model-formats.mjs';
import { safeFailure } from './sandbox-model-budget.mjs';

globalThis.onmessage = async ({ data: { file, ext, flags } }) => {
    try {
        const progress = (stage, ratio, stats) => globalThis.postMessage({ stage, ratio, stats });
        const result = await inspectModel(await file.arrayBuffer(), ext, null, { flags, progress });
        const transfers = new Set((result.views || []).map(view => view.buffer));
        if (result.buffer) transfers.add(result.buffer);
        globalThis.postMessage({ result }, [...transfers]);
    } catch (error) {
        globalThis.postMessage({ error: safeFailure(error) });
    }
};
