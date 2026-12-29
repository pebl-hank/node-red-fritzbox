'use strict';
// "fritz-calllist": reads the call list of the box as a list of readable entries.

const { findClient, handleInput } = require('../lib/node-input');
const { readCallList } = require('../lib/telephony');

module.exports = function (RED) {
    /** The call list node. Empty fields can be filled by msg.days and msg.max. */
    function FritzCalllistNode(config) {
        RED.nodes.createNode(this, config);
        const client = findClient(RED, this, config);
        if (!client) {
            return;
        }
        handleInput(this, async (msg) => {
            msg.payload = await readCallList(client, { days: config.days || msg.days, max: config.max || msg.max });
            return String(msg.payload.length);
        });
    }

    RED.nodes.registerType('fritz-calllist', FritzCalllistNode);
};
