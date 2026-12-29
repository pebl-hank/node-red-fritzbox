'use strict';
// One shared login session (SID) per FRITZ!Box.
//
// Rules (following the manufacturer's Session-ID note):
//  - only one SID per box, shared by all nodes using it
//  - after a rejected login: no further attempt until resetLoginStop() (redeploy or user action),
//    because the box blocks logins for a growing time after each failure
//  - after a long pause: ask the box whether the SID is still valid before using it (no keep-alive requests)
//  - SID expired all the same (e.g. box restarted): log in again exactly once and repeat the request once.
//    The box reports an expired SID like a missing right (HTTP 400, error 3001), so in that case it is
//    asked whether the SID is still valid
//  - read-only unless allowWrite is set; deleting additionally needs allowDelete; resetting is never possible

const EventEmitter = require('node:events');
const { sendRequest, formEncode, tryParseJson } = require('./http');
const { loginResponse, parseSessionInfo } = require('./login');
const { parseBoxInfo } = require('./version');
const { isResetRequest } = require('./reset-guard');

const LOGIN_PATH = '/login_sid.lua?version=2';
const BOX_INFO_PATH = '/jason_boxinfo.xml';
const API_BASE = '/api/v0/smarthome';
// After a longer pause the SID may have expired. The manufacturer names 20 minutes in one place and 10 in another.
const SID_IDLE_MS = 9 * 60000;
// A SID confirmed (login, check or successful request) less than a minute ago counts as valid: at most one new login or
// check per minute (protects the box's session limit).
const SID_TRUSTED_MS = 60000;
// API error code "no rights" (FRITZ! REST API); a real box also sends it for an expired SID.
const NO_RIGHTS_ERROR_CODE = 3001;
// GET answers are reused for this long: enough to bundle nodes fired by the same trigger,
// short enough that values never look stale.
const DEFAULT_CACHE_MS = 2000;

/** Error with a machine-readable code (used for status texts and translations). */
class FritzError extends Error {
    constructor(code, message, details) {
        super(message);
        this.name = 'FritzError';
        this.code = code;
        Object.assign(this, details);
    }
}

/** First error code of an API error body {"errors":[{code,...}]}, or undefined. */
function firstApiErrorCode(json) {
    if (json && Array.isArray(json.errors) && json.errors.length > 0) {
        return json.errors[0].code;
    }
    return undefined;
}

class FritzSession extends EventEmitter {
    /**
     * options: { baseUrl ("http://192.168.178.1"), username, password,
     *            allowSelfSigned, timeoutMs, allowWrite, allowDelete, cacheMs }
     */
    constructor(options) {
        super();
        this.baseUrl = String(options.baseUrl || '').replace(/\/+$/, '');
        this.username = options.username || '';
        this.password = options.password || '';
        this.allowSelfSigned = Boolean(options.allowSelfSigned);
        this.timeoutMs = options.timeoutMs;
        this.allowWrite = Boolean(options.allowWrite);
        this.allowDelete = Boolean(options.allowDelete);
        this.sid = null;
        this.rights = {};
        this.loginPromise = null;
        this.sidCheckPromise = null;
        this.loginStopError = null;
        this.closed = false;
        this.state = 'idle';
        // Short-lived cache of GET answers, shared by all nodes of this box (see cachedGet).
        this.cacheMs = options.cacheMs === undefined ? DEFAULT_CACHE_MS : options.cacheMs;
        this.cache = new Map();        // path -> { storedAt, response }
        this.pendingGets = new Map();  // path -> { generation, promise } of the GET already on its way
        this.writeGeneration = 0;      // counts writes; a GET older than a write is not stored
    }

    /** Remember the new state and tell listeners (nodes show it as status). */
    setState(state, error) {
        this.state = state;
        this.emit('state', { state: state, error: error });
    }

    /** One HTTP request to the box with the session's TLS and timeout settings. */
    send(method, path, headers, body) {
        return sendRequest({
            method: method,
            url: this.baseUrl + path,
            headers: headers,
            body: body,
            timeoutMs: this.timeoutMs,
            allowSelfSigned: this.allowSelfSigned,
        });
    }

    /** Model, FRITZ!OS version and serial (no login needed). Returns null if not readable. */
    async readBoxInfo() {
        const response = await this.send('GET', BOX_INFO_PATH);
        if (response.statusCode !== 200) {
            return null;
        }
        return parseBoxInfo(response.body);
    }

    /** Make sure there is a valid SID. Parallel callers share one login attempt. */
    async ensureLogin() {
        if (this.closed) {
            throw new FritzError('CLOSED', 'Session is closed');
        }
        if (this.sid) {
            return this.sid;
        }
        if (this.loginStopError && this.loginBlockedUntil && Date.now() >= this.loginBlockedUntil) {
            // The box only blocked logins for a while (e.g. after someone else's typo): try again now.
            this.resetLoginStop();
        }
        if (this.loginStopError) {
            throw this.loginStopError;
        }
        if (!this.loginPromise) {
            this.loginPromise = this.login().finally(() => {
                this.loginPromise = null;
            });
        }
        return this.loginPromise;
    }

    /** Exactly one login attempt (challenge, answer). Stops further attempts if the box rejects it. */
    async login() {
        if (!this.password) {
            // Never send an empty password: the box would count it as a failed login and block longer.
            this.stopLogin(new FritzError('NO_PASSWORD', 'No password set in the config node'));
        }
        this.setState('loggingIn');
        const challenge = await this.fetchChallenge();
        const sessionInfo = await this.sendLoginAnswer(challenge);
        if (this.closed) {
            // Closed while logging in: give the SID back right away.
            await this.logoutSid(sessionInfo.sid);
            throw new FritzError('CLOSED', 'Session is closed');
        }
        this.sid = sessionInfo.sid;
        this.rights = sessionInfo.rights;
        this.sidConfirmedAt = Date.now();
        this.setState('ready');
        return this.sid;
    }

    /** First login step: ask the box for a challenge. Stops if the box currently blocks logins. */
    async fetchChallenge() {
        const response = await this.sendLoginRequest('GET');
        if (response.statusCode !== 200) {
            const error = new FritzError('LOGIN_PAGE_MISSING',
                'Login page not available (HTTP ' + response.statusCode + ')',
                { statusCode: response.statusCode });
            this.setState('error', error);
            throw error;
        }
        if (this.closed) {
            // Closed (redeploy) while asking for the challenge: do not use up a login attempt.
            throw new FritzError('CLOSED', 'Session is closed');
        }
        const challengeInfo = parseSessionInfo(response.body);
        const blockTimeSeconds = challengeInfo.blockTimeSeconds;
        if (blockTimeSeconds > 0) {
            // Wait out the block time (plus a second), then one new attempt is allowed.
            this.loginBlockedUntil = Date.now() + (blockTimeSeconds + 1) * 1000;
            this.stopLogin(new FritzError('LOGIN_BLOCKED',
                'Box blocks logins for ' + blockTimeSeconds + ' s',
                { blockTimeSeconds: blockTimeSeconds }));
        }
        return challengeInfo.challenge;
    }

    /** Second login step: answer the challenge. Resolves with SID and rights, stops if rejected. */
    async sendLoginAnswer(challenge) {
        const answer = loginResponse(challenge, this.password);
        const response = await this.sendLoginRequest('POST', { username: this.username, response: answer });
        const sessionInfo = parseSessionInfo(response.body);
        if (response.statusCode !== 200 || !sessionInfo.isValid) {
            this.stopLogin(new FritzError('LOGIN_FAILED',
                'Login rejected (user or password wrong?)',
                { blockTimeSeconds: sessionInfo.blockTimeSeconds }));
        }
        return sessionInfo;
    }

    /** One request to the login page; form fields are optional. Network problems become a FritzError. */
    async sendLoginRequest(method, formFields) {
        try {
            if (formFields === undefined) {
                return await this.send(method, LOGIN_PATH);
            }
            return await this.send(method, LOGIN_PATH,
                { 'Content-Type': 'application/x-www-form-urlencoded' }, formEncode(formFields));
        } catch (error) {
            this.setState('error', error);
            throw new FritzError('NETWORK', error.message);
        }
    }

    /** Remember a login failure, so no further attempt is made, and throw it. */
    stopLogin(error) {
        this.loginStopError = error;
        this.setState('loginStopped', error);
        throw error;
    }

    /** Allow a new login attempt after a failure (redeploy or explicit user action). */
    resetLoginStop() {
        this.loginStopError = null;
        this.loginBlockedUntil = undefined;
        if (this.state === 'loginStopped') {
            this.setState('idle');
        }
    }

    /**
     * Call the Smart Home REST API, e.g. apiRequest('GET', '/overview').
     * Resolves with { statusCode, json, body, errorCode } for every HTTP status.
     * GET answers come from the short cache if possible; every write empties it.
     */
    async apiRequest(method, path, bodyObject) {
        const upperMethod = String(method || 'GET').toUpperCase();
        if (upperMethod === 'GET') {
            return this.cachedGet(path);
        }
        this.checkWriteAllowed(upperMethod, path, bodyObject);
        this.clearCache();
        try {
            return await this.requestFromBox(upperMethod, path, bodyObject);
        } finally {
            this.clearCache();   // also drop GET answers that arrived while writing
        }
    }

    /** Refuse writes the user did not allow, before anything reaches the box. */
    checkWriteAllowed(upperMethod, path, bodyObject) {
        if (isResetRequest(path, bodyObject)) {
            throw new FritzError('RESET_BLOCKED', 'Resetting is never possible with this palette');
        }
        if (!this.allowWrite) {
            throw new FritzError('READ_ONLY', 'Only GET is allowed (read-only)');
        }
        if (upperMethod === 'DELETE' && !this.allowDelete) {
            throw new FritzError('DELETE_NOT_ALLOWED', 'Deleting is not allowed');
        }
    }

    /**
     * GET with cache: several nodes asking for the same path at (nearly) the same time
     * cause only one request to the box. Every caller gets its own copy of the answer,
     * so a function node changing msg.raw cannot change what other nodes see.
     */
    async cachedGet(path) {
        const stored = this.cache.get(path);
        if (stored && Date.now() - stored.storedAt < this.cacheMs) {
            return structuredClone(stored.response);
        }
        // Join a GET on its way only if no write happened since it started.
        let pending = this.pendingGets.get(path);
        if (!pending || pending.generation !== this.writeGeneration) {
            pending = { generation: this.writeGeneration, promise: this.fetchAndStore(path) };
            this.pendingGets.set(path, pending);
        }
        const response = await pending.promise;
        return structuredClone(response);
    }

    /** One GET to the box; a good answer (200) is kept for cacheMs, unless a write happened meanwhile. */
    async fetchAndStore(path) {
        const generationAtStart = this.writeGeneration;
        try {
            const response = await this.requestFromBox('GET', path);
            if (response.statusCode === 200 && this.cacheMs > 0 && generationAtStart === this.writeGeneration) {
                this.cache.set(path, { storedAt: Date.now(), response: response });
            }
            return response;
        } finally {
            const pending = this.pendingGets.get(path);
            if (pending && pending.generation === generationAtStart) {
                this.pendingGets.delete(path);
            }
        }
    }

    /** Forget all cached GET answers (after writes, on close). */
    clearCache() {
        this.writeGeneration += 1;
        this.cache.clear();
    }

    /** Send one API request; if the SID has expired, log in again once and repeat it. */
    async requestFromBox(upperMethod, path, bodyObject) {
        await this.dropSidExpiredInPause();
        const sid = await this.ensureLogin();
        let response = await this.sendApi(upperMethod, path, bodyObject, sid);
        const isRightsError = response.errorCode === NO_RIGHTS_ERROR_CODE;
        if (isRightsError || response.statusCode === 401 || response.statusCode === 403) {
            if (this.sid === sid) {
                if (this.wasSidConfirmedRecently()) {
                    // Not an expired SID, e.g. a missing right: do not log in again and again.
                    return response;
                }
                if (isRightsError && !await this.isSidExpired(sid)) {
                    return response;   // the user lacks a right: a new login would not change that
                }
            }
            // Another request may have started the new login while this one was asking.
            if (this.sid === sid) {
                this.sid = null;
                await this.logoutSid(sid);
            }
            // Log in again (or wait for the login another request already started), repeat once.
            const newSid = await this.ensureLogin();
            response = await this.sendApi(upperMethod, path, bodyObject, newSid);
        }
        if (response.statusCode >= 200 && response.statusCode < 300) {
            this.sidConfirmedAt = Date.now();
        }
        return response;
    }

    /** After a long pause: check the SID and forget it if it has expired. Parallel callers share one check. */
    async dropSidExpiredInPause() {
        if (!this.sid || this.closed || Date.now() - this.sidConfirmedAt < SID_IDLE_MS) {
            return;
        }
        if (!this.sidCheckPromise) {
            const checkedSid = this.sid;
            this.sidCheckPromise = this.isSidExpired(checkedSid).then((isExpired) => {
                if (isExpired && this.sid === checkedSid) {
                    this.sid = null;
                }
            }).finally(() => {
                this.sidCheckPromise = null;
            });
        }
        await this.sidCheckPromise;
    }

    /** True if a login, a check or a successful request showed less than a minute ago that the SID is valid. */
    wasSidConfirmedRecently() {
        return this.sidConfirmedAt !== undefined && Date.now() - this.sidConfirmedAt < SID_TRUSTED_MS;
    }

    /**
     * Ask the login page whether the SID has expired. This is no login attempt: no password is sent.
     * If the box gives no usable answer, the SID is not treated as expired.
     */
    async isSidExpired(sid) {
        let response;
        try {
            response = await this.send('POST', LOGIN_PATH,
                { 'Content-Type': 'application/x-www-form-urlencoded' }, formEncode({ sid: sid }));
        } catch (error) {
            return false;
        }
        if (response.statusCode !== 200 || !response.body.includes('<SID>')) {
            return false;
        }
        const isExpired = !parseSessionInfo(response.body).isValid;
        if (!isExpired) {
            this.sidConfirmedAt = Date.now();
        }
        return isExpired;
    }

    /** Send one API request with the SID header and decode the JSON answer. */
    async sendApi(method, path, bodyObject, sid) {
        const headers = { 'Authorization': 'AVM-SID ' + sid, 'Accept': 'application/json' };
        let body;
        if (bodyObject !== undefined) {
            headers['Content-Type'] = 'application/json';
            body = JSON.stringify(bodyObject);
        }
        let response;
        try {
            response = await this.send(method, API_BASE + path, headers, body);
        } catch (error) {
            throw new FritzError('NETWORK', error.message);
        }
        const json = tryParseJson(response.body);
        return {
            statusCode: response.statusCode,
            json: json,
            body: response.body,
            errorCode: firstApiErrorCode(json),
        };
    }

    /** Give a SID back to the box. Errors are ignored (the SID times out anyway). */
    async logoutSid(sid) {
        if (!sid) {
            return;
        }
        try {
            await this.send('POST', LOGIN_PATH,
                { 'Content-Type': 'application/x-www-form-urlencoded' },
                formEncode({ logout: '1', sid: sid }));
        } catch (error) {
            // ignored on purpose
        }
    }

    /** Log out (frees one of the box's limited sessions). */
    async logout() {
        const sid = this.sid;
        this.sid = null;
        await this.logoutSid(sid);
        if (!this.closed && this.state === 'ready') {
            this.setState('idle');
        }
    }

    /** Stop using the session: log out and refuse further requests. */
    async close() {
        this.closed = true;
        this.clearCache();
        await this.logout();
        this.removeAllListeners();
    }
}

module.exports = {
    API_BASE,
    LOGIN_PATH,
    BOX_INFO_PATH,
    NO_RIGHTS_ERROR_CODE,
    FritzError,
    FritzSession,
    firstApiErrorCode,
};
