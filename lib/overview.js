'use strict';
// Turn the answer of GET /overview into one readable object per unit (current values).
// Pure functions, no network.

const { celsiusOf } = require('./format');

/** Unix seconds as ISO text; null/undefined/-1 stay null (time unknown or not set). */
function isoTime(unixSeconds) {
    if (typeof unixSeconds !== 'number' || unixSeconds < 0) {
        return null;
    }
    return new Date(unixSeconds * 1000).toISOString();
}

/** Readable boost or window-open mode: { active, until }. */
function specialMode(mode) {
    if (!mode) {
        return undefined;
    }
    return { active: Boolean(mode.enabled), until: isoTime(mode.endTime) };
}

/** Values of the thermostat interface. */
function thermostatValues(thermostat) {
    const nextChange = thermostat.nextChange || {};
    const nextTemperature = nextChange.temperatureChange;
    return {
        setPoint: celsiusOf(thermostat.setPointTemperature),
        setPointMode: thermostat.setPointTemperature ? thermostat.setPointTemperature.mode : undefined,
        comfort: celsiusOf(thermostat.comfortTemperature),
        reduced: celsiusOf(thermostat.reducedTemperature),
        nextChange: nextChange.changeTime === undefined ? null : {
            time: isoTime(nextChange.changeTime),
            celsius: celsiusOf(nextTemperature),
            mode: nextTemperature ? nextTemperature.mode : undefined,
        },
        boost: specialMode(thermostat.boost),
        windowOpen: specialMode(thermostat.windowOpenMode),
        holidayActive: thermostat.isHolidayActive,
        summerActive: thermostat.isSummertimeActive,
        adaptiveActive: thermostat.isAdaptiveActive,
        thermostatState: thermostat.thermostatState,
    };
}

/** Battery values of the device a unit belongs to (only for battery-powered devices). */
function batteryValues(device) {
    if (!device || !device.isBatteryPowered) {
        return {};
    }
    return { battery: device.batteryValue, batteryLow: Boolean(device.isBatteryLow) };
}

/**
 * Measured values of sockets and power meters: { power (W), voltage (V), current (A), energy (Wh) }.
 * The box sends milliwatts, millivolts and milliamperes. A unit may have only some of the values.
 */
function powerValues(multimeter) {
    const values = {};
    if (!multimeter || multimeter.state !== 'valid') {
        return values;
    }
    if (typeof multimeter.power === 'number') {
        values.power = multimeter.power / 1000;
    }
    if (typeof multimeter.voltage === 'number') {
        values.voltage = multimeter.voltage / 1000;
    }
    if (typeof multimeter.current === 'number') {
        values.current = multimeter.current / 1000;
    }
    if (typeof multimeter.energy === 'number') {
        values.energy = multimeter.energy;
    }
    return values;
}

/** Level (lamps, blinds), color and blind state, where the unit has them. */
function lampAndBlindValues(interfaces) {
    const values = {};
    const level = interfaces.levelControlInterface;
    if (level && typeof level.level === 'number') {
        values.level = level.level;
    }
    const color = interfaces.colorControlInterface;
    if (color) {
        values.colorMode = color.currentColorMode;
        values.colorTemperature = color.colorTemperature;
        values.hsColor = color.hsColor;
    }
    const blind = interfaces.blindInterface;
    if (blind) {
        values.blindAction = blind.blindAction;
        values.blindState = blind.blindState;
    }
    return values;
}

/** Measured value of a sensor interface, or undefined while the box has no valid one. */
function sensorValue(sensor, field) {
    return sensor && sensor.state === 'valid' && typeof sensor[field] === 'number' ? sensor[field] : undefined;
}

/**
 * Values of humidity, light, alarm, button and electricity meter sensors, where the unit has them.
 * Time 0 of an alarm or button means: nothing happened yet.
 */
function sensorValues(interfaces) {
    const values = {};
    const humidity = sensorValue(interfaces.humidityInterface, 'relativeHumidity');
    if (humidity !== undefined) {
        values.humidity = humidity;
    }
    const illuminance = sensorValue(interfaces.illuminanceInterface, 'lux');
    if (illuminance !== undefined) {
        values.illuminance = illuminance;
    }
    if (interfaces.alertInterface) {
        values.alerts = (interfaces.alertInterface.alerts || []).filter((alert) => alert !== 'none');
        values.lastAlert = isoTime(interfaces.alertInterface.lastAlertTime || null);
    }
    if (interfaces.buttonInterface) {
        values.lastPressed = isoTime(interfaces.buttonInterface.lastEventTime || null);
    }
    const meter = interfaces.smartmeterInterface;
    if (meter) {
        values.meterState = meter.smartmeterState || [];
        values.meterChanges = (meter.changes || []).map((change) => ({
            time: isoTime(change.changeTimestamp), oldEnergy: change.oldEnergy, newEnergy: change.newEnergy,
        }));
    }
    return values;
}

/** Locks of thermostats and sockets: { keysLocked, apiLocked }. */
function lockValues(interfaces) {
    const lockable = interfaces.thermostatInterface || interfaces.onOffInterface || {};
    const values = {};
    if (lockable.isLockedDeviceLocal !== undefined) {
        values.keysLocked = lockable.isLockedDeviceLocal;
    }
    if (lockable.isLockedDeviceApi !== undefined) {
        values.apiLocked = lockable.isLockedDeviceApi;
    }
    return values;
}

/**
 * Readable current values of one unit. Only fields the unit has are set:
 * { uid, ain, name, unitType, connected, deviceName, productName,
 *   temperature, (thermostat values), on, (locks), (power values), (lamp and blind values), (sensor values),
 *   battery, batteryLow }
 */
function readableUnit(unit, device) {
    const interfaces = unit.interfaces || {};
    const values = {
        uid: unit.UID,
        name: unit.name,
        unitType: unit.unitType,
        connected: unit.isConnected,
    };
    if (unit.ain !== undefined) {
        values.ain = unit.ain;   // hardware id, for flows that still address devices by AIN
    }
    if (device) {
        values.deviceName = device.name;
        values.productName = device.productName;
    }
    const temperature = interfaces.temperatureInterface;
    if (temperature && temperature.state === 'valid' && typeof temperature.celsius === 'number') {
        values.temperature = temperature.celsius;
    }
    if (interfaces.thermostatInterface) {
        Object.assign(values, thermostatValues(interfaces.thermostatInterface));
    }
    if (interfaces.onOffInterface && interfaces.onOffInterface.active !== undefined) {
        values.on = interfaces.onOffInterface.active;
    }
    Object.assign(values, lockValues(interfaces));
    Object.assign(values, powerValues(interfaces.multimeterInterface));
    Object.assign(values, lampAndBlindValues(interfaces));
    Object.assign(values, sensorValues(interfaces));
    Object.assign(values, batteryValues(device));
    return values;
}

/**
 * All units of an overview answer as [{ uid, values, raw, device }].
 * selectedUids: only these (in this order); empty = all units.
 */
function readableUnits(overview, selectedUids) {
    const units = Array.isArray(overview.units) ? overview.units : [];
    const devices = Array.isArray(overview.devices) ? overview.devices : [];
    const deviceByUid = {};
    devices.forEach((device) => { deviceByUid[device.UID] = device; });
    const unitByUid = {};
    units.forEach((unit) => { unitByUid[unit.UID] = unit; });
    const groupByUnitUid = {};
    (Array.isArray(overview.groups) ? overview.groups : []).forEach((group) => {
        groupByUnitUid[group.unitUid] = group;
    });

    const uids = selectedUids && selectedUids.length > 0 ? selectedUids : units.map((unit) => unit.UID);
    return uids
        .filter((uid) => unitByUid[uid] !== undefined)
        .map((uid) => {
            const unit = unitByUid[uid];
            const device = deviceByUid[unit.deviceUid];
            const values = readableUnit(unit, device);
            addGroupValues(values, unit, groupByUnitUid[uid]);
            return { uid: uid, values: values, raw: unit, device: device, group: groupByUnitUid[uid] };
        });
}

/** For group units: mark them and list the member units (orphaned members kept as the box sends them). */
function addGroupValues(values, unit, group) {
    if (!unit.isGroupUnit) {
        return;
    }
    values.isGroup = true;
    values.memberUids = group && Array.isArray(group.memberUnitUids) ? group.memberUnitUids : [];
}

module.exports = {
    isoTime,
    readableUnit,
    readableUnits,
};
