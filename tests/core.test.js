import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from '../src/core.js';

const locales = ['ja-jp', 'fr-fr', 'ko-kr', 'ru-ru'];

test('resolveMode', () => {
    const pick = (locale, target) => core.resolveMode(locale, locales, target);
    assert.deepEqual([pick('ja-jp', 'auto').mode, pick('ja-jp', 'auto').target], ['same', 'ja-jp']);
    assert.deepEqual([pick('en-us', 'auto').mode, pick('en-us', 'auto').target], ['rewrite', 'ja-jp']);
    assert.equal(pick('ja', 'auto').mode, 'rewrite'); // 本体に "ja" の辞書はないので画面は英語
    assert.equal(pick('en', 'vi-vn').mode, 'rewrite');
    assert.equal(pick('ja-jp', 'fr-fr').mode, 'mismatch');
    assert.equal(pick('ja-jp', 'en').mode, 'mismatch');
    assert.equal(pick('en', 'en').mode, 'rewrite');
});

test('judge の順序', () => {
    const entries = { Key: { original: 'Old text', text: '古い', manual: false } };
    const judge = (text, target = 'ja-jp', key = 'Key') => core.judge({ text, key, entries, target }).status;
    assert.equal(judge('Old text'), 'saved');
    assert.equal(judge('New text'), 'candidate'); // 原文が変わった
    assert.equal(judge('APIの設定'), 'translated');
    assert.equal(judge('12 %'), 'skip');
    assert.equal(judge('x'), 'skip');
    for (const id of ['us-east1', 'max_completion_tokens', 'joy.png', 'org/model', 'https://example.com']) assert.equal(judge(id), 'skip', id);
    for (const word of ['Top-K', 'Auto-connect', 'Notifications:', 'Z.AI']) assert.equal(judge(word), 'candidate', word);
    assert.equal(judge('설정', 'ko-kr'), 'translated');
    // 中国語などが混ざっていても候補にする
    for (const text of ['设置', '删', 'API 设置', '开/关', '预设', '설정', 'Настройки']) assert.equal(judge(text), 'candidate', text);
    for (const text of ['文件', '詳細', '連携中']) assert.equal(judge(text), 'candidate', text);
    for (const text of ['设置', 'API 设置', '設定を開く']) assert.equal(judge(text, 'en'), 'candidate', text);
    for (const text of ['Settings', 'Paramètres', 'Top-K τ']) assert.equal(judge(text, 'en'), 'translated', text);
    assert.equal(judge('打开设置', 'zh-cn'), 'candidate'); // 中国語かどうかは AI が判断する
    assert.equal(core.judge({ text: '接続', key: null, entries, target: 'ja-jp', officialValues: new Set(['接続']) }).status, 'translated');
    assert.equal(judge('τ'), 'skip');
    assert.equal(judge('Настройки', 'ru-ru'), 'translated');
    assert.equal(judge('Paramètres', 'fr-fr'), 'candidate');
});

test('手動の訳は別の原文に上書きされない', () => {
    const entries = { Key: { original: 'Old', text: '古', manual: true } };
    assert.equal(core.entryId(entries, 'Key', 'New'), 'New');
    assert.equal(core.entryId(entries, 'Other', 'New'), 'Other');
    assert.equal(core.entryId(entries, 'Key', 'New', true), 'New');
});

test('置換文字列は伏せて送り、元に戻せる', () => {
    const text = 'Hi {{user}}, ${0} of %s <BOT> {{a::{{b}}}} {name}';
    const { masked, tokens } = core.mask(text);
    assert.doesNotMatch(masked, /\{|\$|<|%/);
    assert.equal(core.unmask(masked, tokens), text);
});

test('validateTranslation', () => {
    const check = core.validateTranslation;
    assert.equal(check('Delete ${0}?', '${0}を削除?'), null);
    assert.equal(check('${0} and ${1}', '${1}と${0}'), null);
    assert.equal(check('Delete ${0}?', '削除?'), 'placeholder');
    assert.equal(check('Name {{user}}', '名前 {{char}}'), 'placeholder');
    assert.equal(check('Bold', '<b>太字</b>'), 'html');
    assert.equal(check('Bold', '  '), 'empty');
});

const items = ['Save', 'Hello {{user}}', 'Déjà', 'Missing', 'Broken ${0}'].map(original => ({ original, type: 'label' }));

test('buildPrompt はマクロを含めない', () => {
    const { system, user } = core.buildPrompt(items, { languageName: 'Japanese', target: 'ja-jp', terms: ['API', 'Save'] });
    assert.doesNotMatch(system + user, /\{\{|\$\{/);
    assert.match(system, /Never translate these terms: Save/);
    assert.match(system, /commands \(such as \/help\)/);
});

test('parseResponse', () => {
    const { tokens } = core.buildPrompt(items, { languageName: 'Japanese', target: 'ja-jp', terms: [] });
    const response = '<think>[x]</think>```json\n[{"id":1,"text":"保存"},{"id":2,"text":"こんにちは ⟦0⟧"},{"id":3,"text":null},{"id":5,"text":"壊れ"}]\n```';
    const { results, rejected } = core.parseResponse(response, items, tokens);
    assert.deepEqual(results.map(x => x.text), ['保存', 'こんにちは {{user}}', null]);
    assert.deepEqual(rejected.map(x => x.reason), ['missing', 'placeholder']);
    // 途中で切れた応答
    const cut = core.parseResponse('[{"id":1,"text":"保存 }"},{"id":2,"te', items, tokens);
    assert.deepEqual(cut.results.map(x => x.text), ['保存 }']);
    assert.equal(core.parseResponse('I cannot do that', items, tokens).results.length, 0);
});

test('mergeImport', () => {
    const store = { entries: { 'ja-jp': { A: { original: 'A', text: '手動', manual: true } } }, excluded: { terms: [], ids: [] } };
    const data = JSON.parse(`{"format":"ai-ui-translator","entries":{"ja-jp":{
        "A":{"original":"A","text":"AI"},
        "B":{"original":"B","text":"び"},
        "C":{"original":"C","text":"<img src=x onerror=1>"},
        "__proto__":{"original":"D","text":"d"}}},
        "excluded":{"terms":["Foo"]}}`);
    assert.equal(core.mergeImport(store, data), 1);
    assert.equal(store.entries['ja-jp'].A.text, '手動');
    assert.equal(store.entries['ja-jp'].B.text, 'び');
    assert.equal(store.entries['ja-jp'].C, undefined);
    assert.deepEqual(store.excluded.terms, ['Foo']);
    assert.throws(() => core.mergeImport(store, { entries: {} }));
});

test('文脈は伏せた形で添える', () => {
    const { system, user } = core.buildPrompt([{ original: 'here', type: 'label', context: 'Click here, {{user}}' }], { languageName: 'Japanese', target: 'ja-jp', terms: [] });
    assert.equal(JSON.parse(user)[0].context, 'Click here, …');
    assert.match(system, /詳細/);
});
