// AI を呼んで訳し、バッチごとに保存します。

import { buildPrompt, parseResponse, entryId, DEFAULT_TERMS } from './core.js';
import { getStore, getEntries, setEntry, save } from './store.js';

async function callModel(system, user, signal) {
    const context = SillyTavern.getContext();
    const { profileId, maxTokens } = getStore().options;
    if (profileId) {
        const response = await context.ConnectionManagerRequestService.sendRequest(
            profileId,
            [{ role: 'system', content: system }, { role: 'user', content: user }],
            maxTokens,
            { signal },
        );
        return response?.content ?? '';
    }
    // テキスト補完では文字列のプロンプトに「ペルソナ名:」が付くので、名前を空にして渡す
    const prompt = context.mainApi === 'openai' ? user : [{ role: 'user', content: user, name: '' }];
    return context.generateRaw({ prompt, systemPrompt: system, responseLength: maxTokens, trimNames: false });
}

/**
 * @param {{key: string|null, original: string, type: string, id?: string}[]} candidates
 * @param {{mode: object, languageName: string, signal: AbortSignal, onProgress: Function}} options
 */
export async function translateCandidates(candidates, { mode, languageName, signal, onProgress = () => {} }) {
    const store = getStore();
    const batchSize = Math.min(200, Math.max(1, Math.floor(store.options.batchSize) || 40));
    const terms = [...DEFAULT_TERMS, ...store.excluded.terms];
    const summary = { total: candidates.length, done: 0, saved: 0, rejected: 0, aborted: false, error: null };
    const aborted = new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    aborted.catch(() => {});
    let failures = 0;
    let next = 0;
    // generateRaw は本体の応答トークン数を一時的に書き換えるので、接続中の AI には同時に送らない
    const concurrency = store.options.profileId ? Math.min(10, Math.max(1, Math.floor(store.options.concurrency) || 1)) : 1;

    async function worker() {
        // エラーが出たら新しいバッチは送らない。送信済みのものは結果を待って保存する
        while (next < candidates.length && !signal.aborted && !summary.error) {
            const batch = candidates.slice(next, next += batchSize);
            try {
                const { system, user, tokens } = buildPrompt(batch, { languageName, target: mode.target, terms });
                const response = await Promise.race([callModel(system, user, signal), aborted]);
                const { results, rejected } = parseResponse(response, batch, tokens);
                const entries = getEntries(mode.target);
                for (const { item, text } of results) {
                    const id = item.id ?? entryId(entries, item.key, item.original);
                    if (Object.hasOwn(entries, id) && entries[id].manual && entries[id].original === item.original) continue;
                    setEntry(mode.target, id, item.original, text, item.context);
                    summary.saved++;
                }
                if (results.length) save();
                summary.rejected += rejected.length;
                failures = results.length ? 0 : failures + 1;
                if (rejected.length) console.warn('[AI UI Translator] rejected', rejected, { response });
            } catch (error) {
                if (signal.aborted) return;
                console.error('[AI UI Translator]', error);
                summary.error = error?.cause?.message ?? error?.message ?? String(error);
                return;
            }
            summary.done += batch.length;
            onProgress(summary);
            // 応答がまったく使えないことが続くなら、無駄に呼び続けない
            if (failures >= 2) summary.error ??= 'bad-response';
        }
    }

    await Promise.all(Array.from({ length: concurrency }, worker));
    summary.aborted = signal.aborted;
    return summary;
}
