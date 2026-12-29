'use strict';
const test = require('node:test');
const assert = require('node:assert');
const version = require('../lib/version');

test('parseFritzOsVersion reads model.major.minor', () => {
    assert.deepStrictEqual(version.parseFritzOsVersion('164.08.51'), { major: 8, minor: 51, text: '8.51' });
    assert.deepStrictEqual(version.parseFritzOsVersion('113.07.29-12345'), { major: 7, minor: 29, text: '7.29' });
    assert.strictEqual(version.parseFritzOsVersion('nonsense'), null);
    assert.strictEqual(version.parseFritzOsVersion(''), null);
});

test('classifyVersion sorts versions into the five classes', () => {
    const classify = (text) => version.classifyVersion(version.parseFritzOsVersion(text));
    assert.strictEqual(classify('1.07.57'), 'tooOld');
    assert.strictEqual(classify('1.08.10'), 'tooOld');
    assert.strictEqual(classify('1.08.20'), 'limited');
    assert.strictEqual(classify('1.08.50'), 'ok');
    assert.strictEqual(classify('1.08.51'), 'ok');
    assert.strictEqual(classify('1.08.60'), 'untested');
    assert.strictEqual(classify('1.09.00'), 'untested');
    assert.strictEqual(version.classifyVersion(null), 'unknown');
});

test('parseBoxInfo reads jason_boxinfo.xml with namespace', () => {
    const xml = '<j:BoxInfo xmlns:j="x"><j:Name>FRITZ!Box 4690</j:Name><j:Version>164.08.51</j:Version>' +
        '<j:Serial>123</j:Serial></j:BoxInfo>';
    const info = version.parseBoxInfo(xml);
    assert.strictEqual(info.model, 'FRITZ!Box 4690');
    assert.strictEqual(info.version.text, '8.51');
    assert.strictEqual(info.serial, '123');
});
