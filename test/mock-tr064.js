'use strict';
// Mock of the TR-064 interface of a FRITZ!Box for tests and the local test instance (127.0.0.1 only).
// All names and numbers are invented (numbers reserved for films and examples).
//
// Start by hand: node test/mock-tr064.js [--port 49000]   (user "test", password "test")

const http = require('node:http');
const crypto = require('node:crypto');

const REALM = 'HTTPS Access';
const SID = '0123456789abcdef';
const HOST_MAC = '02:00:00:00:00:01';

/** Actions of the mock: service -> { action: { needsLogin, inputs, outputs, run } }. Arguments: name -> data type. */
function createServices(box) {
    return {
        'urn:dslforum-org:service:DeviceInfo:1': {
            GetSecurityPort: { needsLogin: false, inputs: {}, outputs: { NewSecurityPort: 'ui2' }, run: () => ({ NewSecurityPort: 49443 }) },
            GetInfo: { needsLogin: true, inputs: {}, outputs: { NewModelName: 'string', NewUpTime: 'ui4' }, run: () => ({ NewModelName: 'Mock & Box', NewUpTime: 4711 }) },
        },
        'urn:dslforum-org:service:DeviceConfig:1': {
            Reboot: { needsLogin: true, inputs: {}, outputs: {}, run: () => ({}) },
            FactoryReset: { needsLogin: true, inputs: {}, outputs: {}, run: () => ({}) },
        },
        'urn:dslforum-org:service:Hosts:1': {
            GetSpecificHostEntry: {
                needsLogin: true, inputs: { NewMACAddress: 'string' }, outputs: { NewActive: 'boolean', NewHostName: 'string' },
                run: (values) => (values.NewMACAddress === HOST_MAC ? { NewActive: 1, NewHostName: 'phone' } : 714),
            },
        },
        'urn:dslforum-org:service:WLANConfiguration:3': {
            GetInfo: { needsLogin: true, inputs: {}, outputs: { NewEnable: 'boolean', NewSSID: 'string' }, run: () => ({ NewEnable: box.guestEnabled ? 1 : 0, NewSSID: 'guest' }) },
            SetEnable: {
                needsLogin: true, inputs: { NewEnable: 'boolean' }, outputs: {},
                run: (values) => { box.guestEnabled = values.NewEnable === '1'; return {}; },
            },
            SetSSID: { needsLogin: true, inputs: { NewSSID: 'string' }, outputs: {}, run: (values) => { box.lastSsid = values.NewSSID; return {}; } },
        },
        'urn:dslforum-org:service:X_AVM-DE_OnTel:1': {
            GetCallList: { needsLogin: true, inputs: {}, outputs: { NewCallListURL: 'string' }, run: () => ({ NewCallListURL: box.callListOff ? '' : 'http://192.0.2.1:49000/calllist.lua?sid=' + SID }) },
            GetPhonebookList: { needsLogin: true, inputs: {}, outputs: { NewPhonebookList: 'string' }, run: () => ({ NewPhonebookList: '0,1' }) },
            GetPhonebook: {
                needsLogin: true, inputs: { NewPhonebookID: 'ui2' }, outputs: { NewPhonebookURL: 'string', NewPhonebookName: 'string' },
                run: (values) => (PHONEBOOKS[values.NewPhonebookID] ? {
                    NewPhonebookURL: 'http://192.0.2.1:49000/phonebook.lua?sid=' + SID + '&pbid=' + values.NewPhonebookID,
                    NewPhonebookName: 'Book ' + values.NewPhonebookID,
                } : 713),
            },
        },
    };
}

const PHONEBOOKS = {
    0: '<contact><category>1</category><person><realName>M&#252;ller &amp; Sohn</realName><imageURL>/download.lua?path=/1.jpg</imageURL></person><telephony><services><email>'
        + 'info@example.org</email></services><number type="home" prio="1" id="0">030 23125000</number>'
        + '<number type="mobile" prio="0">+49 (0)171 39200 01</number></telephony><uniqueid>11</uniqueid></contact>'
        + '<contact><category/><person><realName>Everyone</realName></person><telephony><number type="intern">**9</number>'
        + '</telephony><uniqueid>12</uniqueid></contact>',
    1: '<contact><category>0</category><person><realName>Office</realName></person><telephony>'
        + '<number type="work" quickdial="7" vanity="OFFICE">0049 30 23125111</number>'
        + '<doorphone><videoURL>http://192.0.2.5/door.jpg</videoURL><openkey>*20#</openkey></doorphone></telephony><uniqueid>21</uniqueid></contact>',
};

const CALLS = [
    '<Call><Id>3</Id><Type>3</Type><Caller>SIP: 23125999</Caller><Called>03023125111</Called><CallerNumber>23125999</CallerNumber>'
        + '<Name>Office</Name><Numbertype>sip</Numbertype><Device>Handset 1</Device><Port>10</Port><Date>02.02.26 09:30</Date><Duration>1:05</Duration><Path/></Call>',
    '<Call><Id>2</Id><Type>1</Type><Caller>03023125000</Caller><Called>SIP: 23125999</Called><CalledNumber>23125999</CalledNumber>'
        + '<Name>M&#252;ller &amp; Sohn</Name><Device>Answering machine</Device><Port>40</Port><Date>01.02.26 10:00</Date>'
        + '<Duration>0:01</Duration><Path>/download.lua?path=/rec.0.000</Path></Call>',
    '<Call><Id>1</Id><Type>2</Type><Caller/><Called>23125999</Called><CalledNumber>23125999</CalledNumber><Name/><Device/>'
        + '<Port/><Date>01.02.26 08:00</Date><Duration>0:00</Duration><Path/></Call>',
];

/** Text inside an XML element. */
function escapeText(text) {
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;');
}

function md5(text) {
    return crypto.createHash('md5').update(text, 'utf8').digest('hex');
}

class MockTr064 {
    /** options: { password, withoutIgd } */
    constructor(options) {
        const settings = options || {};
        this.password = settings.password || 'test';
        this.withoutIgd = Boolean(settings.withoutIgd);
        this.lastCountByNonce = new Map();   // every challenge has its own nonce
        this.log = [];             // "GET /path" or "Service#Action"
        this.failedLogins = 0;
        this.guestEnabled = false;
        this.callListOff = false;
        this.runningRequests = 0;
        this.maxRunningRequests = 0;
        this.services = createServices(this);
        this.server = http.createServer((request, response) => this.receive(request, response));
    }

    /** Start listening; resolves with the port (random free port if port is 0). */
    start(port) {
        return new Promise((resolve, reject) => {
            this.server.once('error', reject);
            this.server.listen(port || 0, '127.0.0.1', () => resolve(this.server.address().port));
        });
    }

    stop() {
        this.server.closeAllConnections();
        return new Promise((resolve) => this.server.close(() => resolve()));
    }

    /** Old login challenges become invalid, like after some time in the real box. */
    expireNonce() {
        this.lastCountByNonce.clear();
    }

    /** Collect the request body, answer a little later so that overlapping requests would be noticed. */
    receive(request, response) {
        this.runningRequests++;
        this.maxRunningRequests = Math.max(this.maxRunningRequests, this.runningRequests);
        let body = '';
        request.setEncoding('utf8');
        request.on('data', (text) => { body += text; });
        request.on('end', () => setTimeout(() => {
            this.runningRequests--;
            const answer = request.method === 'POST' ? this.answerAction(request, body) : this.answerDocument(request.url);
            response.writeHead(answer.status, Object.assign({ 'Content-Type': 'text/xml; charset="utf-8"' }, answer.headers));
            response.end(answer.body || '');
        }, 2));
    }

    /** Descriptions, call list and phonebooks. */
    answerDocument(url) {
        this.log.push('GET ' + url);
        const { pathname, searchParams } = new URL(url, 'http://mock');
        const types = Object.keys(this.services);
        if (pathname === '/tr64desc.xml') {
            return { status: 200, body: this.description(types) };
        }
        if (pathname === '/igddesc.xml' && !this.withoutIgd) {
            return { status: 200, body: this.description(['urn:schemas-upnp-org:service:WANIPConnection:1']) };
        }
        const index = Number((/^\/scpd(\d+)\.xml$/.exec(pathname) || [])[1]);
        if (types[index]) {
            return { status: 200, body: this.serviceDescription(this.services[types[index]]) };
        }
        if (searchParams.get('sid') !== SID) {
            return { status: 404 };
        }
        if (pathname === '/calllist.lua') {
            const count = Number(searchParams.get('max')) || CALLS.length;
            return { status: 200, body: '<?xml version="1.0"?><root><timestamp>1</timestamp>' + CALLS.slice(0, count).join('') + '</root>' };
        }
        const contacts = PHONEBOOKS[searchParams.get('pbid')];
        return { status: 200, body: '<?xml version="1.0"?><phonebooks><phonebook><!-- <mock> -->' + contacts + '</phonebook></phonebooks>' };
    }

    /** Description document; the services are spread over two nested devices as in the real box. */
    description(types) {
        const entries = types.map((type, index) => '<service><serviceType>' + type + '</serviceType><controlURL>/control/' + index
            + '</controlURL><SCPDURL>/scpd' + index + '.xml</SCPDURL></service>');
        return '<?xml version="1.0"?><root xmlns="urn:dslforum-org:device-1-0"><device><serviceList>' + entries[0] + '</serviceList>'
            + '<deviceList><device><serviceList>' + entries.slice(1).join('') + '</serviceList></device></deviceList></device></root>';
    }

    /** Actions and data types of one service. */
    serviceDescription(actions) {
        const variables = {};
        const argumentXml = (list, direction) => Object.entries(list).map(([name, dataType]) => {
            variables[name + dataType] = '<stateVariable><name>' + name + dataType + '</name><dataType>' + dataType + '</dataType></stateVariable>';
            return '<argument><name>' + name + '</name><direction>' + direction + '</direction><relatedStateVariable>' + name + dataType
                + '</relatedStateVariable></argument>';
        }).join('');
        const actionXml = Object.entries(actions).map(([name, action]) => '<action><name>' + name + '</name><argumentList>'
            + argumentXml(action.inputs, 'in') + argumentXml(action.outputs, 'out') + '</argumentList></action>').join('');
        return '<?xml version="1.0"?><scpd><actionList>' + actionXml + '</actionList><serviceStateTable>'
            + Object.values(variables).join('') + '</serviceStateTable></scpd>';
    }

    /** SOAP call: check the login, run the action. */
    answerAction(request, body) {
        const [type, name] = request.headers.soapaction.replace(/"/g, '').split('#');
        const action = this.services[type] && this.services[type][name];
        if (!action) {
            return this.fault(401);
        }
        if (action.needsLogin && !this.isLoginValid(request)) {
            const nonce = crypto.randomBytes(8).toString('hex');
            this.lastCountByNonce.set(nonce, 0);
            return { status: 401, headers: { 'WWW-Authenticate': 'Digest realm="' + REALM + '",nonce="' + nonce + '",algorithm=MD5,qop="auth"' } };
        }
        this.log.push(type.split(':')[3] + '#' + name);
        const values = {};
        for (const input of Object.keys(action.inputs)) {
            const match = new RegExp('<' + input + '>([^<]*)</' + input + '>').exec(body);
            if (!match) {
                return this.fault(402);
            }
            values[input] = match[1];
        }
        const result = action.run(values);
        if (typeof result === 'number') {
            return this.fault(result);
        }
        const outputs = Object.entries(result).map(([key, value]) => '<' + key + '>' + escapeText(value) + '</' + key + '>').join('');
        return { status: 200, body: this.envelope('<u:' + name + 'Response xmlns:u="' + type + '">' + outputs + '</u:' + name + 'Response>') };
    }

    /** Check a digest answer (own calculation, independent of lib/digest.js). */
    isLoginValid(request) {
        const header = request.headers.authorization;
        if (!header) {
            return false;
        }
        const field = (name) => (new RegExp('[ ,]' + name + '="?([^",]*)').exec(header) || [])[1];
        const nonce = field('nonce');
        if (!this.lastCountByNonce.has(nonce)) {
            return false;   // expired: not counted as failed login
        }
        const expected = md5([md5('test:' + REALM + ':' + this.password), nonce, field('nc'), field('cnonce'), 'auth',
            md5(request.method + ':' + request.url)].join(':'));
        const count = parseInt(field('nc'), 16);
        if (field('response') !== expected || field('username') !== 'test' || count <= this.lastCountByNonce.get(nonce)) {
            this.failedLogins++;
            return false;
        }
        this.lastCountByNonce.set(nonce, count);
        return true;
    }

    envelope(content) {
        return '<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>' + content + '</s:Body></s:Envelope>';
    }

    fault(code) {
        return { status: 500, body: this.envelope('<s:Fault><detail><UPnPError><errorCode>' + code
            + '</errorCode><errorDescription>Mock error</errorDescription></UPnPError></detail></s:Fault>') };
    }
}

if (require.main === module) {
    const portIndex = process.argv.indexOf('--port');
    new MockTr064().start(portIndex > 0 ? Number(process.argv[portIndex + 1]) : 49000)
        .then((port) => console.log('Mock TR-064 on 127.0.0.1:' + port));
}

module.exports = { MockTr064, HOST_MAC };
