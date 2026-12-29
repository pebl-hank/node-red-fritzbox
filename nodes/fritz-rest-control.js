'use strict';
// "fritz-rest-control": change one unit — set point, boost, window open, on/off, comfort/reduced temperature,
// weekly schedule, holiday, summer … — or apply a template, or switch an automation on or off.
//
// Safety:
//  - acts only on an incoming message (never on deploy, never by timer)
//  - refused without contacting the box unless the config node has "Allow writing" ticked
//  - every value is checked before sending (lib/control.js)
//  - the unit is read first (type check, current state for "toggle"), and read again afterwards
//    (msg.payload = state after the change). Reads use the unit list, not the single unit,
//    because a single-unit GET of sockets triggers a radio request for statistics.

const { buildRequest, requestPath, requestMethod, ACTIONS } = require('../lib/control');
const { statusTime } = require('../lib/format');
const { readableUnit } = require('../lib/overview');
const { NO_RIGHTS_ERROR_CODE } = require('../lib/session');

const DEFAULT_SPECIAL_MODE_MINUTES = 30;

// Interface a unit needs for each action (schedule: either of two).
const NEEDED_INTERFACES = {
    setPoint: ['thermostatInterface'],
    adjustSetPoint: ['thermostatInterface'],
    setPointComfort: ['thermostatInterface'],
    setPointReduced: ['thermostatInterface'],
    boost: ['thermostatInterface'],
    windowOpen: ['thermostatInterface'],
    comfort: ['thermostatInterface'],
    reduced: ['thermostatInterface'],
    onOff: ['onOffInterface'],
    schedule: ['thermostatInterface', 'onOffInterface'],
    holiday: ['thermostatInterface'],
    summer: ['thermostatInterface'],
    temperatureOffset: ['thermostatInterface'],
    keyLock: ['thermostatInterface', 'onOffInterface'],
    level: ['levelControlInterface'],
    color: ['colorControlInterface'],
    colorTemperature: ['colorControlInterface'],
    blind: ['blindInterface'],
};

/** True if the unit has the interface an action needs. */
function unitSupportsAction(unit, action) {
    const interfaces = unit.interfaces || {};
    return (NEEDED_INTERFACES[action] || []).some((name) => Boolean(interfaces[name]));
}

/** AIN without spaces: older tools write "12345 6789012", the box may store it either way. */
function normalizeAin(ain) {
    return String(ain).replace(/\s+/g, '');
}

/**
 * Which unit (or template) to change: { uid } or { ain }, or null if none is given.
 * Order: unit chosen in the node, then msg.uid, then msg.ain (for flows that keep AINs).
 */
function wantedTarget(nodeUid, msg) {
    if (nodeUid) {
        return { uid: nodeUid };
    }
    if (msg.uid) {
        return { uid: String(msg.uid) };
    }
    if (msg.ain !== undefined && msg.ain !== null && normalizeAin(msg.ain) !== '') {
        return { ain: normalizeAin(msg.ain) };
    }
    return null;
}

/** True if a unit or template from the box is the wanted target. */
function matchesTarget(item, wanted) {
    if (wanted.uid) {
        return item.UID === wanted.uid;
    }
    return typeof item.ain === 'string' && normalizeAin(item.ain) === wanted.ain;
}

module.exports = function (RED) {
    /** The control node. */
    function FritzRestControlNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        node.box = RED.nodes.getNode(config.box);
        node.unitUid = config.unit || '';
        node.action = config.action || 'setPoint';
        const defaultMinutes = Number(config.defaultMinutes);
        node.defaultMinutes = Number.isInteger(defaultMinutes) && defaultMinutes >= 0 ? defaultMinutes : DEFAULT_SPECIAL_MODE_MINUTES;
        if (!node.box) {
            node.status({ fill: 'red', shape: 'ring', text: 'fritz-rest-control.status.noBox' });
            return;
        }
        if (!node.box.allowWrite) {
            node.status({ fill: 'grey', shape: 'ring', text: 'fritz-rest-control.status.writeNotAllowed' });
        }
        const session = node.box.getSession();

        /** Translated error with the given key. */
        function controlError(key, params) {
            return new Error(RED._('fritz-rest-control.errors.' + key, params));
        }

        /** Read the list at this path; returns the entry the wanted target names (or null). */
        async function findInList(path, wanted) {
            const answer = await session.apiRequest('GET', path);
            if (answer.statusCode !== 200 || !Array.isArray(answer.json)) {
                throw controlError('httpError', { status: answer.statusCode, code: answer.errorCode || '-', path: path });
            }
            return answer.json.find((item) => matchesTarget(item, wanted)) || null;
        }

        /** Read the unit list once and return the unit the wanted target names (or throw). */
        async function readUnit(wanted) {
            const unit = await findInList('/overview/units', wanted);
            if (!unit) {
                throw wanted.uid
                    ? controlError('unknownUnit', { uid: wanted.uid })
                    : controlError('unknownAin', { ain: wanted.ain });
            }
            return unit;
        }

        /** Read the template list once and return the template the wanted target names (or throw). */
        async function readTemplate(wanted) {
            const template = await findInList('/overview/templates', wanted);
            if (!template) {
                throw controlError('unknownTemplate', { uid: wanted.uid || wanted.ain });
            }
            return template;
        }

        /** Read the list of automations once and return the one the wanted target names (or throw). */
        async function readAutomation(wanted) {
            const automation = await findInList('/overview/triggers', wanted);
            if (!automation) {
                throw controlError('unknownAutomation', { uid: wanted.uid || wanted.ain });
            }
            return automation;
        }

        /**
         * Check that the target exists and fits the action. Returns { uid, name, unit, enabled }
         * (unit: null for templates and automations; enabled: only for automations).
         */
        async function checkTarget(wanted, action) {
            if (action === 'applyTemplate') {
                const template = await readTemplate(wanted);
                return { uid: template.UID, name: template.name, unit: null };
            }
            if (action === 'automation') {
                const automation = await readAutomation(wanted);
                return { uid: automation.UID, name: automation.name, unit: null, enabled: automation.enabled };
            }
            const unit = await readUnit(wanted);
            if (!unitSupportsAction(unit, action)) {
                throw controlError('actionNotSupported', { action: action, name: unit.name, unitType: unit.unitType });
            }
            return { uid: unit.UID, name: unit.name, unit: unit };
        }

        /** Build the write request for this value; wrong values give a translated error. */
        function buildCheckedRequest(action, value, target) {
            const unit = target.unit;
            const interfaces = unit ? unit.interfaces || {} : {};
            const onOff = interfaces.onOffInterface || {};
            const colorControl = interfaces.colorControlInterface || {};
            const lockable = interfaces.thermostatInterface || onOff;
            try {
                return buildRequest(action, value, {
                    unitType: unit ? unit.unitType : undefined,
                    currentlyOn: unit ? onOff.active : target.enabled,
                    keysLocked: lockable.isLockedDeviceLocal,
                    thermostat: interfaces.thermostatInterface,
                    supportedColorModes: colorControl.supportedColorModes,
                    defaultMinutes: node.defaultMinutes,
                    nowSeconds: Math.floor(Date.now() / 1000),
                });
            } catch (error) {
                if (!error.key) {
                    throw error;   // not a checked input error: keep the original message
                }
                throw controlError('value_' + error.key, error.params);
            }
        }

        /** Send the write request; throws a translated error unless the box accepts it. */
        async function sendWrite(request, path) {
            const answer = await session.apiRequest(requestMethod(request), path, request.body);
            if (answer.statusCode >= 200 && answer.statusCode < 300) {
                return;
            }
            const rightsKey = request.endpoint === 'configuration' ? 'noRights_configuration' : 'noRights_overview';
            const key = answer.errorCode === NO_RIGHTS_ERROR_CODE ? rightsKey : 'httpError';
            throw controlError(key, { status: answer.statusCode, code: answer.errorCode || '-', path: path });
        }

        /** Unit after a successful write, or null. A failing read must not look like a failed write. */
        async function readBack(uid) {
            try {
                return await readUnit({ uid: uid });
            } catch (error) {
                node.warn(RED._('fritz-rest-control.errors.readBackFailed', { message: error.message }));
                return null;
            }
        }

        /** State of an automation after a successful write: { uid, name, enabled }, or null. */
        async function readAutomationBack(target) {
            try {
                const automation = await readAutomation({ uid: target.uid });
                return { uid: automation.UID, name: automation.name, enabled: automation.enabled };
            } catch (error) {
                node.warn(RED._('fritz-rest-control.errors.readBackFailed', { message: error.message }));
                return null;
            }
        }

        /** Check input, write, read back. Resolves with { action, unit, payload } after the change. */
        async function runControl(msg) {
            // A unit/action chosen in the node always wins; msg.uid/msg.action only count when the
            // node is set to take them from the message. So wiring an overview output (which carries
            // msg.uid) into this node cannot switch other units by accident.
            const wanted = wantedTarget(node.unitUid, msg);
            const action = node.action === 'msg' ? msg.action : node.action;
            if (!wanted) {
                throw controlError('noUnit');
            }
            if (!ACTIONS.includes(action)) {
                throw controlError('unknownAction', { action: String(action) });
            }
            const target = await checkTarget(wanted, action);
            const request = buildCheckedRequest(action, msg.payload, target);
            const path = requestPath(request, target.uid);
            await sendWrite(request, path);
            msg.request = { uid: target.uid, action: action, value: msg.payload, path: path, body: request.body };
            if (action === 'automation') {
                return { action: action, unit: null, payload: await readAutomationBack(target) };
            }
            if (!target.unit) {
                // Template applied: nothing to read back, report what was applied.
                return { action: action, unit: null, payload: { uid: target.uid, name: target.name, applied: true } };
            }
            const unitAfter = await readBack(target.uid);
            return { action: action, unit: unitAfter, payload: unitAfter ? readableUnit(unitAfter) : null };
        }

        node.queue = Promise.resolve();   // chain of pending messages (never rejects)

        node.on('input', (msg, send, done) => {
            if (!node.box.allowWrite) {
                node.status({ fill: 'red', shape: 'ring', text: 'fritz-rest-control.status.writeNotAllowed' });
                done(RED._('fritz-rest-control.errors.writeNotAllowed'));
                return;
            }
            node.status({ fill: 'yellow', shape: 'ring', text: 'fritz-rest-control.status.writing' });
            // One message after the other: two quick "toggle" messages must see each other's result.
            node.queue = node.queue.then(() => runControl(msg)).then((result) => {
                msg.payload = result.payload;
                msg.raw = result.unit;
                msg.topic = (msg.payload && msg.payload.name) || msg.request.uid;
                node.status({ fill: 'green', shape: 'dot', text: result.action + ' · ' + statusTime() });
                send(msg);
                done();
            }, (error) => {
                node.status({ fill: 'red', shape: 'dot', text: 'fritz-rest-control.status.error' });
                done(error.message);
            });
        });
    }

    RED.nodes.registerType('fritz-rest-control', FritzRestControlNode);
};
