# Changelog

Versions before 0.4.0 were never published. 0.4.0 was published on GitHub only.

## 0.4.1

- First version on npm, marked as beta. The nodes work as in 0.4.0
- README: installation from npm

## 0.4.0

- First version prepared for publication. The nodes work as in 0.3.2
- README: screenshots, disclaimer, note about AI, what has been tested on a real box

## 0.3.2

- After a pause of more than 9 minutes the session is checked before the next request, so requests (above all changes)
  no longer run into an error first. The handling of error 3001 from 0.3.1 stays as a fallback

## 0.3.1

- Fixed (in all versions so far): after an expired session (about 20 minutes without requests) every Smart Home request
  failed with error 3001 until the next deploy. A real box reports an expired session like a missing right; the nodes now
  ask the box whether the session is still valid and log in again once

## 0.3.0

- `fritz-rest-request`: also PUT, POST and DELETE, so every path of the API can be used. Only with "Allow writing" in the
  config node; deleting additionally needs the new option "Also allow deleting" (off by default)
- `fritz-rest-control`: holiday periods, summer period, temperature offset, key lock, automation on/off
- `fritz-rest-overview`: humidity, illuminance, alarm, button and electricity meter sensors, key and API lock
- `fritz-contact`: all matching contacts at the call event (`callerContacts`, `calleeContacts`)
- `fritz-phonebook`: picture, door phone, quick dial and vanity number; `fritz-calllist`: kind of the own number
- Resetting is blocked in one place for both interfaces (factory reset, Zigbee reset code, end positions of blinds)

## 0.2.0

- `fritz-tr064`: any action of the TR-064 interface, chosen from the list of the box. Changes only with the new option
  "Allow TR-064 changes" in the config node (off by default); factory reset is never possible
- `fritz-calllist`, `fritz-phonebook`: call list and phonebooks as readable lists
- `fritz-contact`: names for call monitor events and phone numbers, different spellings are recognized
- Two more example flows (telephony, TR-064)
- Fixed: labels in the flow, the action list of `fritz-rest-control` and the result of "Test connection" showed text
  keys instead of texts

## 0.1.0

First version.

- `fritz-rest-box`: one shared login per box (PBKDF2, MD5 fallback), no retry after a rejected login,
  one new login when the session expired, at most one new login per minute on 401/403;
  "Test connection" with FRITZ!OS version, rights, overview and schedule access
- `fritz-rest-overview`: current values per unit, including groups with their members
- `fritz-rest-schedule`: weekly schedules per weekday, raw answer, change output, global context
- `fritz-rest-request`: generic GET access
- `fritz-rest-control`: set point, boost, window open, on/off/toggle, comfort/reduced, weekly schedule;
  only with "Allow writing" in the config node, values checked before sending, state read back
- `fritz-rest-control`: lamps (level, color, color temperature), blinds (up/down/stop, position), templates
  and scenarios (apply); `fritz-rest-overview` shows level, color and blind state
- `fritz-rest-control`: raise/lower the set point by some degrees, set point to the comfort or reduced preset
- `fritz-rest-overview`: power (W), voltage (V), current (A) and energy (Wh) of sockets and power meters
- `fritz-rest-request`: special path `/boxinfo` for model and FRITZ!OS version, without login
- `fritz-callmonitor`: one message per call event (port 1012, no login), reconnects by itself, same fields as
  `fritzbox-callmonitor` of `node-red-contrib-fritz`
- AIN support: overview outputs `payload.ain`, control accepts `msg.ain` (spaces ignored) if no UID is given
- `fritz-rest-schedule`: optional statistics from the same answer
- Shared 2-second cache of read answers per box; emptied by every write
- Clear error on Node.js older than 18; a login block of the box ends after its block time;
  "no rights" never causes a new login; control messages are handled one after the other
  (two quick toggles switch twice); path check also for encoded `..`; "Test connection" uses the stored
  password only for the stored address
- Editor texts and help in English and German, six example flows
- MIT license
