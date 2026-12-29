'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseXml, childText, findAll } = require('../lib/xml');
const { parseChallenge, authorizationHeader } = require('../lib/digest');
const { Tr064Client, tr064Origin, isReadAction } = require('../lib/tr064');
const { isResetAction, isResetRequest } = require('../lib/reset-guard');
const { MockTr064, HOST_MAC } = require('./mock-tr064');

/** Mock box and a client for it. */
async function setup(clientOptions, boxOptions) {
    const box = new MockTr064(boxOptions);
    const port = await box.start(0);
    const client = new Tr064Client(Object.assign(
        { baseUrl: 'http://127.0.0.1', port: port, username: 'test', password: 'test', timeoutMs: 3000 }, clientOptions));
    return { box, client };
}

/** Only the SOAP actions the box really ran. */
function actionsOf(box) {
    return box.log.filter((line) => !line.startsWith('GET '));
}

test('XML: prefixes, attributes, entities, CDATA, comments, empty elements', () => {
    const root = parseXml('\uFEFF<?xml version="1.0"?><!-- <a> --><s:a><b x="1 &amp; 2" y=\'z\'/><c>&#228;&#x41;&lt;</c><d><![CDATA[<x>&amp;]]></d></s:a>');
    assert.strictEqual(root.name, 'a');
    assert.deepStrictEqual(root.children[0].attributes, { x: '1 & 2', y: 'z' });
    assert.strictEqual(childText(root, 'c'), 'äA<');
    assert.strictEqual(childText(root, 'd'), '<x>&amp;');
    assert.strictEqual(findAll(root, 'missing').length, 0);
    for (const broken of ['', 'text', '<a>', '<a></b>', '<a/><b/>', '</a>', '<a><b</a>']) {
        assert.throws(() => parseXml(broken), /Invalid XML/, broken);
    }
});

test('digest: example of RFC 2617 and variant without qop', () => {
    const header = 'Digest realm="testrealm@host.com", qop="auth,auth-int", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque="5ccc069c403ebaf9f0171e9517f40e41"';
    const request = { method: 'GET', path: '/dir/index.html', username: 'Mufasa', password: 'Circle Of Life', count: 1, clientNonce: '0a4f113b' };
    const answer = authorizationHeader(parseChallenge(header), request);
    assert.match(answer, /response="6629fae49393a05397450978507c4ef1"/);
    assert.match(answer, /nc=00000001/);
    const old = authorizationHeader(parseChallenge(header.replace('qop="auth,auth-int", ', '')), request);
    assert.match(old, /response="670fd8c2df070c60b045671b8b24ff02"/);   // example of RFC 2069 (errata)
    assert.strictEqual(parseChallenge('Basic realm="x"'), null);
    assert.strictEqual(parseChallenge(undefined), null);
    assert.strictEqual(parseChallenge('Digest realm="x", nonce="1", algorithm=UNKNOWN'), null);
});

test('address and port follow the config node', () => {
    assert.strictEqual(tr064Origin('http://fritz.box'), 'http://fritz.box:49000');
    assert.strictEqual(tr064Origin('https://fritz.box:8443'), 'https://fritz.box:49443');
    assert.strictEqual(tr064Origin('http://[fd00::1]', '1234'), 'http://[fd00::1]:1234');
});

test('which actions only read', () => {
    for (const name of ['GetInfo', 'X_AVM-DE_GetHostListPath', 'X_AVM_DE_GetDNSServer', 'GetSSID']) {
        assert.strictEqual(isReadAction(name), true, name);
    }
    for (const name of ['SetEnable', 'Reboot', 'X_AVM-DE_DialNumber', 'X_GenerateUUID', 'Getaway', 'X_AVM-DE_SetGetInfo', 'ForceTermination']) {
        assert.strictEqual(isReadAction(name), false, name);
    }
    assert.strictEqual(isResetAction('FactoryReset'), true);
    assert.strictEqual(isResetAction('X_AVM-DE_factoryreset'), true);
    assert.strictEqual(isResetAction('GetResetState'), false);
    assert.strictEqual(isResetAction('Reboot'), false);
    assert.strictEqual(isResetRequest('/connect/reset%43ode/1', {}), true);
    assert.strictEqual(isResetRequest('/configuration/units/1', { interfaces: { blindInterface: { triggerReset: true } } }), true);
    assert.strictEqual(isResetRequest('/configuration/units/1', { name: 'triggerReset' }), false);
});

test('services and actions come from the box and are read only once', async () => {
    const { box, client } = await setup();
    const types = (await client.getServices()).map((service) => service.type);
    assert.ok(types.includes('urn:dslforum-org:service:Hosts:1'));
    assert.ok(types.includes('urn:schemas-upnp-org:service:WANIPConnection:1'));
    const [action] = await client.getActions('Hosts:1');
    assert.strictEqual(action.name, 'GetSpecificHostEntry');
    assert.deepStrictEqual(action.inputs.map((input) => input.name), ['NewMACAddress']);
    await client.getActions('Hosts:1');
    assert.strictEqual(box.log.length, 3);
    await box.stop();
});

test('box without internet gateway description', async () => {
    const { box, client } = await setup({}, { withoutIgd: true });
    assert.strictEqual((await client.getServices()).length, 5);
    await box.stop();
});

test('call: login, typed values, one login for several calls', async () => {
    const { box, client } = await setup();
    assert.deepStrictEqual(await client.call('DeviceInfo:1', 'GetInfo', 1234567890), { NewModelName: 'Mock & Box', NewUpTime: 4711 });
    assert.deepStrictEqual(await client.call('Hosts:1', 'GetSpecificHostEntry', { NewMACAddress: HOST_MAC }), { NewActive: true, NewHostName: 'phone' });
    assert.strictEqual(box.failedLogins, 0);
    assert.strictEqual(client.challengeUses, 2);
    await box.stop();
});

test('action without login works without password, others say so', async () => {
    const { box, client } = await setup({ password: '' });
    assert.deepStrictEqual(await client.call('DeviceInfo:1', 'GetSecurityPort'), { NewSecurityPort: 49443 });
    await assert.rejects(client.call('DeviceInfo:1', 'GetInfo'), { code: 'NO_PASSWORD' });
    assert.strictEqual(box.failedLogins, 0);
    await box.stop();
});

test('expired challenge is renewed without a failed login', async () => {
    const { box, client } = await setup();
    await client.call('DeviceInfo:1', 'GetInfo');
    box.expireNonce();
    await client.call('DeviceInfo:1', 'GetInfo');
    assert.strictEqual(box.failedLogins, 0);
    await box.stop();
});

test('two clients of the same box do not disturb each other', async () => {
    const { box, client } = await setup();
    const other = new Tr064Client({ baseUrl: 'http://127.0.0.1', port: client.port, username: 'test', password: 'test', timeoutMs: 3000 });
    for (const next of [client, other, client, other]) {
        await next.call('DeviceInfo:1', 'GetInfo');
    }
    assert.strictEqual(box.failedLogins, 0);
    await box.stop();
});

test('wrong password: exactly one failed login, also for many calls at once', async () => {
    const { box, client } = await setup({ password: 'wrong' });
    const results = await Promise.allSettled([1, 2, 3, 4].map(() => client.call('DeviceInfo:1', 'GetInfo')));
    assert.ok(results.every((result) => result.reason.code === 'LOGIN_FAILED'));
    await assert.rejects(client.call('DeviceInfo:1', 'GetInfo'), { code: 'LOGIN_FAILED' });
    assert.strictEqual(box.failedLogins, 1);
    await box.stop();
});

test('password already rejected by the REST login is not tried again', async () => {
    const rejected = Object.assign(new Error('rejected'), { code: 'LOGIN_FAILED' });
    const { box, client } = await setup({ password: 'wrong', otherLoginError: () => rejected });
    await assert.rejects(client.call('DeviceInfo:1', 'GetInfo'), rejected);
    assert.strictEqual(box.failedLogins, 0);
    await box.stop();
});

test('requests never overlap', async () => {
    const { box, client } = await setup();
    await Promise.all([1, 2, 3, 4, 5].map(() => client.call('DeviceInfo:1', 'GetInfo')));
    assert.strictEqual(box.maxRunningRequests, 1);
    await box.stop();
});

test('changes only with permission, factory reset never', async () => {
    const { box, client } = await setup();
    await assert.rejects(client.call('WLANConfiguration:3', 'SetEnable', { NewEnable: true }), { code: 'READ_ONLY' });
    await assert.rejects(client.call('DeviceConfig:1', 'Reboot'), { code: 'READ_ONLY' });
    assert.deepStrictEqual(box.log, [], 'nothing reaches the box');
    client.allowWrite = true;
    await client.call('WLANConfiguration:3', 'SetEnable', { NewEnable: true });
    assert.strictEqual(box.guestEnabled, true);
    await assert.rejects(client.call('DeviceConfig:1', 'FactoryReset'), { code: 'RESET_BLOCKED' });
    assert.deepStrictEqual(actionsOf(box), ['WLANConfiguration#SetEnable']);
    await box.stop();
});

test('values are escaped and checked before sending', async () => {
    const { box, client } = await setup({ allowWrite: true });
    await client.call('WLANConfiguration:3', 'SetSSID', { NewSSID: 'a<b>&"c"' });
    assert.strictEqual(box.lastSsid, 'a&lt;b&gt;&amp;&quot;c&quot;');
    for (const values of [undefined, 'text', {}, { NewSSID: 'x', Other: 1 }, { NewSSID: null }, { NewSSID: {} }]) {
        await assert.rejects(client.call('WLANConfiguration:3', 'SetSSID', values), { code: 'TR064_ARGUMENTS' });
    }
    assert.strictEqual(actionsOf(box).length, 1);
    await box.stop();
});

test('unknown service, unknown action, error of the box', async () => {
    const { box, client } = await setup();
    await assert.rejects(client.call('Nothing:1', 'GetInfo'), { code: 'TR064_UNKNOWN_SERVICE' });
    await assert.rejects(client.call('Hosts:1', 'GetNothing'), { code: 'TR064_UNKNOWN_ACTION' });
    await assert.rejects(client.call('Hosts:1', 'GetSpecificHostEntry', { NewMACAddress: 'x' }), { code: 'TR064_ERROR', errorCode: 714 });
    await box.stop();
});

test('box not reachable at first: works later without redeploy', async () => {
    const { box, client } = await setup();
    const port = client.port;
    await box.stop();
    await assert.rejects(client.call('DeviceInfo:1', 'GetInfo'), { code: 'NETWORK' });
    const newBox = new MockTr064();
    await newBox.start(port);
    assert.strictEqual((await client.call('DeviceInfo:1', 'GetInfo')).NewUpTime, 4711);
    client.close();
    await assert.rejects(client.call('DeviceInfo:1', 'GetInfo'), { code: 'CLOSED' });
    await newBox.stop();
});
