'use strict';
// Pure helpers for the FRITZ!Box login (login_sid.lua, version 2).
// No network access here, so everything can be unit-tested directly.

const crypto = require('node:crypto');
const { decodeXmlEntities } = require('./xml');

const INVALID_SID = '0000000000000000';

/**
 * Answer for a PBKDF2 challenge "2$<iter1>$<salt1>$<iter2>$<salt2>" (FRITZ!OS 7.24+).
 * The iteration counts come from the box and must not be hard-coded.
 */
function pbkdf2Response(challenge, password) {
    const parts = challenge.split('$');
    if (parts.length !== 5 || parts[0] !== '2') {
        throw new Error('Unexpected PBKDF2 challenge format');
    }
    const iterations1 = parseInt(parts[1], 10);
    const salt1 = Buffer.from(parts[2], 'hex');
    const iterations2 = parseInt(parts[3], 10);
    const salt2Hex = parts[4];
    const hash1 = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), salt1, iterations1, 32, 'sha256');
    const hash2 = crypto.pbkdf2Sync(hash1, Buffer.from(salt2Hex, 'hex'), iterations2, 32, 'sha256');
    return salt2Hex + '$' + hash2.toString('hex');
}

/**
 * Answer for an old MD5 challenge. The box hashes "<challenge>-<password>" as UTF-16LE;
 * characters above code point 255 are replaced by "." first.
 */
function md5Response(challenge, password) {
    let safePassword = '';
    for (const character of password) {
        safePassword += character.codePointAt(0) > 255 ? '.' : character;
    }
    const digest = crypto.createHash('md5')
        .update(Buffer.from(challenge + '-' + safePassword, 'utf16le'))
        .digest('hex');
    return challenge + '-' + digest;
}

/** Choose PBKDF2 or MD5 depending on the challenge format. */
function loginResponse(challenge, password) {
    if (challenge.startsWith('2$')) {
        return pbkdf2Response(challenge, password);
    }
    return md5Response(challenge, password);
}

/**
 * Text of all elements named `tag` in a small XML document. Namespace prefixes
 * (e.g. "j:Version" in jason_boxinfo.xml) are ignored. Good enough for the tiny,
 * flat documents of the box; not a general XML parser.
 */
function xmlTexts(xml, tag) {
    const pattern = new RegExp('<(?:[\\w-]+:)?' + tag + '(?:\\s[^>]*)?>([^<]*)</(?:[\\w-]+:)?' + tag + '>', 'g');
    const texts = [];
    let match;
    while ((match = pattern.exec(xml)) !== null) {
        texts.push(decodeXmlEntities(match[1].trim()));
    }
    return texts;
}

/** Text of the first element named `tag`, or '' if there is none. */
function xmlText(xml, tag) {
    const texts = xmlTexts(xml, tag);
    return texts.length > 0 ? texts[0] : '';
}


/**
 * Read a <SessionInfo> answer of login_sid.lua.
 * rights: { name: access } with access 1 = read, 2 = read/write.
 */
function parseSessionInfo(xml) {
    const sid = xmlText(xml, 'SID');
    const names = xmlTexts(xml, 'Name');
    const accessValues = xmlTexts(xml, 'Access');
    const rights = {};
    for (let index = 0; index < names.length && index < accessValues.length; index++) {
        rights[names[index]] = parseInt(accessValues[index], 10);
    }
    return {
        sid: sid,
        isValid: sid !== '' && sid !== INVALID_SID,
        challenge: xmlText(xml, 'Challenge'),
        blockTimeSeconds: parseInt(xmlText(xml, 'BlockTime') || '0', 10),
        rights: rights,
        users: xmlTexts(xml, 'User'),
    };
}

module.exports = {
    INVALID_SID,
    pbkdf2Response,
    md5Response,
    loginResponse,
    xmlText,
    xmlTexts,
    parseSessionInfo,
};
