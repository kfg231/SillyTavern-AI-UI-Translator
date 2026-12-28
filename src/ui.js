// 拡張機能パネルの欄と、候補・訳・除外語のポップアップ。

import { download } from '../../../../utils.js';
import { EXPORT_FORMAT, mergeImport, validateTranslation } from './core.js';
import { getStore, getEntries, save } from './store.js';
import { findCandidates } from './scanner.js';
import { translateCandidates } from './translator.js';
import { tr } from './i18n.js';

const PAGE = 100;

/** 小さな DOM 組み立て。文字は必ず textContent で入れる */
function h(tag, props = {}, ...children) {
    const element = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
        if (key.startsWith('on')) element.addEventListener(key.slice(2), value);
        else if (key in element) element[key] = value;
        else element.setAttribute(key, value);
    }
    element.append(...children.filter(x => x !== null && x !== undefined && x !== false));
    return element;
}

const button = (label, onclick, extra = '') => h('button', { type: 'button', className: `menu_button aiut-button ${extra}`, onclick }, label);
const field = (label, control) => h('label', { className: 'aiut-field' }, h('span', {}, label), control);

function showPopup(content) {
    const { Popup, POPUP_TYPE } = SillyTavern.getContext();
    const popup = new Popup(content, POPUP_TYPE.TEXT, '', { wide: true, large: true, allowVerticalScrolling: true, okButton: tr('close') });
    popup.dlg.classList.add('aiut-ignore');
    return popup.show();
}

export function createUi(app) {
    const store = getStore();
    let running = null;

    const status = h('div', { className: 'aiut-status', role: 'status' });
    const cancelButton = button(tr('cancel'), () => running?.abort(), 'aiut-cancel');
    cancelButton.hidden = true;
    const reloadButton = button(tr('reload'), () => location.reload(), 'aiut-reload');
    reloadButton.hidden = true;

    const report = (text, { reload = false } = {}) => {
        status.textContent = text;
        if (reload) reloadButton.hidden = false;
    };

    async function run(candidates) {
        if (running || !candidates.length) return;
        running = new AbortController();
        cancelButton.hidden = false;
        const progress = summary => report(tr('progress', summary));
        progress({ done: 0, total: candidates.length });
        try {
            const summary = await translateCandidates(candidates, {
                mode: app.mode(), languageName: app.languageName(), signal: running.signal, onProgress: progress,
            });
            app.applyAll();
            const lines = [tr('finished', summary)];
            if (summary.rejected) lines.push(tr('rejected', { n: summary.rejected }));
            if (summary.aborted) lines.push(tr('aborted'));
            if (summary.error) lines.push(summary.error === 'bad-response' ? tr('badResponse') : tr('failed', { message: summary.error }));
            report(lines.join(' '));
            return summary;
        } finally {
            running = null;
            cancelButton.hidden = true;
        }
    }

    // ---- 未翻訳の候補 ----

    function openCandidates() {
        const mode = app.mode();
        if (mode.mode === 'mismatch') return report(tr('mismatch'));
        let candidates = findCandidates(mode).map(candidate => ({ ...candidate, checked: true }));

        const root = h('div', { className: 'aiut-popup aiut-ignore' });
        const list = h('div', { className: 'aiut-list' });
        const heading = h('h3');
        const translateButton = button('', async () => {
            const selected = candidates.filter(x => x.checked);
            root.closest('dialog')?.querySelector('.popup-button-ok')?.click();
            await run(selected);
        }, 'aiut-translate');
        const update = () => {
            const count = candidates.filter(x => x.checked).length;
            heading.textContent = tr('candidates', { n: candidates.length });
            translateButton.textContent = tr('translate', { n: count });
            translateButton.disabled = !count || Boolean(running);
        };
        const render = () => {
            list.replaceChildren(...candidates.map(candidate => {
                const checkbox = h('input', { type: 'checkbox', checked: candidate.checked, onchange: () => { candidate.checked = checkbox.checked; update(); } });
                const row = h('div', { className: 'aiut-row' },
                    h('label', { className: 'aiut-main' }, checkbox, h('span', { className: 'aiut-original' }, candidate.original)),
                    h('small', {}, [candidate.type, candidate.place].filter(Boolean).join(' · ')),
                    button(tr('exclude'), () => {
                        store.excluded.ids.push(candidate.key ?? candidate.original);
                        save();
                        candidates = candidates.filter(x => x !== candidate);
                        row.remove();
                        update();
                    }, 'aiut-exclude'));
                return row;
            }));
            update();
        };
        const toggleAll = () => {
            const checked = !candidates.every(x => x.checked);
            candidates.forEach(x => { x.checked = checked; });
            render();
        };
        root.append(heading, h('p', {}, tr('candidatesNote')),
            h('div', { className: 'aiut-actions' }, button(tr('selectAll'), toggleAll), translateButton), list);
        render();
        return showPopup(root);
    }

    // ---- 訳の一覧 ----

    function openList() {
        const lang = app.mode().target;
        const entries = getEntries(lang);
        const root = h('div', { className: 'aiut-popup aiut-ignore' });
        const list = h('div', { className: 'aiut-list' });
        const note = h('div', { className: 'aiut-status' });
        let limit = PAGE;
        const search = h('input', { type: 'search', className: 'text_pole', placeholder: tr('search'), oninput: () => { limit = PAGE; render(); } });
        const changed = () => {
            note.textContent = tr('reloadNeeded');
            report(tr('reloadNeeded'), { reload: true });
            save();
        };

        const row = ([id, entry]) => {
            const input = h('textarea', { className: 'text_pole aiut-translation', rows: 1, value: entry.text ?? '', placeholder: entry.text === null ? tr('keptEnglish') : '' });
            const badge = h('small', {}, entry.manual ? tr('manual') : '');
            const retranslate = button(tr('retranslate'), async () => {
                retranslate.disabled = true;
                const summary = await run([{ id, key: null, original: entry.original, type: 'label', context: entry.context }]);
                retranslate.disabled = false;
                if (summary?.saved) {
                    input.value = entries[id].text ?? '';
                    changed();
                }
            }, 'aiut-retranslate');
            retranslate.disabled = entry.manual;
            input.addEventListener('change', () => {
                const text = input.value.trim();
                if (validateTranslation(entry.original, text)) {
                    note.textContent = tr('invalid');
                    input.value = entries[id]?.text ?? '';
                    return;
                }
                entries[id] = { original: entry.original, text, manual: true, updatedAt: Date.now() };
                badge.textContent = tr('manual');
                retranslate.disabled = true;
                changed();
            });
            const element = h('div', { className: 'aiut-row aiut-entry' },
                h('span', { className: 'aiut-original aiut-main' }, entry.original), input, badge, retranslate,
                button(tr('delete'), () => {
                    delete entries[id];
                    element.remove();
                    changed();
                }, 'aiut-delete'));
            return element;
        };
        const render = () => {
            const query = search.value.toLowerCase();
            const matches = Object.entries(entries)
                .filter(([, x]) => `${x.original}\n${x.text ?? ''}`.toLowerCase().includes(query))
                .sort((a, b) => b[1].updatedAt - a[1].updatedAt);
            list.replaceChildren(...matches.slice(0, limit).map(row));
            if (matches.length > limit) list.append(button(tr('more'), () => { limit += PAGE; render(); }));
            if (!matches.length) list.append(h('p', {}, tr('empty')));
        };
        root.append(h('h3', {}, `${tr('list')} (${lang})`), search, note, list);
        render();
        return showPopup(root);
    }

    // ---- 除外語 ----

    function openTerms() {
        const root = h('div', { className: 'aiut-popup aiut-ignore' });
        const terms = h('textarea', { className: 'text_pole aiut-terms', rows: 8, value: store.excluded.terms.join('\n') });
        const note = h('div', { className: 'aiut-status' });
        const items = h('div', { className: 'aiut-list' }, ...store.excluded.ids.map(id => {
            const row = h('div', { className: 'aiut-row' }, h('span', { className: 'aiut-main' }, id), button(tr('restore'), () => {
                store.excluded.ids = store.excluded.ids.filter(x => x !== id);
                save();
                row.remove();
            }));
            return row;
        }));
        root.append(h('h3', {}, tr('terms')), h('p', {}, tr('termsNote')), terms,
            button(tr('save'), () => {
                store.excluded.terms = [...new Set(terms.value.split('\n').map(x => x.trim()).filter(Boolean))];
                save();
                note.textContent = tr('saved');
            }), note, h('h4', {}, tr('excludedItems')), items);
        return showPopup(root);
    }

    // ---- 書き出し / 読み込み ----

    function exportFile() {
        const data = { format: EXPORT_FORMAT, version: 1, entries: store.entries, excluded: store.excluded };
        download(JSON.stringify(data, null, 2), `ai-ui-translator-${new Date().toISOString().slice(0, 10)}.json`, 'application/json');
    }

    const fileInput = h('input', {
        type: 'file', accept: '.json,application/json', hidden: true, className: 'aiut-import',
        onchange: async () => {
            const file = fileInput.files?.[0];
            fileInput.value = '';
            if (!file) return;
            try {
                const count = mergeImport(store, JSON.parse(await file.text()));
                save();
                app.applyAll();
                report(`${tr('imported', { n: count })} ${tr('reloadNeeded')}`, { reload: true });
            } catch (error) {
                console.error('[AI UI Translator] import failed', error);
                report(tr('importFailed'));
            }
        },
    });

    // ---- 設定欄 ----

    const options = store.options;
    const setOption = (key, value) => { options[key] = value; save(); };

    const enabled = h('input', {
        type: 'checkbox', checked: options.enabled, className: 'aiut-enabled',
        onchange: () => {
            setOption('enabled', enabled.checked);
            if (enabled.checked) app.start();
            else app.stop();
            report(enabled.checked ? '' : tr('reloadNeeded'), { reload: !enabled.checked });
        },
    });

    const targetChanged = () => {
        custom.hidden = target.value !== 'custom';
        setOption('target', target.value);
        app.loadDictionary();
        const mismatch = app.mode().mode === 'mismatch';
        report(mismatch ? tr('mismatch') : tr('reloadNeeded'), { reload: !mismatch });
    };
    const target = h('select', { className: 'text_pole aiut-target', onchange: targetChanged },
        h('option', { value: 'auto' }, tr('targetAuto')),
        h('option', { value: 'en' }, 'English'),
        ...app.languages.map(x => h('option', { value: x.lang }, x.display)),
        h('option', { value: 'custom' }, tr('targetCustom')));
    target.value = options.target;

    const textInput = (key, placeholder) => h('input', {
        type: 'text', className: `text_pole aiut-${key}`, value: options[key], placeholder,
        onchange: event => { setOption(key, event.target.value.trim()); targetChanged(); },
    });
    const custom = h('div', { className: 'aiut-custom' }, textInput('customCode', tr('customCode')), textInput('customName', tr('customName')));
    custom.hidden = options.target !== 'custom';

    let concurrency = null;
    const updateConcurrency = () => { if (concurrency) concurrency.disabled = !options.profileId; };
    const profile = h('select', { className: 'text_pole aiut-profile', onchange: () => { setOption('profileId', profile.value); updateConcurrency(); } });
    const fillProfiles = () => {
        let profiles = [];
        try {
            profiles = SillyTavern.getContext().ConnectionManagerRequestService.getSupportedProfiles();
        } catch { /* 接続プロファイル機能が無効 */ }
        profile.replaceChildren(h('option', { value: '' }, tr('modelCurrent')), ...profiles.map(x => h('option', { value: x.id }, x.name)));
        // 消されたプロファイルを指していたら、接続中の AI に戻す
        if (options.profileId && !profiles.some(x => x.id === options.profileId)) setOption('profileId', '');
        profile.value = options.profileId;
        updateConcurrency();
    };
    fillProfiles();
    profile.addEventListener('focus', fillProfiles);

    const numberInput = (key, min, max) => {
        const input = h('input', {
            type: 'number', className: `text_pole aiut-${key}`, min, max, value: options[key],
            onchange: () => {
                input.value = Math.min(max, Math.max(min, Math.floor(Number(input.value)) || options[key]));
                setOption(key, Number(input.value));
            },
        });
        return input;
    };

    concurrency = numberInput('concurrency', 1, 10);
    updateConcurrency();

    const sameAsKey = h('input', { type: 'checkbox', checked: options.translateSameAsKey, onchange: () => setOption('translateSameAsKey', sameAsKey.checked) });

    const panel = h('div', { id: 'ai_ui_translator_settings', className: 'aiut-ignore' },
        h('div', { className: 'inline-drawer' },
            h('div', { className: 'inline-drawer-toggle inline-drawer-header' },
                h('b', {}, tr('title')), h('div', { className: 'inline-drawer-icon fa-solid fa-circle-chevron-down down' })),
            h('div', { className: 'inline-drawer-content' },
                h('label', { className: 'checkbox_label' }, enabled, h('span', {}, tr('enabled'))),
                field(tr('target'), target), custom,
                field(tr('model'), profile),
                field(tr('batchSize'), numberInput('batchSize', 1, 200)),
                field(tr('concurrency'), concurrency),
                field(tr('maxTokens'), numberInput('maxTokens', 256, 64000)),
                h('label', { className: 'checkbox_label' }, sameAsKey, h('span', {}, tr('sameAsKey'))),
                h('div', { className: 'aiut-actions' },
                    button(tr('find'), openCandidates, 'aiut-find'),
                    button(tr('list'), openList, 'aiut-open-list'),
                    button(tr('terms'), openTerms, 'aiut-open-terms'),
                    button(tr('export'), exportFile, 'aiut-export'),
                    button(tr('import'), () => fileInput.click())),
                fileInput, status,
                h('div', { className: 'aiut-actions' }, cancelButton, reloadButton))));

    (document.getElementById('extensions_settings2') ?? document.getElementById('extensions_settings'))?.append(panel);
    if (app.mode().mode === 'mismatch') report(tr('mismatch'));
}
