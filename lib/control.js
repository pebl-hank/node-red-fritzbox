'use strict';
// Build the write requests of the control node and check every value before anything is sent.
// Pure functions, no network.
//
//  - "overview" actions (right Smart Home):        PUT /overview/units/{UID}
//      setPoint, adjustSetPoint, setPointComfort, setPointReduced, boost, windowOpen, onOff
//      level (lamps, blinds), color, colorTemperature, blind (move up/down/stop)
//  - "configuration" actions (right FRITZ!Box settings): PUT /configuration/units/{UID}
//      comfort, reduced, schedule, holiday, summer, temperatureOffset, keyLock
//      Note: "comfort" changes the comfort preset itself; "setPointComfort" only uses it as set point.
//  - "templates" (right Smart Home): POST /overview/templates/{UID} applies a template or scenario
//  - "triggers" (right Smart Home): PUT /overview/triggers/{UID} switches an automation on or off
// Assumption (not confirmed by the documentation): the box accepts partial bodies that only
// contain the changed interface fields.

const { celsiusOf } = require('./format');
const { WEEKDAYS } = require('./schedule');
const { MAX_HOLIDAY_PERIODS, yearPeriod, haveOverlap } = require('./year-period');

const MINUTES_PER_DAY = 24 * 60;
const MINUTES_PER_WEEK = 7 * MINUTES_PER_DAY;
const MIN_CELSIUS = 8;
const MAX_CELSIUS = 28;
const THERMOSTAT_STEP_MINUTES = 15;
const MAX_OFFSET = 5;

const ACTIONS = ['setPoint', 'adjustSetPoint', 'setPointComfort', 'setPointReduced',
    'boost', 'windowOpen', 'onOff', 'comfort', 'reduced', 'schedule',
    'holiday', 'summer', 'temperatureOffset', 'keyLock',
    'level', 'color', 'colorTemperature', 'blind', 'applyTemplate', 'automation'];
const BLIND_ACTIONS = { up: 'moveUp', down: 'moveDown', stop: 'stop', moveUp: 'moveUp', moveDown: 'moveDown' };

/** Error for invalid input, with a message key for translation. */
class ControlError extends Error {
    constructor(key, params) {
        super(key + (params ? ' ' + JSON.stringify(params) : ''));
        this.name = 'ControlError';
        this.key = key;
        this.params = params || {};
    }
}

/** Number of degrees from a number or a text like "19.5" or "19,5"; empty text is not a number. */
function degreesFrom(value) {
    const isText = typeof value === 'string' && value.trim() !== '';
    const degrees = isText ? Number(value.replace(',', '.')) : value;
    if (typeof degrees !== 'number' || !Number.isFinite(degrees)) {
        throw new ControlError('notANumber', { value: String(value) });
    }
    return degrees;
}

/** True for whole and half degrees, the only steps the API knows. */
function isHalfDegreeStep(degrees) {
    return Number.isInteger(degrees * 2);
}

/** Check a temperature: number 8..28 in 0.5 steps (as the API defines it). */
function checkCelsius(value) {
    const celsius = degreesFrom(value);
    if (celsius < MIN_CELSIUS || celsius > MAX_CELSIUS || !isHalfDegreeStep(celsius)) {
        throw new ControlError('celsiusRange', { value: celsius, min: MIN_CELSIUS, max: MAX_CELSIUS });
    }
    return celsius;
}

/** Temperature object of the API: a temperature, or "on"/"off" (thermostat fully open/closed). */
function temperatureObject(value) {
    if (value === 'on' || value === 'off') {
        return { mode: value };
    }
    return { mode: 'temperature', celsius: checkCelsius(value) };
}

/** Set point: a temperature, or "on"/"off". */
function setPointBody(value) {
    return { thermostatInterface: { setPointTemperature: temperatureObject(value) } };
}

/**
 * Raise or lower the current set point by some degrees, e.g. 0.5 or -1.
 * The result stays within 8..28 °C: "+1" at 28 °C keeps 28 °C instead of failing.
 */
function adjustSetPointBody(value, thermostat) {
    const change = degreesFrom(value);
    if (!isHalfDegreeStep(change)) {
        throw new ControlError('adjustStep', { value: change });
    }
    const current = celsiusOf((thermostat || {}).setPointTemperature);
    if (current === null) {
        // Thermostat is fully open/closed ("on"/"off"): there is no temperature to start from.
        throw new ControlError('adjustUnknown');
    }
    const wanted = Math.min(MAX_CELSIUS, Math.max(MIN_CELSIUS, current + change));
    return setPointBody(wanted);
}

/** Use the comfort or reduced preset of the thermostat as set point (the preset stays as it is). */
function setPointFromPresetBody(presetField, thermostat) {
    const celsius = celsiusOf((thermostat || {})[presetField]);
    if (celsius === null) {
        throw new ControlError('presetUnknown');
    }
    return setPointBody(celsius);
}

/**
 * Boost or window open: false/0 = end, true = default duration, number = minutes.
 * defaultMinutes 0 means "no end time" (-1 in the API).
 */
function specialModeBody(interfaceField, value, defaultMinutes, nowSeconds) {
    if (value === false || value === 0 || value === 'off') {
        return { thermostatInterface: { [interfaceField]: { enabled: false } } };
    }
    let minutes;
    if (value === true || value === 'on') {
        minutes = defaultMinutes;
    } else if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
        minutes = value;
    } else {
        throw new ControlError('specialModeValue', { value: String(value) });
    }
    const endTime = minutes > 0 ? nowSeconds + minutes * 60 : -1;
    return { thermostatInterface: { [interfaceField]: { enabled: true, endTime: endTime } } };
}

/** true/false from true/false, "on"/"off", 1/0; "toggle" needs the current state. */
function wantedState(value, currentState) {
    if (value === true || value === 'on' || value === 1) {
        return true;
    }
    if (value === false || value === 'off' || value === 0) {
        return false;
    }
    if (value !== 'toggle') {
        throw new ControlError('onOffValue', { value: String(value) });
    }
    if (typeof currentState !== 'boolean') {
        throw new ControlError('toggleUnknown');
    }
    return !currentState;
}

/** Switch on or off. */
function onOffBody(value, currentlyOn) {
    return { onOffInterface: { active: wantedState(value, currentlyOn) } };
}

/**
 * Holiday periods: { temperature, periods: [{ from, to }] }; replaces all stored periods.
 * false or an empty list removes them. Without temperature the stored one stays.
 */
function holidayBody(value) {
    const holiday = value === false ? { periods: [] } : value;
    if (!isPlainObject(holiday) || !Array.isArray(holiday.periods)) {
        throw new ControlError('holidayFormat');
    }
    if (holiday.periods.length > MAX_HOLIDAY_PERIODS) {
        throw new ControlError('holidayCount', { max: MAX_HOLIDAY_PERIODS });
    }
    const periods = holiday.periods.map((period) => yearPeriod(period, true));
    if (periods.includes(null)) {
        throw new ControlError('periodDate');
    }
    if (haveOverlap(periods)) {
        throw new ControlError('holidayOverlap');
    }
    const holidayPeriods = { periods: periods };
    if (holiday.temperature !== undefined) {
        holidayPeriods.temperature = temperatureObject(holiday.temperature);
    }
    return { thermostatInterface: { holidayPeriods: holidayPeriods } };
}

/** Summer period: { from, to } in whole days, or false to switch it off (the box then forgets the days). */
function summerBody(value) {
    if (value === false || value === 'off') {
        return { thermostatInterface: { summerPeriod: { enabled: false } } };
    }
    const period = yearPeriod(value, false);
    if (period === null) {
        throw new ControlError('summerFormat');
    }
    return { thermostatInterface: { summerPeriod: Object.assign({ enabled: true }, period) } };
}

/** Correction of the measured temperature by hand, -5..5 degrees in 0.5 steps. */
function temperatureOffsetBody(value) {
    const offset = degreesFrom(value);
    if (Math.abs(offset) > MAX_OFFSET || !isHalfDegreeStep(offset)) {
        throw new ControlError('offsetRange', { value: offset, max: MAX_OFFSET });
    }
    return { thermostatInterface: { temperatureOffset: { sensorMode: 'internal', internalOffset: offset } } };
}

/** Lock or unlock the keys at the device itself (thermostat or socket). */
function keyLockBody(value, context) {
    const locked = wantedState(value, context.keysLocked);
    return { [context.thermostat ? 'thermostatInterface' : 'onOffInterface']: { lockedDeviceLocalEnabled: locked } };
}

/** Comfort or reduced preset of a thermostat (configuration endpoint). */
function presetBody(field, value) {
    return { thermostatInterface: { [field]: { mode: 'temperature', celsius: checkCelsius(value) } } };
}

/** Whole number within limits, also from text ("50"); otherwise a ControlError with the given key. */
function checkInteger(value, min, max, key) {
    const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    if (!Number.isInteger(number) || number < min || number > max) {
        throw new ControlError(key, { value: String(value), min: min, max: max });
    }
    return number;
}

/** Level of a lamp or blind in percent (0..100). */
function levelBody(value) {
    return { levelControlInterface: { level: checkInteger(value, 0, 100, 'levelRange') } };
}

/** Free color { hue 0..359, saturation 0..255 }; the lamp must support hue/saturation. */
function colorBody(value, supportedColorModes) {
    if (!(supportedColorModes || []).includes('hueSaturation')) {
        throw new ControlError('colorModeNotSupported', { mode: 'hueSaturation' });
    }
    if (!value || typeof value !== 'object') {
        throw new ControlError('colorValue', { value: JSON.stringify(value) });
    }
    return {
        colorControlInterface: {
            hsColor: {
                hue: checkInteger(value.hue, 0, 359, 'colorValue'),
                saturation: checkInteger(value.saturation, 0, 255, 'colorValue'),
            },
        },
    };
}

/** White color temperature in Kelvin (lamps usually 2700..6500); the lamp must support it. */
function colorTemperatureBody(value, supportedColorModes) {
    if (!(supportedColorModes || []).includes('temperature')) {
        throw new ControlError('colorModeNotSupported', { mode: 'temperature' });
    }
    return { colorControlInterface: { colorTemperature: checkInteger(value, 1000, 10000, 'kelvinRange') } };
}

/** Move a blind: "up"/"down"/"stop" (or the API words moveUp/moveDown). */
function blindBody(value) {
    const blindAction = BLIND_ACTIONS[value];
    if (!blindAction) {
        throw new ControlError('blindValue', { value: String(value) });
    }
    return { blindInterface: { blindAction: blindAction } };
}

/** Minutes since Monday 00:00 from a weekday name and "HH:MM". */
function minuteOfWeek(dayName, clock) {
    const dayIndex = WEEKDAYS.indexOf(dayName);
    const match = /^(\d{1,2}):(\d{2})$/.exec(String(clock));
    if (dayIndex < 0 || !match || Number(match[1]) > 23 || Number(match[2]) > 59) {
        throw new ControlError('scheduleTime', { day: dayName, time: String(clock) });
    }
    return dayIndex * MINUTES_PER_DAY + Number(match[1]) * 60 + Number(match[2]);
}

/** One raw timer entry from a readable switch point ({ time, preset } or { time, on }). */
function entryFromPoint(dayName, point) {
    const entry = { time: minuteOfWeek(dayName, point.time) };
    if (point.preset !== undefined) {
        entry.temperaturePreset = point.preset;
    } else if (point.on !== undefined) {
        entry.onOff = point.on;
    } else {
        throw new ControlError('scheduleAction', { day: dayName, time: String(point.time) });
    }
    return entry;
}

/** True for a plain object like {time: 0} (not null, not an array). */
function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Raw weekly entries from either the readable format of the schedule node
 * ({ days: { monday: { points: [...] } } }) or an array of raw entries ({ time, temperaturePreset|onOff }).
 */
function weeklyEntries(value) {
    if (Array.isArray(value)) {
        if (!value.every(isPlainObject)) {
            throw new ControlError('scheduleFormat');
        }
        return value.map((entry) => Object.assign({}, entry));
    }
    if (value && typeof value === 'object' && value.days && typeof value.days === 'object') {
        const entries = [];
        for (const dayName of Object.keys(value.days)) {
            if (!WEEKDAYS.includes(dayName)) {
                throw new ControlError('scheduleDay', { day: dayName });
            }
            const day = value.days[dayName];
            const points = isPlainObject(day) ? day.points || [] : null;
            if (!Array.isArray(points) || !points.every(isPlainObject)) {
                throw new ControlError('scheduleFormat');
            }
            for (const point of points) {
                entries.push(entryFromPoint(dayName, point));
            }
        }
        return entries;
    }
    throw new ControlError('scheduleFormat');
}

/** The action of a raw entry as comparable text, e.g. "preset:comfort" or "onOff:true". */
function actionText(entry) {
    if (entry.temperaturePreset !== undefined) {
        return 'preset:' + entry.temperaturePreset;
    }
    return 'onOff:' + entry.onOff;
}

/**
 * Check and sort a weekly schedule. Rules (API description and FRITZ! thermostats):
 *  - time integer 0..10079, no two entries at the same time
 *  - thermostats: only comfort/reduced presets, times in 15-minute steps
 *  - sockets: onOff true/false
 *  - a switch point must differ from the one before it (also across the week end)
 */
function checkWeekly(entries, isThermostat) {
    if (entries.length === 0) {
        throw new ControlError('scheduleEmpty');
    }
    const sorted = entries.slice().sort((first, second) => first.time - second.time);
    sorted.forEach((entry, index) => {
        if (!Number.isInteger(entry.time) || entry.time < 0 || entry.time >= MINUTES_PER_WEEK) {
            throw new ControlError('scheduleRange', { time: String(entry.time) });
        }
        if (index > 0 && sorted[index - 1].time === entry.time) {
            throw new ControlError('scheduleDuplicate', { time: entry.time });
        }
        if (isThermostat) {
            if (entry.temperaturePreset !== 'comfort' && entry.temperaturePreset !== 'reduced') {
                throw new ControlError('schedulePreset', { time: entry.time });
            }
            if (entry.time % THERMOSTAT_STEP_MINUTES !== 0) {
                throw new ControlError('scheduleStep', { time: entry.time });
            }
        } else if (typeof entry.onOff !== 'boolean') {
            throw new ControlError('scheduleOnOff', { time: entry.time });
        }
    });
    sorted.forEach((entry, index) => {
        const previous = sorted[(index + sorted.length - 1) % sorted.length];
        if (sorted.length > 1 && actionText(previous) === actionText(entry)) {
            throw new ControlError('scheduleRepeat', { time: entry.time });
        }
    });
    return sorted.map((entry) => {
        const clean = { time: entry.time };
        if (isThermostat) {
            clean.temperaturePreset = entry.temperaturePreset;
        } else {
            clean.onOff = entry.onOff;
        }
        return clean;
    });
}

/**
 * Build the write request for one action.
 * context: { unitType, currentlyOn, keysLocked, thermostat, supportedColorModes, defaultMinutes, nowSeconds }
 * (thermostat: the unit's current thermostatInterface; currentlyOn: also the state of an automation)
 * Returns { endpoint: "overview" | "configuration" | "templates" | "triggers", body } (see requestPath, requestMethod).
 */
function buildRequest(action, value, context) {
    const isThermostat = context.unitType === 'avmThermostat' || context.unitType === 'thermostatGroup';
    switch (action) {
    case 'setPoint':
        return { endpoint: 'overview', body: { interfaces: setPointBody(value) } };
    case 'adjustSetPoint':
        return { endpoint: 'overview', body: { interfaces: adjustSetPointBody(value, context.thermostat) } };
    case 'setPointComfort':
        return { endpoint: 'overview', body: { interfaces: setPointFromPresetBody('comfortTemperature', context.thermostat) } };
    case 'setPointReduced':
        return { endpoint: 'overview', body: { interfaces: setPointFromPresetBody('reducedTemperature', context.thermostat) } };
    case 'boost':
        return { endpoint: 'overview', body: { interfaces: specialModeBody('boost', value, context.defaultMinutes, context.nowSeconds) } };
    case 'windowOpen':
        return { endpoint: 'overview', body: { interfaces: specialModeBody('windowOpenMode', value, context.defaultMinutes, context.nowSeconds) } };
    case 'onOff':
        return { endpoint: 'overview', body: { interfaces: onOffBody(value, context.currentlyOn) } };
    case 'comfort':
        return { endpoint: 'configuration', body: { interfaces: presetBody('comfortTemperature', value) } };
    case 'reduced':
        return { endpoint: 'configuration', body: { interfaces: presetBody('reducedTemperature', value) } };
    case 'schedule':
        return {
            endpoint: 'configuration',
            body: { timer: { timerMode: 'weekly', weekly: checkWeekly(weeklyEntries(value), isThermostat) } },
        };
    case 'holiday':
        return { endpoint: 'configuration', body: { interfaces: holidayBody(value) } };
    case 'summer':
        return { endpoint: 'configuration', body: { interfaces: summerBody(value) } };
    case 'temperatureOffset':
        return { endpoint: 'configuration', body: { interfaces: temperatureOffsetBody(value) } };
    case 'keyLock':
        return { endpoint: 'configuration', body: { interfaces: keyLockBody(value, context) } };
    case 'level':
        return { endpoint: 'overview', body: { interfaces: levelBody(value) } };
    case 'color':
        return { endpoint: 'overview', body: { interfaces: colorBody(value, context.supportedColorModes) } };
    case 'colorTemperature':
        return { endpoint: 'overview', body: { interfaces: colorTemperatureBody(value, context.supportedColorModes) } };
    case 'blind':
        return { endpoint: 'overview', body: { interfaces: blindBody(value) } };
    case 'applyTemplate':
        // The payload only triggers; which template is applied is chosen in the node.
        return { endpoint: 'templates', body: { triggerEvent: true } };
    case 'automation':
        return { endpoint: 'triggers', body: { enabled: wantedState(value, context.currentlyOn) } };
    default:
        throw new ControlError('unknownAction', { action: String(action) });
    }
}

/** API path of a built request for a unit or template UID. */
function requestPath(request, uid) {
    const prefix = {
        overview: '/overview/units/',
        configuration: '/configuration/units/',
        templates: '/overview/templates/',
        triggers: '/overview/triggers/',
    };
    return prefix[request.endpoint] + encodeURIComponent(uid);
}

/** HTTP method of a built request: templates are applied with POST, everything else is PUT. */
function requestMethod(request) {
    return request.endpoint === 'templates' ? 'POST' : 'PUT';
}

module.exports = {
    ACTIONS,
    requestPath,
    requestMethod,
    ControlError,
    checkCelsius,
    checkWeekly,
    weeklyEntries,
    buildRequest,
};
