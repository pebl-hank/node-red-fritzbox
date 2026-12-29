'use strict';
// Config node "fritz-rest-box": one FRITZ!Box, its shared login session and its TR-064 connection.
// Also offers the editor endpoint for "Test connection".

const { FritzSession } = require('../lib/session');
const { Tr064Client } = require('../lib/tr064');
const { testConnection } = require('../lib/connection-test');
const { hasWeeklySchedule } = require('../lib/schedule');

const PASSWORD_PLACEHOLDER = '__PWRD__';
const DEFAULT_TIMEOUT_SECONDS = 15;

/** Base URL from protocol and host as entered in the editor ("fritz.box" or "192.168.178.1:80"). */
function buildBaseUrl(protocol, host) {
    const cleanHost = String(host || '').trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
    return (protocol === 'https' ? 'https' : 'http') + '://' + cleanHost;
}

/** Timeout in milliseconds from the editor value in seconds. */
function timeoutMs(seconds) {
    const value = Number(seconds);
    return (value > 0 ? value : DEFAULT_TIMEOUT_SECONDS) * 1000;
}

// Oldest Node.js the palette works with (structuredClone and other built-ins).
const MINIMUM_NODE_MAJOR = 18;

/** True if this Node.js is too old for the palette (Node-RED 3.x also runs on Node 14/16). */
function isNodeTooOld() {
    return Number(process.versions.node.split('.')[0]) < MINIMUM_NODE_MAJOR;
}

/** Error of the session if the box rejected user and password there, otherwise null. */
function rejectedLogin(session) {
    const error = session.loginStopError;
    return error && error.code === 'LOGIN_FAILED' ? error : null;
}

module.exports = function (RED) {
    if (isNodeTooOld()) {
        RED.log.error(RED._('fritz-rest-box.errors.nodeTooOld', { version: process.versions.node, minimum: MINIMUM_NODE_MAJOR }));
    }

    /** The config node: creates the session, other nodes use getSession(). */
    function FritzRestBoxNode(config) {
        RED.nodes.createNode(this, config);
        if (isNodeTooOld()) {
            this.error(RED._('fritz-rest-box.errors.nodeTooOld', { version: process.versions.node, minimum: MINIMUM_NODE_MAJOR }));
        }
        const credentials = this.credentials || {};
        this.session = new FritzSession({
            baseUrl: buildBaseUrl(config.protocol, config.host),
            username: credentials.username,
            password: credentials.password,
            allowSelfSigned: Boolean(config.allowSelfSigned),
            timeoutMs: timeoutMs(config.timeout),
            // Writing only when the user ticked "Allow writing" in this config node.
            allowWrite: Boolean(config.allowWrite),
            allowDelete: Boolean(config.allowDelete),
        });
        this.allowWrite = Boolean(config.allowWrite);
        // A failed login is shown once in the log; the session itself will not try again.
        this.session.on('state', (event) => {
            if (event.state === 'loginStopped') {
                this.error(RED._('fritz-rest-box.errors.loginStopped', { message: event.error.message }));
            }
        });
        this.session.setMaxListeners(100);

        // Second interface of the box with its own permission for changes. Asks the box only when a node needs it.
        this.tr064 = new Tr064Client({
            baseUrl: buildBaseUrl(config.protocol, config.host),
            port: config.tr064Port,
            username: credentials.username,
            password: credentials.password,
            allowSelfSigned: Boolean(config.allowSelfSigned),
            timeoutMs: timeoutMs(config.timeout),
            allowWrite: Boolean(config.allowTr064Write),
            otherLoginError: () => rejectedLogin(this.session),
        });

        this.on('close', (done) => {
            this.tr064.close();
            this.session.close().then(() => done(), () => done());
        });
    }

    FritzRestBoxNode.prototype.getSession = function () {
        return this.session;
    };

    FritzRestBoxNode.prototype.getTr064 = function () {
        return this.tr064;
    };

    RED.nodes.registerType('fritz-rest-box', FritzRestBoxNode, {
        credentials: {
            username: { type: 'text' },
            password: { type: 'password' },
        },
    });

    /**
     * The stored password of a deployed box, but only for the address it was stored for.
     * Otherwise someone could point the test at another host and get a login answer
     * computed from the stored password. Changed address: the password must be typed again.
     */
    function storedPasswordFor(boxId, baseUrl) {
        const boxNode = boxId ? RED.nodes.getNode(boxId) : null;
        if (!boxNode || !boxNode.session || boxNode.session.baseUrl !== baseUrl) {
            return '';
        }
        const stored = RED.nodes.getCredentials(boxId);
        return stored ? stored.password : '';
    }

    /**
     * Editor endpoint "Test connection". Uses the values currently in the edit dialog;
     * an unchanged password field sends a placeholder, then the stored password is used.
     * Runs with a separate session and logs out at the end.
     */
    RED.httpAdmin.post('/fritz-rest-box/test', RED.auth.needsPermission('fritz-rest-box.write'), (request, response) => {
        const body = request.body || {};
        const baseUrl = buildBaseUrl(body.protocol, body.host);
        let password = body.password;
        if (password === PASSWORD_PLACEHOLDER || password === undefined) {
            password = storedPasswordFor(body.id, baseUrl);
        }
        const session = new FritzSession({
            baseUrl: baseUrl,
            username: body.username,
            password: password || '',
            allowSelfSigned: Boolean(body.allowSelfSigned),
            timeoutMs: timeoutMs(body.timeout),
        });
        testConnection(session)
            .then((result) => response.json(result))
            .catch((error) => response.json({ ok: false, results: [{ level: 'error', key: 'networkError', params: { message: error.message } }] }))
            .finally(() => session.close());
    });

    /** Templates or automations for the selection in the editor; none if the box does not offer them. */
    async function listOthers(session, path, type) {
        const answer = await session.apiRequest('GET', path);
        const list = Array.isArray(answer.json) ? answer.json : [];
        return list.map((item) => ({ uid: item.UID, name: item.name, unitType: type }));
    }

    /** Entries for the unit selection in the editor: { ok, units: [{ uid, name, unitType }] }. */
    async function listUnits(session, showAll, withTemplates) {
        const answer = await session.apiRequest('GET', '/overview/units');
        if (answer.statusCode !== 200 || !Array.isArray(answer.json)) {
            return { ok: false, key: 'httpError', params: { status: answer.statusCode, code: answer.errorCode || '-' } };
        }
        const units = answer.json
            .filter((unit) => showAll || hasWeeklySchedule(unit))
            .map((unit) => ({ uid: unit.UID, name: unit.name, unitType: unit.unitType }));
        if (withTemplates) {
            units.push(...await listOthers(session, '/overview/templates', 'template'));
            units.push(...await listOthers(session, '/overview/triggers', 'automation'));
        }
        return { ok: true, units: units };
    }

    /**
     * Editor endpoint for the unit selection: units of a deployed box that can have a
     * weekly schedule. Uses the box's shared session (one GET /overview/units).
     */
    RED.httpAdmin.get('/fritz-rest-box/:id/units', RED.auth.needsPermission('fritz-rest-box.read'), (request, response) => {
        const boxNode = RED.nodes.getNode(request.params.id);
        if (!boxNode || typeof boxNode.getSession !== 'function') {
            response.json({ ok: false, key: 'notDeployed' });
            return;
        }
        const query = request.query || {};
        // ?all=1: every unit (overview node); ?templates=1 (control node): also templates and automations.
        listUnits(boxNode.getSession(), query.all === '1', query.templates === '1')
            .then((result) => response.json(result))
            .catch((error) => response.json({ ok: false, key: 'networkError', params: { message: error.message } }));
    });
};
