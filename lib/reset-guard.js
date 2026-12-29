'use strict';
// Resetting is deliberately not part of this palette and never will be: neither the box (factory reset)
// nor devices. Both interfaces ask these functions before anything is sent, whatever is allowed otherwise.

/** True for TR-064 actions that reset something, e.g. "FactoryReset". Plain reading ("Get...") is fine. */
function isResetAction(actionName) {
    const name = String(actionName).toLowerCase();
    return name.includes('reset') && !/^(x_(avm[-_]de_)?)?get/.test(name);
}

/**
 * True for REST API writes that reset something:
 *  - /connect/resetCode unpairs a Zigbee device
 *  - "triggerReset" in the body forgets the end positions of a blind
 */
function isResetRequest(path, bodyObject) {
    const decodedPath = decodeURIComponent(path).replace(/\s/g, '').toLowerCase();
    const bodyText = bodyObject === undefined ? '' : JSON.stringify(bodyObject);
    return decodedPath.includes('resetcode') || bodyText.includes('"triggerReset":');
}

module.exports = { isResetAction, isResetRequest };
