const MODULE = 'ai_ui_translator';

const DEFAULT_OPTIONS = {
    enabled: true,
    target: 'auto',
    customCode: '',
    customName: '',
    batchSize: 40,
    concurrency: 1,
    profileId: '',
    maxTokens: 4096,
    translateSameAsKey: false,
};

export function getStore() {
    const { extensionSettings } = SillyTavern.getContext();
    const store = extensionSettings[MODULE] ??= {};
    store.entries ??= {};
    store.excluded ??= {};
    store.excluded.terms ??= [];
    store.excluded.ids ??= [];
    store.options ??= {};
    for (const [key, value] of Object.entries(DEFAULT_OPTIONS)) store.options[key] ??= value;
    return store;
}

export const save = () => SillyTavern.getContext().saveSettingsDebounced();

export function getEntries(lang) {
    return getStore().entries[lang] ??= {};
}

export function setEntry(lang, id, original, text, context) {
    if (id === '__proto__') return;
    getEntries(lang)[id] = { original, text, manual: false, updatedAt: Date.now(), ...(context && { context }) };
}
