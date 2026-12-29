'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { MockBox } = require('./mock-box');
const { FritzSession } = require('../lib/session');

const ADMIN_RIGHTS = { HomeAuto: 2, BoxAdmin: 2 };

/** Start a mock box and a session for it; the caller stops both. */
async function setup(boxOptions, sessionOptions) {
    const box = new MockBox(boxOptions);
    const baseUrl = await box.start(0);
    const session = new FritzSession(Object.assign({ baseUrl: baseUrl, username: 'test', password: 'test' }, sessionOptions));
    return { box, session };
}

/** Close the session and stop the mock box. */
async function teardown(context) {
    await context.session.close();
    await context.box.stop();
}

test('reads the overview after a PBKDF2 login', async () => {
    const context = await setup();
    const response = await context.session.apiRequest('GET', '/overview');
    assert.strictEqual(response.statusCode, 200);
    assert.strictEqual(response.json.units.length, 4);
    assert.deepStrictEqual(context.session.rights, { HomeAuto: 2 });
    await teardown(context);
});

test('works with the old MD5 login too', async () => {
    const context = await setup({ useMd5: true });
    const response = await context.session.apiRequest('GET', '/overview/units');
    assert.strictEqual(response.statusCode, 200);
    await teardown(context);
});

test('parallel requests share one login', async () => {
    const context = await setup();
    await Promise.all([
        context.session.apiRequest('GET', '/overview'),
        context.session.apiRequest('GET', '/overview/devices'),
        context.session.apiRequest('GET', '/overview/units'),
    ]);
    assert.strictEqual(context.box.countRequests('POST /login_sid.lua'), 1);
    await teardown(context);
});

test('a rejected login is not repeated', async () => {
    const context = await setup({}, { password: 'wrong' });
    await assert.rejects(context.session.apiRequest('GET', '/overview'), { code: 'LOGIN_FAILED' });
    await assert.rejects(context.session.apiRequest('GET', '/overview'), { code: 'LOGIN_FAILED' });
    assert.strictEqual(context.box.countRequests('POST /login_sid.lua'), 1);
    assert.strictEqual(context.session.state, 'loginStopped');
    await teardown(context);
});

test('after resetLoginStop a new attempt is made', async () => {
    const context = await setup({}, { password: 'wrong' });
    await assert.rejects(context.session.ensureLogin(), { code: 'LOGIN_FAILED' });
    context.session.resetLoginStop();
    context.session.password = 'test';
    // The box still blocks (BlockTime > 0): the session must stop without sending a password.
    await assert.rejects(context.session.ensureLogin(), { code: 'LOGIN_BLOCKED' });
    assert.strictEqual(context.box.countRequests('POST /login_sid.lua'), 1);
    context.box.blockTimeSeconds = 0;
    context.session.resetLoginStop();
    await context.session.ensureLogin();
    assert.strictEqual(context.session.state, 'ready');
    await teardown(context);
});

test('an expired SID leads to exactly one new login', async () => {
    const context = await setup({}, { cacheMs: 0 });
    await context.session.apiRequest('GET', '/overview');
    context.box.expireAllSessions();
    context.session.sidConfirmedAt -= 61000;   // the login was more than a minute ago
    const response = await context.session.apiRequest('GET', '/overview');
    assert.strictEqual(response.statusCode, 200);
    assert.strictEqual(context.box.countRequests('POST /login_sid.lua'), 4, '2 logins, check and logout of the old SID');
    await teardown(context);
});

/** Session with one finished request; afterwards 10 minutes seem to pass without requests. */
async function setupAfterPause(sessionOptions) {
    const context = await setup({}, Object.assign({ cacheMs: 0 }, sessionOptions));
    await context.session.apiRequest('GET', '/overview');
    context.session.sidConfirmedAt -= 10 * 60000;
    context.box.log.length = 0;
    return context;
}

test('after a pause, SID expired: found before the request, nothing runs into an error', async () => {
    const context = await setupAfterPause({ allowWrite: true });
    context.box.expireAllSessions();
    const body = { interfaces: { onOffInterface: { active: true } } };
    const answers = await Promise.all([
        context.session.apiRequest('PUT', '/overview/units/99999%200000003-1', body),
        context.session.apiRequest('GET', '/overview'),
        context.session.apiRequest('GET', '/overview/units'),
    ]);
    assert.deepStrictEqual(answers.map((answer) => answer.statusCode), [200, 200, 200]);
    assert.strictEqual(context.box.countRequests('POST /login_sid.lua'), 2, '1 check + 1 login for all three');
    assert.strictEqual(context.box.log.filter((line) => line.includes('/api/')).length, 3, 'no request was repeated');
    await teardown(context);
});

test('after a pause, SID still valid: one check, no new login', async () => {
    const context = await setupAfterPause();
    const sid = context.session.sid;
    await context.session.apiRequest('GET', '/overview');
    await context.session.apiRequest('GET', '/overview');
    assert.strictEqual(context.box.countRequests('POST /login_sid.lua'), 1);
    assert.strictEqual(context.session.sid, sid);
    await teardown(context);
});

test('after a pause, check not usable: the request is sent anyway', async () => {
    const context = await setupAfterPause();
    context.box.hasLoginPage = false;
    assert.strictEqual((await context.session.apiRequest('GET', '/overview')).statusCode, 200);
    context.box.hasLoginPage = true;
    await teardown(context);
});

test('a successful request confirms the SID: no check while requests keep coming', async () => {
    const context = await setup({}, { cacheMs: 0 });
    await context.session.apiRequest('GET', '/overview');
    context.session.sidConfirmedAt -= 5 * 60000;
    await context.session.apiRequest('GET', '/overview');
    assert.ok(Date.now() - context.session.sidConfirmedAt < 5000);
    assert.strictEqual(context.box.countRequests('POST /login_sid.lua'), 1, 'only the login');
    await teardown(context);
});

test('expired SID reported as 401: new login without a check', async () => {
    const context = await setup({ expiredSidStatus: 401 }, { cacheMs: 0 });
    await context.session.apiRequest('GET', '/overview');
    context.box.expireAllSessions();
    context.session.sidConfirmedAt -= 61000;
    assert.strictEqual((await context.session.apiRequest('GET', '/overview')).statusCode, 200);
    assert.strictEqual(context.box.countRequests('POST /login_sid.lua'), 3, '2 logins + logout of the old SID');
    await teardown(context);
});

test('expired SID while writing: the write is repeated once', async () => {
    const context = await setup({}, { allowWrite: true });
    await context.session.apiRequest('GET', '/overview');
    context.box.expireAllSessions();
    context.session.sidConfirmedAt -= 61000;
    const body = { interfaces: { onOffInterface: { active: true } } };
    const answer = await context.session.apiRequest('PUT', '/overview/units/99999%200000003-1', body);
    assert.strictEqual(answer.statusCode, 200);
    assert.strictEqual(context.box.writes.length, 1);
    await teardown(context);
});

test('missing right: one check per minute, no new login, the SID stays in use', async () => {
    const context = await setup();
    const path = '/configuration/units/99999%200000001-1';
    await context.session.apiRequest('GET', path);
    const sid = context.session.sid;
    context.session.sidConfirmedAt -= 61000;
    for (let attempt = 0; attempt < 3; attempt++) {
        assert.strictEqual((await context.session.apiRequest('GET', path)).errorCode, 3001);
    }
    assert.strictEqual(context.box.countRequests('POST /login_sid.lua'), 2, '1 login + 1 check');
    assert.strictEqual(context.session.sid, sid);
    await teardown(context);
});

test('SID check without a usable answer: error passed on, no new login', async () => {
    const context = await setup();
    await context.session.apiRequest('GET', '/overview');
    context.box.hasLoginPage = false;
    context.session.sidConfirmedAt -= 61000;
    const answer = await context.session.apiRequest('GET', '/configuration/units/99999%200000001-1');
    assert.strictEqual(answer.errorCode, 3001);
    context.box.hasLoginPage = true;
    await teardown(context);
});

test('403 "no rights" (3001) never causes a new login', async () => {
    const context = await setup({ forbiddenPaths: ['/overview/groups'] }, { cacheMs: 0 });
    context.session.sidConfirmedAt = undefined;
    await context.session.apiRequest('GET', '/overview/groups');
    context.session.sidConfirmedAt -= 61000;
    const response = await context.session.apiRequest('GET', '/overview/groups');
    assert.strictEqual(response.errorCode, 3001);
    assert.strictEqual(context.box.countRequests('POST /login_sid.lua'), 2, '1 login + 1 check of the SID');
    await teardown(context);
});

test('a permanent 403 does not cause a login storm, old SID is logged out', async () => {
    const context = await setup({ forbiddenPaths: ['/overview/groups'], forbiddenErrorCode: 9999 });
    for (let attempt = 0; attempt < 4; attempt++) {
        const response = await context.session.apiRequest('GET', '/overview/groups');
        assert.strictEqual(response.statusCode, 403);
    }
    // 403 within a minute of the login: answer passed on, no new login.
    assert.strictEqual(context.box.countRequests('POST /login_sid.lua'), 1, 'only the first login');
    // Later (SID could have expired): exactly one new login, then the answer is passed on again.
    context.session.sidConfirmedAt -= 61000;
    for (let attempt = 0; attempt < 3; attempt++) {
        await context.session.apiRequest('GET', '/overview/groups');
    }
    assert.strictEqual(context.box.countRequests('POST /login_sid.lua'), 3, '2 logins + 1 logout');
    assert.strictEqual(context.box.sessions.size, 1, 'only one session open on the box');
    const ok = await context.session.apiRequest('GET', '/overview');
    assert.strictEqual(ok.statusCode, 200);
    await teardown(context);
});

test('parallel requests with an expired SID share one new login', async () => {
    const context = await setup({}, { cacheMs: 0 });
    await context.session.apiRequest('GET', '/overview');
    context.box.expireAllSessions();
    context.session.sidConfirmedAt -= 61000;
    const answers = await Promise.all([
        context.session.apiRequest('GET', '/overview'),
        context.session.apiRequest('GET', '/overview/units'),
        context.session.apiRequest('GET', '/overview/devices'),
    ]);
    assert.deepStrictEqual(answers.map((answer) => answer.statusCode), [200, 200, 200]);
    assert.strictEqual(context.box.sessions.size, 1);
    await teardown(context);
});

test('missing rights for schedules give error 3001', async () => {
    const context = await setup();
    const response = await context.session.apiRequest('GET', '/configuration/units/99999%200000001-1');
    assert.strictEqual(response.statusCode, 400);
    assert.strictEqual(response.errorCode, 3001);
    await teardown(context);
});

test('with admin rights the weekly schedule can be read', async () => {
    const context = await setup({ users: { test: { password: 'test', rights: ADMIN_RIGHTS } } });
    const response = await context.session.apiRequest('GET', '/configuration/units/99999%200000003-1');
    assert.strictEqual(response.statusCode, 200);
    assert.strictEqual(response.json.timer.timerMode, 'weekly');
    assert.strictEqual(response.json.timer.weekly.length, 28);
    await teardown(context);
});

test('write methods are refused without allowWrite, nothing is sent', async () => {
    const context = await setup();
    await assert.rejects(context.session.apiRequest('PUT', '/overview/units/x', {}), { code: 'READ_ONLY' });
    assert.strictEqual(context.box.log.length, 0);
    await teardown(context);
});

test('close logs out and refuses further requests', async () => {
    const context = await setup();
    await context.session.apiRequest('GET', '/overview');
    assert.strictEqual(context.box.sessions.size, 1);
    await context.session.close();
    assert.strictEqual(context.box.sessions.size, 0);
    await assert.rejects(context.session.apiRequest('GET', '/overview'), { code: 'CLOSED' });
    await context.box.stop();
});

test('missing login page is reported as LOGIN_PAGE_MISSING', async () => {
    const context = await setup({ hasLoginPage: false });
    await assert.rejects(context.session.ensureLogin(), { code: 'LOGIN_PAGE_MISSING' });
    await teardown(context);
});

test('unreachable box gives a NETWORK error', async () => {
    const session = new FritzSession({ baseUrl: 'http://127.0.0.1:1', username: 'a', password: 'b', timeoutMs: 2000 });
    await assert.rejects(session.ensureLogin(), { code: 'NETWORK' });
    await session.close();
});

test('empty password: no login request is sent at all', async () => {
    const context = await setup({}, { password: '' });
    await assert.rejects(context.session.apiRequest('GET', '/overview'), { code: 'NO_PASSWORD' });
    await assert.rejects(context.session.apiRequest('GET', '/overview'), { code: 'NO_PASSWORD' });
    assert.strictEqual(context.box.log.length, 0);
    assert.strictEqual(context.box.failedLogins, 0);
    await teardown(context);
});

/** Number of GET /overview requests that reached the mock box. */
function overviewRequests(box) {
    return box.countRequests('GET /api/v0/smarthome/overview');
}

test('cache: parallel and quick repeated GETs reach the box once', async () => {
    const context = await setup();
    const answers = await Promise.all([1, 2, 3].map(() => context.session.apiRequest('GET', '/overview')));
    await context.session.apiRequest('GET', '/overview');
    assert.ok(answers.every((answer) => answer.statusCode === 200));
    assert.strictEqual(overviewRequests(context.box), 1);
    await teardown(context);
});

test('cache: every caller gets its own copy', async () => {
    const context = await setup();
    const first = await context.session.apiRequest('GET', '/overview');
    first.json.units = 'changed by a function node';
    const second = await context.session.apiRequest('GET', '/overview');
    assert.ok(Array.isArray(second.json.units));
    await teardown(context);
});

test('cache: a write empties it, so the read-back shows the new value', async () => {
    const context = await setup({}, { allowWrite: true });
    const uid = '99999 0000001-1';
    const path = '/overview/units/' + encodeURIComponent(uid);
    await context.session.apiRequest('GET', path);
    const write = await context.session.apiRequest('PUT', path, { interfaces: { thermostatInterface: { setPointTemperature: 22.5 } } });
    assert.strictEqual(write.statusCode, 200);
    const after = await context.session.apiRequest('GET', path);
    assert.strictEqual(after.json.interfaces.thermostatInterface.setPointTemperature, 22.5);
    await teardown(context);
});

test('cache: a GET running during a write is not stored and not joined', async () => {
    const context = await setup({}, { allowWrite: true });
    const uid = '99999 0000001-1';
    const path = '/overview/units/' + encodeURIComponent(uid);
    const early = context.session.apiRequest('GET', path);   // may still carry the old value
    await context.session.apiRequest('PUT', path, { interfaces: { thermostatInterface: { setPointTemperature: 23 } } });
    const after = await context.session.apiRequest('GET', path);
    await early;
    assert.strictEqual(after.json.interfaces.thermostatInterface.setPointTemperature, 23);
    await teardown(context);
});

test('cache: old answers expire, error answers are not kept, cacheMs 0 switches it off', async () => {
    const context = await setup({ forbiddenPaths: ['/overview/groups'] }, { cacheMs: 30 });
    await context.session.apiRequest('GET', '/overview');
    await new Promise((resolve) => setTimeout(resolve, 50));
    await context.session.apiRequest('GET', '/overview');
    assert.strictEqual(overviewRequests(context.box), 2);
    await context.session.apiRequest('GET', '/overview/groups');
    await context.session.apiRequest('GET', '/overview/groups');
    assert.ok(context.box.countRequests('GET /api/v0/smarthome/overview/groups') >= 2);
    await teardown(context);
    const off = await setup({}, { cacheMs: 0 });
    await off.session.apiRequest('GET', '/overview');
    await off.session.apiRequest('GET', '/overview');
    assert.strictEqual(overviewRequests(off.box), 2);
    await teardown(off);
});

test('a login block of the box ends after its block time, without a redeploy', async () => {
    const context = await setup();
    context.box.blockTimeSeconds = 2;
    await assert.rejects(context.session.ensureLogin(), { code: 'LOGIN_BLOCKED' });
    await assert.rejects(context.session.ensureLogin(), { code: 'LOGIN_BLOCKED' }, 'still blocked: no new attempt');
    assert.strictEqual(context.box.countRequests('POST /login_sid.lua'), 0);
    context.box.blockTimeSeconds = 0;
    context.session.loginBlockedUntil = Date.now() - 1;   // block time has passed
    await context.session.ensureLogin();
    assert.strictEqual(context.session.state, 'ready');
    await teardown(context);
});

test('a wrong password stays stopped (no retry after the block time)', async () => {
    const context = await setup({}, { password: 'wrong' });
    await assert.rejects(context.session.ensureLogin(), { code: 'LOGIN_FAILED' });
    assert.strictEqual(context.session.loginBlockedUntil, undefined);
    await assert.rejects(context.session.ensureLogin(), { code: 'LOGIN_FAILED' });
    assert.strictEqual(context.box.countRequests('POST /login_sid.lua'), 1);
    await teardown(context);
});

test('closing during the challenge sends no login answer', async () => {
    const context = await setup();
    const login = context.session.ensureLogin();
    await context.session.close();
    await assert.rejects(login, { code: 'CLOSED' });
    assert.strictEqual(context.box.countRequests('POST /login_sid.lua'), 0);
    await context.box.stop();
});
