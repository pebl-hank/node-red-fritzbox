'use strict';
// Call monitor of the FRITZ!Box: a plain TCP connection (port 1012, no login) on which the box
// sends one text line per call event. We only listen, nothing is ever sent to the box.
//
// Lines (fields separated by ";", the first one is the time as "DD.MM.YY HH:MM:SS"):
//   time;RING;id;caller;callee;line;                  incoming call
//   time;CALL;id;extension;caller;callee;line;        outgoing call
//   time;CONNECT;id;extension;number;                 call answered
//   time;DISCONNECT;id;seconds;                       call ended
//
// Phone numbers are personal data: never write a line or number to the log.

const EventEmitter = require('node:events');
const net = require('node:net');

const DEFAULT_PORT = 1012;
const CONNECT_TIMEOUT_MS = 15000;
// Keepalive probes notice a box that vanished without closing the connection.
const KEEP_ALIVE_MS = 60000;
// Waiting time before a new attempt: 5 s, 10 s, 20 s, ... up to 5 minutes.
const FIRST_RETRY_MS = 5000;
const MAX_RETRY_MS = 5 * 60 * 1000;
// Only a connection that lasted this long resets the waiting time.
const STABLE_CONNECTION_MS = 60000;
// Real lines are far shorter; protects the memory if something else answers on this port.
const MAX_LINE_LENGTH = 10000;

/** Type of the final event, depending on what happened to the call before. */
const END_TYPE_AFTER = {
    INBOUND: 'MISSED',
    OUTBOUND: 'UNREACHED',
    CONNECT: 'DISCONNECT',
};

/**
 * Turns the lines of the box into readable events. Remembers each running call, because the
 * box names caller and callee only at the start of a call.
 */
class CallTracker {
    constructor() {
        this.callsById = new Map();
    }

    /** Forget all running calls (after a lost connection their end may have been missed). */
    clear() {
        this.callsById.clear();
    }

    /**
     * Event for one line: { type, id, timestamp, caller, callee, extension, duration }, all texts,
     * only the known fields. Returns null for lines that are no call event.
     */
    handleLine(line) {
        const fields = line.split(';');
        const [timestamp, keyword, id] = fields;
        const details = this.eventDetails(keyword, id, fields);
        if (!details) {
            return null;
        }
        const call = Object.assign({}, this.callsById.get(id), { id: id, timestamp: timestamp }, details);
        if (keyword === 'DISCONNECT') {
            this.callsById.delete(id);
        } else {
            this.callsById.set(id, call);
        }
        return Object.assign({}, call);
    }

    /** The fields an event line adds to the call, or null for an unknown or incomplete line. */
    eventDetails(keyword, id, fields) {
        if (!id) {
            return null;
        }
        switch (keyword) {
        case 'RING':
            return { type: 'INBOUND', caller: fields[3], callee: fields[4] };
        case 'CALL':
            return { type: 'OUTBOUND', extension: fields[3], caller: fields[4], callee: fields[5] };
        case 'CONNECT':
            return { type: 'CONNECT', extension: fields[3] };
        case 'DISCONNECT': {
            const callBefore = this.callsById.get(id) || {};
            // Unknown call: the connection started in the middle of it.
            return { type: END_TYPE_AFTER[callBefore.type] || 'DISCONNECT', duration: fields[3] };
        }
        default:
            return null;
        }
    }
}

/**
 * Keeps the connection to the call monitor of one box and reconnects by itself.
 * Events:
 *   "call"          event object of CallTracker
 *   "connected"
 *   "disconnected"  { error (or undefined), retryMs, isFirstFailure }
 * isFirstFailure is true once per outage, so that callers do not log every attempt.
 */
class CallMonitor extends EventEmitter {
    /** options: { host, port, firstRetryMs, maxRetryMs, stableConnectionMs } */
    constructor(options) {
        super();
        this.host = options.host;
        this.port = options.port || DEFAULT_PORT;
        this.firstRetryMs = options.firstRetryMs || FIRST_RETRY_MS;
        this.maxRetryMs = options.maxRetryMs || MAX_RETRY_MS;
        this.stableConnectionMs = options.stableConnectionMs || STABLE_CONNECTION_MS;
        this.nextRetryMs = this.firstRetryMs;
        this.tracker = new CallTracker();
        this.socket = null;
        this.retryTimer = null;
        this.isInOutage = false;
        this.closed = false;
    }

    /** Open the connection; on failure or loss it is opened again after a waiting time. */
    connect() {
        let lastError;
        let connectedAt = null;
        let unfinishedLine = '';
        const socket = net.connect({ host: this.host, port: this.port });
        this.socket = socket;
        socket.setEncoding('utf8');

        // This timeout only covers connecting: later the box may be silent for days.
        socket.setTimeout(CONNECT_TIMEOUT_MS, () => socket.destroy(new Error('Timeout while connecting')));
        socket.on('connect', () => {
            socket.setTimeout(0);
            socket.setKeepAlive(true, KEEP_ALIVE_MS);
            connectedAt = Date.now();
            this.isInOutage = false;
            this.emit('connected');
        });
        socket.on('data', (text) => {
            // One packet may contain several lines or only a part of one.
            const lines = (unfinishedLine + text).split(/\r?\n/);
            unfinishedLine = lines.pop();
            lines.forEach((line) => this.handleLine(line));
            if (unfinishedLine.length > MAX_LINE_LENGTH) {
                socket.destroy(new Error('Unexpected data, not a call monitor'));
            }
        });
        socket.on('error', (error) => { lastError = error; });
        // "close" follows after every end of a connection, also after "error".
        socket.on('close', () => {
            const wasStable = connectedAt !== null && Date.now() - connectedAt >= this.stableConnectionMs;
            this.handleClose(lastError, wasStable);
        });
    }

    /** Pass on the event of one line, if it is one. */
    handleLine(line) {
        const call = this.tracker.handleLine(line);
        if (call && !this.closed) {
            this.emit('call', call);
        }
    }

    /** Connection failed or ended: report it and plan the next attempt. */
    handleClose(error, wasStable) {
        this.tracker.clear();
        if (this.closed) {
            return;
        }
        if (wasStable) {
            this.nextRetryMs = this.firstRetryMs;
        }
        const retryMs = this.nextRetryMs;
        this.nextRetryMs = Math.min(retryMs * 2, this.maxRetryMs);
        this.retryTimer = setTimeout(() => this.connect(), retryMs);
        const isFirstFailure = !this.isInOutage;
        this.isInOutage = true;
        this.emit('disconnected', { error: error, retryMs: retryMs, isFirstFailure: isFirstFailure });
    }

    /** Stop for good: no further attempts and no further events. */
    close() {
        this.closed = true;
        clearTimeout(this.retryTimer);
        if (this.socket) {
            this.socket.destroy();
        }
        this.removeAllListeners();
    }
}

module.exports = { DEFAULT_PORT, CallTracker, CallMonitor };
