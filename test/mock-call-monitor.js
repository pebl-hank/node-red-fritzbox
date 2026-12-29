'use strict';
// Mock of the FRITZ!Box call monitor for tests and the local test instance. Listens on 127.0.0.1 only.
// All phone numbers are invented (numbers reserved for films and examples by the Bundesnetzagentur).
//
// Start by hand: node test/mock-call-monitor.js [--port 18912]   (an invented call every 10 seconds)

const net = require('node:net');

const CALLER = '03023125000';
const OWN_NUMBER = '23125999';

class MockCallMonitor {
    constructor() {
        this.sockets = new Set();
        this.connectionCount = 0;
        this.receivedText = '';
        this.server = net.createServer((socket) => {
            this.connectionCount++;
            this.sockets.add(socket);
            socket.on('data', (data) => { this.receivedText += data; });
            socket.on('error', () => {});
            socket.on('close', () => this.sockets.delete(socket));
        });
    }

    /** Start listening; resolves with the port (random free port if port is 0). */
    start(port) {
        return new Promise((resolve, reject) => {
            this.server.once('error', reject);
            this.server.listen(port || 0, '127.0.0.1', () => resolve(this.server.address().port));
        });
    }

    /** Send raw text to all connected clients. */
    send(text) {
        this.sockets.forEach((socket) => socket.write(text));
    }

    /** End all connections like a restarting box. */
    dropConnections() {
        this.sockets.forEach((socket) => socket.destroy());
    }

    /** Drop all connections and stop listening. */
    stop() {
        this.dropConnections();
        return new Promise((resolve) => this.server.close(() => resolve()));
    }
}

/** Command line start: an answered call every 10 seconds. */
async function main() {
    const portIndex = process.argv.indexOf('--port');
    const monitor = new MockCallMonitor();
    const port = await monitor.start(portIndex > 0 ? Number(process.argv[portIndex + 1]) : 18912);
    console.log('Mock call monitor on 127.0.0.1:' + port);
    const time = '01.02.26 10:00:0';
    const lines = [
        time + '0;RING;0;' + CALLER + ';' + OWN_NUMBER + ';SIP0;\r\n',
        time + '3;CONNECT;0;1;' + CALLER + ';\r\n',
        time + '8;DISCONNECT;0;5;\r\n',
    ];
    let step = 0;
    setInterval(() => {
        monitor.send(lines[step % lines.length]);
        step++;
    }, 3300);
}

if (require.main === module) {
    main();
}

module.exports = { MockCallMonitor, CALLER, OWN_NUMBER };
