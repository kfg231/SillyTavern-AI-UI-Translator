import { resolveMode } from './src/core.js';
import { getStore } from './src/store.js';
import { CONVERSATIONS, OBSERVED_ATTRIBUTES, applyUnits, collectUnits, resetRecords, setOfficialValues } from './src/scanner.js';
import { createUi } from './src/ui.js';

let languages = [];
let observer = null;
let pending = new Set();
let timer = null;

function mode() {
    const { options } = getStore();
    const target = options.target === 'custom' ? options.customCode : options.target;
    return resolveMode(SillyTavern.getContext().getCurrentLocale(), languages.map(x => x.lang), target);
}

function languageName() {
    const { options } = getStore();
    if (options.target === 'custom' && options.customName) return options.customName;
    const { target } = mode();
    const known = languages.find(x => x.lang.toLowerCase() === target);
    if (known) return known.display;
    try {
        return new Intl.DisplayNames(['en'], { type: 'language' }).of(target) ?? target;
    } catch {
        return target;
    }
}

function apply(roots) {
    const current = mode();
    if (!getStore().options.enabled || current.mode === 'mismatch') return;
    const units = roots.filter(x => x.isConnected).flatMap(x => collectUnits(x));
    if (units.length) applyUnits(units, current);
}

function flush() {
    timer = null;
    const roots = [...pending];
    pending = new Set();
    apply(roots);
}

function onMutations(mutations) {
    for (const mutation of mutations) {
        const element = mutation.target.nodeType === Node.ELEMENT_NODE ? mutation.target : mutation.target.parentElement;
        // チャットの生成中は大量に変化するので、すぐに捨てる
        if (!element || element.closest(CONVERSATIONS)) continue;
        if (mutation.type === 'childList') mutation.addedNodes.forEach(node => pending.add(node));
        else pending.add(mutation.target);
    }
    if (pending.size && timer === null) timer = setTimeout(flush, 30);
}

function start() {
    if (observer || mode().mode === 'mismatch') return;
    observer = new MutationObserver(onMutations);
    observer.observe(document.body, {
        childList: true, subtree: true, characterData: true,
        attributes: true, attributeFilter: OBSERVED_ATTRIBUTES,
    });
    apply([document.body]);
}

function stop() {
    observer?.disconnect();
    observer = null;
    clearTimeout(timer);
    timer = null;
    pending = new Set();
}

async function loadDictionary() {
    const { target } = mode();
    const known = languages.find(x => x.lang.toLowerCase() === target);
    let dictionary = {};
    try {
        if (known) dictionary = await fetch(`/locales/${known.lang}.json`).then(response => response.ok ? response.json() : {});
    } catch (error) {
        console.warn('[AI UI Translator] could not load the official dictionary', error);
    }
    setOfficialValues(Object.values(dictionary));
}

async function init() {
    try {
        languages = await fetch('/locales/lang.json').then(response => response.json());
    } catch (error) {
        console.error('[AI UI Translator] could not load lang.json', error);
    }
    resetRecords();
    await loadDictionary();
    createUi({ languages, loadDictionary, mode, languageName, start, stop, applyAll: () => apply([document.body]) });
    if (getStore().options.enabled) start();
}

const { eventSource, eventTypes } = SillyTavern.getContext();
eventSource.once(eventTypes.APP_READY, init);
