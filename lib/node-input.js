'use strict';
// What the nodes using the TR-064 interface have in common: find the box, run the work for each
// message, show the result as node status and hand errors to the catch node.

const { statusTime } = require('./format');

/** TR-064 client of the chosen config node; shows a status and returns null if there is none. */
function findClient(RED, node, config) {
    const box = RED.nodes.getNode(config.box);
    if (!box || typeof box.getTr064 !== 'function') {
        node.status({ fill: 'red', shape: 'ring', text: node.type + '.status.noBox' });
        return null;
    }
    return box.getTr064();
}

/**
 * Run work(msg) for every message and send the message on.
 * work changes the message and resolves with a short text for the status.
 */
function handleInput(node, work) {
    node.on('input', async (msg, send, done) => {
        node.status({ fill: 'yellow', shape: 'ring', text: node.type + '.status.asking' });
        try {
            const statusText = await work(msg);
            node.status({ fill: 'green', shape: 'dot', text: statusText + ' · ' + statusTime() });
        } catch (error) {
            node.status({ fill: 'red', shape: 'ring', text: node.type + '.status.error' });
            msg.errorCode = error.errorCode;
            done(error.message);
            return;
        }
        send(msg);
        done();
    });
}

module.exports = { findClient, handleInput };
