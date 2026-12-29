'use strict';
// "fritz-contact": finds the name for a phone number in the phonebooks of the box.
//  - behind the call monitor: adds names (callerName, calleeName) and contacts (callerContacts, calleeContacts)
//  - payload is a number: answers with name and contacts
// Numbers and names are never written to the log.

const { findClient, handleInput } = require('../lib/node-input');
const { ContactLookup } = require('../lib/telephony');

const DEFAULT_MAX_AGE_MINUTES = 60;

/**
 * True for a call event of the call monitor (or an entry with the same fields). Events of a call
 * that was already running when the call monitor connected have a type, but no numbers.
 */
function isCallEvent(payload) {
    return payload !== null && typeof payload === 'object'
        && ('caller' in payload || 'callee' in payload || typeof payload.type === 'string');
}

module.exports = function (RED) {
    /** The contact node. */
    function FritzContactNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        const client = findClient(RED, node, config);
        if (!client) {
            return;
        }
        const lookup = new ContactLookup({
            client: client,
            phonebookId: config.phonebook,
            countryCode: config.countryCode,
            areaCode: config.areaCode,
            maxAgeMs: (Number(config.maxAge) || DEFAULT_MAX_AGE_MINUTES) * 60000,
        });

        /** Name of the first contact, '' if there is none. */
        function firstName(contacts) {
            return contacts.length > 0 ? contacts[0].name : '';
        }

        /**
         * Add the names to the call event of a message; resolves with the status text.
         * A call must not get lost, so without phonebook the names stay empty.
         */
        async function addNames(msg) {
            const callEvent = msg.payload;
            let callerContacts = [];
            let calleeContacts = [];
            let status = 'notFound';
            try {
                callerContacts = await lookup.find(callEvent.caller);
                calleeContacts = await lookup.find(callEvent.callee);
                status = callerContacts.length + calleeContacts.length > 0 ? 'found' : 'notFound';
            } catch (error) {
                status = 'noPhonebook';
                node.warn(RED._('fritz-contact.errors.noPhonebook', { message: error.message }));
            }
            msg.payload = Object.assign({}, callEvent, {
                callerName: firstName(callerContacts),
                calleeName: firstName(calleeContacts),
                callerContacts: callerContacts,
                calleeContacts: calleeContacts,
            });
            return RED._('fritz-contact.status.' + status);
        }

        handleInput(node, async (msg) => {
            if (isCallEvent(msg.payload)) {
                return addNames(msg);
            }
            if (typeof msg.payload !== 'string' && typeof msg.payload !== 'number') {
                throw new Error(RED._('fritz-contact.errors.invalidInput'));
            }
            const number = String(msg.payload);
            const contacts = await lookup.find(number);
            msg.payload = { number: number, name: firstName(contacts), contacts: contacts };
            return RED._(contacts.length > 0 ? 'fritz-contact.status.found' : 'fritz-contact.status.notFound');
        });
    }

    RED.nodes.registerType('fritz-contact', FritzContactNode);
};
