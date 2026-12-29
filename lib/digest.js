'use strict';
// HTTP digest authentication (RFC 2617 / RFC 7616), as used by the TR-064 interface.
// The password itself is never sent, only a hash over it. No network access here.

const crypto = require('node:crypto');

const HASH_BY_ALGORITHM = { 'MD5': 'md5', 'SHA-256': 'sha256' };

/** Read a "WWW-Authenticate: Digest …" header. Returns null if it is missing or unsupported. */
function parseChallenge(header) {
    if (!/^\s*Digest\s/i.test(header || '')) {
        return null;
    }
    const fields = {};
    for (const match of header.replace(/^\s*Digest\s+/i, '').matchAll(/([\w-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g)) {
        fields[match[1].toLowerCase()] = match[2] !== undefined ? match[2].replace(/\\(.)/g, '$1') : match[3];
    }
    const algorithm = (fields.algorithm || 'MD5').toUpperCase();
    const qualities = (fields.qop || '').split(',').map((text) => text.trim());
    const hasUsableQuality = fields.qop === undefined || qualities.includes('auth');
    if (!fields.nonce || !HASH_BY_ALGORITHM[algorithm] || !hasUsableQuality) {
        return null;
    }
    return {
        realm: fields.realm || '',
        nonce: fields.nonce,
        opaque: fields.opaque,
        algorithm: algorithm,
        sendAlgorithm: fields.algorithm !== undefined,
        usesQuality: fields.qop !== undefined,
        stale: String(fields.stale).toLowerCase() === 'true',
    };
}

/** Quoted header value; quotes and backslashes are escaped. */
function quoted(text) {
    return '"' + String(text).replace(/(["\\])/g, '\\$1') + '"';
}

/**
 * Value of the "Authorization" header.
 * request: { method, path, username, password, count (uses of this nonce, from 1), clientNonce (tests only) }
 */
function authorizationHeader(challenge, request) {
    const hash = (text) => crypto.createHash(HASH_BY_ALGORITHM[challenge.algorithm]).update(text, 'utf8').digest('hex');
    const secret = hash(request.username + ':' + challenge.realm + ':' + request.password);
    const target = hash(request.method + ':' + request.path);
    const parts = [
        'username=' + quoted(request.username),
        'realm=' + quoted(challenge.realm),
        'nonce=' + quoted(challenge.nonce),
        'uri=' + quoted(request.path),
    ];
    if (challenge.usesQuality) {
        const count = request.count.toString(16).padStart(8, '0');
        const clientNonce = request.clientNonce || crypto.randomBytes(8).toString('hex');
        const response = hash([secret, challenge.nonce, count, clientNonce, 'auth', target].join(':'));
        parts.push('qop=auth', 'nc=' + count, 'cnonce=' + quoted(clientNonce), 'response=' + quoted(response));
    } else {
        parts.push('response=' + quoted(hash([secret, challenge.nonce, target].join(':'))));
    }
    if (challenge.sendAlgorithm) {
        parts.push('algorithm=' + challenge.algorithm);
    }
    if (challenge.opaque !== undefined) {
        parts.push('opaque=' + quoted(challenge.opaque));
    }
    // Node.js sends header characters as single bytes: umlauts in the user name go out as UTF-8.
    return Buffer.from('Digest ' + parts.join(', '), 'utf8').toString('latin1');
}

module.exports = { parseChallenge, authorizationHeader };
