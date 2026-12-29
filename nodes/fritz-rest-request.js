'use strict';
// "fritz-rest-request": generic access to every path of the Smart Home REST API.
// The path is relative to /api/v0/smarthome, e.g. "/overview".
//  - GET only reads and is always possible; msg.path can replace the path of the node
//  - PUT and POST change something: only if the config node allows writing. DELETE additionally needs
//    "Allow deleting". For these the path in the node cannot be replaced by the message.
//  - resetting devices is never possible (lib/reset-guard.js)

const { statusTime } = require('../lib/format');

// Special path, not part of the REST API: model and FRITZ!OS version of the box (no login needed).
const BOX_INFO_PATH = '/boxinfo';
const METHODS = ['GET', 'PUT', 'POST', 'DELETE'];
// Errors of the session with their own translated text.
const REFUSED_KEYS = { READ_ONLY: 'writeNotAllowed', DELETE_NOT_ALLOWED: 'deleteNotAllowed', RESET_BLOCKED: 'resetBlocked' };

/** True if the path is a plain API path ("/overview/units/…"), no "..", no full URL. */
function isValidApiPath(path) {
    if (typeof path !== 'string' || !path.startsWith('/')) {
        return false;
    }
    // The URL parser turns "%2e%2e" (and "\") into "..": check the decoded form as well,
    // so no path can leave /api/v0/smarthome and send the SID elsewhere.
    let decoded;
    try {
        decoded = decodeURIComponent(path);
    } catch (error) {
        return false;
    }
    // It also drops tabs and line breaks, so control characters are refused.
    return ![path, decoded].some((text) => text.includes('..') || text.includes('://') || text.includes('\\')
        || /[\u0000-\u001f]/.test(text));
}

/**
 * What to do for a message: { method, path, body } or { errorKey, params }.
 * settings: { method ("GET", "PUT", "POST", "DELETE" or "msg"), path }
 */
function plannedRequest(settings, msg) {
    const wantedMethod = String(msg.method || 'GET').toUpperCase();
    const method = settings.method === 'msg' ? wantedMethod : settings.method;
    if (!METHODS.includes(method)) {
        return { errorKey: 'unknownMethod', params: { method: method } };
    }
    if (method === 'GET') {
        if (wantedMethod !== 'GET') {
            return { errorKey: 'readOnly', params: { method: wantedMethod } };
        }
        return { method: method, path: msg.path || settings.path || '/overview' };
    }
    const path = settings.path || msg.path;
    if (method === 'DELETE') {
        return { method: method, path: path };
    }
    const isEmpty = msg.payload === undefined || msg.payload === null || msg.payload === '';
    const isObject = !isEmpty && typeof msg.payload === 'object' && !Array.isArray(msg.payload);
    // Some POST requests have no body, a PUT always has one.
    if (!isObject && !(isEmpty && method === 'POST')) {
        return { errorKey: 'invalidBody', params: { method: method } };
    }
    return { method: method, path: path, body: isObject ? msg.payload : undefined };
}

module.exports = function (RED) {
    /** Node status from the session state of the config node. */
    function statusForState(event) {
        const statusByState = {
            idle: {},
            loggingIn: { fill: 'yellow', shape: 'ring', text: 'fritz-rest-request.status.loggingIn' },
            ready: { fill: 'green', shape: 'dot', text: 'fritz-rest-request.status.connected' },
            loginStopped: { fill: 'red', shape: 'ring', text: 'fritz-rest-request.status.loginStopped' },
            error: { fill: 'red', shape: 'ring', text: 'fritz-rest-request.status.error' },
        };
        return statusByState[event.state] || {};
    }

    /** The request node. */
    function FritzRestRequestNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        const settings = { method: config.method || 'GET', path: config.path };
        node.box = RED.nodes.getNode(config.box);
        if (!node.box) {
            node.status({ fill: 'red', shape: 'ring', text: 'fritz-rest-request.status.noBox' });
            return;
        }
        const session = node.box.getSession();
        const onState = (event) => node.status(statusForState(event));
        session.on('state', onState);

        /** Read model and FRITZ!OS version, e.g. { model: "FRITZ!Box 4690", version: "8.51" }. */
        async function readBoxInfo() {
            const boxInfo = await session.readBoxInfo();
            if (!boxInfo || !boxInfo.version) {
                throw new Error(RED._('fritz-rest-request.errors.noBoxInfo'));
            }
            return { model: boxInfo.model, version: boxInfo.version.text };
        }

        node.on('input', (msg, send, done) => {
            const planned = plannedRequest(settings, msg);
            if (planned.errorKey) {
                done(RED._('fritz-rest-request.errors.' + planned.errorKey, planned.params));
                return;
            }
            const path = planned.path;
            if (!isValidApiPath(path)) {
                done(RED._('fritz-rest-request.errors.invalidPath', { path: String(path) }));
                return;
            }
            if (path === BOX_INFO_PATH && planned.method === 'GET') {
                readBoxInfo().then((boxInfo) => {
                    msg.payload = boxInfo;
                    node.status({ fill: 'green', shape: 'dot', text: boxInfo.version + ' · ' + statusTime() });
                    send(msg);
                    done();
                }, (error) => {
                    node.status({ fill: 'red', shape: 'ring', text: 'fritz-rest-request.status.error' });
                    done(error.message);
                });
                return;
            }
            session.apiRequest(planned.method, path, planned.body).then((response) => {
                msg.statusCode = response.statusCode;
                msg.errorCode = response.errorCode;
                msg.payload = response.json !== undefined ? response.json : response.body;
                if (response.statusCode >= 200 && response.statusCode < 300) {
                    node.status({ fill: 'green', shape: 'dot', text: response.statusCode + ' · ' + statusTime() });
                    send(msg);
                    done();
                } else {
                    node.status({ fill: 'red', shape: 'dot', text: 'HTTP ' + response.statusCode });
                    done(RED._('fritz-rest-request.errors.httpError', {
                        status: response.statusCode,
                        code: response.errorCode || '-',
                        path: path,
                    }));
                }
            }, (error) => {
                const refusedKey = REFUSED_KEYS[error.code];
                done(refusedKey ? RED._('fritz-rest-request.errors.' + refusedKey) : error.message);
            });
        });

        node.on('close', () => {
            session.removeListener('state', onState);
        });
    }

    RED.nodes.registerType('fritz-rest-request', FritzRestRequestNode);
};

module.exports.isValidApiPath = isValidApiPath;
