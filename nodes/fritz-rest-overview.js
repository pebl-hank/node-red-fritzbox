'use strict';
// "fritz-rest-overview": current values of the Smart Home units (temperature, set point,
// comfort/reduced, next switch point, boost/window open, battery, on/off).
//  - one GET /overview per read (needs only the Smart Home right)
//  - on input and/or every N minutes (0 = only on input)
//  - output: one message per unit, msg.payload readable, msg.raw unit, msg.device its device
//  - optional: all values in the global context under a key (object by unit UID)

const { statusTime } = require('../lib/format');
const { readableUnits } = require('../lib/overview');

const FIRST_READ_DELAY_MS = 10000;

module.exports = function (RED) {
    /** The overview node. */
    function FritzRestOverviewNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        node.box = RED.nodes.getNode(config.box);
        node.selectedUnits = Array.isArray(config.units) ? config.units : [];
        node.contextKey = (config.contextKey || '').trim();
        node.isReading = false;
        node.timers = [];
        if (!node.box) {
            node.status({ fill: 'red', shape: 'ring', text: 'fritz-rest-overview.status.noBox' });
            return;
        }
        const session = node.box.getSession();

        /** Read the overview once and send one message per unit. Returns the number of units. */
        async function readOverview(triggerMsg, send) {
            const answer = await session.apiRequest('GET', '/overview');
            if (answer.statusCode !== 200 || !answer.json) {
                throw new Error(RED._('fritz-rest-overview.errors.httpError',
                    { status: answer.statusCode, code: answer.errorCode || '-' }));
            }
            const readAt = new Date().toISOString();
            const units = readableUnits(answer.json, node.selectedUnits);
            const store = {};
            units.forEach((unit) => {
                const message = RED.util.cloneMessage(triggerMsg || {});
                message.topic = unit.values.name || unit.uid;
                message.uid = unit.uid;
                message.payload = unit.values;
                message.raw = unit.raw;
                message.device = unit.device;
                send(message);
                store[unit.uid] = { payload: unit.values, readAt: readAt };
            });
            if (node.contextKey) {
                node.context().global.set(node.contextKey, store);
            }
            return units.length;
        }

        /** Start a read unless one is still running; shows the result as status. */
        function startRead(triggerMsg, send, done) {
            if (node.isReading) {
                done(RED._('fritz-rest-overview.errors.busy'));
                return;
            }
            node.isReading = true;
            node.status({ fill: 'yellow', shape: 'ring', text: 'fritz-rest-overview.status.reading' });
            readOverview(triggerMsg, send).then((count) => {
                node.isReading = false;
                node.status({ fill: 'green', shape: 'dot', text: count + ' · ' + statusTime() });
                done();
            }, (error) => {
                node.isReading = false;
                node.status({ fill: 'red', shape: 'ring', text: 'fritz-rest-overview.status.error' });
                done(error.message);
            });
        }

        node.on('input', (msg, send, done) => startRead(msg, send, done));

        // Regular reads: first one shortly after the start, then every N minutes.
        const intervalMinutes = Number(config.interval) || 0;
        if (intervalMinutes > 0) {
            const timedRead = () => startRead(null, (message) => node.send(message), (error) => {
                if (error) {
                    node.error(error);
                }
            });
            node.timers.push(setTimeout(timedRead, FIRST_READ_DELAY_MS));
            node.timers.push(setInterval(timedRead, intervalMinutes * 60 * 1000));
        }

        node.on('close', () => {
            node.timers.forEach((timer) => clearTimeout(timer));
            node.timers = [];
        });
    }

    RED.nodes.registerType('fritz-rest-overview', FritzRestOverviewNode);
};
