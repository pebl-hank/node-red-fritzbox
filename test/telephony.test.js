'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Tr064Client } = require('../lib/tr064');
const { readCallList, readPhonebook, normalizeNumber, ContactLookup } = require('../lib/telephony');
const { MockTr064 } = require('./mock-tr064');

const BERLIN = { countryCode: '49', areaCode: '030' };

/** Mock box and a client for it. */
async function setup() {
    const box = new MockTr064();
    const port = await box.start(0);
    const client = new Tr064Client({ baseUrl: 'http://127.0.0.1', port: port, username: 'test', password: 'test', timeoutMs: 3000 });
    return { box, client };
}

test('call list: readable entries', async () => {
    const { box, client } = await setup();
    const calls = await readCallList(client, {});
    assert.deepStrictEqual(calls.map((call) => call.type), ['OUTBOUND', 'INBOUND', 'MISSED']);
    assert.deepStrictEqual(calls[0], {
        id: '3', type: 'OUTBOUND', timestamp: '02.02.26 09:30', caller: 'SIP: 23125999', callee: '03023125111', name: 'Office',
        ownNumber: '23125999', numberType: 'sip', device: 'Handset 1', extension: '10', durationMinutes: 65, messagePath: '',
    });
    assert.strictEqual(calls[1].name, 'Müller & Sohn');
    assert.strictEqual(calls[1].messagePath, '/download.lua?path=/rec.0.000');
    assert.strictEqual(calls[2].caller, '');
    await box.stop();
});

test('call list: limits go into the address, always to the configured box', async () => {
    const { box, client } = await setup();
    assert.strictEqual((await readCallList(client, { days: '7', max: 1 })).length, 1);
    assert.match(box.log.at(-1), /^GET \/calllist\.lua\?sid=\w+&days=7&max=1$/);
    await readCallList(client, { days: 0, max: 'x' });
    assert.match(box.log.at(-1), /^GET \/calllist\.lua\?sid=\w+$/);
    box.callListOff = true;
    await assert.rejects(readCallList(client, {}), { code: 'CALL_LIST_OFF' });
    await box.stop();
});

test('phonebook: one or all', async () => {
    const { box, client } = await setup();
    const contacts = await readPhonebook(client, 0);
    assert.strictEqual(contacts.length, 2);
    assert.deepStrictEqual(contacts[0], {
        name: 'Müller & Sohn',
        numbers: [{ number: '030 23125000', type: 'home', isPreferred: true, quickDial: '', vanity: '' }, { number: '+49 (0)171 39200 01', type: 'mobile', isPreferred: false, quickDial: '', vanity: '' }],
        emails: ['info@example.org'], isImportant: true, imagePath: '/download.lua?path=/1.jpg', doorPhone: null, uniqueId: '11', phonebookId: '0', phonebookName: 'Book 0',
    });
    assert.deepStrictEqual((await readPhonebook(client, '')).map((contact) => contact.name), ['Müller & Sohn', 'Everyone', 'Office']);
    const office = (await readPhonebook(client, '')).at(-1);
    assert.deepStrictEqual(office.doorPhone, { videoUrl: 'http://192.0.2.5/door.jpg', openKey: '*20#' });
    assert.deepStrictEqual([office.numbers[0].quickDial, office.numbers[0].vanity], ['7', 'OFFICE']);
    await assert.rejects(readPhonebook(client, '7'), { errorCode: 713 });
    await box.stop();
});

test('different spellings of a number become the same', () => {
    for (const number of ['03023125000', '030 / 231 25-000', '+493023125000', '0049 30 23125000', '+49 (0)30 23125000', '23125000', '*31#03023125000', '23125000#']) {
        assert.strictEqual(normalizeNumber(number, BERLIN), '+493023125000', number);
    }
    assert.strictEqual(normalizeNumber('+43 1 234', BERLIN), '+431234');
    assert.strictEqual(normalizeNumber('23125000', { countryCode: '49' }), '23125000');
    assert.strictEqual(normalizeNumber('**620', BERLIN), '**620');
    for (const nothing of ['', undefined, null, 'name@example.org', 'unknown']) {
        assert.strictEqual(normalizeNumber(nothing, BERLIN), '');
    }
});

test('contact lookup: finds names, keeps the phonebook in memory', async () => {
    const { box, client } = await setup();
    const lookup = new ContactLookup({ client: client, phonebookId: '', countryCode: '49', areaCode: '30', maxAgeMs: 60000 });
    const [first, second, none, empty] = await Promise.all(['23125000', '+493023125111', '03099999', ''].map((number) => lookup.find(number)));
    assert.strictEqual(first[0].name, 'Müller & Sohn');
    assert.strictEqual(second[0].name, 'Office');
    assert.deepStrictEqual([none, empty], [[], []]);
    assert.strictEqual(box.log.filter((line) => line.startsWith('GET /phonebook.lua')).length, 2, 'each phonebook loaded once');
    first[0].name = 'changed';
    assert.strictEqual((await lookup.find('23125000'))[0].name, 'Müller & Sohn');
    await box.stop();
});

test('contact lookup: old copy is used if the box is gone, error if there is none', async () => {
    const { box, client } = await setup();
    const options = { client: client, phonebookId: '0', countryCode: '49', areaCode: '30', maxAgeMs: 0 };
    const lookup = new ContactLookup(options);
    await lookup.find('23125000');
    await box.stop();
    assert.strictEqual((await lookup.find('23125000')).length, 1);
    await assert.rejects(new ContactLookup(options).find('23125000'), { code: 'NETWORK' });
});
