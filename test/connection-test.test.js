'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { MockBox } = require('./mock-box');
const { FritzSession } = require('../lib/session');
const { testConnection } = require('../lib/connection-test');

/** Run the connection test against a mock box with the given options. */
async function runAgainst(boxOptions, password) {
    const box = new MockBox(boxOptions);
    const baseUrl = await box.start(0);
    const session = new FritzSession({ baseUrl: baseUrl, username: 'test', password: password === undefined ? 'test' : password });
    const result = await testConnection(session);
    await session.close();
    await box.stop();
    return { result, box };
}

/** Message keys of all result lines. */
function keys(result) {
    return result.results.map((line) => line.key);
}

test('Smart Home right only: ok, but schedules need more rights', async () => {
    const { result, box } = await runAgainst();
    assert.deepStrictEqual(keys(result), ['version_ok', 'loginOk', 'overviewOk', 'configurationNoRights']);
    assert.strictEqual(result.ok, true);
    assert.strictEqual(box.sessions.size, 0, 'test logs out at the end');
});

test('with admin rights everything is ok', async () => {
    const { result } = await runAgainst({ users: { test: { password: 'test', rights: { BoxAdmin: 2 } } } });
    assert.deepStrictEqual(keys(result), ['version_ok', 'loginOk', 'overviewOk', 'configurationOk']);
});

test('wrong password: one attempt, error', async () => {
    const { result, box } = await runAgainst({}, 'wrong');
    assert.deepStrictEqual(keys(result), ['version_ok', 'loginFailed']);
    assert.strictEqual(result.ok, false);
    assert.strictEqual(box.countRequests('POST /login_sid.lua'), 1);
});

test('box below 8.20 is reported as too old without login', async () => {
    const { result, box } = await runAgainst({ version: '164.07.57' });
    assert.deepStrictEqual(keys(result), ['version_tooOld']);
    assert.strictEqual(box.countRequests('POST /login_sid.lua'), 0);
});

test('8.20 box gets a hint, newer box a warning', async () => {
    assert.strictEqual(keys((await runAgainst({ version: '164.08.20' })).result)[0], 'version_limited');
    assert.strictEqual(keys((await runAgainst({ version: '164.08.70' })).result)[0], 'version_untested');
});

test('missing API with readable version is reported', async () => {
    const { result } = await runAgainst({ version: null, hasApi: false });
    assert.deepStrictEqual(keys(result), ['versionUnknown', 'loginOk', 'apiMissing']);
});

test('unreachable box', async () => {
    const session = new FritzSession({ baseUrl: 'http://127.0.0.1:1', username: 'a', password: 'b', timeoutMs: 2000 });
    const result = await testConnection(session);
    assert.deepStrictEqual(keys(result), ['unreachable']);
});

test('certificate error gets its own hint', async () => {
    const certificateError = Object.assign(new Error('self-signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
    const fakeSession = {
        baseUrl: 'https://fritz.box',
        readBoxInfo: async () => { throw certificateError; },
        logout: async () => {},
    };
    const result = await testConnection(fakeSession);
    assert.deepStrictEqual(keys(result), ['certificate']);
});

test('empty address and empty password get their own messages', async () => {
    const noHost = await testConnection(new FritzSession({ baseUrl: 'http://', username: 'a', password: 'b' }));
    assert.deepStrictEqual(keys(noHost), ['hostMissing']);
    const { result, box } = await runAgainst({}, '');
    assert.deepStrictEqual(keys(result), ['version_ok', 'passwordMissing']);
    assert.strictEqual(box.countRequests('POST /login_sid.lua'), 0);
});
