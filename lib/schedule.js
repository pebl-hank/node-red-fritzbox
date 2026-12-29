'use strict';
// Turn the weekly timer of a unit configuration (GET /configuration/units/{UID}) into a
// readable schedule per weekday. Pure functions, no network.
//
// The box stores switch points as minutes since Monday 00:00 (0..10079).

const { celsiusOf } = require('./format');

const MINUTES_PER_DAY = 24 * 60;
const WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

/** "HH:MM" for minutes within a day. */
function clockText(minuteOfDay) {
    const hours = Math.floor(minuteOfDay / 60);
    const minutes = minuteOfDay % 60;
    return String(hours).padStart(2, '0') + ':' + String(minutes).padStart(2, '0');
}

/**
 * Readable action of one timer entry:
 *  thermostat: { preset: "comfort"|"reduced", celsius } or { celsius } for a direct temperature
 *  socket:     { on: true|false }
 */
function describeAction(entry, presets) {
    if (entry.temperaturePreset !== undefined) {
        return { preset: entry.temperaturePreset, celsius: presets[entry.temperaturePreset] !== undefined ? presets[entry.temperaturePreset] : null };
    }
    if (entry.temperature !== undefined) {
        return { mode: entry.temperature.mode, celsius: celsiusOf(entry.temperature) };
    }
    if (entry.onOff !== undefined) {
        return { on: entry.onOff };
    }
    // Other actions (blind, level, color) are passed on unchanged.
    const action = Object.assign({}, entry);
    delete action.time;
    return action;
}

/** Comfort/reduced temperatures of a thermostat configuration, for resolving presets. */
function readPresets(configuration) {
    const thermostat = (configuration.interfaces || {}).thermostatInterface || {};
    return {
        comfort: celsiusOf(thermostat.comfortTemperature),
        reduced: celsiusOf(thermostat.reducedTemperature),
    };
}

/**
 * Readable schedule of one unit configuration:
 * {
 *   uid, name, unitType, timerMode,
 *   presets: { comfort, reduced },               (thermostats)
 *   days: { monday: { atMidnight, points: [ { time: "06:00", minuteOfWeek, ...action } ] }, ... }
 * }
 * atMidnight is the action still active at 00:00 (the last switch point before, wrapping
 * around from Sunday to Monday). days is empty when the unit has no weekly timer.
 */
function readableSchedule(configuration) {
    const timer = configuration.timer || {};
    const presets = readPresets(configuration);
    const entries = Array.isArray(timer.weekly) ? timer.weekly.slice() : [];
    entries.sort((first, second) => first.time - second.time);

    const schedule = {
        uid: configuration.UID,
        name: configuration.name,
        unitType: configuration.unitType,
        timerMode: timer.timerMode,
        days: {},
    };
    if (configuration.unitType === 'avmThermostat' || (configuration.interfaces || {}).thermostatInterface) {
        schedule.presets = presets;
    }
    if (entries.length === 0) {
        return schedule;
    }
    WEEKDAYS.forEach((dayName, dayIndex) => {
        const dayStart = dayIndex * MINUTES_PER_DAY;
        const dayEnd = dayStart + MINUTES_PER_DAY;
        const earlier = entries.filter((entry) => entry.time < dayStart);
        const lastBefore = earlier.length > 0 ? earlier[earlier.length - 1] : entries[entries.length - 1];
        schedule.days[dayName] = {
            atMidnight: describeAction(lastBefore, presets),
            points: entries
                .filter((entry) => entry.time >= dayStart && entry.time < dayEnd)
                .map((entry) => Object.assign(
                    { time: clockText(entry.time - dayStart), minuteOfWeek: entry.time },
                    describeAction(entry, presets))),
        };
    });
    return schedule;
}

/** Stable text of the parts that define a schedule, to detect changes between two reads. */
function scheduleFingerprint(configuration) {
    const timer = configuration.timer || {};
    return JSON.stringify({ mode: timer.timerMode, weekly: timer.weekly || [], presets: readPresets(configuration) });
}

/** True for units that can have a weekly timer we show (thermostats and switchable sockets). */
function hasWeeklySchedule(overviewUnit) {
    const interfaces = overviewUnit.interfaces || {};
    return Boolean(interfaces.thermostatInterface || interfaces.onOffInterface);
}

module.exports = {
    WEEKDAYS,
    clockText,
    readableSchedule,
    scheduleFingerprint,
    hasWeeklySchedule,
};
