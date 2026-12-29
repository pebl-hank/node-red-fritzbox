'use strict';
const test = require('node:test');
const assert = require('node:assert');
const overview = require('../lib/overview');
const data = require('./fixtures/smarthome-data');

test('thermostat values: temperatures, next change, battery', () => {
    const [livingRoom] = overview.readableUnits(data.createOverview(), [data.LIVING_ROOM + '-1']);
    const values = livingRoom.values;
    assert.strictEqual(values.name, 'Test living room');
    assert.strictEqual(values.temperature, 20.5);
    assert.strictEqual(values.setPoint, 21);
    assert.strictEqual(values.comfort, 21);
    assert.strictEqual(values.reduced, 17);
    assert.deepStrictEqual(values.nextChange, { time: '2025-12-07T07:00:00.000Z', celsius: 17, mode: 'temperature' });
    assert.deepStrictEqual(values.boost, { active: false, until: null });
    assert.strictEqual(values.battery, 80);
    assert.strictEqual(values.batteryLow, false);
    assert.strictEqual(values.on, undefined);
});

test('low battery is reported', () => {
    const [bathroom] = overview.readableUnits(data.createOverview(), [data.BATHROOM + '-1']);
    assert.strictEqual(bathroom.values.battery, 15);
    assert.strictEqual(bathroom.values.batteryLow, true);
});

test('socket values: on/off and temperature, no battery', () => {
    const [socket] = overview.readableUnits(data.createOverview(), [data.CIRCULATION + '-1']);
    assert.strictEqual(socket.values.on, false);
    assert.strictEqual(socket.values.temperature, 19.5);
    assert.strictEqual(socket.values.battery, undefined);
    assert.strictEqual(socket.values.setPoint, undefined);
    assert.strictEqual(socket.device.UID, data.CIRCULATION);
});

test('socket power values are converted to W, V, A and Wh', () => {
    const [socket] = overview.readableUnits(data.createOverview(), [data.CIRCULATION + '-1']);
    assert.strictEqual(socket.values.power, 23.45);
    assert.strictEqual(socket.values.voltage, 230.1);
    assert.strictEqual(socket.values.current, 0.102);
    assert.strictEqual(socket.values.energy, 12345);
});

test('power values: missing or invalid measurements give no value, zero is kept', () => {
    const readPower = (multimeterInterface) => overview.readableUnit({ UID: 'u', interfaces: { multimeterInterface } });
    const onlyPower = readPower({ state: 'valid', power: 0, voltage: null });
    assert.strictEqual(onlyPower.power, 0);
    assert.strictEqual('voltage' in onlyPower, false);
    assert.strictEqual('energy' in onlyPower, false);
    assert.strictEqual('power' in readPower({ state: 'notConnected', power: 5000 }), false);
    assert.strictEqual('power' in readPower(undefined), false);
});

test('no selection = all units; unknown UIDs are skipped', () => {
    assert.strictEqual(overview.readableUnits(data.createOverview(), []).length, 4);
    assert.strictEqual(overview.readableUnits(data.createOverview(), ['nope', data.BATHROOM + '-1']).length, 1);
});

test('invalid temperature and unknown times give no value / null', () => {
    const unit = {
        UID: 'u', name: 'n', interfaces: {
            temperatureInterface: { state: 'notConnected' },
            thermostatInterface: { setPointTemperature: { mode: 'off' }, nextChange: { changeTime: null }, boost: { enabled: true, endTime: -1 } },
        },
    };
    const values = overview.readableUnit(unit);
    assert.strictEqual(values.temperature, undefined);
    assert.strictEqual(values.setPoint, null);
    assert.strictEqual(values.setPointMode, 'off');
    assert.deepStrictEqual(values.nextChange, { time: null, celsius: null, mode: undefined });
    assert.deepStrictEqual(values.boost, { active: true, until: null });
});

test('group unit: marked as group with members, no device and no battery', () => {
    const [group] = overview.readableUnits(data.createOverview(), [data.UPSTAIRS_GROUP + '-1']);
    assert.strictEqual(group.values.isGroup, true);
    assert.deepStrictEqual(group.values.memberUids, [data.LIVING_ROOM + '-1', data.BATHROOM + '-1']);
    assert.strictEqual(group.values.setPoint, 21);
    assert.strictEqual(group.device, undefined);
    assert.strictEqual(group.values.battery, undefined);
    const [single] = overview.readableUnits(data.createOverview(), [data.LIVING_ROOM + '-1']);
    assert.strictEqual(single.values.isGroup, undefined);
});

test('sensors: humidity, light, alarm, button, electricity meter, locks', () => {
    const values = overview.readableUnit({ UID: 'u', interfaces: {
        humidityInterface: { state: 'valid', relativeHumidity: 0 },
        illuminanceInterface: { state: 'notConnected', lux: 100 },
        alertInterface: { alerts: ['none', 'open'], lastAlertTime: 1765090800 },
        buttonInterface: { lastEventTime: 0 },
        smartmeterInterface: { smartmeterState: ['noData'], changes: [{ changeTimestamp: 1765090800, oldEnergy: 1, newEnergy: 0 }] },
        onOffInterface: { active: true, isLockedDeviceLocal: true, isLockedDeviceApi: false },
    } });
    assert.strictEqual(values.humidity, 0);
    assert.strictEqual('illuminance' in values, false, 'invalid value is left out');
    assert.deepStrictEqual(values.alerts, ['open']);
    assert.strictEqual(values.lastAlert, '2025-12-07T07:00:00.000Z');
    assert.strictEqual(values.lastPressed, null);
    assert.deepStrictEqual(values.meterState, ['noData']);
    assert.deepStrictEqual(values.meterChanges, [{ time: '2025-12-07T07:00:00.000Z', oldEnergy: 1, newEnergy: 0 }]);
    assert.deepStrictEqual([values.keysLocked, values.apiLocked], [true, false]);
    assert.strictEqual('humidity' in overview.readableUnit({ UID: 'u', interfaces: {} }), false);
});
