// 画面から翻訳できる文字を集め、訳を書き込みます。

import { judge, normalize, parseI18nAttr, DEFAULT_TERMS } from './core.js';
import { getStore, getEntries } from './store.js';

/** 調べる場所: 拡張機能の設定欄、設定パネル、ポップアップ */
const ROOTS = [
    '#top-settings-holder', '#movingDivs', '#extensionsMenu', '#options', '#form_sheld',
    'dialog.popup', '#dialogue_popup', '#select_chat_popup', '#character_popup',
    '#floatingPrompt', '#cfgConfig', '#logprobsViewer',
].join(',');

/**
 * 会話が流れる場所。TauriTavern のエージェントとの会話は #chat の外に表示される。
 * - #ttas_agent_run_timeline_mount: Agent モードの実行タイムライン (入力欄の上。サブエージェントの画面も含む)
 * - .ttia-*: アプリ内アシスタントの会話と、会話の内容から付く題名
 */
export const CONVERSATIONS = '#chat, #ttas_agent_run_timeline_mount, .ttia-run, .ttia-heading, .ttia-session-title';

/** 対象外: チャット本文、キャラクター、ワールドインフォ、ペルソナなどのユーザーデータ、コード */
const EXCLUDED = [
    '.aiut-ignore', '[translate="no"]', '.template_element',
    'script', 'style', 'noscript', 'svg', 'pre', 'code', 'textarea', '[contenteditable]:not([contenteditable="false"])',
    // チャット
    CONVERSATIONS, '.mes', '.mes_text', '.mes_reasoning', '#select_chat_div', '#ChatHistoryCharName', '#toast-container',
    // キャラクター / グループ / タグ / ペルソナ
    '#rm_print_characters_block', '#HotSwapWrapper', '#rm_group_members', '#rm_group_add_members',
    '#rm_button_selected_ch', '.character_select', '.group_select', '.bogus_folder_select', '.avatar', '.avatar-container',
    '.ch_name', '.group_name', '.persona_name', '#user_avatar_block', '#your_name', '#persona_connections_list',
    '.tag:not(.actionable)', '.tag_name', '.tag_view_name', '#creator_notes_spoiler', '.creator_notes',
    // その他のユーザーデータの一覧
    '.bg_example', '#bg_current_folder_name', '.regex_script_name', '#qr--bar', '#qr--popout', '.qr--buttons',
    '.completion_prompt_manager_prompt_name', '.secretKeyManagerList', '.attachmentListItemName',
    '.select2-container', '.select2-dropdown', '.logit_bias_list', '.expression_list_item',
].join(',');

/** 選択肢がユーザーデータになりやすい select (data-i18n のある選択肢は訳す) */
const DATA_SELECT = /preset|profile|model|theme|world|lorebook|char|persona|voice|speaker|sampler|scheduler|workflow|lora|vae|upscaler|file|avatar|background|\btags?\b|group_?member|quick.?repl|language|locale|font|sd_style|connection|provider|quantiz|region/i;

const ATTRIBUTES = ['title', 'placeholder', 'data-tooltip', 'label'];
export const OBSERVED_ATTRIBUTES = [...ATTRIBUTES, 'data-i18n'];
const TEXT = '#text';
const MAX_LENGTH = 2000;

/** 翻訳先の公式辞書の訳 */
let officialValues = new Set();
export const setOfficialValues = values => { officialValues = new Set(values.map(normalize)); };

/** 書き換えた場所の原文。node → Map(属性名|#text → {original, applied}) */
let records = new WeakMap();
export const resetRecords = () => { records = new WeakMap(); };

const elementOf = node => node.nodeType === Node.TEXT_NODE ? node.parentElement : node;

export function isExcluded(element) {
    if (element.closest(EXCLUDED)) return true;
    const option = element.closest('option, optgroup');
    if (!option || option.hasAttribute('data-i18n')) return false;
    const select = option.closest('select');
    return Boolean(select) && DATA_SELECT.test(`${select.id} ${select.getAttribute('name') ?? ''} ${select.className}`);
}

// ---- ユーザーの名前を含む文字は送らない ----

const COMMON_NAMES = new Set(['user', 'assistant', 'system', 'none', 'default', 'new', 'chat', 'api']);
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const escapeRegex = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function createNameFilter() {
    const context = SillyTavern.getContext();
    const names = [
        ...(context.characters ?? []).map(x => x?.name),
        ...(context.groups ?? []).map(x => x?.name),
        ...Object.values(context.powerUserSettings?.personas ?? {}),
        ...(context.tags ?? []).map(x => x?.name),
        ...(context.getWorldInfoNames?.() ?? []),
        context.name1,
        context.name2,
    ].map(normalize).filter(Boolean);
    const exact = new Set(names.map(x => x.toLowerCase()));
    for (const option of document.querySelectorAll('select option:not([data-i18n])')) {
        const select = option.closest('select');
        if (DATA_SELECT.test(`${select?.id} ${select?.name} ${select?.className}`)) exact.add(normalize(option.textContent).toLowerCase());
    }
    for (const common of COMMON_NAMES) exact.delete(common);
    const partial = [...new Set(names)].filter(x => !COMMON_NAMES.has(x.toLowerCase()));
    // 漢字などの名前は前後に空白がないので、単語の区切りを見ない
    const unspaced = partial.filter(x => x.length >= 2 && UNSPACED.test(x));
    const spaced = partial.filter(x => x.length >= 3 && !UNSPACED.test(x)).map(escapeRegex);
    const regex = spaced.length ? new RegExp(`(?<![\\p{Script=Latin}\\p{N}])(?:${spaced.join('|')})(?![\\p{Script=Latin}\\p{N}])`, 'u') : null;
    return text => exact.has(text.toLowerCase()) || unspaced.some(x => text.includes(x)) || Boolean(regex?.test(text));
}

// ---- 収集 ----

const hasText = node => node.nodeType === Node.TEXT_NODE && node.nodeValue.trim();

function currentValue(node, attr) {
    return attr === TEXT ? node.nodeValue : node.getAttribute(attr);
}

function makeUnit(node, attr) {
    const value = currentValue(node, attr);
    if (value === null) return null;
    const map = records.get(node);
    let record = map?.get(attr);
    if (record && record.applied !== value) {
        map.delete(attr); // アプリ側が書き換えた
        record = undefined;
    }
    const original = record ? record.original : normalize(value);
    if (!original || original.length > MAX_LENGTH) return null;

    const element = elementOf(node);
    const i18n = element.getAttribute('data-i18n');
    let key = null;
    let dictionaryKeys = [];
    if (i18n) {
        const parts = parseI18nAttr(i18n).filter(x => x.attr === (attr === TEXT ? null : attr));
        dictionaryKeys = parts.map(x => x.key);
        const single = attr !== TEXT || (!element.firstElementChild && [...element.childNodes].filter(hasText).length === 1);
        if (single) key = dictionaryKeys[0] ?? null;
    }
    return { node, attr, element, original, key, dictionaryKeys };
}

/** root の中の翻訳できる場所をすべて返す (root 自身を含む) */
export function collectUnits(root) {
    const units = [];
    const addText = node => {
        const unit = node.parentElement && !isExcluded(node.parentElement) && makeUnit(node, TEXT);
        if (unit) units.push(unit);
    };
    const addAttributes = element => {
        // textarea の中身は読まないが、プレースホルダーや title は訳す
        const excluded = element.matches('textarea') ? isExcluded(element.parentElement ?? element) : isExcluded(element);
        if (excluded) return;
        for (const attr of ATTRIBUTES) {
            if (attr === 'label' && !element.matches('optgroup')) continue;
            const unit = element.hasAttribute(attr) && makeUnit(element, attr);
            if (unit) units.push(unit);
        }
    };

    if (root.nodeType === Node.TEXT_NODE) {
        if (root.parentElement?.closest(ROOTS)) addText(root);
        return units;
    }
    if (root.nodeType !== Node.ELEMENT_NODE) return units;

    const tops = root.closest(ROOTS)
        ? [root]
        : [...root.querySelectorAll(ROOTS)].filter(x => !x.parentElement?.closest(ROOTS));
    for (const top of tops) {
        addAttributes(top);
        const walker = document.createTreeWalker(top, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            if (node.nodeType === Node.TEXT_NODE) addText(node);
            else addAttributes(node);
        }
    }
    return units;
}

// ---- 判定 ----

const SENTINEL = '\u2063aiut-missing\u2063';

/**
 * @returns 各 unit の {status: 'skip'|'translated'|'saved'|'candidate'}
 */
export function createEvaluator(mode) {
    const { translate } = SillyTavern.getContext();
    const store = getStore();
    const entries = getEntries(mode.target);
    const excludedIds = new Set(store.excluded.ids);
    const excludedTerms = new Set([...DEFAULT_TERMS, ...store.excluded.terms].map(x => x.toLowerCase()));
    const isUserName = createNameFilter();

    return unit => {
        const { original, key, dictionaryKeys } = unit;
        if (excludedTerms.has(original.toLowerCase()) || excludedIds.has(key) || excludedIds.has(original)) {
            return { status: 'skip' };
        }
        if (mode.mode === 'same') {
            for (const dictionaryKey of dictionaryKeys) {
                const value = translate(SENTINEL, dictionaryKey);
                if (value === SENTINEL) continue;
                // 値がキーと同じ項目は、意図的な英語表記とみなす
                if (!(store.options.translateSameAsKey && value === dictionaryKey && value === original)) {
                    return { status: 'translated' };
                }
            }
        }
        const result = judge({ text: original, key, entries, target: mode.target, officialValues });
        if (result.status === 'candidate' && isUserName(original)) return { status: 'skip' };
        return result;
    };
}

// ---- 反映 ----

function write(unit, translated) {
    const { node, attr, element, original } = unit;
    let value = translated;
    if (attr === TEXT) {
        const current = node.nodeValue;
        value = current.match(/^\s*/)[0] + translated + current.match(/\s*$/)[0];
        // value 属性のない option は文字を変えると値も変わるので、先に固定する
        if (element.matches('option') && !element.hasAttribute('value')) element.setAttribute('value', element.value);
    }
    if (currentValue(node, attr) === value) return;
    if (!records.has(node)) records.set(node, new Map());
    records.get(node).set(attr, { original, applied: value });
    if (attr === TEXT) node.nodeValue = value;
    else node.setAttribute(attr, value);
}

/** そのキーを本体の辞書に足しても、アイコンなどが消えず、別の原文を上書きしないか */
function isSafeDictionaryKey(key, original, translated) {
    const roots = [document, ...[...document.querySelectorAll('template')].map(x => x.content)];
    for (const root of roots) {
        for (const element of root.querySelectorAll('[data-i18n]')) {
            for (const part of parseI18nAttr(element.getAttribute('data-i18n'))) {
                if (part.key !== key) continue;
                if (part.attr === null && element.firstElementChild) return false;
                if (part.attr !== null && !ATTRIBUTES.includes(part.attr)) return false;
                const value = part.attr === null ? element.textContent : element.getAttribute(part.attr);
                if (value !== null && ![original, translated].includes(normalize(value))) return false;
            }
        }
    }
    return true;
}

/**
 * 保存済みの訳を units に反映する。
 */
export function applyUnits(units, mode) {
    const evaluate = createEvaluator(mode);
    const dictionary = {};
    for (const unit of units) {
        const result = evaluate(unit);
        if (result.status !== 'saved' || result.entry.text === null) continue;
        const { text } = result.entry;
        write(unit, text);
        // 後から開く画面は本体の翻訳処理に任せる。applyLocale() は画面全体を書き戻すので呼ばない
        if (mode.mode === 'same' && unit.key && result.id === unit.key && !Object.hasOwn(dictionary, unit.key)
            && isSafeDictionaryKey(unit.key, unit.original, text)) {
            dictionary[unit.key] = text;
        }
    }
    if (Object.keys(dictionary).length) SillyTavern.getContext().addLocaleData(mode.target, dictionary);
}

// ---- 候補の一覧 ----

const LABELS = { '#text': 'label', title: 'tooltip', placeholder: 'placeholder', 'data-tooltip': 'tooltip', label: 'option group' };

function unitType(unit) {
    if (unit.attr !== TEXT) return LABELS[unit.attr];
    if (unit.element.closest('option')) return 'option';
    if (unit.element.closest('.menu_button, button')) return 'button';
    if (unit.element.closest('h1, h2, h3, h4, h5, .inline-drawer-header')) return 'heading';
    return 'label';
}

function placeOf(element) {
    const drawer = element.closest('.inline-drawer')?.querySelector('.inline-drawer-header b, .inline-drawer-header span');
    if (drawer) return normalize(drawer.textContent).slice(0, 40);
    if (element.closest('dialog.popup, #dialogue_popup')) return 'popup';
    return element.closest('.drawer-content')?.id ?? '';
}

// ---- 文脈 ----

const INLINE = 'a, abbr, b, br, code, em, i, kbd, mark, q, s, small, span, strong, sub, sup, u, var';
const MAX_CONTEXT = 600;

const textNodesOf = element => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const nodes = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) if (node.nodeValue.trim()) nodes.push(node);
    return nodes;
};

/** 太字やリンクで分かれた文の一部なら、文全体を返す */
function contextOf(unit, isUserName) {
    if (unit.attr !== TEXT) return undefined;
    let element = unit.element;
    while (element.matches(INLINE) && element.parentElement && [...element.parentElement.childNodes].some(hasText)) {
        element = element.parentElement;
    }
    // 直接の文字がなく要素が並んでいるだけの場所や、ブロックを含む場所は文とみなさない
    if (![...element.childNodes].some(hasText) || [...element.children].some(x => !x.matches(INLINE))) return undefined;
    const nodes = textNodesOf(element);
    if (nodes.length < 2) return undefined;
    // 対象外の部分は伏せ、訳した部分は原文に戻す
    const context = normalize(nodes.map(node => isExcluded(node.parentElement)
        ? ' … '
        : records.get(node)?.get(TEXT)?.original ?? node.nodeValue).join(''));
    return context.length <= MAX_CONTEXT && !isUserName(context) ? context : undefined;
}

export function findCandidates(mode) {
    const units = collectUnits(document.body);
    const evaluate = createEvaluator(mode);
    const isUserName = createNameFilter();
    const candidates = new Map();
    const keyOriginals = new Map();
    for (const unit of units) {
        if (unit.key) {
            if (!keyOriginals.has(unit.key)) keyOriginals.set(unit.key, new Set());
            keyOriginals.get(unit.key).add(unit.original);
        }
    }
    for (const unit of units) {
        if (evaluate(unit).status !== 'candidate') continue;
        const ambiguous = unit.key && keyOriginals.get(unit.key).size > 1;
        const key = ambiguous ? null : unit.key;
        const mapKey = JSON.stringify([key, unit.original]);
        if (!candidates.has(mapKey)) {
            candidates.set(mapKey, {
                key, original: unit.original, type: unitType(unit), place: placeOf(unit.element),
                context: contextOf(unit, isUserName),
            });
        }
    }
    return [...candidates.values()];
}
