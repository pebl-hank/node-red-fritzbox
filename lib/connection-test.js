'use strict';
// "Test connection" for the config node: checks box, version, login, rights and API access
// step by step and returns readable results. Only GET requests and one login attempt.
//
// Each result: { level: "ok" | "warn" | "error", key: message key (translated in the editor), params }

const { NO_RIGHTS_ERROR_CODE } = require('./session');
const { classifyVersion, NEWEST_TESTED_VERSION } = require('./version');

/** Add one result line. */
function addResult(results, level, key, params) {
    results.push({ level: level, key: key, params: params || {} });
}

/** Step 1: model and FRITZ!OS version (no login). Returns false if the box is not reachable. */
async function checkBoxInfo(session, results) {
    let boxInfo;
    try {
        boxInfo = await session.readBoxInfo();
    } catch (error) {
        // TLS errors (self-signed certificate etc.) get their own, helpful message.
        const isCertificateError = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(String(error.code || ''));
        addResult(results, 'error', isCertificateError ? 'certificate' : 'unreachable', { message: error.message });
        return false;
    }
    if (!boxInfo || !boxInfo.version) {
        addResult(results, 'warn', 'versionUnknown');
        return true;
    }
    const params = {
        model: boxInfo.model,
        version: boxInfo.version.text,
        newestTested: NEWEST_TESTED_VERSION.major + '.' + String(NEWEST_TESTED_VERSION.minor).padStart(2, '0'),
    };
    const levelByClass = { ok: 'ok', untested: 'warn', limited: 'warn', tooOld: 'error' };
    const versionClass = classifyVersion(boxInfo.version);
    addResult(results, levelByClass[versionClass], 'version_' + versionClass, params);
    return versionClass !== 'tooOld';
}

/** Step 2: one login attempt. Returns false if it failed. */
async function checkLogin(session, results) {
    try {
        await session.ensureLogin();
    } catch (error) {
        const keyByCode = {
            NO_PASSWORD: 'passwordMissing',
            LOGIN_PAGE_MISSING: 'loginPageMissing',
            LOGIN_BLOCKED: 'loginBlocked',
            LOGIN_FAILED: 'loginFailed',
        };
        addResult(results, 'error', keyByCode[error.code] || 'networkError', {
            message: error.message,
            blockTime: error.blockTimeSeconds || 0,
        });
        return false;
    }
    const rights = Object.keys(session.rights)
        .map((name) => name + '=' + session.rights[name])
        .join(', ');
    addResult(results, 'ok', 'loginOk', { rights: rights || '-' });
    return true;
}

/** Step 3: overview (needs the Smart Home right). Returns the overview JSON or null. */
async function checkOverview(session, results) {
    const response = await session.apiRequest('GET', '/overview');
    if (response.statusCode === 200 && response.json) {
        addResult(results, 'ok', 'overviewOk', {
            devices: (response.json.devices || []).length,
            units: (response.json.units || []).length,
            groups: (response.json.groups || []).length,
        });
        return response.json;
    }
    if (response.statusCode === 404) {
        addResult(results, 'error', 'apiMissing');
    } else if (response.errorCode === NO_RIGHTS_ERROR_CODE) {
        addResult(results, 'error', 'overviewNoRights');
    } else {
        addResult(results, 'error', 'httpError', { status: response.statusCode, code: response.errorCode || '-' });
    }
    return null;
}

/** Step 4: weekly schedules need more than the Smart Home right; probe one unit. */
async function checkConfiguration(session, results, overview) {
    const units = overview.units || [];
    if (units.length === 0) {
        addResult(results, 'warn', 'noUnits');
        return;
    }
    const response = await session.apiRequest('GET', '/configuration/units/' + encodeURIComponent(units[0].UID));
    if (response.statusCode === 200) {
        addResult(results, 'ok', 'configurationOk');
    } else if (response.errorCode === NO_RIGHTS_ERROR_CODE) {
        addResult(results, 'warn', 'configurationNoRights');
    } else {
        addResult(results, 'warn', 'httpError', { status: response.statusCode, code: response.errorCode || '-' });
    }
}

/**
 * Run all steps with a session of its own and log out at the end.
 * Resolves with { ok: boolean, results: [...] }; never rejects.
 */
async function testConnection(session) {
    const results = [];
    if (!/^https?:\/\/[^/]+/.test(session.baseUrl || '')) {
        addResult(results, 'error', 'hostMissing');
        return { ok: false, results: results };
    }
    try {
        const reachable = await checkBoxInfo(session, results);
        if (reachable && await checkLogin(session, results)) {
            const overview = await checkOverview(session, results);
            if (overview) {
                await checkConfiguration(session, results, overview);
            }
        }
    } catch (error) {
        addResult(results, 'error', 'networkError', { message: error.message });
    } finally {
        await session.logout();
    }
    const ok = results.every((result) => result.level !== 'error');
    return { ok: ok, results: results };
}

module.exports = { testConnection };
