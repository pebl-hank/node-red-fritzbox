'use strict';
// Mock FRITZ!Box for tests and the local test instance. Listens on 127.0.0.1 only.
// Imitates: jason_boxinfo.xml, login_sid.lua (version 2, PBKDF2 or MD5, BlockTime after
// failures, logout) and GET requests of the Smart Home REST API with rights checks.
// Assumptions not confirmed by the documentation are marked "Assumption:".
//
// Start by hand: node test/mock-box.js [--port 18901] [--user test] [--password test] [--no-config-right] [--extra-devices]

const http = require('node:http');
const crypto = require('node:crypto');
const { pbkdf2Response, md5Response, INVALID_SID } = require('../lib/login');
const data = require('./fixtures/smarthome-data');

const OVERVIEW_RIGHTS = ['HomeAuto', 'BoxAdmin', 'App'];
const CONFIGURATION_RIGHTS = ['BoxAdmin', 'App'];

/** Copy all fields of source into target, objects recursively, arrays replaced. Returns target. */
function deepMerge(target, source) {
    for (const key of Object.keys(source)) {
        const value = source[key];
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            if (!target[key] || typeof target[key] !== 'object' || Array.isArray(target[key])) {
                target[key] = {};
            }
            deepMerge(target[key], value);
        } else {
            target[key] = value;
        }
    }
    return target;
}

/** Escape text for XML element content. */
function escapeXml(text) {
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

class MockBox {
    /**
     * options:
     *   users: { name: { password, rights: { HomeAuto: 2, BoxAdmin: 2, ... } } }
     *   version: FRITZ!OS version text in jason_boxinfo.xml, e.g. "164.08.51" (null: file missing)
     *   hasLoginPage, hasApi: false imitates very old boxes
     *   useMd5: offer the old MD5 challenge instead of PBKDF2
     *   pbkdf2Iterations: small default keeps tests fast (real boxes use more)
     */
    constructor(options) {
        const settings = options || {};
        this.users = settings.users || { test: { password: 'test', rights: { HomeAuto: 2 } } };
        this.version = settings.version === undefined ? '164.08.51' : settings.version;
        this.hasLoginPage = settings.hasLoginPage !== false;
        this.hasApi = settings.hasApi !== false;
        this.useMd5 = Boolean(settings.useMd5);
        this.pbkdf2Iterations = settings.pbkdf2Iterations || 10;
        // API paths (after /api/v0/smarthome) that always answer 403, to test login storms.
        this.forbiddenPaths = settings.forbiddenPaths || [];
        // Error code of the 403 answer for forbiddenPaths (3001 = no rights, like the real box).
        this.forbiddenErrorCode = settings.forbiddenErrorCode === undefined ? 3001 : settings.forbiddenErrorCode;
        // HTTP status for an expired SID: 400 like a real box, 401 to test the usual one.
        this.expiredSidStatus = settings.expiredSidStatus || 400;
        this.writes = [];
        // Test switch: after the first write, every read of the overview fails with HTTP 500.
        this.failReadsAfterWrite = false;
        this.configurationChanges = {};
        this.overview = data.createOverview();
        if (settings.extraDevices) {
            data.addExtraDevices(this.overview);   // color lamp, blind, template
        }
        this.sessions = new Map();
        this.failedLogins = 0;
        this.blockTimeSeconds = 0;
        this.log = [];
        this.server = null;
        this.currentChallenge = '';
    }

    /** Start listening; resolves with the base URL (random free port if port is 0). */
    start(port) {
        this.server = http.createServer((request, response) => this.handle(request, response));
        return new Promise((resolve) => {
            this.server.listen(port || 0, '127.0.0.1', () => {
                this.baseUrl = 'http://127.0.0.1:' + this.server.address().port;
                resolve(this.baseUrl);
            });
        });
    }

    /** Stop listening. */
    stop() {
        // Close idle keep-alive connections too, otherwise close() waits for them.
        const closed = new Promise((resolve) => this.server.close(() => resolve()));
        this.server.closeAllConnections();
        return closed;
    }

    /** Make all SIDs invalid (imitates the session timeout of the box). */
    expireAllSessions() {
        this.sessions.clear();
    }

    /** Count requests by "METHOD path" without query, for assertions. */
    countRequests(methodAndPath) {
        return this.log.filter((entry) => entry === methodAndPath).length;
    }

    /** Collect the request body, then route it. */
    handle(request, response) {
        const chunks = [];
        request.on('data', (chunk) => chunks.push(chunk));
        request.on('end', () => {
            const url = new URL(request.url, 'http://127.0.0.1');
            this.log.push(request.method + ' ' + url.pathname);
            const body = Buffer.concat(chunks).toString('utf8');
            this.route(request, url, body, response);
        });
    }

    /** Dispatch by path. */
    route(request, url, body, response) {
        if (url.pathname === '/jason_boxinfo.xml' && this.version !== null) {
            return this.sendBoxInfo(response);
        }
        if (url.pathname === '/login_sid.lua' && this.hasLoginPage) {
            return this.handleLogin(request, body, response);
        }
        if (url.pathname.startsWith('/api/v0/smarthome/') && this.hasApi) {
            return this.handleApi(request, url, body, response);
        }
        return this.send(response, 404, 'text/html', '<html>Not found</html>');
    }

    /** Send one answer. */
    send(response, status, contentType, text) {
        response.writeHead(status, { 'Content-Type': contentType });
        response.end(text);
    }

    /** Send an API error body like the box does. */
    sendApiError(response, status, code, message) {
        const body = { errors: [{ code: code, field: '', message: message, extension: '' }] };
        this.send(response, status, 'application/json', JSON.stringify(body));
    }

    /** jason_boxinfo.xml with invented identity. */
    sendBoxInfo(response) {
        const xml = '<?xml version="1.0" encoding="utf-8"?>\n' +
            '<j:BoxInfo xmlns:j="http://jason.avm.de/updatecheck/">' +
            '<j:Name>FRITZ!Box 4690 (Mock)</j:Name>' +
            '<j:Version>' + escapeXml(this.version) + '</j:Version>' +
            '<j:Serial>000000000000</j:Serial>' +
            '</j:BoxInfo>';
        this.send(response, 200, 'text/xml', xml);
    }

    /** New challenge text in the format the box would use. */
    newChallenge() {
        if (this.useMd5) {
            return crypto.randomBytes(4).toString('hex');
        }
        const salt1 = crypto.randomBytes(16).toString('hex');
        const salt2 = crypto.randomBytes(16).toString('hex');
        return '2$' + this.pbkdf2Iterations + '$' + salt1 + '$' + this.pbkdf2Iterations + '$' + salt2;
    }

    /** Expected answer for a user's password and the current challenge. */
    expectedAnswer(password) {
        if (this.currentChallenge.startsWith('2$')) {
            return pbkdf2Response(this.currentChallenge, password);
        }
        return md5Response(this.currentChallenge, password);
    }

    /** SessionInfo XML as login_sid.lua sends it. */
    sessionInfoXml(sid, rights) {
        let rightsXml = '';
        for (const name of Object.keys(rights || {})) {
            rightsXml += '<Name>' + escapeXml(name) + '</Name><Access>' + rights[name] + '</Access>';
        }
        let usersXml = '';
        for (const name of Object.keys(this.users)) {
            usersXml += '<User>' + escapeXml(name) + '</User>';
        }
        return '<?xml version="1.0" encoding="utf-8"?><SessionInfo>' +
            '<SID>' + sid + '</SID>' +
            '<Challenge>' + escapeXml(this.currentChallenge) + '</Challenge>' +
            '<BlockTime>' + this.blockTimeSeconds + '</BlockTime>' +
            '<Rights>' + rightsXml + '</Rights>' +
            '<Users>' + usersXml + '</Users>' +
            '</SessionInfo>';
    }

    /** GET: challenge; POST with username/response: login; with logout: logout; with only sid: check. */
    handleLogin(request, body, response) {
        const form = new URLSearchParams(body);
        if (request.method === 'POST' && form.has('logout')) {
            this.sessions.delete(form.get('sid'));
            return this.send(response, 200, 'text/xml', this.sessionInfoXml(INVALID_SID, {}));
        }
        if (request.method === 'POST' && form.has('response')) {
            return this.checkLoginAnswer(form, response);
        }
        if (request.method === 'POST' && form.has('sid')) {
            // Check of a SID: the box repeats it if it is valid.
            const session = this.sessions.get(form.get('sid'));
            return this.send(response, 200, 'text/xml',
                session ? this.sessionInfoXml(form.get('sid'), session.rights) : this.sessionInfoXml(INVALID_SID, {}));
        }
        this.currentChallenge = this.newChallenge();
        return this.send(response, 200, 'text/xml', this.sessionInfoXml(INVALID_SID, {}));
    }

    /** Accept or reject a login. Each failure doubles the block time (like the real box). */
    checkLoginAnswer(form, response) {
        const user = this.users[form.get('username')];
        const isCorrect = this.blockTimeSeconds === 0 && user !== undefined &&
            form.get('response') === this.expectedAnswer(user.password);
        if (!isCorrect) {
            this.failedLogins++;
            this.blockTimeSeconds = Math.pow(2, this.failedLogins);
            this.currentChallenge = this.newChallenge();
            return this.send(response, 200, 'text/xml', this.sessionInfoXml(INVALID_SID, {}));
        }
        const sid = crypto.randomBytes(8).toString('hex');
        this.sessions.set(sid, { user: form.get('username'), rights: user.rights });
        return this.send(response, 200, 'text/xml', this.sessionInfoXml(sid, user.rights));
    }

    /** True if the session has one of the named rights. */
    hasAnyRight(session, rightNames) {
        return rightNames.some((name) => (session.rights[name] || 0) > 0);
    }

    /**
     * PUT /overview/units/{UID} (Smart Home right with write access) and
     * PUT /configuration/units/{UID} (settings right). Changes are merged into the mock data.
     * Assumption: missing write access gives error 3001 like missing read access.
     */
    handleWrite(session, path, body, response) {
        let payload;
        try {
            payload = JSON.parse(body);
        } catch (error) {
            return this.sendApiError(response, 400, 1000, 'Invalid JSON');
        }
        const overviewMatch = /^\/overview\/units\/(.+)$/.exec(path);
        const configurationMatch = /^\/configuration\/units\/(.+)$/.exec(path);
        const neededRights = overviewMatch ? OVERVIEW_RIGHTS : CONFIGURATION_RIGHTS;
        if (!overviewMatch && !configurationMatch) {
            return this.sendApiError(response, 404, 2000, 'Unknown path in mock box');
        }
        if (!neededRights.some((name) => (session.rights[name] || 0) >= 2)) {
            return this.sendApiError(response, 400, 3001, 'No rights');
        }
        const unitUid = decodeURIComponent((overviewMatch || configurationMatch)[1]);
        const unit = this.overview.units.find((item) => item.UID === unitUid);
        if (!unit) {
            return this.sendApiError(response, 404, 2001, 'UID not found');
        }
        this.writes.push({ path: decodeURIComponent(path), body: payload });
        if (payload.interfaces) {
            deepMerge(unit.interfaces, payload.interfaces);
            // The overview shows the lock under another name than the configuration.
            for (const values of Object.values(unit.interfaces)) {
                if (values.lockedDeviceLocalEnabled !== undefined) {
                    values.isLockedDeviceLocal = values.lockedDeviceLocalEnabled;
                }
            }
        }
        if (configurationMatch) {
            this.configurationChanges[unitUid] = deepMerge(this.configurationChanges[unitUid] || {}, payload);
        }
        return this.send(response, 200, 'application/json', '');
    }

    /**
     * Writes to other paths: switch triggers, create and delete templates; everything else is only recorded.
     * Returns the answer { status, text }.
     */
    handleOtherWrite(method, path, payload) {
        this.writes.push({ method: method, path: decodeURIComponent(path), body: payload });
        const [, area, listName, uid] = path.split('/').map(decodeURIComponent);
        const list = this.overview[listName];
        const entry = Array.isArray(list) ? list.find((item) => item.UID === uid) : undefined;
        if (uid !== undefined && !entry && Array.isArray(list)) {
            return { status: 404, text: '' };
        }
        if (method === 'PUT' && area === 'overview' && listName === 'triggers') {
            entry.enabled = payload.enabled;
        } else if (method === 'POST' && path === '/configuration/templates') {
            list.push({ UID: 'tmpNEW-1', name: payload.name });
            return { status: 200, text: JSON.stringify({ UID: 'tmpNEW-1' }) };
        } else if (method === 'DELETE' && entry) {
            list.splice(list.indexOf(entry), 1);
        }
        return { status: 200, text: '' };
    }

    /** POST /overview/templates/{UID} with {triggerEvent: true}: record that the template was applied. */
    applyTemplate(session, path, body, response) {
        if (!OVERVIEW_RIGHTS.some((name) => (session.rights[name] || 0) >= 2)) {
            return this.sendApiError(response, 400, 3001, 'No rights');
        }
        const uid = decodeURIComponent(path.substring('/overview/templates/'.length));
        if (!this.overview.templates.some((template) => template.UID === uid)) {
            return this.sendApiError(response, 404, 2001, 'UID not found');
        }
        let payload;
        try {
            payload = JSON.parse(body);
        } catch (error) {
            return this.sendApiError(response, 405, 1000, 'Invalid input');
        }
        this.writes.push({ path: decodeURIComponent(path), body: payload });
        return this.send(response, 200, 'application/json', '');
    }

    /** Read-only part of the REST API. */
    handleApi(request, url, body, response) {
        const header = request.headers['authorization'] || '';
        const session = this.sessions.get(header.replace(/^AVM-SID\s+/, ''));
        if (!session) {
            // Seen on a real box (29.12.2026): an expired SID gives HTTP 400 with error 3001, like a missing right.
            return this.expiredSidStatus === 400
                ? this.sendApiError(response, 400, 3001, 'No rights')
                : this.sendApiError(response, this.expiredSidStatus, 3000, 'Unauthorized');
        }
        const path = url.pathname.substring('/api/v0/smarthome'.length);
        if (request.method === 'POST' && path.startsWith('/overview/templates/')) {
            return this.applyTemplate(session, path, body, response);
        }
        if (request.method === 'PUT' && /^\/(overview|configuration)\/units\//.test(path)) {
            return this.handleWrite(session, path, body, response);
        }
        if (['PUT', 'POST', 'DELETE'].includes(request.method)) {
            const answer = this.handleOtherWrite(request.method, path, body === '' ? undefined : JSON.parse(body));
            return this.send(response, answer.status, 'application/json', answer.text);
        }
        if (request.method !== 'GET') {
            return this.sendApiError(response, 405, 9999, 'Method not supported by the mock box');
        }
        if (this.forbiddenPaths.includes(path)) {
            return this.sendApiError(response, 403, this.forbiddenErrorCode, 'Forbidden');
        }
        if (this.failReadsAfterWrite && this.writes.length > 0 && path.startsWith('/overview')) {
            return this.sendApiError(response, 500, 9000, 'Simulated read failure');
        }
        if (path === '/overview' || path.startsWith('/overview/')) {
            if (!this.hasAnyRight(session, OVERVIEW_RIGHTS)) {
                return this.sendApiError(response, 400, 3001, 'No rights');
            }
            return this.sendOverview(path, response);
        }
        if (path.startsWith('/configuration/units/')) {
            if (!this.hasAnyRight(session, CONFIGURATION_RIGHTS)) {
                // Seen on a real box (18.12.2026): HTTP 400 with error 3001.
                return this.sendApiError(response, 400, 3001, 'No rights');
            }
            const unitUid = decodeURIComponent(path.substring('/configuration/units/'.length));
            const configuration = data.createUnitConfiguration(unitUid);
            if (!configuration) {
                return this.sendApiError(response, 404, 2001, 'UID not found');
            }
            if (this.configurationChanges[unitUid]) {
                // Written timer replaces the old one completely (arrays are not merged).
                deepMerge(configuration, this.configurationChanges[unitUid]);
            }
            return this.send(response, 200, 'application/json', JSON.stringify(configuration));
        }
        return this.sendApiError(response, 404, 2000, 'Unknown path in mock box');
    }

    /** /overview and its lists and single entries. */
    sendOverview(path, response) {
        const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
        if (parts.length === 1) {
            return this.send(response, 200, 'application/json', JSON.stringify(this.overview));
        }
        const list = this.overview[parts[1]];
        if (!Array.isArray(list)) {
            return this.sendApiError(response, 404, 2000, 'Unknown path in mock box');
        }
        if (parts.length === 2) {
            return this.send(response, 200, 'application/json', JSON.stringify(list));
        }
        const entry = list.find((item) => item.UID === parts[2]);
        if (!entry) {
            return this.sendApiError(response, 404, 2001, 'UID not found');
        }
        return this.send(response, 200, 'application/json', JSON.stringify(entry));
    }
}

/** Read "--name value" and "--flag" arguments. */
function readArguments(argv) {
    const result = {};
    for (let index = 0; index < argv.length; index++) {
        const name = argv[index].replace(/^--/, '');
        const next = argv[index + 1];
        if (next !== undefined && !next.startsWith('--')) {
            result[name] = next;
            index++;
        } else {
            result[name] = true;
        }
    }
    return result;
}

/** Command line start for the local test instance. */
async function main() {
    const args = readArguments(process.argv.slice(2));
    const rights = args['no-config-right'] ? { HomeAuto: 2 } : { HomeAuto: 2, BoxAdmin: 2 };
    const user = args.user || 'test';
    const box = new MockBox({ users: { [user]: { password: args.password || 'test', rights: rights } }, extraDevices: Boolean(args['extra-devices']) });
    const baseUrl = await box.start(Number(args.port || 18901));
    console.log('Mock FRITZ!Box on ' + baseUrl + ' (user "' + user + '", rights ' + JSON.stringify(rights) + ')');
}

if (require.main === module) {
    main();
}

module.exports = { MockBox };
