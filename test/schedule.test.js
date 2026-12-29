'use strict';
const test = require('node:test');
const assert = require('node:assert');
const schedule = require('../lib/schedule');
const data = require('./fixtures/smarthome-data');

test('clockText formats minutes of a day', () => {
    assert.strictEqual(schedule.clockText(0), '00:00');
    assert.strictEqual(schedule.clockText(6 * 60 + 5), '06:05');
    assert.strictEqual(schedule.clockText(23 * 60 + 45), '23:45');
});

test('thermostat plan: presets resolved, points per weekday, value at midnight', () => {
    const result = schedule.readableSchedule(data.createUnitConfiguration(data.LIVING_ROOM + '-1'));
    assert.strictEqual(result.timerMode, 'weekly');
    assert.deepStrictEqual(result.presets, { comfort: 21, reduced: 17 });
    assert.deepStrictEqual(Object.keys(result.days), schedule.WEEKDAYS);
    assert.deepStrictEqual(result.days.monday.points, [
        { time: '06:00', minuteOfWeek: 360, preset: 'comfort', celsius: 21 },
        { time: '22:00', minuteOfWeek: 1320, preset: 'reduced', celsius: 17 },
    ]);
    // Monday 00:00 still has Sunday's last switch point (reduced).
    assert.deepStrictEqual(result.days.monday.atMidnight, { preset: 'reduced', celsius: 17 });
    assert.strictEqual(result.days.sunday.points[1].minuteOfWeek, 6 * 1440 + 1320);
});

test('socket plan: on/off points', () => {
    const result = schedule.readableSchedule(data.createUnitConfiguration(data.CIRCULATION + '-1'));
    assert.strictEqual(result.presets, undefined);
    assert.deepStrictEqual(result.days.tuesday.points.map((point) => point.time + ' ' + point.on),
        ['06:30 true', '07:00 false', '18:00 true', '18:30 false']);
    assert.deepStrictEqual(result.days.tuesday.atMidnight, { on: false });
});

test('unsorted entries and a direct temperature are handled', () => {
    const configuration = {
        UID: 'u', name: 'n', unitType: 'avmThermostat',
        interfaces: { thermostatInterface: {} },
        timer: { timerMode: 'weekly', weekly: [
            { time: 2000, temperature: { mode: 'off' } },
            { time: 100, temperature: { mode: 'temperature', celsius: 19.5 } },
        ] },
    };
    const result = schedule.readableSchedule(configuration);
    assert.deepStrictEqual(result.days.monday.points, [{ time: '01:40', minuteOfWeek: 100, mode: 'temperature', celsius: 19.5 }]);
    assert.deepStrictEqual(result.days.tuesday.points, [{ time: '09:20', minuteOfWeek: 2000, mode: 'off', celsius: null }]);
    assert.deepStrictEqual(result.days.wednesday.atMidnight, { mode: 'off', celsius: null });
});

test('unit without weekly timer gives empty days', () => {
    const result = schedule.readableSchedule({ UID: 'u', unitType: 'avmPlugSocket', timer: { timerMode: 'disabled' } });
    assert.deepStrictEqual(result.days, {});
});

test('fingerprint changes when a switch point changes', () => {
    const configuration = data.createUnitConfiguration(data.BATHROOM + '-1');
    const before = schedule.scheduleFingerprint(configuration);
    configuration.timer.weekly[0].time += 15;
    assert.notStrictEqual(schedule.scheduleFingerprint(configuration), before);
});

test('hasWeeklySchedule picks thermostats and sockets', () => {
    const units = data.createOverview().units;
    assert.deepStrictEqual(units.map(schedule.hasWeeklySchedule), [true, true, true, true]);
    assert.strictEqual(schedule.hasWeeklySchedule({ interfaces: { temperatureInterface: {} } }), false);
});

test('group unit schedule is read like a thermostat', () => {
    const result = schedule.readableSchedule(data.createUnitConfiguration(data.UPSTAIRS_GROUP + '-1'));
    assert.strictEqual(result.unitType, 'thermostatGroup');
    assert.deepStrictEqual(result.presets, { comfort: 21, reduced: 17 });
    assert.strictEqual(result.days.friday.points.length, 2);
});
