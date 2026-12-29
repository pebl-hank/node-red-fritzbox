'use strict';
// Call list and phonebooks of the FRITZ!Box (TR-064 service X_AVM-DE_OnTel, right "phone").
// The box answers with the address of an XML document, which is then loaded.
// Numbers and names are personal data: never write them to the log.

const { FritzError } = require('./session');
const { parseXml, childOf, childrenOf, childText, findAll } = require('./xml');

const SERVICE = 'X_AVM-DE_OnTel:1';

/** Names of the call types; the first three are the same as in the call monitor. */
const CALL_TYPES = {
    1: 'INBOUND',
    2: 'MISSED',
    3: 'OUTBOUND',
    9: 'INBOUND_ACTIVE',
    10: 'REJECTED',
    11: 'OUTBOUND_ACTIVE',
};
const OUTGOING_TYPES = ['OUTBOUND', 'OUTBOUND_ACTIVE'];

/** Minutes of a duration "h:mm" (the box rounds up). */
function durationMinutes(text) {
    const match = /^(\d+):(\d{1,2})$/.exec(text);
    return match ? Number(match[1]) * 60 + Number(match[2]) : 0;
}

/** Entries of a call list document, newest first (order of the box). */
function parseCallList(xml) {
    return childrenOf(parseXml(xml), 'Call').map((call) => {
        const type = CALL_TYPES[childText(call, 'Type')] || 'UNKNOWN';
        const isOutgoing = OUTGOING_TYPES.includes(type);
        return {
            id: childText(call, 'Id'),
            type: type,
            timestamp: childText(call, 'Date'),
            caller: childText(call, 'Caller'),
            callee: childText(call, 'Called'),
            name: childText(call, 'Name'),
            ownNumber: childText(call, isOutgoing ? 'CallerNumber' : 'CalledNumber'),
            numberType: childText(call, 'Numbertype'),
            device: childText(call, 'Device'),
            extension: childText(call, 'Port'),
            durationMinutes: durationMinutes(childText(call, 'Duration')),
            messagePath: childText(call, 'Path'),
        };
    });
}

/** Door phone of a contact: { videoUrl, openKey }, or null if it has none. */
function parseDoorPhone(telephony) {
    const doorPhone = childOf(telephony, 'doorphone');
    return doorPhone ? { videoUrl: childText(doorPhone, 'videoURL'), openKey: childText(doorPhone, 'openkey') } : null;
}

/** One contact of a phonebook document. */
function parseContact(contact, phonebook) {
    const telephony = childOf(contact, 'telephony');
    return {
        name: childText(childOf(contact, 'person'), 'realName'),
        numbers: childrenOf(telephony, 'number').map((number) => ({
            number: number.text.trim(),
            type: number.attributes.type || '',
            isPreferred: number.attributes.prio === '1',
            quickDial: number.attributes.quickdial || '',
            vanity: number.attributes.vanity || '',
        })),
        emails: findAll(contact, 'email').map((email) => email.text.trim()),
        isImportant: childText(contact, 'category') === '1',
        imagePath: childText(childOf(contact, 'person'), 'imageURL'),
        doorPhone: parseDoorPhone(telephony),
        uniqueId: childText(contact, 'uniqueid'),
        phonebookId: phonebook.id,
        phonebookName: phonebook.name,
    };
}

/** All contacts of a phonebook document. */
function parsePhonebook(xml, phonebook) {
    return findAll(parseXml(xml), 'contact').map((contact) => parseContact(contact, phonebook));
}

/** Read the call list. options: { days, max }, 0 or empty = everything. */
async function readCallList(client, options) {
    const answer = await client.call(SERVICE, 'GetCallList', {});
    if (!answer.NewCallListURL) {
        throw new FritzError('CALL_LIST_OFF', 'The call list is switched off in the box');
    }
    const url = new URL(answer.NewCallListURL, 'http://box.invalid');
    for (const name of ['days', 'max']) {
        if (Number(options[name]) > 0) {
            url.searchParams.set(name, String(Math.floor(Number(options[name]))));
        }
    }
    return parseCallList(await client.getDocument(url.href));
}

/** Read one phonebook, or all if id is empty. Resolves with the list of contacts. */
async function readPhonebook(client, id) {
    let ids = [String(id === undefined || id === null ? '' : id).trim()];
    if (ids[0] === '') {
        const answer = await client.call(SERVICE, 'GetPhonebookList', {});
        ids = answer.NewPhonebookList.split(',').map((text) => text.trim()).filter((text) => text !== '');
    }
    const contacts = [];
    for (const phonebookId of ids) {
        const answer = await client.call(SERVICE, 'GetPhonebook', { NewPhonebookID: phonebookId });
        const xml = await client.getDocument(answer.NewPhonebookURL);
        contacts.push(...parsePhonebook(xml, { id: phonebookId, name: answer.NewPhonebookName }));
    }
    return contacts;
}

/**
 * Number in international form ("+4930…"), so that different spellings can be compared.
 * Assumes the prefixes 00 (abroad) and 0 (other area), as in Germany, Austria and Switzerland.
 * Internal numbers ("**620") stay as they are; '' for something that is no phone number.
 */
function normalizeNumber(number, options) {
    const countryCode = String(options.countryCode || '').replace(/\D/g, '').replace(/^00/, '');
    const areaCode = String(options.areaCode || '').replace(/\D/g, '').replace(/^0/, '');
    let text = String(number || '').replace(/\s/g, '');
    if (text.includes('@')) {
        return '';
    }
    text = text.replace(/^[*#]\d\d#(?=[+\d])/, '');   // "*31#0123": hide or show the own number
    if (text.startsWith('*')) {
        return text;
    }
    const isInternational = text.startsWith('+') || text.startsWith('00');
    const digits = (isInternational ? text.replace('(0)', '') : text).replace(/\D/g, '');
    if (digits === '') {
        return '';
    }
    if (isInternational) {
        return '+' + digits.replace(/^00/, '');
    }
    if (digits.startsWith('0')) {
        return '+' + countryCode + digits.substring(1);
    }
    return areaCode ? '+' + countryCode + areaCode + digits : digits;
}

/** Finds contacts by number. Keeps the phonebook in memory, so that not every call asks the box. */
class ContactLookup {
    /** options: { client, phonebookId ('' = all), countryCode, areaCode, maxAgeMs } */
    constructor(options) {
        this.client = options.client;
        this.phonebookId = options.phonebookId;
        this.numberOptions = { countryCode: options.countryCode, areaCode: options.areaCode };
        this.maxAgeMs = options.maxAgeMs;
        this.contactsByNumber = null;
        this.loadedAt = 0;
        this.loadPromise = null;
    }

    /** Contacts with this number (usually none or one). */
    async find(number) {
        const wanted = normalizeNumber(number, this.numberOptions);
        if (wanted === '') {
            return [];
        }
        await this.refreshIfOld();
        return structuredClone(this.contactsByNumber.get(wanted) || []);
    }

    /** Load the phonebook if needed. If that fails, an older copy is still better than nothing. */
    async refreshIfOld() {
        if (this.contactsByNumber && Date.now() - this.loadedAt < this.maxAgeMs) {
            return;
        }
        if (!this.loadPromise) {
            this.loadPromise = this.load().finally(() => { this.loadPromise = null; });
        }
        try {
            await this.loadPromise;
        } catch (error) {
            if (!this.contactsByNumber) {
                throw error;
            }
        }
    }

    /** Read the phonebook and sort the contacts by number. */
    async load() {
        const contactsByNumber = new Map();
        for (const contact of await readPhonebook(this.client, this.phonebookId)) {
            const numbers = new Set(contact.numbers.map((entry) => normalizeNumber(entry.number, this.numberOptions)));
            for (const number of numbers) {
                contactsByNumber.set(number, (contactsByNumber.get(number) || []).concat(contact));
            }
        }
        this.contactsByNumber = contactsByNumber;
        this.loadedAt = Date.now();
    }
}

module.exports = {
    parseCallList, parsePhonebook, readCallList, readPhonebook, normalizeNumber, ContactLookup,
};
