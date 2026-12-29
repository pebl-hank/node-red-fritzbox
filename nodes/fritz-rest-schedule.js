'use strict';
// "fritz-rest-schedule": reads the weekly schedules of thermostats and switchable sockets.
//  - on input and/or every N minutes (0 = only on input)
//  - output 1: one message per unit, msg.payload readable, msg.raw unchanged answer of the box
//  - output 2: only units whose schedule changed since the last read (msg.previous = old one)
//  - optional: msg.statistics (temperature history etc.) from the same answer, no extra request
//  - optional: all schedules stored in the global context under a key (object by unit UID)
// Read-only: one GET /overview/units (when no units are selected) and one GET per unit.

const { statusTime } = require('../lib/format');
const { readableSchedule, scheduleFingerprint, hasWeeklySchedule } = require('../lib/schedule');
const { NO_RIGHTS_ERROR_CODE } = require('../lib/session');
const { readableStatistics } = require('../lib/statistics');

const FIRST_READ_DELAY_MS = 10000;

module.exports = function (RED) {
    /** The schedule node. */
    function FritzRestScheduleNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        node.box = RED.nodes.getNode(config.box);
        node.selectedUnits = Array.isArray(config.units) ? config.units : [];
        node.contextKey = (config.contextKey || '').trim();
        // Older nodes without the option: statistics on (they come with the same answer anyway).
        node.includeStatistics = config.statistics !== false;
        node.previousByUid = {};
        node.isReading = false;
        node.timers = [];
        if (!node.box) {
            node.status({ fill: 'red', shape: 'ring', text: 'fritz-rest-schedule.status.noBox' });
            return;
        }
        const session = node.box.getSession();

        /** UIDs to read: the selection, or all units with a timer from the overview. */
        async function unitUidsToRead() {
            if (node.selectedUnits.length > 0) {
                return node.selectedUnits;
            }
            const answer = await session.apiRequest('GET', '/overview/units');
            if (answer.statusCode !== 200 || !Array.isArray(answer.json)) {
                throw new Error(RED._('fritz-rest-schedule.errors.httpError',
                    { status: answer.statusCode, code: answer.errorCode || '-', path: '/overview/units' }));
            }
            return answer.json.filter(hasWeeklySchedule).map((unit) => unit.UID);
        }

        /** Read one unit; returns { schedule, raw } or throws with a readable message. */
        async function readUnit(uid) {
            const path = '/configuration/units/' + encodeURIComponent(uid);
            const answer = await session.apiRequest('GET', path);
            if (answer.statusCode === 200 && answer.json) {
                return { schedule: readableSchedule(answer.json), raw: answer.json };
            }
            const key = answer.errorCode === NO_RIGHTS_ERROR_CODE ? 'noRights' : 'httpError';
            const error = new Error(RED._('fritz-rest-schedule.errors.' + key,
                { status: answer.statusCode, code: answer.errorCode || '-', path: path }));
            error.statusKey = key;
            throw error;
        }

        /** Send the result of one unit and remember it; sends to output 2 if it changed. */
        function handleUnitResult(uid, result, triggerMsg, send, store) {
            const fingerprint = scheduleFingerprint(result.raw);
            const previous = node.previousByUid[uid];
            const message = RED.util.cloneMessage(triggerMsg || {});
            message.topic = result.schedule.name || uid;
            message.uid = uid;
            message.payload = result.schedule;
            message.raw = result.raw;
            if (node.includeStatistics) {
                message.statistics = readableStatistics(result.raw.statistics, Date.now());
            }
            let changeMessage = null;
            if (previous && previous.fingerprint !== fingerprint) {
                changeMessage = RED.util.cloneMessage(message);
                changeMessage.previous = previous.schedule;
            }
            node.previousByUid[uid] = { fingerprint: fingerprint, schedule: result.schedule };
            store[uid] = { payload: result.schedule, statistics: message.statistics, raw: result.raw, readAt: new Date().toISOString() };
            send([message, changeMessage]);
        }

        /** One complete read of all units, one after the other (gentle on the box). */
        async function readAll(triggerMsg, send) {
            const uids = await unitUidsToRead();
            const store = {};
            const errors = [];
            for (const uid of uids) {
                try {
                    handleUnitResult(uid, await readUnit(uid), triggerMsg, send, store);
                } catch (error) {
                    errors.push(error);
                }
            }
            if (node.contextKey) {
                const stored = Object.assign({}, node.context().global.get(node.contextKey) || {}, store);
                node.context().global.set(node.contextKey, stored);
            }
            return { count: Object.keys(store).length, total: uids.length, errors: errors };
        }

        /** Start a read unless one is still running; shows the result as status. */
        function startRead(triggerMsg, send, done) {
            if (node.isReading) {
                done(RED._('fritz-rest-schedule.errors.busy'));
                return;
            }
            node.isReading = true;
            node.status({ fill: 'yellow', shape: 'ring', text: 'fritz-rest-schedule.status.reading' });
            readAll(triggerMsg, send).then((summary) => {
                node.isReading = false;
                if (summary.errors.length === 0) {
                    node.status({ fill: 'green', shape: 'dot', text: summary.count + ' · ' + statusTime() });
                    done();
                    return;
                }
                const firstError = summary.errors[0];
                const statusText = firstError.statusKey === 'noRights'
                    ? 'fritz-rest-schedule.status.noRights'
                    : summary.count + '/' + summary.total + ' · ' + statusTime();
                node.status({ fill: 'red', shape: 'dot', text: statusText });
                done(firstError.message);
            }, (error) => {
                node.isReading = false;
                node.status({ fill: 'red', shape: 'ring', text: 'fritz-rest-schedule.status.error' });
                done(error.message);
            });
        }

        node.on('input', (msg, send, done) => startRead(msg, send, done));

        // Regular reads: first one shortly after the start, then every N minutes.
        const intervalMinutes = Number(config.interval) || 0;
        if (intervalMinutes > 0) {
            const timedRead = () => startRead(null, (messages) => node.send(messages), (error) => {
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

    RED.nodes.registerType('fritz-rest-schedule', FritzRestScheduleNode);
};
