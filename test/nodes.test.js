'use strict';
// Tests the Node-RED nodes with a tiny stand-in for the Node-RED runtime (no test packages).
const test = require('node:test');
const assert = require('node:assert');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { MockBox } = require('./mock-box');
const { MockCallMonitor, CALLER, OWN_NUMBER } = require('./mock-call-monitor');
const { MockTr064, HOST_MAC } = require('./mock-tr064');

/** Minimal stand-in for the RED object, enough for these nodes. */
function createFakeRed() {
    const types = {};
    const nodesById = {};
    const credentialsById = {};
    const adminRoutes = {};
    const globalContext = {};
    const RED = {
        globalContext: globalContext,
        util: { cloneMessage: (msg) => JSON.parse(JSON.stringify(msg)) },
        types: types,
        nodesById: nodesById,
        credentialsById: credentialsById,
        adminRoutes: adminRoutes,
        _: (key, params) => key + (params ? ' ' + JSON.stringify(params) : ''),
        nodes: {
            createNode(node, config) {
                // Node-RED nodes are event emitters; give the node class that ability.
                Object.setPrototypeOf(Object.getPrototypeOf(node), EventEmitter.prototype);
                EventEmitter.call(node);
                node.id = config.id;
                node.type = config.type;
                node.credentials = credentialsById[config.id];
                node.statusLog = [];
                node.errorLog = [];
                node.warnLog = [];
                node.warn = (text) => node.warnLog.push(text);
                node.status = (status) => node.statusLog.push(status);
                node.error = (text) => node.errorLog.push(text);
                node.sentLog = [];
                node.send = (messages) => node.sentLog.push(messages);
                node.context = () => ({
                    global: {
                        get: (key) => globalContext[key],
                        set: (key, value) => { globalContext[key] = value; },
                    },
                });
                nodesById[config.id] = node;
            },
            registerType(name, constructor) {
                types[name] = constructor;
            },
            getNode: (id) => nodesById[id],
            getCredentials: (id) => credentialsById[id],
        },
        httpAdmin: {
            post(path, permission, handler) {
                adminRoutes['POST ' + path] = handler;
            },
            get(path, permission, handler) {
                adminRoutes['GET ' + path] = handler;
            },
        },
        auth: { needsPermission: () => (request, response, next) => next() },
    };
    require('../nodes/fritz-rest-box')(RED);
    require('../nodes/fritz-rest-request')(RED);
    require('../nodes/fritz-rest-schedule')(RED);
    require('../nodes/fritz-rest-overview')(RED);
    require('../nodes/fritz-rest-control')(RED);
    require('../nodes/fritz-callmonitor')(RED);
    for (const name of ['calllist', 'phonebook', 'contact', 'tr064']) {
        require('../nodes/fritz-' + name)(RED);
    }
    return RED;
}

/** Send one message into a node and wait for send() or done(error). */
function sendInput(node, msg) {
    return new Promise((resolve) => {
        const sent = [];
        node.emit('input', msg, (message) => sent.push(message), (error) => resolve({ sent, error }));
    });
}

/** Close a node like Node-RED does on redeploy. */
function closeNode(node) {
    return new Promise((resolve) => {
        const listeners = node.listeners('close');
        if (listeners.length === 0) {
            resolve();
            return;
        }
        let pending = listeners.length;
        for (const listener of listeners) {
            if (listener.length >= 1) {
                listener.call(node, () => { if (--pending === 0) resolve(); });
            } else {
                listener.call(node);
                if (--pending === 0) resolve();
            }
        }
    });
}

/** Send one message into a node with two outputs; collects [out1, out2] arrays. */
function sendInputTwoOutputs(node, msg) {
    return new Promise((resolve) => {
        const sent = [];
        node.emit('input', msg, (messages) => sent.push(messages), (error) => resolve({ sent, error }));
    });
}

/** Mock box, fake runtime, one box node and one request node. */
async function setup(password, boxOptions) {
    const box = new MockBox(boxOptions);
    const baseUrl = await box.start(0);
    const RED = createFakeRed();
    RED.credentialsById.box1 = { username: 'test', password: password || 'test' };
    const boxNode = new RED.types['fritz-rest-box']({ id: 'box1', host: baseUrl, protocol: 'http' });
    const requestNode = new RED.types['fritz-rest-request']({ id: 'req1', box: 'box1', path: '/overview' });
    return { box, RED, boxNode, requestNode };
}

/** Close nodes and stop the mock box. */
async function teardown(context) {
    await closeNode(context.requestNode);
    await closeNode(context.boxNode);
    await context.box.stop();
}

test('request node sends the overview', async () => {
    const context = await setup();
    const result = await sendInput(context.requestNode, {});
    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.sent.length, 1);
    assert.strictEqual(result.sent[0].statusCode, 200);
    assert.strictEqual(result.sent[0].payload.devices.length, 3);
    await teardown(context);
});

test('msg.path overrides the configured path', async () => {
    const context = await setup();
    const result = await sendInput(context.requestNode, { path: '/overview/units' });
    assert.ok(Array.isArray(result.sent[0].payload));
    await teardown(context);
});

test('path /boxinfo gives model and FRITZ!OS version without login', async () => {
    const context = await setup();
    const result = await sendInput(context.requestNode, { path: '/boxinfo' });
    assert.strictEqual(result.error, undefined);
    assert.deepStrictEqual(result.sent[0].payload, { model: 'FRITZ!Box 4690 (Mock)', version: '8.51' });
    assert.deepStrictEqual(context.box.log, ['GET /jason_boxinfo.xml']);
    await teardown(context);
});

test('path /boxinfo: missing version is an error, nothing is sent', async () => {
    const context = await setup('test', { version: null });
    const result = await sendInput(context.requestNode, { path: '/boxinfo' });
    assert.strictEqual(result.sent.length, 0);
    assert.match(result.error, /noBoxInfo/);
    await teardown(context);
});

test('error answer goes to done(error), nothing is sent', async () => {
    const context = await setup();
    const msg = { path: '/configuration/units/99999%200000001-1' };
    const result = await sendInput(context.requestNode, msg);
    assert.strictEqual(result.sent.length, 0);
    assert.match(result.error, /httpError/);
    assert.strictEqual(msg.errorCode, 3001);
    await teardown(context);
});

test('write methods and bad paths are refused without contacting the box', async () => {
    const context = await setup();
    assert.match((await sendInput(context.requestNode, { method: 'PUT' })).error, /readOnly/);
    assert.match((await sendInput(context.requestNode, { path: '/../login_sid.lua' })).error, /invalidPath/);
    assert.match((await sendInput(context.requestNode, { path: 'http://x/' })).error, /invalidPath/);
    assert.match((await sendInput(context.requestNode, { path: '/.\t./login_sid.lua' })).error, /invalidPath/);
    assert.strictEqual(context.box.log.length, 0);
    await teardown(context);
});

test('wrong password: one login attempt, then requests fail without new attempts', async () => {
    const context = await setup('wrong');
    const first = await sendInput(context.requestNode, {});
    const second = await sendInput(context.requestNode, {});
    assert.match(first.error, /Login rejected/);
    assert.match(second.error, /Login rejected/);
    assert.strictEqual(context.box.countRequests('POST /login_sid.lua'), 1);
    assert.strictEqual(context.boxNode.errorLog.length, 1);
    const lastStatus = context.requestNode.statusLog[context.requestNode.statusLog.length - 1];
    assert.strictEqual(lastStatus.text, 'fritz-rest-request.status.loginStopped');
    await teardown(context);
});

test('closing the box node logs out', async () => {
    const context = await setup();
    await sendInput(context.requestNode, {});
    assert.strictEqual(context.box.sessions.size, 1);
    await teardown(context);
    assert.strictEqual(context.box.sessions.size, 0);
});

test('test endpoint uses the stored password for the placeholder', async () => {
    const context = await setup();
    const handler = context.RED.adminRoutes['POST /fritz-rest-box/test'];
    const answer = await new Promise((resolve) => {
        handler({ body: { id: 'box1', host: context.box.baseUrl, protocol: 'http', username: 'test', password: '__PWRD__' } },
            { json: resolve });
    });
    assert.strictEqual(answer.ok, true);
    assert.deepStrictEqual(answer.results.map((line) => line.key),
        ['version_ok', 'loginOk', 'overviewOk', 'configurationNoRights']);
    await teardown(context);
});

const ADMIN_BOX = { users: { test: { password: 'test', rights: { HomeAuto: 2, BoxAdmin: 2 } } } };

/** Create a schedule node in an existing setup. */
function createScheduleNode(context, config) {
    return new context.RED.types['fritz-rest-schedule'](Object.assign(
        { id: 'sched1', box: 'box1', units: [], interval: 0, contextKey: 'fritzSchedules' }, config));
}

test('schedule node reads all units, stores them globally', async () => {
    const context = await setup('test', ADMIN_BOX);
    const scheduleNode = createScheduleNode(context);
    const result = await sendInputTwoOutputs(scheduleNode, { topic: 'go' });
    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.sent.length, 4);
    assert.strictEqual(result.sent[0][0].topic, 'Test living room');
    assert.strictEqual(result.sent[0][0].payload.days.monday.points[0].time, '06:00');
    assert.strictEqual(result.sent[0][1], null, 'first read is no change');
    assert.deepStrictEqual(Object.keys(context.RED.globalContext.fritzSchedules).length, 4);
    await closeNode(scheduleNode);
    await teardown(context);
});

test('schedule node reports changes on output 2', async () => {
    const context = await setup('test', ADMIN_BOX);
    const scheduleNode = createScheduleNode(context, { units: ['99999 0000003-1'] });
    await sendInputTwoOutputs(scheduleNode, {});
    // Pretend the stored schedule was different, as if the user changed it in the box.
    scheduleNode.previousByUid['99999 0000003-1'].fingerprint = 'old';
    const result = await sendInputTwoOutputs(scheduleNode, {});
    assert.strictEqual(result.sent.length, 1);
    assert.ok(result.sent[0][1], 'change message sent');
    assert.ok(result.sent[0][1].previous.days.monday);
    assert.strictEqual(context.box.countRequests('GET /api/v0/smarthome/overview/units'), 0, 'selection: no list read');
    await closeNode(scheduleNode);
    await teardown(context);
});

test('schedule node without rights: error and status', async () => {
    const context = await setup();
    const scheduleNode = createScheduleNode(context);
    const result = await sendInputTwoOutputs(scheduleNode, {});
    assert.strictEqual(result.sent.length, 0);
    assert.match(result.error, /noRights/);
    const lastStatus = scheduleNode.statusLog[scheduleNode.statusLog.length - 1];
    assert.strictEqual(lastStatus.text, 'fritz-rest-schedule.status.noRights');
    await closeNode(scheduleNode);
    await teardown(context);
});

test('units endpoint lists units with schedules of a deployed box', async () => {
    const context = await setup();
    const handler = context.RED.adminRoutes['GET /fritz-rest-box/:id/units'];
    const answer = await new Promise((resolve) => handler({ params: { id: 'box1' } }, { json: resolve }));
    assert.strictEqual(answer.ok, true);
    assert.deepStrictEqual(answer.units.map((unit) => unit.name),
        ['Test living room', 'Test bathroom', 'Test circulation pump', 'Test upstairs']);
    const missing = await new Promise((resolve) => handler({ params: { id: 'nope' } }, { json: resolve }));
    assert.deepStrictEqual(missing, { ok: false, key: 'notDeployed' });
    await teardown(context);
});

/** Create an overview node in an existing setup. */
function createOverviewNode(context, config) {
    return new context.RED.types['fritz-rest-overview'](Object.assign(
        { id: 'over1', box: 'box1', units: [], interval: 0, contextKey: 'fritzOverview' }, config));
}

test('overview node: one request, one message per unit, global context', async () => {
    const context = await setup();
    const overviewNode = createOverviewNode(context);
    const result = await sendInput(overviewNode, { topic: 'go' });
    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.sent.length, 4);
    assert.strictEqual(result.sent[1].topic, 'Test bathroom');
    assert.strictEqual(result.sent[1].payload.batteryLow, true);
    assert.strictEqual(result.sent[1].device.UID, '99999 0000002');
    assert.strictEqual(result.sent[1].payload.ain, '99999 0000002-1');
    assert.strictEqual(context.box.countRequests('GET /api/v0/smarthome/overview'), 1);
    assert.strictEqual(Object.keys(context.RED.globalContext.fritzOverview).length, 4);
    await closeNode(overviewNode);
    await teardown(context);
});

test('overview node with selection sends only the selected units', async () => {
    const context = await setup();
    const overviewNode = createOverviewNode(context, { units: ['99999 0000003-1'] });
    const result = await sendInput(overviewNode, {});
    assert.deepStrictEqual(result.sent.map((msg) => msg.uid), ['99999 0000003-1']);
    assert.strictEqual(result.sent[0].payload.on, false);
    await closeNode(overviewNode);
    await teardown(context);
});

test('units endpoint with all=1 lists every unit', async () => {
    const context = await setup();
    const handler = context.RED.adminRoutes['GET /fritz-rest-box/:id/units'];
    const answer = await new Promise((resolve) => handler({ params: { id: 'box1' }, query: { all: '1' } }, { json: resolve }));
    assert.strictEqual(answer.units.length, 4);
    await teardown(context);
});

/** Second box node "boxW" with "Allow writing" ticked, on the same mock box. */
function createWritableBox(context) {
    context.RED.credentialsById.boxW = { username: 'test', password: 'test' };
    return new context.RED.types['fritz-rest-box']({ id: 'boxW', host: context.box.baseUrl, protocol: 'http', allowWrite: true });
}

/** Control node with the given settings. */
function createControlNode(context, config) {
    return new context.RED.types['fritz-rest-control'](Object.assign(
        { id: 'ctl1', box: 'boxW', unit: '99999 0000001-1', action: 'setPoint', defaultMinutes: 30 }, config));
}

test('control without "Allow writing": refused, box not contacted', async () => {
    const context = await setup();
    const controlNode = createControlNode(context, { box: 'box1' });
    const result = await sendInput(controlNode, { payload: 22 });
    assert.match(result.error, /writeNotAllowed/);
    assert.strictEqual(context.box.log.length, 0);
    await teardown(context);
});

test('control sets the set point, reads back, output shows the new state', async () => {
    const context = await setup();
    const writableBox = createWritableBox(context);
    const controlNode = createControlNode(context);
    const result = await sendInput(controlNode, { payload: 22.5 });
    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.sent[0].payload.setPoint, 22.5);
    assert.deepStrictEqual(context.box.writes, [{
        path: '/overview/units/99999 0000001-1',
        body: { interfaces: { thermostatInterface: { setPointTemperature: { mode: 'temperature', celsius: 22.5 } } } },
    }]);
    await closeNode(writableBox);
    await teardown(context);
});

test('control: two quick "raise" messages add up', async () => {
    const context = await setup();
    const writableBox = createWritableBox(context);
    const controlNode = createControlNode(context, { action: 'adjustSetPoint' });
    const results = await Promise.all([sendInput(controlNode, { payload: 0.5 }), sendInput(controlNode, { payload: 0.5 })]);
    assert.deepStrictEqual(results.map((result) => result.sent[0].payload.setPoint), [21.5, 22]);
    await closeNode(writableBox);
    await teardown(context);
});

test('control: set point to reduced preset leaves the preset unchanged', async () => {
    const context = await setup();
    const writableBox = createWritableBox(context);
    const result = await sendInput(createControlNode(context, { action: 'setPointReduced' }), { payload: true });
    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.sent[0].payload.setPoint, 17);
    assert.strictEqual(result.sent[0].payload.reduced, 17);
    assert.strictEqual(context.box.writes[0].path, '/overview/units/99999 0000001-1');
    await closeNode(writableBox);
    await teardown(context);
});

test('every control action has a text in both languages and is offered in the editor', () => {
    const { ACTIONS } = require('../lib/control');
    const editorHtml = fs.readFileSync(path.join(__dirname, '../nodes/fritz-rest-control.html'), 'utf8');
    for (const language of ['en-US', 'de']) {
        const texts = require('../nodes/locales/' + language + '/fritz-rest-control.json')['fritz-rest-control'];
        for (const action of ACTIONS) {
            assert.ok(texts.actions[action], language + ': ' + action);
            assert.ok(editorHtml.includes("'" + action + "'"), 'editor: ' + action);
        }
    }
});

test('both languages have the same text keys', () => {
    /** All keys of a nested object as "a.b.c". */
    const keysOf = (object, prefix) => Object.keys(object).flatMap((key) =>
        typeof object[key] === 'object' ? keysOf(object[key], prefix + key + '.') : [prefix + key]);
    for (const name of ['rest-box', 'rest-request', 'rest-schedule', 'rest-overview', 'rest-control', 'callmonitor', 'calllist', 'phonebook', 'contact', 'tr064']) {
        const english = require('../nodes/locales/en-US/fritz-' + name + '.json');
        const german = require('../nodes/locales/de/fritz-' + name + '.json');
        assert.deepStrictEqual(keysOf(german, '').sort(), keysOf(english, '').sort(), name);
    }
});

test('control: invalid value is refused before writing', async () => {
    const context = await setup();
    const writableBox = createWritableBox(context);
    const result = await sendInput(createControlNode(context), { payload: 35 });
    assert.match(result.error, /value_celsiusRange/);
    assert.strictEqual(context.box.writes.length, 0);
    await closeNode(writableBox);
    await teardown(context);
});

test('control: msg.uid cannot override the unit chosen in the node', async () => {
    const context = await setup();
    const writableBox = createWritableBox(context);
    await sendInput(createControlNode(context), { payload: 20, uid: '99999 0000002-1', action: 'boost' });
    assert.strictEqual(context.box.writes.length, 1);
    assert.strictEqual(context.box.writes[0].path, '/overview/units/99999 0000001-1');
    assert.ok(context.box.writes[0].body.interfaces.thermostatInterface.setPointTemperature);
    await closeNode(writableBox);
    await teardown(context);
});

test('control: unit and action from msg when the node leaves them open', async () => {
    const context = await setup();
    const writableBox = createWritableBox(context);
    const controlNode = createControlNode(context, { unit: '', action: 'msg' });
    const result = await sendInput(controlNode, { uid: '99999 0000003-1', action: 'onOff', payload: 'toggle' });
    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.sent[0].payload.on, true, 'socket was off, toggle switches it on');
    await closeNode(writableBox);
    await teardown(context);
});

test('control: unit from msg.ain (spaces ignored), written to the UID path', async () => {
    const context = await setup();
    const writableBox = createWritableBox(context);
    const controlNode = createControlNode(context, { unit: '' });
    const result = await sendInput(controlNode, { ain: '999990000001-1', payload: 21 });
    assert.strictEqual(result.error, undefined);
    assert.strictEqual(context.box.writes[0].path, '/overview/units/99999 0000001-1');
    assert.strictEqual(result.sent[0].payload.setPoint, 21);
    assert.strictEqual(result.sent[0].request.uid, '99999 0000001-1');
    await closeNode(writableBox);
    await teardown(context);
});

test('control: unknown msg.ain is refused, nothing written', async () => {
    const context = await setup();
    const writableBox = createWritableBox(context);
    const result = await sendInput(createControlNode(context, { unit: '' }), { ain: '12345 0000000', payload: 21 });
    assert.match(result.error, /unknownAin/);
    assert.strictEqual(context.box.writes.length, 0);
    await closeNode(writableBox);
    await teardown(context);
});

test('control: msg.uid wins over msg.ain', async () => {
    const context = await setup();
    const writableBox = createWritableBox(context);
    await sendInput(createControlNode(context, { unit: '' }), { uid: '99999 0000002-1', ain: '99999 0000001-1', payload: 20 });
    assert.strictEqual(context.box.writes[0].path, '/overview/units/99999 0000002-1');
    await closeNode(writableBox);
    await teardown(context);
});

test('control: thermostat action on a socket is refused', async () => {
    const context = await setup();
    const writableBox = createWritableBox(context);
    const result = await sendInput(createControlNode(context, { unit: '99999 0000003-1' }), { payload: 21 });
    assert.match(result.error, /actionNotSupported/);
    assert.strictEqual(context.box.writes.length, 0);
    await closeNode(writableBox);
    await teardown(context);
});

test('control: comfort temperature without settings right gives a clear rights error', async () => {
    const context = await setup();
    const writableBox = createWritableBox(context);
    const result = await sendInput(createControlNode(context, { action: 'comfort' }), { payload: 22 });
    assert.match(result.error, /noRights_configuration/);
    await closeNode(writableBox);
    await teardown(context);
});

test('control: schedule from the schedule node, changed and written back', async () => {
    const context = await setup('test', ADMIN_BOX);
    const writableBox = createWritableBox(context);
    const scheduleNode = createScheduleNode(context, { box: 'boxW', units: ['99999 0000003-1'] });
    const read = await sendInputTwoOutputs(scheduleNode, {});
    const plan = read.sent[0][0].payload;
    plan.days.monday.points[0].time = '05:45';
    const result = await sendInput(createControlNode(context, { unit: '99999 0000003-1', action: 'schedule' }), { payload: plan });
    assert.strictEqual(result.error, undefined);
    assert.strictEqual(context.box.writes[0].path, '/configuration/units/99999 0000003-1');
    const reread = await sendInputTwoOutputs(scheduleNode, {});
    assert.strictEqual(reread.sent[0][0].payload.days.monday.points[0].time, '05:45');
    assert.ok(reread.sent[0][1], 'schedule node reports the change on output 2');
    await closeNode(scheduleNode);
    await closeNode(writableBox);
    await teardown(context);
});

test('schedule node outputs statistics from the same answer, can be switched off', async () => {
    const context = await setup('test', ADMIN_BOX);
    const withStatistics = createScheduleNode(context, { units: ['99999 0000001-1'] });
    const first = await sendInputTwoOutputs(withStatistics, {});
    assert.strictEqual(first.sent[0][0].statistics.temperatures[0].values.length, 96);
    const without = createScheduleNode(context, { id: 'sched2', units: ['99999 0000001-1'], statistics: false });
    const second = await sendInputTwoOutputs(without, {});
    assert.strictEqual(second.sent[0][0].statistics, undefined);
    assert.strictEqual(context.box.countRequests('GET /api/v0/smarthome/configuration/units/99999 0000001-1')
        + context.box.countRequests('GET /api/v0/smarthome/configuration/units/99999%200000001-1'), 1,
    'statistics come from the same answer; the second node within 2 s uses the cached answer');
    await closeNode(withStatistics);
    await closeNode(without);
    await teardown(context);
});

test('control: failing read-back after a successful write is a warning, not an error', async () => {
    const context = await setup();
    const writableBox = createWritableBox(context);
    const controlNode = createControlNode(context);
    const warnings = [];
    controlNode.warn = (text) => warnings.push(text);
    context.box.failReadsAfterWrite = true;
    const result = await sendInput(controlNode, { payload: 20 });
    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.sent[0].payload, null);
    assert.strictEqual(context.box.writes.length, 1);
    assert.match(warnings[0], /readBackFailed/);
    await closeNode(writableBox);
    await teardown(context);
});

/** Setup with the extra mock objects (lamp, blind, template) and a writable box. */
async function setupWithExtraDevices() {
    const context = await setup('test', { extraDevices: true });
    context.writableBox = createWritableBox(context);
    return context;
}

test('lamp and blind: dim and color the lamp, move the blind, values read back', async () => {
    const context = await setupWithExtraDevices();
    const dim = await sendInput(createControlNode(context, { id: 'c1', unit: '99999 0000004-1', action: 'level' }), { payload: 75 });
    assert.strictEqual(dim.sent[0].payload.level, 75);
    const color = await sendInput(createControlNode(context, { id: 'c2', unit: '99999 0000004-1', action: 'color' }), { payload: { hue: 240, saturation: 255 } });
    assert.deepStrictEqual(color.sent[0].payload.hsColor, { hue: 240, saturation: 255 });
    const blind = await sendInput(createControlNode(context, { id: 'c3', unit: '99999 0000005-1', action: 'blind' }), { payload: 'down' });
    assert.strictEqual(blind.sent[0].payload.blindAction, 'moveDown');
    const wrong = await sendInput(createControlNode(context, { id: 'c4', unit: '99999 0000005-1', action: 'color' }), { payload: { hue: 1, saturation: 1 } });
    assert.match(wrong.error, /actionNotSupported/);
    assert.strictEqual(context.box.writes.length, 3);
    await closeNode(context.writableBox);
    await teardown(context);
});

test('templates: apply a template (POST), unknown template refused', async () => {
    const context = await setupWithExtraDevices();
    const result = await sendInput(createControlNode(context, { id: 'c5', unit: 'tmp999999-1', action: 'applyTemplate' }), { payload: true });
    assert.strictEqual(result.error, undefined);
    assert.deepStrictEqual(result.sent[0].payload, { uid: 'tmp999999-1', name: 'Test evening', applied: true });
    assert.deepStrictEqual(context.box.writes, [{ path: '/overview/templates/tmp999999-1', body: { triggerEvent: true } }]);
    const unknown = await sendInput(createControlNode(context, { id: 'c6', unit: 'nope', action: 'applyTemplate' }), { payload: true });
    assert.match(unknown.error, /unknownTemplate/);
    await closeNode(context.writableBox);
    await teardown(context);
});

test('units endpoint with templates=1 lists templates for the control node', async () => {
    const context = await setupWithExtraDevices();
    const handler = context.RED.adminRoutes['GET /fritz-rest-box/:id/units'];
    const answer = await new Promise((resolve) => handler({ params: { id: 'box1' }, query: { all: '1', templates: '1' } }, { json: resolve }));
    assert.deepStrictEqual(answer.units.filter((unit) => unit.unitType === 'template').map((unit) => unit.name), ['Test evening']);
    await closeNode(context.writableBox);
    await teardown(context);
});

test('automation: switched off and read back, listed for the editor', async () => {
    const context = await setupWithExtraDevices();
    const controlNode = createControlNode(context, { id: 'c7', unit: 'trg999999-1', action: 'automation' });
    const result = await sendInput(controlNode, { payload: 'toggle' });
    assert.strictEqual(result.error, undefined);
    assert.deepStrictEqual(result.sent[0].payload, { uid: 'trg999999-1', name: 'Test automation', enabled: false });
    const unknown = await sendInput(createControlNode(context, { id: 'c8', unit: 'nope', action: 'automation' }), { payload: true });
    assert.match(unknown.error, /unknownAutomation/);
    assert.strictEqual(context.box.writes.length, 1);
    const listed = await callRoute(context.RED, 'GET /fritz-rest-box/:id/units', { params: { id: 'box1' }, query: { all: '1', templates: '1' } });
    assert.ok(listed.units.some((unit) => unit.unitType === 'automation' && unit.name === 'Test automation'));
    await closeNode(context.writableBox);
    await teardown(context);
});

test('key lock: toggled twice, state comes from the overview', async () => {
    const context = await setup('test', ADMIN_BOX);
    const writableBox = createWritableBox(context);
    const controlNode = createControlNode(context, { action: 'keyLock' });
    assert.strictEqual((await sendInput(controlNode, { payload: true })).sent[0].payload.keysLocked, true);
    assert.strictEqual((await sendInput(controlNode, { payload: 'toggle' })).sent[0].payload.keysLocked, false);
    await closeNode(writableBox);
    await teardown(context);
});

/** Request node on the writable box "boxW" with the given settings. */
function createRequestNode(context, config) {
    return new context.RED.types['fritz-rest-request'](Object.assign({ id: 'reqW', box: 'boxW' }, config));
}

test('request node writes only with permission, the path in the node wins', async () => {
    const context = await setupWithExtraDevices();
    const config = { method: 'PUT', path: '/overview/triggers/trg999999-1' };
    const refused = await sendInput(createRequestNode(context, Object.assign({ box: 'box1' }, config)), { payload: { enabled: false } });
    assert.match(refused.error, /writeNotAllowed/);
    const requestNode = createRequestNode(context, config);
    for (const payload of [undefined, 'text', 5, [1]]) {
        assert.match((await sendInput(requestNode, { payload: payload })).error, /invalidBody/);
    }
    assert.strictEqual(context.box.writes.length, 0);
    const done = await sendInput(requestNode, { payload: { enabled: false }, path: '/overview/units/x', method: 'DELETE' });
    assert.strictEqual(done.sent[0].statusCode, 200);
    assert.deepStrictEqual(context.box.writes, [{ method: 'PUT', path: '/overview/triggers/trg999999-1', body: { enabled: false } }]);
    const free = createRequestNode(context, { method: 'msg', path: '' });
    const created = await sendInput(free, { method: 'post', path: '/configuration/templates', payload: { name: 'New' } });
    assert.strictEqual(created.sent[0].payload.UID, 'tmpNEW-1');
    assert.match((await sendInput(free, { method: 'PATCH', path: '/x' })).error, /unknownMethod/);
    assert.match((await sendInput(free, { method: 'PUT', payload: {} })).error, /invalidPath/);
    await closeNode(context.writableBox);
    await teardown(context);
});

test('request node: deleting needs its own permission, resetting is never possible', async () => {
    const context = await setupWithExtraDevices();
    const config = { method: 'DELETE', path: '/configuration/templates/tmp999999-1' };
    assert.match((await sendInput(createRequestNode(context, config), {})).error, /deleteNotAllowed/);
    context.RED.credentialsById.boxD = { username: 'test', password: 'test' };
    const createBox = (options) => new context.RED.types['fritz-rest-box'](Object.assign(
        { id: 'boxD', host: context.box.baseUrl, protocol: 'http' }, options));
    const onlyDelete = createBox({ allowDelete: true });
    assert.match((await sendInput(createRequestNode(context, Object.assign({}, config, { box: 'boxD' })), {})).error, /writeNotAllowed/);
    await closeNode(onlyDelete);
    const deletingBox = createBox({ allowWrite: true, allowDelete: true });
    const reset = createRequestNode(context, { box: 'boxD', method: 'POST', path: '/connect/resetCode/1' });
    assert.match((await sendInput(reset, { payload: { resetCode: 'x' } })).error, /resetBlocked/);
    assert.strictEqual(context.box.writes.length, 0);
    const deleted = await sendInput(createRequestNode(context, Object.assign({}, config, { box: 'boxD' })), {});
    assert.strictEqual(deleted.error, undefined);
    assert.deepStrictEqual(context.box.writes, [{ method: 'DELETE', path: '/configuration/templates/tmp999999-1', body: undefined }]);
    await closeNode(deletingBox);
    await closeNode(context.writableBox);
    await teardown(context);
});

test('control: two quick toggles switch twice (messages are handled one after the other)', async () => {
    const context = await setup();
    const writableBox = createWritableBox(context);
    const controlNode = createControlNode(context, { unit: '99999 0000003-1', action: 'onOff' });
    const [first, second] = await Promise.all([
        sendInput(controlNode, { payload: 'toggle' }),
        sendInput(controlNode, { payload: 'toggle' }),
    ]);
    assert.strictEqual(first.sent[0].payload.on, true);
    assert.strictEqual(second.sent[0].payload.on, false, 'second toggle sees the first one');
    assert.strictEqual(context.box.writes.length, 2);
    await closeNode(writableBox);
    await teardown(context);
});

test('control: broken schedule input gives a readable error', async () => {
    const context = await setup();
    const writableBox = createWritableBox(context);
    const controlNode = createControlNode(context, { action: 'schedule' });
    const result = await sendInput(controlNode, { payload: { days: { monday: null } } });
    assert.match(result.error, /scheduleFormat/);
    assert.strictEqual(context.box.writes.length, 0);
    await closeNode(writableBox);
    await teardown(context);
});

test('test endpoint does not send the stored password to another address', async () => {
    const context = await setup();
    const handler = context.RED.adminRoutes['POST /fritz-rest-box/test'];
    const answer = await new Promise((resolve) => {
        handler({ body: { id: 'box1', host: '127.0.0.1:9', protocol: 'http', username: 'test', password: '__PWRD__' } },
            { json: resolve });
    });
    assert.ok(answer.results.some((line) => line.key === 'passwordMissing' || line.key === 'unreachable'));
    assert.ok(!answer.results.some((line) => line.key === 'loginOk'));
    await teardown(context);
});

test('request path check: no way out of the API, encoded UIDs allowed', () => {
    const { isValidApiPath } = require('../nodes/fritz-rest-request');
    assert.strictEqual(isValidApiPath('/overview/units/99999%200000001-1'), true);
    assert.strictEqual(isValidApiPath('/%2e%2e/%2e%2e/%2e%2e/jason_boxinfo.xml'), false);
    assert.strictEqual(isValidApiPath('/%2E%2E/login_sid.lua'), false);
    assert.strictEqual(isValidApiPath('/..\\x'), false);
    assert.strictEqual(isValidApiPath('/%zz'), false);
});

/** Call monitor node "call1" on a mock call monitor; the FRITZ!Box config node points to the same host. */
async function setupCallmonitor(config) {
    const context = await setup();
    const callBox = new MockCallMonitor();
    const port = await callBox.start(0);
    const callNode = new context.RED.types['fritz-callmonitor'](Object.assign(
        { id: 'call1', box: 'box1', port: String(port), topic: 'phone' }, config));
    return Object.assign(context, { callBox, callNode });
}

/** Wait until the condition is true (at most 2 seconds). */
async function waitFor(condition) {
    const giveUpAt = Date.now() + 2000;
    while (!condition()) {
        assert.ok(Date.now() < giveUpAt, 'condition not reached in time');
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}

test('call monitor node: message per event, no login, no numbers in status or log', async () => {
    const context = await setupCallmonitor();
    const { callBox, callNode } = context;
    await waitFor(() => callBox.sockets.size === 1);
    callBox.send('01.02.26 10:00:00;RING;0;' + CALLER + ';' + OWN_NUMBER + ';SIP0;\r\n');
    await waitFor(() => callNode.sentLog.length === 1);
    assert.deepStrictEqual(callNode.sentLog[0], {
        topic: 'phone',
        payload: { type: 'INBOUND', id: '0', timestamp: '01.02.26 10:00:00', caller: CALLER, callee: OWN_NUMBER },
    });
    assert.deepStrictEqual(context.box.log, [], 'the box is not asked for anything, no login');
    assert.ok(!JSON.stringify([callNode.statusLog, callNode.errorLog]).includes(CALLER));
    await closeNode(callNode);
    await waitFor(() => callBox.sockets.size === 0);
    await callBox.stop();
    await teardown(context);
});

test('call monitor node: refused connection gives one error with a hint', async () => {
    const context = await setup();
    const callBox = new MockCallMonitor();
    const port = await callBox.start(0);
    await callBox.stop();
    const callNode = new context.RED.types['fritz-callmonitor']({ id: 'call1', box: 'box1', port: port });
    await waitFor(() => callNode.errorLog.length === 1);
    assert.match(callNode.errorLog[0], /errors\.refused/);
    assert.strictEqual(callNode.statusLog.at(-1).fill, 'red');
    await closeNode(callNode);
    await teardown(context);
});

test('call monitor node without box: status only, no connection', async () => {
    const context = await setup();
    const callNode = new context.RED.types['fritz-callmonitor']({ id: 'call1', box: '' });
    assert.match(callNode.statusLog[0].text, /noBox/);
    await teardown(context);
});

test('call monitor: host from the address of the config node', () => {
    const { hostFromBaseUrl } = require('../nodes/fritz-callmonitor');
    assert.strictEqual(hostFromBaseUrl('http://fritz.box'), 'fritz.box');
    assert.strictEqual(hostFromBaseUrl('https://192.168.178.1:8443'), '192.168.178.1');
    assert.strictEqual(hostFromBaseUrl('http://[fd00::1]:80'), 'fd00::1');
    assert.strictEqual(hostFromBaseUrl('http://'), '');
});

test('every node of package.json has editor file, texts and help in both languages', () => {
    const packageJson = require('../package.json');
    for (const [type, file] of Object.entries(packageJson['node-red'].nodes)) {
        const base = path.basename(file, '.js');
        assert.ok(fs.existsSync(path.join(__dirname, '../nodes', base + '.html')), type);
        for (const language of ['en-US', 'de']) {
            const localeDir = path.join(__dirname, '../nodes/locales', language);
            assert.ok(require(path.join(localeDir, base + '.json'))[type], language + ' texts: ' + type);
            assert.ok(fs.readFileSync(path.join(localeDir, base + '.html'), 'utf8').includes('data-help-name="' + type + '"'), type);
        }
    }
});

/** Config node "box1" on a mock TR-064 box and one node of the given type. */
async function setupTr064(type, config, boxConfig, password) {
    const box = new MockTr064();
    const port = await box.start(0);
    const RED = createFakeRed();
    RED.credentialsById.box1 = { username: 'test', password: password || 'test' };
    const boxNode = new RED.types['fritz-rest-box'](Object.assign(
        { id: 'box1', type: 'fritz-rest-box', host: '127.0.0.1', protocol: 'http', tr064Port: String(port) }, boxConfig));
    const node = new RED.types[type](Object.assign({ id: 'node1', type: type, box: 'box1' }, config));
    return { box, RED, boxNode, node };
}

/** Close the config node and stop the mock box. */
async function teardownTr064(context) {
    await closeNode(context.boxNode);
    await context.box.stop();
}

/** Call an editor endpoint of the fake runtime. */
function callRoute(RED, route, request) {
    return new Promise((resolve) => RED.adminRoutes[route](request, { json: resolve }));
}

test('tr064 node: chosen action, then action from the message', async () => {
    const context = await setupTr064('fritz-tr064', { service: 'urn:dslforum-org:service:Hosts:1', action: 'GetSpecificHostEntry' });
    assert.deepStrictEqual(context.box.log, [], 'nothing is asked before the first message');
    const result = await sendInput(context.node, { payload: { NewMACAddress: HOST_MAC }, action: 'Reboot', topic: 'kept' });
    assert.deepStrictEqual(result.sent[0].payload, { NewActive: true, NewHostName: 'phone' });
    assert.strictEqual(result.sent[0].topic, 'kept');
    const missing = { payload: { NewMACAddress: '00' } };
    assert.match((await sendInput(context.node, missing)).error, /no such entry \(error 714\)/);
    assert.strictEqual(missing.errorCode, 714);
    const free = new context.RED.types['fritz-tr064']({ id: 'n2', type: 'fritz-tr064', box: 'box1', service: '', action: '' });
    assert.match((await sendInput(free, {})).error, /nothingChosen/);
    assert.strictEqual((await sendInput(free, { service: 'DeviceInfo:1', action: 'GetInfo' })).sent[0].payload.NewUpTime, 4711);
    await teardownTr064(context);
});

test('tr064 node: Smart Home "allow writing" does not allow TR-064 changes', async () => {
    const config = { service: 'WLANConfiguration:3', action: 'SetEnable' };
    const readOnly = await setupTr064('fritz-tr064', config, { allowWrite: true });
    assert.match((await sendInput(readOnly.node, { payload: { NewEnable: true } })).error, /allow TR-064 changes/);
    assert.strictEqual(readOnly.box.guestEnabled, false);
    assert.strictEqual(readOnly.boxNode.getTr064().allowWrite, false);
    await teardownTr064(readOnly);
    const allowed = await setupTr064('fritz-tr064', config, { allowTr064Write: true });
    assert.strictEqual((await sendInput(allowed.node, { payload: { NewEnable: true } })).error, undefined);
    assert.strictEqual(allowed.box.guestEnabled, true);
    assert.strictEqual(allowed.boxNode.getSession().allowWrite, false);
    await teardownTr064(allowed);
});

test('tr064 editor endpoints: services and actions without login, no factory reset', async () => {
    const context = await setupTr064('fritz-tr064', {});
    const services = await callRoute(context.RED, 'GET /fritz-tr064/:id/services', { params: { id: 'box1' }, query: {} });
    assert.ok(services.ok && services.services.includes('urn:dslforum-org:service:DeviceConfig:1'));
    const actions = await callRoute(context.RED, 'GET /fritz-tr064/:id/actions',
        { params: { id: 'box1' }, query: { service: 'urn:dslforum-org:service:DeviceConfig:1' } });
    assert.deepStrictEqual(actions.actions.map((action) => [action.name, action.onlyReads]), [['Reboot', false]]);
    assert.strictEqual((await callRoute(context.RED, 'GET /fritz-tr064/:id/services', { params: { id: 'none' }, query: {} })).key, 'notDeployed');
    await teardownTr064(context);
});

test('call list and phonebook node', async () => {
    const context = await setupTr064('fritz-calllist', { days: '', max: '2' });
    const calls = await sendInput(context.node, { max: 1, days: 3 });
    assert.strictEqual(calls.sent[0].payload.length, 2, 'the value in the node wins');
    assert.match(context.box.log.at(-1), /days=3&max=2$/);
    const phonebook = new context.RED.types['fritz-phonebook']({ id: 'n2', type: 'fritz-phonebook', box: 'box1', phonebook: '' });
    assert.strictEqual((await sendInput(phonebook, {})).sent[0].payload.length, 3);
    await teardownTr064(context);
});

test('contact node: names for a call event and for a number', async () => {
    const context = await setupTr064('fritz-contact', { phonebook: '', countryCode: '49', areaCode: '30', maxAge: 60 });
    const event = { type: 'INBOUND', caller: CALLER, callee: OWN_NUMBER };
    const call = await sendInput(context.node, { payload: event });
    assert.deepStrictEqual(call.sent[0].payload, Object.assign({}, event, {
        callerName: 'Müller & Sohn', calleeName: '', callerContacts: call.sent[0].payload.callerContacts, calleeContacts: [],
    }));
    assert.deepStrictEqual(call.sent[0].payload.callerContacts.map((contact) => contact.name), ['Müller & Sohn']);
    const withoutNumbers = await sendInput(context.node, { payload: { type: 'DISCONNECT', id: '0', duration: '5' } });
    assert.deepStrictEqual(withoutNumbers.sent[0].payload, { type: 'DISCONNECT', id: '0', duration: '5', callerName: '', calleeName: '', callerContacts: [], calleeContacts: [] });
    const number = await sendInput(context.node, { payload: '+49 30 23125111' });
    assert.strictEqual(number.sent[0].payload.name, 'Office');
    assert.strictEqual((await sendInput(context.node, { payload: '0301' })).sent[0].payload.name, '');
    assert.match((await sendInput(context.node, { payload: true })).error, /invalidInput/);
    assert.ok(!JSON.stringify(context.node.statusLog).includes('Office'));
    await teardownTr064(context);
});

test('contact node: call event is passed on if the phonebook is not readable', async () => {
    const context = await setupTr064('fritz-contact', { countryCode: '49' }, {}, 'wrong');
    for (let round = 0; round < 3; round++) {
        const call = await sendInput(context.node, { payload: { type: 'INBOUND', caller: CALLER, callee: OWN_NUMBER } });
        assert.strictEqual(call.error, undefined);
        assert.strictEqual(call.sent[0].payload.callerName, '');
    }
    assert.strictEqual(context.box.failedLogins, 1, 'only one failed login');
    assert.ok(!JSON.stringify([context.node.warnLog, context.node.statusLog]).includes(CALLER));
    await teardownTr064(context);
});

test('TR-064 nodes without box show it', () => {
    const RED = createFakeRed();
    for (const type of ['fritz-tr064', 'fritz-calllist', 'fritz-phonebook', 'fritz-contact']) {
        const node = new RED.types[type]({ id: type, type: type, box: '' });
        assert.strictEqual(node.statusLog[0].text, type + '.status.noBox');
    }
});

test('editor files do not use RED._ (it does not find the texts of a node)', () => {
    const nodesDir = path.join(__dirname, '../nodes');
    for (const file of fs.readdirSync(nodesDir).filter((name) => name.endsWith('.html'))) {
        assert.ok(!/RED\._\(/.test(fs.readFileSync(path.join(nodesDir, file), 'utf8')), file);
    }
});

test('example flows: all wires lead to existing nodes, nothing starts by itself', () => {
    const examplesDir = path.join(__dirname, '../examples');
    for (const file of fs.readdirSync(examplesDir)) {
        const flow = JSON.parse(fs.readFileSync(path.join(examplesDir, file), 'utf8'));
        const ids = flow.map((node) => node.id);
        for (const node of flow) {
            assert.ok(node.once !== true, file);
            for (const output of node.wires || []) {
                assert.ok(Array.isArray(output), file + ' ' + node.id);
                output.forEach((id) => assert.ok(ids.includes(id), file + ' ' + id));
            }
        }
    }
});
