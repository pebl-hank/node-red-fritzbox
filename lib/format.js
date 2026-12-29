'use strict';
// Small formatting helpers shared by the nodes and the other lib files.

/** Celsius of a { mode, celsius } temperature object, or null when off/on/unknown. */
function celsiusOf(temperature) {
    if (temperature && temperature.mode === 'temperature' && typeof temperature.celsius === 'number') {
        return temperature.celsius;
    }
    return null;
}

/** Current time as "HH:MM:SS" for the node status. */
function statusTime() {
    return new Date().toTimeString().substring(0, 8);
}

module.exports = { celsiusOf, statusTime };
