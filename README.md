# @pebl-hank/node-red-fritzbox

Node-RED nodes for the FRITZ!Box: heating, sockets, lamps, blinds, calls and more.

> [!CAUTION]
> **Beta version.** Only part of it has been tried on a real FRITZ!Box, see [What has been tested](#what-has-been-tested).
> Details may still change between versions; [CHANGELOG.md](CHANGELOG.md) lists the changes.

> [!IMPORTANT]
> **Uses the new Smart Home REST API of FRITZ!OS 8** (8.20 or newer, 8.50+ recommended),
> not the older AHA-HTTP interface.

> [!WARNING]
> **Unofficial hobby project. It has nothing to do with AVM / FRITZ! GmbH**: not made, checked, supported or endorsed by
> the manufacturer. Please do not ask the manufacturer for help with these nodes. FRITZ!, FRITZ!Box and other product
> names belong to their owner and are used here only to say which devices the nodes work with.

> [!NOTE]
> **Made with AI, use at your own risk.** See [Disclaimer](#disclaimer).

**Current values of all thermostats and sockets** (example 01, invented test data):

![Example flow 01 in Node-RED: the current values node and the values of a thermostat in the debug sidebar](https://raw.githubusercontent.com/pebl-hank/node-red-fritzbox/main/images/current-values.png)

**Who is calling?** Call monitor with names from the phonebook, call list and contacts (example 07, invented test data):

![Example flow 07 in Node-RED: an incoming call with the name of the caller in the debug sidebar](https://raw.githubusercontent.com/pebl-hank/node-red-fritzbox/main/images/telephony.png)

## What it can do

- **Smart Home** with the REST API (`/api/v0/smarthome`). Reads current values and weekly schedules of FRITZ!DECT / FRITZ!Smart
  thermostats, sockets and groups, and changes them (set point, boost, window open, on/off, presets,
  weekly schedules).
- **Telephony**: call monitor (a message for every incoming, outgoing, answered and ended call), call list, phonebook,
  name for a number.
- **Everything else** of the TR-064 interface: home network, presence of a device, (guest) WLAN, internet connection …

Changing anything is off unless you allow it in the config node.

## Nodes

| Node | What it does | Right needed |
|---|---|---|
| `fritz-rest-box` | config node: address and login of one FRITZ!Box, shared session, **Test connection** button | – |
| `fritz-rest-overview` | current values per unit: temperature, set point, comfort/reduced, next switch point, boost, window open, holiday/summer, battery, on/off, key lock, power/voltage/current/energy, humidity, light, alarm and button sensors, electricity meter | Smart Home |
| `fritz-rest-schedule` | weekly schedules of thermostats, groups and sockets, readable and raw; second output on changes; optional statistics (e.g. temperature of the last 24 h) | FRITZ!Box Settings |
| `fritz-rest-control` | changes one unit: set point (fixed, raise/lower, or from the comfort/reduced preset), boost, window open, on/off/toggle, lamp level/color/color temperature, blind up/down/stop, apply a template, switch an automation on/off; change the comfort/reduced presets, weekly schedule, holiday and summer periods, temperature offset and key lock | Smart Home; everything after the semicolon: FRITZ!Box Settings |
| `fritz-rest-request` | any path of the API, answer unchanged: read (GET), and if allowed change (PUT, POST) or delete (DELETE); special path `/boxinfo`: model and FRITZ!OS version | depends on path; `/boxinfo`: none |
| `fritz-callmonitor` | one message per call event with type, caller, callee, time and duration; listens only | none, no login |
| `fritz-calllist` | the call list as readable entries, limited by days or number | telephony (see below) |
| `fritz-phonebook` | contacts of one or all phonebooks | telephony |
| `fritz-contact` | adds the names to an event of the call monitor, or finds the contact for a number | telephony |
| `fritz-tr064` | calls any TR-064 action, chosen from the list the box offers | depends on the action |

Every node has a help text in the Node-RED sidebar (English and German). Examples:
*Import → Examples → @pebl-hank/node-red-fritzbox*.

## What has been tested

All nodes are tested automatically against simulated boxes. On a real box (FRITZ!Box 4690, FRITZ!OS 8.51) so far:

| Tested on a real box | Not yet tested on a real box |
|---|---|
| Login, also after a long pause | Call list, phonebook and names (`fritz-calllist`, `fritz-phonebook`, `fritz-contact`) |
| Current values and weekly schedules of thermostats and a socket | TR-064 (`fritz-tr064`) |
| Changing the set point of a thermostat | All other changes, e.g. boost, schedules, holiday, switching sockets |
| Call monitor (`fritz-callmonitor`) | Lamps, blinds, groups, templates, automations and sensors; changes with `fritz-rest-request` |

If something does not work with your box, please report it with the FRITZ!OS version and the error text, but without phone
numbers, names or passwords.

## Requirements

- FRITZ!Box or FRITZ!Smart Gateway with **FRITZ!OS 8.20 or newer** (8.50+ recommended);
  only the Smart Home nodes (`fritz-rest-*`) need the REST API
- Node-RED 3.0 or newer, Node.js 18 or newer
- No other packages (only Node.js built-ins)

## Installation

In Node-RED: *Menu → Manage palette → Install*, search for `@pebl-hank/node-red-fritzbox` and install it.

If it is not listed there, install it in the Node-RED user directory (usually `~/.node-red`) and restart Node-RED:

```
npm install @pebl-hank/node-red-fritzbox
```

After an update restart Node-RED as well.

## Setting up a FRITZ!Box user

1. In the FRITZ!Box: *System → FRITZ!Box Users → Add User*. Use a separate user just for Node-RED.
2. Give it the right **Smart Home**. That is enough for `fritz-rest-overview`.
3. Only for weekly schedules (`fritz-rest-schedule`, `/configuration/...`) the box also requires the right
   **FRITZ!Box Settings**. This right allows changing *all* box settings – use a strong password and
   decide whether you need schedules at all.
4. In Node-RED: add a `fritz-rest-box` config node, enter address (e.g. `fritz.box` or the IP), user and
   password, and press **Test connection**. It shows FRITZ!OS version, rights and whether schedules are
   readable – without changing anything.

## Telephony

1. Switch it on once: dial `#96*5*` on a phone connected to the FRITZ!Box (`#96*4*` switches it off).
2. Add a `fritz-callmonitor` node and choose the config node. Only its address is used, no user or password.

The node keeps one connection to port 1012 of the box and connects again by itself after a restart of the box.
`payload` has the same fields as `fritzbox-callmonitor` of `node-red-contrib-fritz`, so flows can stay as they are.
Phone numbers appear only in the messages, never in the log.

Call list, phonebook and names need user and password in the config node. The user needs the right for *voice messages, fax messages, FRITZ!App Fon and call list*,
and the box must allow access for apps (*Home Network → Network → Network Settings*).
Enter country and area code in `fritz-contact`, so that `030 1234`, `+49 30 1234` and `1234` are found as the same number.

## TR-064

`fritz-tr064` calls the actions the box itself describes; "Load from box" in the node shows them with their values.
Example 08 shows whether a phone is at home and whether the guest WLAN is on.

- Actions starting with `Get` only read and are always possible.
- All others need **Allow TR-064 changes** in the config node, separate from *Allow writing* for Smart Home and off by default.
  They can switch off the WLAN, restart the box or change passwords.
- Resetting (e.g. `FactoryReset`) is deliberately not possible, now and in the future. The same applies to resetting devices
  through the Smart Home API.
- Some changes must be confirmed at the box (second factor). This is not supported, the node reports an error.
- Requests to one box are sent one after the other, and a rejected login is not repeated before the next deploy.

## How the connection behaves

- All nodes using one box share **one login session**, as the manufacturer recommends. When the session
  has expired, the node logs in again once.
- After a **rejected login no further attempt** is made until the next deploy: the box blocks logins for a
  growing time after each failure. The nodes show a red status. If the box itself reports a block (e.g. after
  someone mistyped in the web UI), the nodes wait exactly that long and then try once more.
- `fritz-rest-overview` sends one message per unit, all at once. If the nodes behind it read, change and save a common
  store, limit the rate with a `delay` node, otherwise values can overwrite each other.
- After a pause of more than 9 minutes the nodes first ask the box whether the session is still valid, and log in again if
  not. They do not keep the session open artificially: the number of sessions on the box is limited.
- The box answers "no rights" (3001) both for a missing right and for an expired session. The nodes therefore ask the box
  whether the session is still valid and log in again only if it is not. A missing right has to be granted on the box.
- **Short cache:** nodes of one box asking for the same data within 2 seconds (e.g. fired by the same
  inject) cause only one request to the box. Every write empties the cache, so read-backs are always fresh.
- **Writing is off by default.** Only with *Allow writing* ticked in the config node can `fritz-rest-control`
  and `fritz-rest-request` change anything; deleting needs a second option, *Also allow deleting*. Otherwise write requests are refused before they reach the box. The control node acts only
  on an incoming message, never on deploy. Every value is checked first (8–28 °C in 0.5 steps, schedules in
  15-minute steps, …), and the unit is read back afterwards.
- `fritz-rest-request` sends the payload of PUT and POST unchecked. A path set in the node cannot be replaced by the
  message when changing or deleting.
- **Holiday and summer periods come back every year:** the box stores day and month, no year. Remove a holiday
  afterwards with payload `false`.
- A unit chosen in a control node cannot be overridden by `msg.uid`, so wiring an overview output into it never
  switches other units by accident.
- Flows that address devices by AIN can send `msg.ain` instead of `msg.uid` (the AIN of the unit, as in
  `payload.ain` of the overview node; spaces are ignored).
- `https` works; the box uses a self-signed certificate, which you have to accept explicitly in the
  config node. Inside the home network `http` is fine.

## Troubleshooting

| Message / code | Meaning | What to do |
|---|---|---|
| Login rejected | wrong user or password | correct it, deploy; wait out the block time shown |
| Error **3001** (HTTP 400) | user lacks the right | Smart Home for overview, FRITZ!Box Settings for schedules |
| Error 2001 | UID not found | unit was removed or the UID is wrong |
| No Smart Home REST API (HTTP 404) | FRITZ!OS older than 8.20 | update FRITZ!OS |
| Certificate not accepted | https with self-signed certificate | tick "accept self-signed certificate" or use http |
| TR-064 login rejected | wrong user or password, or access for apps switched off in the box | correct it, deploy |
| Error **606** (TR-064) | user lacks the right | for telephony: right for voice messages, fax messages, FRITZ!App Fon and call list |
| Error **866** (TR-064) | the box wants a confirmation at the device | make this change in the web interface of the box |
| Call monitor connection refused | call monitor is switched off | dial `#96*5*` on a connected phone |

## Development

```
npm test                              # unit tests against a mock box (needs Node.js 22 or newer)
node test/mock-box.js --port 18901    # mock box for a local Node-RED, user and password "test"
                                      # (add --extra-devices for a lamp, a blind, a template and an automation)
node test/mock-call-monitor.js        # mock call monitor on port 18912, an invented call every 10 seconds
node test/mock-tr064.js               # mock TR-064 interface on port 49000, user and password "test"
python tools/make_examples.py         # regenerate examples/
```

The test data in `test/fixtures/` is invented. Changes: [CHANGELOG.md](CHANGELOG.md).

## Disclaimer

**Use at your own risk.** The software comes as is, without any warranty. As far as the law allows, the author is not
liable for any damage caused by using it, for example to devices, heating, data, settings or through costs. These nodes can
change your heating and the settings of your FRITZ!Box: save the box settings first, try changes on a single device, and
do not rely on the nodes for anything where a failure could be dangerous or expensive, such as frost protection or emergency calls.

**Made with AI.** Code, texts and tests were written largely by an AI (Claude by Anthropic) on behalf of the author, who
reviewed the project. It can still contain mistakes. [What has been tested](#what-has-been-tested) says what was
tried on a real box.

## License

MIT, see [LICENSE](LICENSE).
