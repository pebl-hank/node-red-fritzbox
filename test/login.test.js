'use strict';
const test = require('node:test');
const assert = require('node:assert');
const login = require('../lib/login');

// Invented values; the expected answers were calculated independently with Python (hashlib).
test('PBKDF2 answer matches an independent calculation', () => {
    assert.strictEqual(
        login.pbkdf2Response('2$6000$a1b2c3d4$1500$0f1e2d3c', 'invented Password 7'),
        '0f1e2d3c$dd71c605573365769cdc31adab1dd236751fe4ffba7919fd67d8c91912efd95a');
});

test('MD5 answer matches an independent calculation (umlaut)', () => {
    assert.strictEqual(login.md5Response('c0ffee42', 'Grün-7'), 'c0ffee42-aea91f114b057bc294b492d7c9edd608');
});

test('loginResponse picks the method by challenge format', () => {
    assert.match(login.loginResponse('2$10$aa$10$bb', 'x'), /^bb\$[0-9a-f]{64}$/);
    assert.match(login.loginResponse('abcdef12', 'x'), /^abcdef12-[0-9a-f]{32}$/);
});

test('MD5 replaces characters above code point 255 with a dot', () => {
    assert.strictEqual(login.md5Response('c', 'a€'), login.md5Response('c', 'a.'));
});

test('parseSessionInfo reads SID, block time and rights', () => {
    const xml = '<SessionInfo><SID>abcdef0123456789</SID><Challenge>2$1$a$1$b</Challenge>' +
        '<BlockTime>0</BlockTime><Rights><Name>HomeAuto</Name><Access>2</Access>' +
        '<Name>BoxAdmin</Name><Access>1</Access></Rights><Users><User last="1">anna</User></Users></SessionInfo>';
    const info = login.parseSessionInfo(xml);
    assert.strictEqual(info.sid, 'abcdef0123456789');
    assert.strictEqual(info.isValid, true);
    assert.strictEqual(info.blockTimeSeconds, 0);
    assert.deepStrictEqual(info.rights, { HomeAuto: 2, BoxAdmin: 1 });
    assert.deepStrictEqual(info.users, ['anna']);
});

test('parseSessionInfo marks the zero SID as invalid', () => {
    const info = login.parseSessionInfo('<SessionInfo><SID>0000000000000000</SID><BlockTime>8</BlockTime></SessionInfo>');
    assert.strictEqual(info.isValid, false);
    assert.strictEqual(info.blockTimeSeconds, 8);
});

test('xmlText ignores namespace prefixes and decodes entities', () => {
    assert.strictEqual(login.xmlText('<j:Name>A &amp; B</j:Name>', 'Name'), 'A & B');
});
