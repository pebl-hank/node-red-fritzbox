'use strict';
// "fritz-phonebook": reads one phonebook of the box, or all of them, as a list of contacts.

const { findClient, handleInput } = require('../lib/node-input');
const { readPhonebook } = require('../lib/telephony');

module.exports = function (RED) {
    /** The phonebook node. */
    function FritzPhonebookNode(config) {
        RED.nodes.createNode(this, config);
        const client = findClient(RED, this, config);
        if (!client) {
            return;
        }
        handleInput(this, async (msg) => {
            msg.payload = await readPhonebook(client, config.phonebook);
            return String(msg.payload.length);
        });
    }

    RED.nodes.registerType('fritz-phonebook', FritzPhonebookNode);
};
