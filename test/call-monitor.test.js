'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { once } = require('node:events');
const { CallMonitor, CallTracker } = require('../lib/call-monitor');
const { MockCallMonitor, CALLER, OWN_NUMBER } = require('./mock-call-monitor');

const RING = '01.02.26 10:00:00;RING;0;' + CALLER + ';' + OWN_NUMBER + ';SIP0;';
const CALL = '01.02.26 11:00:00;CALL;1;12;' + OWN_NUMBER + ';' + CALLER + ';SIP0;';

/** Events for several lines of one tracker. */
function eventsFor(lines) {
    const tracker = new CallTracker();
    return lines.map((line) => tracker.handleLine(line));
}

/** Mock box and a connected monitor with short waiting times. */
async function setup(options) {
    const box = new MockCallMonitor();
    const port = await box.start(0);
    const monitor = new CallMonitor(Object.assign({ host: '127.0.0.1', port: port, firstRetryMs: 20, maxRetryMs: 50 }, options));
    const calls = [];
    monitor.on('call', (call) => calls.push(call));
    const connected = once(monitor, 'connected');
    monitor.connect();
    await connected;
    return { box, port, monitor, calls };
}

/** Wait until the condition is true (at most 2 seconds). */
async function waitFor(condition) {
    const giveUpAt = Date.now() + 2000;
    while (!condition()) {
        assert.ok(Date.now() < giveUpAt, 'condition not reached in time');
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}

test('incoming call: answered and ended, numbers kept from the first line', () => {
    const events = eventsFor([RING, '01.02.26 10:00:05;CONNECT;0;1;' + CALLER + ';', '01.02.26 10:01:05;DISCONNECT;0;60;']);
    assert.deepStrictEqual(events, [
        { type: 'INBOUND', id: '0', timestamp: '01.02.26 10:00:00', caller: CALLER, callee: OWN_NUMBER },
        { type: 'CONNECT', id: '0', timestamp: '01.02.26 10:00:05', caller: CALLER, callee: OWN_NUMBER, extension: '1' },
        { type: 'DISCONNECT', id: '0', timestamp: '01.02.26 10:01:05', caller: CALLER, callee: OWN_NUMBER, extension: '1', duration: '60' },
    ]);
});

test('calls nobody answers end as MISSED or UNREACHED', () => {
    assert.strictEqual(eventsFor([RING, 'x;DISCONNECT;0;0;'])[1].type, 'MISSED');
    const [start, end] = eventsFor([CALL, 'x;DISCONNECT;1;0;']);
    assert.deepStrictEqual(start, { type: 'OUTBOUND', id: '1', timestamp: '01.02.26 11:00:00', extension: '12', caller: OWN_NUMBER, callee: CALLER });
    assert.strictEqual(end.type, 'UNREACHED');
    assert.strictEqual(end.duration, '0');
});

test('two calls at the same time do not mix', () => {
    const events = eventsFor([RING, CALL, 'x;CONNECT;1;12;' + CALLER + ';', 'x;DISCONNECT;0;0;', 'x;DISCONNECT;1;7;']);
    assert.deepStrictEqual(events.map((event) => event.type), ['INBOUND', 'OUTBOUND', 'CONNECT', 'MISSED', 'DISCONNECT']);
    assert.strictEqual(events[4].caller, OWN_NUMBER);
});

test('withheld number, call already running at the start, id used again', () => {
    assert.strictEqual(eventsFor(['x;RING;0;;' + OWN_NUMBER + ';SIP0;'])[0].caller, '');
    assert.deepStrictEqual(eventsFor(['x;DISCONNECT;5;9;'])[0], { type: 'DISCONNECT', id: '5', timestamp: 'x', duration: '9' });
    const secondCall = eventsFor([RING, 'x;DISCONNECT;0;0;', RING])[2];
    assert.strictEqual('duration' in secondCall, false, 'nothing left over from the first call');
});

test('lines that are no call event are ignored', () => {
    assert.deepStrictEqual(eventsFor(['', 'hello', 'x;PARK;0;1;', 'x;RING;;1;2;', ';;;;']), [null, null, null, null, null]);
});

test('changing a received event does not affect later events', () => {
    const tracker = new CallTracker();
    tracker.handleLine(RING).caller = 'changed';
    assert.strictEqual(tracker.handleLine('x;CONNECT;0;1;;').caller, CALLER);
});

test('connection: several lines in one packet, one line in two packets', async () => {
    const { box, monitor, calls } = await setup();
    box.send(RING + '\r\n' + CALL + '\r\n' + 'x;DISC');
    await waitFor(() => calls.length === 2);
    box.send('ONNECT;0;0;\n');
    await waitFor(() => calls.length === 3);
    assert.deepStrictEqual(calls.map((call) => call.type), ['INBOUND', 'OUTBOUND', 'MISSED']);
    assert.strictEqual(box.receivedText, '', 'nothing is ever sent to the box');
    monitor.close();
    await box.stop();
});

test('reconnects after a lost connection and forgets running calls', async () => {
    const { box, monitor, calls } = await setup();
    box.send(RING + '\r\n');
    await waitFor(() => calls.length === 1);
    const lost = once(monitor, 'disconnected');
    const reconnected = once(monitor, 'connected');
    box.dropConnections();
    assert.strictEqual((await lost)[0].isFirstFailure, true);
    await reconnected;
    await waitFor(() => box.connectionCount === 2);
    box.send('x;DISCONNECT;0;3;\r\n');
    await waitFor(() => calls.length === 2);
    assert.strictEqual(calls[1].type, 'DISCONNECT');
    assert.strictEqual(calls[1].caller, undefined);
    monitor.close();
    await box.stop();
});

test('box not reachable: waiting time doubles up to the limit, only one first failure', async () => {
    const box = new MockCallMonitor();
    const port = await box.start(0);
    await box.stop();   // nobody listens on this port now
    const monitor = new CallMonitor({ host: '127.0.0.1', port: port, firstRetryMs: 10, maxRetryMs: 35 });
    const failures = [];
    monitor.on('disconnected', (event) => failures.push(event));
    monitor.connect();
    await waitFor(() => failures.length === 4);
    monitor.close();
    assert.deepStrictEqual(failures.map((event) => event.retryMs), [10, 20, 35, 35]);
    assert.deepStrictEqual(failures.map((event) => event.isFirstFailure), [true, false, false, false]);
    assert.strictEqual(failures[0].error.code, 'ECONNREFUSED');
});

test('waiting time starts again only after a stable connection', async () => {
    for (const [stableConnectionMs, expected] of [[60000, [20, 40]], [1, [20, 20]]]) {
        const { box, monitor } = await setup({ stableConnectionMs: stableConnectionMs });
        const waits = [];
        monitor.on('disconnected', (event) => waits.push(event.retryMs));
        for (let round = 1; round <= 2; round++) {
            await waitFor(() => box.sockets.size === 1);
            await new Promise((resolve) => setTimeout(resolve, 20));
            box.dropConnections();
            await waitFor(() => waits.length === round);
        }
        monitor.close();
        await box.stop();
        assert.deepStrictEqual(waits, expected);
    }
});

test('close: no reconnect and no further events, also while waiting', async () => {
    const { box, monitor } = await setup();
    const lost = once(monitor, 'disconnected');
    box.dropConnections();
    await lost;
    monitor.close();
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.strictEqual(box.connectionCount, 1);
    await box.stop();
});

test('endless data without line break ends the connection', async () => {
    const { box, monitor } = await setup();
    const lost = once(monitor, 'disconnected');
    box.send('x'.repeat(20000));
    assert.match((await lost)[0].error.message, /not a call monitor/);
    monitor.close();
    await box.stop();
});
