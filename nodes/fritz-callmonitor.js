'use strict';
// "fritz-callmonitor": one message per call event (incoming, outgoing, answered, ended).
//  - listens only, no input, never changes anything
//  - uses only the address of the FRITZ!Box config node; user and password are not needed
//  - reconnects by itself after a restart of the box
//  - payload has the same fields as the node "fritzbox-callmonitor" of node-red-contrib-fritz
// Phone numbers are never written to the log.

const { CallMonitor, DEFAULT_PORT } = require('../lib/call-monitor');
const { statusTime } = require('../lib/format');

/** Host name or IP address without protocol and port, or '' if there is none. */
function hostFromBaseUrl(baseUrl) {
    try {
        // IPv6 addresses are in brackets in a URL, but not for a TCP connection.
        return new URL(baseUrl).hostname.replace(/^\[|\]$/g, '');
    } catch (error) {
        return '';
    }
}

module.exports = function (RED) {
    /** The call monitor node. */
    function FritzCallmonitorNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        node.box = RED.nodes.getNode(config.box);
        const host = node.box ? hostFromBaseUrl(node.box.getSession().baseUrl) : '';
        if (!host) {
            node.status({ fill: 'red', shape: 'ring', text: 'fritz-callmonitor.status.noBox' });
            return;
        }
        const port = Number(config.port) || DEFAULT_PORT;
        const monitor = new CallMonitor({ host: host, port: port });

        monitor.on('connected', () => {
            node.status({ fill: 'green', shape: 'dot', text: 'fritz-callmonitor.status.connected' });
        });

        monitor.on('call', (call) => {
            node.status({ fill: 'green', shape: 'dot', text: call.type + ' · ' + statusTime() });
            node.send({ topic: config.topic || '', payload: call });
        });

        monitor.on('disconnected', (event) => {
            node.status({ fill: 'red', shape: 'ring', text: 'fritz-callmonitor.status.disconnected' });
            if (!event.isFirstFailure) {
                return;   // still the same outage: do not fill the log
            }
            const isRefused = event.error && event.error.code === 'ECONNREFUSED';
            const message = event.error ? event.error.message : RED._('fritz-callmonitor.errors.closedByBox');
            node.error(RED._('fritz-callmonitor.errors.' + (isRefused ? 'refused' : 'disconnected'), { message: message }));
        });

        node.on('close', () => monitor.close());

        node.status({ fill: 'yellow', shape: 'ring', text: 'fritz-callmonitor.status.connecting' });
        monitor.connect();
    }

    RED.nodes.registerType('fritz-callmonitor', FritzCallmonitorNode);
};

module.exports.hostFromBaseUrl = hostFromBaseUrl;
