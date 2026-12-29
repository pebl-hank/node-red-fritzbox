'use strict';
// Minimal HTTP client on Node.js built-ins (no runtime dependencies).

const http = require('node:http');
const https = require('node:https');

const DEFAULT_TIMEOUT_MS = 15000;

/**
 * Send one HTTP request and collect the whole answer as text.
 * options: { method, url, headers, body (string), timeoutMs, allowSelfSigned }
 * Resolves with { statusCode, headers, body } for every HTTP status (also 4xx/5xx).
 * Rejects only on network problems or timeout (error.isNetworkError = true).
 */
function sendRequest(options) {
    return new Promise((resolve, reject) => {
        const url = new URL(options.url);
        const transport = url.protocol === 'https:' ? https : http;
        const headers = Object.assign({}, options.headers);
        if (options.body !== undefined) {
            headers['Content-Length'] = Buffer.byteLength(options.body);
        }
        const request = transport.request(url, {
            method: options.method || 'GET',
            headers: headers,
            // The FRITZ!Box uses a self-signed certificate; the user decides whether to accept it.
            rejectUnauthorized: !options.allowSelfSigned,
        }, (response) => {
            const chunks = [];
            response.on('data', (chunk) => chunks.push(chunk));
            response.on('end', () => {
                resolve({
                    statusCode: response.statusCode,
                    headers: response.headers,
                    body: Buffer.concat(chunks).toString('utf8'),
                });
            });
            response.on('error', (error) => reject(markNetworkError(error)));
        });
        request.setTimeout(options.timeoutMs || DEFAULT_TIMEOUT_MS, () => {
            request.destroy(new Error('Timeout after ' + (options.timeoutMs || DEFAULT_TIMEOUT_MS) + ' ms'));
        });
        request.on('error', (error) => reject(markNetworkError(error)));
        if (options.body !== undefined) {
            request.write(options.body);
        }
        request.end();
    });
}

/** Flag an error as network problem, so callers can tell it from HTTP errors. */
function markNetworkError(error) {
    error.isNetworkError = true;
    return error;
}

/** Encode an object as application/x-www-form-urlencoded text. */
function formEncode(fields) {
    return new URLSearchParams(fields).toString();
}

/** Parse JSON text; returns undefined instead of throwing for non-JSON bodies. */
function tryParseJson(text) {
    try {
        return JSON.parse(text);
    } catch (error) {
        return undefined;
    }
}

module.exports = {
    sendRequest,
    formEncode,
    tryParseJson,
};
