'use strict';
// FRITZ!OS version check: read the version from jason_boxinfo.xml and classify it.

const { xmlText } = require('./login');

// The Smart Home REST API exists from FRITZ!OS 8.20; 8.50 adds triggers, geofences, Thermo 303.
const FIRST_API_VERSION = { major: 8, minor: 20 };
const FULL_API_VERSION = { major: 8, minor: 50 };
// Newest version this package was tested against. Newer boxes get a hint, not an error.
const NEWEST_TESTED_VERSION = { major: 8, minor: 51 };

/**
 * Parse "<model>.<major>.<minor>[-<build>]" (e.g. "164.08.51") into { major, minor, text }.
 * Returns null if the text does not look like a FRITZ!OS version.
 */
function parseFritzOsVersion(versionText) {
    const match = /^\s*\d+\.(\d+)\.(\d+)/.exec(versionText || '');
    if (!match) {
        return null;
    }
    const major = parseInt(match[1], 10);
    const minor = parseInt(match[2], 10);
    return { major: major, minor: minor, text: major + '.' + String(minor).padStart(2, '0') };
}

/** Read model name, version and serial from the jason_boxinfo.xml text. */
function parseBoxInfo(xml) {
    return {
        model: xmlText(xml, 'Name'),
        version: parseFritzOsVersion(xmlText(xml, 'Version')),
        serial: xmlText(xml, 'Serial'),
    };
}

/** Compare two { major, minor } versions: negative, 0 or positive like a sort function. */
function compareVersions(first, second) {
    if (first.major !== second.major) {
        return first.major - second.major;
    }
    return first.minor - second.minor;
}

/**
 * Classify a FRITZ!OS version for this package:
 *  - "unknown":  version not readable (box may still work, the API answer decides)
 *  - "tooOld":   below 8.20, no REST API
 *  - "limited":  8.20 to 8.4x, basic API without triggers/geofences
 *  - "ok":       8.50 up to the newest tested version
 *  - "untested": newer than the newest tested version
 */
function classifyVersion(version) {
    if (!version) {
        return 'unknown';
    }
    if (compareVersions(version, FIRST_API_VERSION) < 0) {
        return 'tooOld';
    }
    if (compareVersions(version, FULL_API_VERSION) < 0) {
        return 'limited';
    }
    if (compareVersions(version, NEWEST_TESTED_VERSION) > 0) {
        return 'untested';
    }
    return 'ok';
}

module.exports = {
    NEWEST_TESTED_VERSION,
    parseFritzOsVersion,
    parseBoxInfo,
    compareVersions,
    classifyVersion,
};
