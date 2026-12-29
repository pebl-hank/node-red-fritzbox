'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { readableStatistics } = require('../lib/statistics');
const data = require('./fixtures/smarthome-data');

test('temperature day series: values newest first with approximate times', () => {
    const statistics = data.createUnitConfiguration(data.LIVING_ROOM + '-1').statistics;
    const readAt = Date.UTC(2026, 11, 18, 12, 0, 0);
    const result = readableStatistics(statistics, readAt);
    assert.deepStrictEqual(Object.keys(result), ['temperatures']);
    assert.strictEqual(result.temperatures.length, 1, 'outdated series dropped');
    const day = result.temperatures[0];
    assert.strictEqual(day.period, 'day');
    assert.strictEqual(day.values.length, 96);
    assert.strictEqual(day.approximateTimes[0], '2026-12-18T12:00:00.000Z');
    assert.strictEqual(day.approximateTimes[4], '2026-12-18T11:00:00.000Z');
});

test('long-term series get no times; no statistics gives null', () => {
    const result = readableStatistics({
        energies: [{ statisticsState: 'valid', period: 'month', interval: 86400, values: [1, 2] }],
    }, 0);
    assert.strictEqual(result.energies[0].approximateTimes, undefined);
    assert.strictEqual(readableStatistics(undefined, 0), null);
    assert.strictEqual(readableStatistics({ temperatures: [{ statisticsState: 'notConnected' }] }, 0), null);
});
