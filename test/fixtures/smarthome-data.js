'use strict';
// Invented Smart Home data for the mock box. Shape follows the public API description
// (FRITZ!OS 8.50); all names, AINs and values are made up. No real device data.

const MINUTES_PER_DAY = 24 * 60;

/** Minutes since Monday 00:00 for a weekday index (0 = Monday) and "HH:MM". */
function weekMinute(dayIndex, time) {
    const [hours, minutes] = time.split(':').map(Number);
    return dayIndex * MINUTES_PER_DAY + hours * 60 + minutes;
}

/** Same comfort/reduced switch times on every day of the week. */
function dailyThermostatPlan(comfortStart, reducedStart) {
    const entries = [];
    for (let day = 0; day < 7; day++) {
        entries.push({ time: weekMinute(day, comfortStart), temperaturePreset: 'comfort' });
        entries.push({ time: weekMinute(day, reducedStart), temperaturePreset: 'reduced' });
    }
    return entries;
}

/** Circulation pump: on twice a day. */
function circulationPlan() {
    const entries = [];
    for (let day = 0; day < 7; day++) {
        entries.push({ time: weekMinute(day, '06:30'), onOff: true });
        entries.push({ time: weekMinute(day, '07:00'), onOff: false });
        entries.push({ time: weekMinute(day, '18:00'), onOff: true });
        entries.push({ time: weekMinute(day, '18:30'), onOff: false });
    }
    return entries;
}

/** Device list entry of the overview. */
function device(ain, name, productName, category, batteryValue) {
    const isBatteryPowered = batteryValue !== undefined;
    const entry = {
        UID: ain,
        ain: ain,
        name: name,
        productName: productName,
        manufacturer: 'AVM',
        isZigbeeDevice: false,
        firmwareVersion: '05.10',
        productCategory: category,
        icons: [],
        unitUids: [ain + '-1'],
        isConnected: true,
        lastConnectionTime: 1765000000,
        batteryState: isBatteryPowered ? 'known' : 'unknown',
        isBatteryPowered: isBatteryPowered,
        isExternallyPowered: !isBatteryPowered,
        isDeviceSubscribedLocally: true,
        isUpdateAvailable: false,
    };
    if (isBatteryPowered) {
        entry.batteryValue = batteryValue;
        entry.isBatteryLow = batteryValue < 20;
    }
    return entry;
}

/** Overview unit of a thermostat. */
function thermostatUnit(ain, name, celsius, setPoint, nextChangeTime, nextCelsius) {
    return {
        UID: ain + '-1',
        ain: ain + '-1',
        icons: [],
        isConnected: true,
        unitType: 'avmThermostat',
        isGroupUnit: false,
        deviceUid: ain,
        parentUid: ain,
        name: name,
        interfaces: {
            temperatureInterface: { state: 'valid', celsius: celsius, lastInfoTime: 1765000000 },
            thermostatInterface: {
                state: 'valid',
                thermostatState: 'noError',
                setPointTemperature: { mode: 'temperature', celsius: setPoint },
                isAdaptiveActive: false,
                isHolidayActive: false,
                isSummertimeActive: false,
                nextChange: {
                    changeTime: nextChangeTime,
                    temperatureChange: { mode: 'temperature', celsius: nextCelsius },
                },
                boost: { enabled: false, endTime: -1 },
                windowOpenMode: { enabled: false, endTime: -1 },
                reducedTemperature: { mode: 'temperature', celsius: 17 },
                comfortTemperature: { mode: 'temperature', celsius: 21 },
                isLockedDeviceLocal: false,
                isLockedDeviceApi: false,
            },
        },
    };
}

/** Overview unit of a plug socket. */
function socketUnit(ain, name, active) {
    return {
        UID: ain + '-1',
        ain: ain + '-1',
        icons: [],
        isConnected: true,
        unitType: 'avmPlugSocket',
        isGroupUnit: false,
        deviceUid: ain,
        parentUid: ain,
        name: name,
        interfaces: {
            onOffInterface: { active: active, isLockedDeviceLocal: false, isLockedDeviceApi: false },
            temperatureInterface: { state: 'valid', celsius: 19.5, lastInfoTime: 1765000000 },
            // Milliwatts, millivolts, milliamperes, watt hours.
            multimeterInterface: { state: 'valid', power: 23450, voltage: 230100, current: 102, energy: 12345 },
        },
    };
}

const LIVING_ROOM = '99999 0000001';
const BATHROOM = '99999 0000002';
const CIRCULATION = '99999 0000003';
const UPSTAIRS_GROUP = '99999 9000001';

/** Overview unit of a thermostat group (no device; parent is the group). */
function thermostatGroupUnit() {
    const unit = thermostatUnit(UPSTAIRS_GROUP, 'Test upstairs', 19.5, 21, 1765090800, 17);
    unit.unitType = 'thermostatGroup';
    unit.isGroupUnit = true;
    delete unit.deviceUid;
    unit.parentUid = UPSTAIRS_GROUP;
    return unit;
}

/** Overview entry of the thermostat group. */
function thermostatGroup() {
    return {
        UID: UPSTAIRS_GROUP,
        ain: UPSTAIRS_GROUP,
        name: 'Test upstairs',
        isConnected: true,
        groupCategory: 'thermostat',
        icons: [],
        unitUid: UPSTAIRS_GROUP + '-1',
        memberUnitUids: [LIVING_ROOM + '-1', BATHROOM + '-1'],
    };
}

/** Complete answer of GET /overview (fresh copy on each call, tests may change it). */
function createOverview() {
    return {
        devices: [
            device(LIVING_ROOM, 'Test living room', 'FRITZ!Smart Thermo 301', 'thermostat', 80),
            device(BATHROOM, 'Test bathroom', 'FRITZ!Smart Thermo 302', 'thermostat', 15),
            device(CIRCULATION, 'Test circulation pump', 'FRITZ!Smart Energy 200', 'socket'),
        ],
        units: [
            thermostatUnit(LIVING_ROOM, 'Test living room', 20.5, 21, 1765090800, 17),
            thermostatUnit(BATHROOM, 'Test bathroom', 18, 17, 1765080000, 22),
            socketUnit(CIRCULATION, 'Test circulation pump', false),
            thermostatGroupUnit(),
        ],
        groups: [thermostatGroup()],
        triggers: [],
        templates: [],
        globals: {},
    };
}

const LAMP = '99999 0000004';
const BLIND = '99999 0000005';
const TEMPLATE = 'tmp999999-1';
const TRIGGER = 'trg999999-1';

/** Extra test objects: a color lamp, a blind and a template (only with MockBox option extraDevices). */
function addExtraDevices(overview) {
    overview.devices.push(device(LAMP, 'Test lamp', 'FRITZ!Smart Light 500', 'lamp'));
    overview.devices.push(device(BLIND, 'Test blind', 'Becker Rollotron DECT', 'blind'));
    overview.units.push({
        UID: LAMP + '-1', ain: LAMP + '-1', icons: [], isConnected: true, unitType: 'dimmableColorBulb',
        isGroupUnit: false, deviceUid: LAMP, parentUid: LAMP, name: 'Test lamp',
        interfaces: {
            onOffInterface: { active: true },
            levelControlInterface: { state: 'valid', level: 40 },
            colorControlInterface: {
                state: 'valid', currentColorMode: 'temperature', supportedColorModes: ['hueSaturation', 'temperature'],
                colorTemperature: 2700, hsColor: { hue: 0, saturation: 0 },
            },
        },
    });
    overview.units.push({
        UID: BLIND + '-1', ain: BLIND + '-1', icons: [], isConnected: true, unitType: 'blind',
        isGroupUnit: false, deviceUid: BLIND, parentUid: BLIND, name: 'Test blind',
        interfaces: {
            blindInterface: { state: 'valid', blindState: 'endPositionConfigured', blindAction: 'stop' },
            levelControlInterface: { state: 'valid', level: 100 },
        },
    });
    overview.triggers.push({ UID: TRIGGER, ain: TRIGGER, name: 'Test automation', enabled: true });
    overview.templates.push({ UID: TEMPLATE, ain: TEMPLATE, name: 'Test evening', applyType: 'template' });
    return overview;
}

/** Answer of GET /configuration/units/{UID}, or undefined for unknown UIDs. */
function createUnitConfiguration(unitUid) {
    const overviewUnit = createOverview().units.find((unit) => unit.UID === unitUid);
    if (!overviewUnit) {
        return undefined;
    }
    const configuration = {
        UID: overviewUnit.UID,
        ain: overviewUnit.ain,
        isConnected: true,
        unitType: overviewUnit.unitType,
        isGroupUnit: false,
        deviceUid: overviewUnit.deviceUid,
        parentUid: overviewUnit.parentUid,
        name: overviewUnit.name,
        interfaces: {},
        timer: { timerMode: 'weekly' },
    };
    if (overviewUnit.unitType === 'avmThermostat' || overviewUnit.unitType === 'thermostatGroup') {
        const isBathroom = overviewUnit.deviceUid === BATHROOM;
        configuration.timer.weekly = isBathroom
            ? dailyThermostatPlan('05:30', '08:00')
            : dailyThermostatPlan('06:00', '22:00');
        // Temperature of the last 24 hours, every 15 minutes, newest first (invented values).
        const temperatures = [];
        for (let index = 0; index < 96; index++) {
            temperatures.push(Math.round((20 + Math.sin(index / 8)) * 10) / 10);
        }
        configuration.statistics = {
            temperatures: [
                { statisticsState: 'valid', period: 'day', interval: 900, values: temperatures },
                { statisticsState: 'outdated', period: 'week', interval: 21600 },
            ],
        };
        configuration.interfaces.thermostatInterface = {
            state: 'valid',
            reducedTemperature: { mode: 'temperature', celsius: 17 },
            comfortTemperature: { mode: 'temperature', celsius: isBathroom ? 22 : 21 },
            adaptiveHeatingModeEnabled: true,
        };
    } else {
        configuration.timer.weekly = circulationPlan();
        configuration.interfaces.onOffInterface = { active: false };
    }
    return configuration;
}

module.exports = {
    LIVING_ROOM,
    BATHROOM,
    CIRCULATION,
    UPSTAIRS_GROUP,
    LAMP,
    BLIND,
    TEMPLATE,
    TRIGGER,
    addExtraDevices,
    weekMinute,
    createOverview,
    createUnitConfiguration,
};
