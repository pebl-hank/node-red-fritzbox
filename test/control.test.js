'use strict';
const test = require('node:test');
const assert = require('node:assert');
const control = require('../lib/control');
const schedule = require('../lib/schedule');
const data = require('./fixtures/smarthome-data');

const THERMOSTAT = { unitType: 'avmThermostat', defaultMinutes: 30, nowSeconds: 1000000 };
const SOCKET = { unitType: 'avmPlugSocket', currentlyOn: false };

test('set point: temperature, comma text, on/off', () => {
    assert.deepStrictEqual(control.buildRequest('setPoint', 21.5, THERMOSTAT), {
        endpoint: 'overview',
        body: { interfaces: { thermostatInterface: { setPointTemperature: { mode: 'temperature', celsius: 21.5 } } } },
    });
    assert.strictEqual(control.buildRequest('setPoint', '19,5', THERMOSTAT).body.interfaces
        .thermostatInterface.setPointTemperature.celsius, 19.5);
    assert.deepStrictEqual(control.buildRequest('setPoint', 'off', THERMOSTAT).body.interfaces
        .thermostatInterface.setPointTemperature, { mode: 'off' });
});

test('set point outside 8..28 or not in 0.5 steps is refused', () => {
    for (const bad of [7.5, 28.5, 21.3, 'warm', '', NaN, null]) {
        assert.throws(() => control.buildRequest('setPoint', bad, THERMOSTAT), control.ControlError, String(bad));
    }
});

/** Test context of a thermostat with the given set point object. */
function thermostatAt(setPointTemperature) {
    return Object.assign({}, THERMOSTAT, {
        thermostat: {
            setPointTemperature: setPointTemperature,
            comfortTemperature: { mode: 'temperature', celsius: 21.5 },
            reducedTemperature: { mode: 'temperature', celsius: 17 },
        },
    });
}

/** Set point temperature object in the request of an action. */
function requestedSetPoint(action, value, context) {
    const request = control.buildRequest(action, value, context);
    assert.strictEqual(request.endpoint, 'overview');
    return request.body.interfaces.thermostatInterface.setPointTemperature;
}

test('raise/lower set point: relative to the current one, limited to 8..28', () => {
    const at20 = thermostatAt({ mode: 'temperature', celsius: 20 });
    assert.deepStrictEqual(requestedSetPoint('adjustSetPoint', 1.5, at20), { mode: 'temperature', celsius: 21.5 });
    assert.deepStrictEqual(requestedSetPoint('adjustSetPoint', '-0,5', at20), { mode: 'temperature', celsius: 19.5 });
    assert.strictEqual(requestedSetPoint('adjustSetPoint', 10, at20).celsius, 28);
    assert.strictEqual(requestedSetPoint('adjustSetPoint', -20, at20).celsius, 8);
});

test('raise/lower set point: wrong steps, no number and no current temperature are refused', () => {
    const at20 = thermostatAt({ mode: 'temperature', celsius: 20 });
    assert.throws(() => control.buildRequest('adjustSetPoint', 0.3, at20), { key: 'adjustStep' });
    for (const bad of ['', 'up', true, null, undefined]) {
        assert.throws(() => control.buildRequest('adjustSetPoint', bad, at20), { key: 'notANumber' }, String(bad));
    }
    assert.throws(() => control.buildRequest('adjustSetPoint', 1, thermostatAt({ mode: 'off' })), { key: 'adjustUnknown' });
    assert.throws(() => control.buildRequest('adjustSetPoint', 1, THERMOSTAT), { key: 'adjustUnknown' });
});

test('set point to comfort/reduced preset, any payload', () => {
    const context = thermostatAt({ mode: 'off' });
    assert.deepStrictEqual(requestedSetPoint('setPointComfort', 'any', context), { mode: 'temperature', celsius: 21.5 });
    assert.deepStrictEqual(requestedSetPoint('setPointReduced', undefined, context), { mode: 'temperature', celsius: 17 });
    assert.throws(() => control.buildRequest('setPointComfort', true, THERMOSTAT), { key: 'presetUnknown' });
});

test('boost: default duration, minutes, off, no end time', () => {
    const boost = (value, context) => control.buildRequest('boost', value, context || THERMOSTAT).body.interfaces.thermostatInterface.boost;
    assert.deepStrictEqual(boost(true), { enabled: true, endTime: 1000000 + 30 * 60 });
    assert.deepStrictEqual(boost(10), { enabled: true, endTime: 1000000 + 600 });
    assert.deepStrictEqual(boost(false), { enabled: false });
    assert.deepStrictEqual(boost(true, Object.assign({}, THERMOSTAT, { defaultMinutes: 0 })), { enabled: true, endTime: -1 });
    assert.throws(() => boost(-5), { key: 'specialModeValue' });
    assert.throws(() => boost(2.5), { key: 'specialModeValue' });
});

test('window open uses windowOpenMode', () => {
    const body = control.buildRequest('windowOpen', 15, THERMOSTAT).body.interfaces.thermostatInterface;
    assert.deepStrictEqual(Object.keys(body), ['windowOpenMode']);
});

test('on/off and toggle', () => {
    assert.deepStrictEqual(control.buildRequest('onOff', true, SOCKET).body, { interfaces: { onOffInterface: { active: true } } });
    assert.strictEqual(control.buildRequest('onOff', 'toggle', SOCKET).body.interfaces.onOffInterface.active, true);
    assert.throws(() => control.buildRequest('onOff', 'toggle', { unitType: 'avmPlugSocket' }), { key: 'toggleUnknown' });
    assert.throws(() => control.buildRequest('onOff', 'maybe', SOCKET), { key: 'onOffValue' });
});

test('comfort and reduced go to the configuration endpoint', () => {
    const request = control.buildRequest('comfort', 22, THERMOSTAT);
    assert.strictEqual(request.endpoint, 'configuration');
    assert.deepStrictEqual(request.body.interfaces.thermostatInterface.comfortTemperature, { mode: 'temperature', celsius: 22 });
});

test('schedule: readable format from the schedule node round-trips to the raw entries', () => {
    const configuration = data.createUnitConfiguration(data.LIVING_ROOM + '-1');
    const readable = schedule.readableSchedule(configuration);
    const request = control.buildRequest('schedule', readable, THERMOSTAT);
    assert.strictEqual(request.endpoint, 'configuration');
    assert.deepStrictEqual(request.body.timer.weekly, configuration.timer.weekly);
});

test('schedule: socket plan as raw entries, unsorted input is sorted', () => {
    const request = control.buildRequest('schedule', [
        { time: 600, onOff: false }, { time: 300, onOff: true },
    ], SOCKET);
    assert.deepStrictEqual(request.body.timer.weekly, [{ time: 300, onOff: true }, { time: 600, onOff: false }]);
});

test('schedule rules are enforced', () => {
    const thermostat = (entries) => () => control.buildRequest('schedule', entries, THERMOSTAT);
    assert.throws(thermostat([]), { key: 'scheduleEmpty' });
    assert.throws(thermostat([{ time: 10080, temperaturePreset: 'comfort' }]), { key: 'scheduleRange' });
    assert.throws(thermostat([{ time: 360, temperaturePreset: 'comfort' }, { time: 360, temperaturePreset: 'reduced' }]), { key: 'scheduleDuplicate' });
    assert.throws(thermostat([{ time: 365, temperaturePreset: 'comfort' }, { time: 600, temperaturePreset: 'reduced' }]), { key: 'scheduleStep' });
    assert.throws(thermostat([{ time: 360, temperature: { mode: 'temperature', celsius: 20 } }]), { key: 'schedulePreset' });
    assert.throws(thermostat([{ time: 360, temperaturePreset: 'comfort' }, { time: 600, temperaturePreset: 'comfort' }]), { key: 'scheduleRepeat' });
    assert.throws(() => control.buildRequest('schedule', [{ time: 0, onOff: 'yes' }], SOCKET), { key: 'scheduleOnOff' });
    assert.throws(() => control.buildRequest('schedule', { days: { funday: { points: [] } } }, SOCKET), { key: 'scheduleDay' });
    assert.throws(() => control.buildRequest('schedule', { days: { monday: { points: [{ time: '25:00', on: true }] } } }, SOCKET), { key: 'scheduleTime' });
    assert.throws(() => control.buildRequest('schedule', 'every day', SOCKET), { key: 'scheduleFormat' });
});

test('unknown action is refused', () => {
    assert.throws(() => control.buildRequest('explode', 1, THERMOSTAT), { key: 'unknownAction' });
});

const LAMP = { unitType: 'dimmableColorBulb', supportedColorModes: ['hueSaturation', 'temperature'] };

test('lamps, blinds and templates: level, color, color temperature, blind, template', () => {
    assert.deepStrictEqual(control.buildRequest('level', '50', LAMP).body, { interfaces: { levelControlInterface: { level: 50 } } });
    assert.throws(() => control.buildRequest('level', 101, LAMP), { key: 'levelRange' });
    assert.throws(() => control.buildRequest('level', 12.5, LAMP), { key: 'levelRange' });
    assert.deepStrictEqual(control.buildRequest('color', { hue: 120, saturation: 200 }, LAMP).body.interfaces.colorControlInterface,
        { hsColor: { hue: 120, saturation: 200 } });
    assert.throws(() => control.buildRequest('color', { hue: 400, saturation: 0 }, LAMP), { key: 'colorValue' });
    assert.throws(() => control.buildRequest('color', 'red', LAMP), { key: 'colorValue' });
    assert.throws(() => control.buildRequest('color', { hue: 1, saturation: 1 }, { supportedColorModes: ['temperature'] }), { key: 'colorModeNotSupported' });
    assert.strictEqual(control.buildRequest('colorTemperature', 4000, LAMP).body.interfaces.colorControlInterface.colorTemperature, 4000);
    assert.throws(() => control.buildRequest('colorTemperature', 99999, LAMP), { key: 'kelvinRange' });
    assert.deepStrictEqual(control.buildRequest('blind', 'up', {}).body, { interfaces: { blindInterface: { blindAction: 'moveUp' } } });
    assert.throws(() => control.buildRequest('blind', 'sideways', {}), { key: 'blindValue' });
    const template = control.buildRequest('applyTemplate', 'anything', {});
    assert.deepStrictEqual(template.body, { triggerEvent: true });
    assert.strictEqual(control.requestMethod(template), 'POST');
    assert.strictEqual(control.requestPath(template, 'tmp 1'), '/overview/templates/tmp%201');
    assert.strictEqual(control.requestMethod(control.buildRequest('level', 1, LAMP)), 'PUT');
});

/** thermostatInterface in the configuration request of an action. */
function requestedConfiguration(action, value) {
    const request = control.buildRequest(action, value, THERMOSTAT);
    assert.strictEqual(request.endpoint, 'configuration');
    return request.body.interfaces.thermostatInterface;
}

test('holiday: dates become minutes of the year, false removes all', () => {
    const holiday = { temperature: 16, periods: [{ from: '2027-01-02T15:00', to: '2027-01-03' }, { from: '12-30', to: '01-01' }] };
    assert.deepStrictEqual(requestedConfiguration('holiday', holiday).holidayPeriods, {
        periods: [{ startTime: 1440 + 15 * 60, endTime: 2 * 1440 }, { startTime: 364 * 1440, endTime: 0 }],
        temperature: { mode: 'temperature', celsius: 16 },
    });
    assert.deepStrictEqual(requestedConfiguration('holiday', false).holidayPeriods, { periods: [] });
    // 29 February always counts, also in a year without it.
    assert.strictEqual(requestedConfiguration('holiday', { periods: [{ from: '2027-03-01', to: '2027-03-01' }] })
        .holidayPeriods.periods[0].startTime, 60 * 1440);
});

test('holiday: wrong dates, overlaps and too many periods are refused', () => {
    const refuse = (value, key) => assert.throws(() => control.buildRequest('holiday', value, THERMOSTAT), { key: key });
    refuse(true, 'holidayFormat');
    refuse({ temperature: 16 }, 'holidayFormat');
    for (const from of ['2027-04-31', '14.02.2027', '02-14T15:30', '02-14T24:00', undefined]) {
        refuse({ periods: [{ from: from, to: '12-31' }] }, 'periodDate');
    }
    refuse({ periods: [null] }, 'periodDate');
    refuse({ periods: [{ from: '02-01', to: '02-05' }, { from: '02-05T12:00', to: '02-07' }] }, 'holidayOverlap');
    refuse({ periods: [{ from: '12-20', to: '01-05' }, { from: '01-03', to: '01-04' }] }, 'holidayOverlap');
    refuse({ periods: ['01', '02', '03', '04', '05'].map((day) => ({ from: '01-' + day, to: '01-' + day })) }, 'holidayCount');
    refuse({ temperature: 40, periods: [] }, 'celsiusRange');
});

test('summer period, offset and key lock', () => {
    assert.deepStrictEqual(requestedConfiguration('summer', { from: '01-02', to: '12-31' }).summerPeriod,
        { enabled: true, startTime: 1440, endTime: 525600 });
    assert.deepStrictEqual(requestedConfiguration('summer', false).summerPeriod, { enabled: false });
    for (const bad of [true, null, { from: '05-15' }, { from: '05-15T10:00', to: '09-15' }]) {
        assert.throws(() => control.buildRequest('summer', bad, THERMOSTAT), { key: 'summerFormat' });
    }
    assert.deepStrictEqual(requestedConfiguration('temperatureOffset', '-1,5').temperatureOffset, { sensorMode: 'internal', internalOffset: -1.5 });
    for (const bad of [5.5, -5.5, 0.3]) {
        assert.throws(() => control.buildRequest('temperatureOffset', bad, THERMOSTAT), { key: 'offsetRange' });
    }
    const locked = control.buildRequest('keyLock', 'toggle', { keysLocked: false, thermostat: {} });
    assert.deepStrictEqual(locked, { endpoint: 'configuration', body: { interfaces: { thermostatInterface: { lockedDeviceLocalEnabled: true } } } });
    assert.deepStrictEqual(control.buildRequest('keyLock', false, SOCKET).body.interfaces, { onOffInterface: { lockedDeviceLocalEnabled: false } });
    assert.throws(() => control.buildRequest('keyLock', 'toggle', SOCKET), { key: 'toggleUnknown' });
});

test('automation: on/off/toggle goes to the triggers', () => {
    const request = control.buildRequest('automation', 'toggle', { currentlyOn: true });
    assert.deepStrictEqual(request, { endpoint: 'triggers', body: { enabled: false } });
    assert.strictEqual(control.requestMethod(request), 'PUT');
    assert.strictEqual(control.requestPath(request, 'trg 1'), '/overview/triggers/trg%201');
});
