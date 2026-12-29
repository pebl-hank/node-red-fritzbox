'use strict';
// TR-064 interface of the FRITZ!Box (SOAP on port 49000 for http, 49443 for https).
//
// Rules:
//  - the box describes its services and actions itself; only those can be called
//  - one request at a time per box: a wrong password causes one failed login, not many
//  - after a rejected login: no further attempt until redeploy (the box may block logins)
//  - only actions that read ("Get…") unless allowWrite is set; resetting is never possible (lib/reset-guard.js)

const { sendRequest } = require('./http');
const { parseChallenge, authorizationHeader } = require('./digest');
const { parseXml, childOf, childrenOf, childText, findAll, escapeXml } = require('./xml');
const { FritzError } = require('./session');
const { isResetAction } = require('./reset-guard');

const HTTP_PORT = 49000;
const HTTPS_PORT = 49443;
const TR064_DESCRIPTION = '/tr64desc.xml';
// Internet gateway services (UPnP/IGD), e.g. the state of the internet connection. Can be switched off in the box.
const IGD_DESCRIPTION = '/igddesc.xml';
const NUMBER_TYPES = ['ui1', 'ui2', 'ui4', 'i1', 'i2', 'i4', 'int'];
const UNKNOWN_ACTION_ERROR = '401';

/** Explanations for error codes of the box that a user can do something about. */
const ERROR_HINTS = {
    401: 'unknown action',
    402: 'invalid arguments',
    606: 'the FRITZ!Box user lacks the right for this action',
    713: 'no entry with this index',
    714: 'no such entry',
    866: 'the box wants a confirmation at the device (second factor), not supported here',
    867: 'confirmation at the device (second factor) is blocked',
    868: 'confirmation at the device (second factor) is busy',
};

/** True for actions that only read: "GetInfo", "X_AVM-DE_GetHostListPath", "X_AVM_DE_GetDNSServer". */
function isReadAction(actionName) {
    return /^(X_(AVM[-_]DE_)?)?Get[A-Z0-9]/.test(actionName);
}

/** "http://192.168.178.1:49000" for the address of the config node; port is optional. */
function tr064Origin(baseUrl, port) {
    const url = new URL(baseUrl);
    const defaultPort = url.protocol === 'https:' ? HTTPS_PORT : HTTP_PORT;
    return url.protocol + '//' + url.hostname + ':' + (Number(port) || defaultPort);
}

/** Services of a description document: [{ type, controlPath, descriptionPath }]. */
function parseServices(xml) {
    return findAll(parseXml(xml), 'service').map((service) => ({
        type: childText(service, 'serviceType'),
        controlPath: childText(service, 'controlURL'),
        descriptionPath: childText(service, 'SCPDURL'),
    }));
}

/** Actions of a service description: [{ name, inputs, outputs }], arguments as { name, dataType, allowedValues }. */
function parseActions(xml) {
    const root = parseXml(xml);
    const variables = new Map();
    for (const variable of childrenOf(childOf(root, 'serviceStateTable'), 'stateVariable')) {
        variables.set(childText(variable, 'name'), {
            dataType: childText(variable, 'dataType'),
            allowedValues: childrenOf(childOf(variable, 'allowedValueList'), 'allowedValue').map((value) => value.text.trim()),
        });
    }
    return childrenOf(childOf(root, 'actionList'), 'action').map((action) => {
        const actionArguments = childrenOf(childOf(action, 'argumentList'), 'argument').map((argument) => Object.assign(
            { name: childText(argument, 'name'), direction: childText(argument, 'direction') },
            variables.get(childText(argument, 'relatedStateVariable')) || { dataType: 'string', allowedValues: [] }));
        return {
            name: childText(action, 'name'),
            inputs: actionArguments.filter((argument) => argument.direction === 'in'),
            outputs: actionArguments.filter((argument) => argument.direction === 'out'),
        };
    });
}

/** Text the box expects for an input value (booleans are 1/0). */
function inputText(argument, value) {
    if (typeof value === 'boolean') {
        return value ? '1' : '0';
    }
    if (typeof value !== 'string' && typeof value !== 'number') {
        throw new FritzError('TR064_ARGUMENTS', 'Value of ' + argument.name + ' must be text, number or true/false');
    }
    return String(value);
}

/** Check the given values against the inputs of the action; returns [{ name, text }] in the right order. */
function checkedInputs(action, values) {
    if (action.inputs.length === 0) {
        return [];   // e.g. the time stamp of an inject node: not needed, ignored
    }
    const given = values !== null && typeof values === 'object' && !Array.isArray(values) ? values : {};
    const names = action.inputs.map((argument) => argument.name);
    const missing = names.filter((name) => given[name] === undefined || given[name] === null);
    const unknown = Object.keys(given).filter((name) => !names.includes(name));
    if (missing.length > 0 || unknown.length > 0) {
        throw new FritzError('TR064_ARGUMENTS', action.name + ' needs exactly these values: ' + names.join(', ')
            + (missing.length > 0 ? '; missing: ' + missing.join(', ') : '')
            + (unknown.length > 0 ? '; unknown: ' + unknown.join(', ') : ''));
    }
    return action.inputs.map((argument) => ({ name: argument.name, text: inputText(argument, given[argument.name]) }));
}

/** SOAP request body for one action. */
function soapEnvelope(serviceType, actionName, inputs) {
    const values = inputs.map((input) => '<' + input.name + '>' + escapeXml(input.text) + '</' + input.name + '>').join('');
    return '<?xml version="1.0" encoding="utf-8"?>'
        + '<s:Envelope s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"'
        + ' xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>'
        + '<u:' + actionName + ' xmlns:u="' + escapeXml(serviceType) + '">' + values + '</u:' + actionName + '>'
        + '</s:Body></s:Envelope>';
}

/** Output value in a handy type: true/false, number or text. */
function outputValue(dataType, text) {
    if (dataType === 'boolean') {
        return text === '1' || text.toLowerCase() === 'true';
    }
    if (NUMBER_TYPES.includes(dataType) && /^-?\d+$/.test(text)) {
        return Number(text);
    }
    return text;
}

/** Output values of a SOAP answer as object. */
function parseSoapResult(xml, action) {
    const answer = findAll(parseXml(xml), action.name + 'Response')[0];
    if (!answer) {
        throw new FritzError('TR064_ANSWER', 'Unexpected answer of the box to ' + action.name);
    }
    const result = {};
    for (const child of answer.children) {
        const output = action.outputs.find((argument) => argument.name === child.name);
        result[child.name] = outputValue(output ? output.dataType : 'string', child.text.trim());
    }
    return result;
}

/** Error for an answer other than HTTP 200; reads code and text of the SOAP fault if there is one. */
function soapError(response, actionName) {
    let code = '';
    let description = '';
    try {
        const root = parseXml(response.body);
        const codeElement = findAll(root, 'errorCode')[0];
        const descriptionElement = findAll(root, 'errorDescription')[0];
        code = codeElement ? codeElement.text.trim() : '';
        description = descriptionElement ? descriptionElement.text.trim() : '';
    } catch (error) {
        // No XML (e.g. an HTML error page): the HTTP status has to do.
    }
    const reason = ERROR_HINTS[code] || description || 'HTTP ' + response.statusCode;
    return new FritzError('TR064_ERROR', actionName + ' failed: ' + reason + (code ? ' (error ' + code + ')' : ''),
        { errorCode: code ? Number(code) : undefined, statusCode: response.statusCode });
}

class Tr064Client {
    /**
     * options: { baseUrl, port, username, password, allowSelfSigned, timeoutMs, allowWrite,
     *            otherLoginError (optional function: error of an already rejected login with the same user) }
     */
    constructor(options) {
        this.baseUrl = options.baseUrl;
        this.port = options.port;
        this.username = options.username || '';
        this.password = options.password || '';
        this.allowSelfSigned = Boolean(options.allowSelfSigned);
        this.timeoutMs = options.timeoutMs;
        this.allowWrite = Boolean(options.allowWrite);
        this.otherLoginError = options.otherLoginError || (() => null);
        this.challenge = null;         // digest challenge of the last successful login, reused
        this.challengeUses = 0;
        this.loginStopError = null;
        this.closed = false;
        this.lastRequest = Promise.resolve();
        this.forgetDescriptions();
    }

    /** Read the descriptions again with the next call (they change with FRITZ!OS updates). */
    forgetDescriptions() {
        this.servicesPromise = null;
        this.actionPromises = new Map();   // service type -> promise of its actions
    }

    /** Run the task after all earlier ones, so requests never overlap. */
    enqueue(task) {
        const result = this.lastRequest.then(() => {
            if (this.closed) {
                throw new FritzError('CLOSED', 'Connection is closed');
            }
            return task();
        });
        this.lastRequest = result.catch(() => {});
        return result;
    }

    /** One HTTP request to the box, always to the configured address. */
    async send(method, path, headers, body) {
        try {
            return await sendRequest({
                method: method,
                url: tr064Origin(this.baseUrl, this.port) + path,
                headers: headers,
                body: body,
                timeoutMs: this.timeoutMs,
                allowSelfSigned: this.allowSelfSigned,
            });
        } catch (error) {
            throw new FritzError('NETWORK', error.message);
        }
    }

    /** GET without login. The path may be a full URL from the box, only its path is used. */
    async getDocument(pathOrUrl) {
        const url = new URL(pathOrUrl, 'http://box.invalid');
        const response = await this.enqueue(() => this.send('GET', url.pathname + url.search));
        if (response.statusCode !== 200) {
            // No path in the text: it may contain a session ID.
            throw new FritzError('TR064_DOCUMENT', 'Document not available from the box (HTTP ' + response.statusCode + ')',
                { statusCode: response.statusCode });
        }
        return response.body;
    }

    /** Keep a promise only while it works, so that a failed attempt can be repeated. */
    static forgetOnError(promise, forget) {
        promise.catch(forget);
        return promise;
    }

    /** All services of the box: [{ type, controlPath, descriptionPath }]. */
    getServices() {
        if (!this.servicesPromise) {
            this.servicesPromise = Tr064Client.forgetOnError(this.loadServices(), () => { this.servicesPromise = null; });
        }
        return this.servicesPromise;
    }

    /** Read both description documents; the second one is optional. */
    async loadServices() {
        const services = parseServices(await this.getDocument(TR064_DESCRIPTION));
        try {
            services.push(...parseServices(await this.getDocument(IGD_DESCRIPTION)));
        } catch (error) {
            if (error.code === 'NETWORK' || error.code === 'CLOSED') {
                throw error;
            }
            // Not offered by this box: the TR-064 services are enough.
        }
        return services;
    }

    /** Service by full type or by its short form, e.g. "Hosts:1". */
    async findService(name) {
        const services = await this.getServices();
        const service = services.find((entry) => entry.type === name || entry.type.endsWith(':service:' + name));
        if (!service) {
            throw new FritzError('TR064_UNKNOWN_SERVICE', 'The box does not offer the service ' + name);
        }
        return service;
    }

    /** Actions of a service: [{ name, inputs, outputs }]. */
    async getActions(serviceName) {
        const service = await this.findService(serviceName);
        if (!this.actionPromises.has(service.type)) {
            const promise = this.getDocument(service.descriptionPath).then(parseActions);
            this.actionPromises.set(service.type,
                Tr064Client.forgetOnError(promise, () => this.actionPromises.delete(service.type)));
        }
        return this.actionPromises.get(service.type);
    }

    /** Refuse resets and, without permission, everything that is not plain reading. */
    checkAllowed(actionName) {
        if (isResetAction(actionName)) {
            throw new FritzError('RESET_BLOCKED', actionName + ' is never possible with this palette');
        }
        if (!this.allowWrite && !isReadAction(actionName)) {
            throw new FritzError('READ_ONLY',
                actionName + ' may change something: allow TR-064 changes in the config node first');
        }
    }

    /** Call an action, e.g. call('Hosts:1', 'GetHostNumberOfEntries', {}). Resolves with the output values. */
    async call(serviceName, actionName, values) {
        this.checkAllowed(actionName);
        const service = await this.findService(serviceName);
        const action = (await this.getActions(serviceName)).find((entry) => entry.name === actionName);
        if (!action) {
            throw new FritzError('TR064_UNKNOWN_ACTION', 'The service ' + serviceName + ' has no action ' + actionName);
        }
        const body = soapEnvelope(service.type, action.name, checkedInputs(action, values));
        const headers = {
            'Content-Type': 'text/xml; charset="utf-8"',
            'SOAPAction': '"' + service.type + '#' + action.name + '"',
        };
        const controlPath = new URL(service.controlPath, 'http://box.invalid').pathname;
        const response = await this.enqueue(() => this.sendWithLogin('POST', controlPath, headers, body));
        if (response.statusCode !== 200) {
            const error = soapError(response, action.name);
            if (String(error.errorCode) === UNKNOWN_ACTION_ERROR || response.statusCode === 404) {
                this.forgetDescriptions();
            }
            throw error;
        }
        return parseSoapResult(response.body, action);
    }

    /**
     * Send a request and log in if the box asks for it. An expired challenge is renewed once;
     * a rejected answer to a fresh challenge means wrong user or password and stops further logins.
     */
    async sendWithLogin(method, path, headers, body) {
        if (this.loginStopError) {
            throw this.loginStopError;
        }
        let response = this.challenge
            ? await this.sendWithDigest(method, path, headers, body)
            : await this.send(method, path, headers, body);
        if (response.statusCode !== 401) {
            return response;   // no login needed, or the known challenge is still good
        }
        this.useNewChallenge(response);
        response = await this.sendWithDigest(method, path, headers, body);
        if (response.statusCode === 401) {
            this.challenge = null;
            this.stopLogin(new FritzError('LOGIN_FAILED', 'TR-064 login rejected (user or password wrong, or access for apps'
                + ' switched off in the box); no further attempt until redeploy'));
        }
        return response;
    }

    /** Take over the challenge of a 401 answer. Stops if a login is not possible or not sensible. */
    useNewChallenge(response) {
        this.challenge = null;
        const otherError = this.otherLoginError();
        if (otherError) {
            throw otherError;   // same user and password were just rejected: do not fail a second time
        }
        if (!this.password) {
            throw new FritzError('NO_PASSWORD', 'No password set in the config node');
        }
        const challenge = parseChallenge(response.headers['www-authenticate']);
        if (!challenge) {
            throw new FritzError('TR064_LOGIN_METHOD', 'The box asks for an unknown kind of login');
        }
        this.challenge = challenge;
        this.challengeUses = 0;
    }

    /** Send a request with the digest answer to the current challenge. */
    sendWithDigest(method, path, headers, body) {
        this.challengeUses += 1;
        const authorization = authorizationHeader(this.challenge, {
            method: method, path: path, username: this.username, password: this.password, count: this.challengeUses,
        });
        return this.send(method, path, Object.assign({ 'Authorization': authorization }, headers), body);
    }

    /** Remember a rejected login, so no further attempt is made, and throw it. */
    stopLogin(error) {
        this.loginStopError = error;
        throw error;
    }

    /** Refuse further requests. There is no login session to end. */
    close() {
        this.closed = true;
    }
}

module.exports = { Tr064Client, tr064Origin, isReadAction, parseServices, parseActions };
