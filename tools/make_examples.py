"""Generate the example flows in examples/ (Node-RED shows them under Import > Examples).

Why a script: the flows share one config node and many fixed IDs; writing the JSON by hand
is error-prone. Run after changing node options:  python -I tools/make_examples.py
Only core nodes besides this palette, so users need no other packages.
"""
import json
import pathlib

EXAMPLES_DIR = pathlib.Path(__file__).resolve().parent.parent / "examples"


def box_config(node_id):
    """Config node without credentials: the user enters address, user and password."""
    return {"id": node_id, "type": "fritz-rest-box", "name": "FRITZ!Box", "host": "fritz.box",
            "protocol": "http", "allowSelfSigned": False, "timeout": 15}


def comment(node_id, tab, text, info, x, y):
    """Comment node with a short title and longer info text (shown in the sidebar)."""
    return {"id": node_id, "type": "comment", "z": tab, "name": text, "info": info, "x": x, "y": y, "wires": []}


def inject(node_id, tab, name, x, y, wires, props=None):
    """Inject button (not 'once': importing an example must not start anything by itself)."""
    return {"id": node_id, "type": "inject", "z": tab, "name": name, "props": props or [],
            "repeat": "", "once": False, "onceDelay": 0.1, "topic": "", "x": x, "y": y, "wires": wires}


def debug(node_id, tab, name, x, y, complete="payload"):
    """Debug node writing to the sidebar."""
    return {"id": node_id, "type": "debug", "z": tab, "name": name, "active": True, "tosidebar": True,
            "console": False, "complete": complete, "targetType": "msg" if complete != "true" else "full",
            "x": x, "y": y, "wires": []}


def overview_example():
    """Current values of all units, plus a branch that turns them into one number per unit."""
    tab = "ex1tab"
    return [
        {"id": tab, "type": "tab", "label": "FRITZ! current values"},
        box_config("ex1box"),
        comment("ex1c1", tab, "Current values of all Smart Home units",
                "1. Open the FRITZ!Box config node, enter address, user and password, press "
                "'Test connection'.\n2. Deploy, press the button.\n\nThe node also reads every "
                "5 minutes by itself (set 0 to read only on input). The Smart Home right is enough.",
                200, 40),
        inject("ex1inj", tab, "read now", 130, 100, [["ex1ov"]]),
        {"id": "ex1ov", "type": "fritz-rest-overview", "z": tab, "name": "", "box": "ex1box", "units": [],
         "interval": 5, "contextKey": "fritzOverview", "x": 320, "y": 100, "wires": [["ex1dbg", "ex1sw"]]},
        debug("ex1dbg", tab, "all values", 540, 60),
        {"id": "ex1sw", "type": "switch", "z": tab, "name": "has temperature", "property": "payload.temperature",
         "propertyType": "msg", "rules": [{"t": "nnull"}], "checkall": "true", "repair": False, "outputs": 1,
         "x": 540, "y": 140, "wires": [["ex1chg"]]},
        {"id": "ex1chg", "type": "change", "z": tab, "name": "payload = temperature",
         "rules": [{"t": "set", "p": "payload", "pt": "msg", "to": "payload.temperature", "tot": "msg"}],
         "x": 750, "y": 140, "wires": [["ex1dbg2"]]},
        debug("ex1dbg2", tab, "temperature per unit (e.g. for a chart)", 1010, 140),
    ]


def schedule_example():
    """Weekly schedules with change detection."""
    tab = "ex2tab"
    return [
        {"id": tab, "type": "tab", "label": "FRITZ! weekly schedules"},
        box_config("ex2box"),
        comment("ex2c1", tab, "Weekly schedules of thermostats and sockets",
                "Needs a FRITZ!Box user with the right 'FRITZ!Box settings' (the Smart Home right alone "
                "gives error 3001; 'Test connection' shows it).\n\nOutput 1: one message per unit, "
                "msg.payload.days.monday.points = switch points.\nOutput 2: only when a schedule changed "
                "since the last read (msg.previous = old schedule).", 220, 40),
        inject("ex2inj", tab, "read now", 130, 100, [["ex2sch"]]),
        {"id": "ex2sch", "type": "fritz-rest-schedule", "z": tab, "name": "", "box": "ex2box", "units": [],
         "interval": 60, "contextKey": "fritzSchedules", "x": 320, "y": 100, "wires": [["ex2dbg1"], ["ex2dbg2"]]},
        debug("ex2dbg1", tab, "schedule per unit", 560, 80),
        debug("ex2dbg2", tab, "changed schedule", 560, 120, complete="true"),
    ]


def request_example():
    """Generic read access with error handling."""
    tab = "ex3tab"
    return [
        {"id": tab, "type": "tab", "label": "FRITZ! generic request"},
        box_config("ex3box"),
        comment("ex3c1", tab, "Read any path of the Smart Home REST API (GET only)",
                "msg.path overrides the path in the node. Error answers (e.g. 3001 = no rights, "
                "2001 = UID not found) go to the Catch node with msg.statusCode and msg.errorCode.", 240, 40),
        inject("ex3inj1", tab, "/overview/devices", 160, 100, [["ex3req"]],
               props=[{"p": "path", "v": "/overview/devices", "vt": "str"}]),
        inject("ex3inj2", tab, "/overview/groups", 160, 140, [["ex3req"]],
               props=[{"p": "path", "v": "/overview/groups", "vt": "str"}]),
        inject("ex3inj3", tab, "unknown UID (error)", 170, 180, [["ex3req"]],
               props=[{"p": "path", "v": "/overview/units/unknown", "vt": "str"}]),
        {"id": "ex3req", "type": "fritz-rest-request", "z": tab, "name": "", "box": "ex3box",
         "path": "/overview", "x": 400, "y": 140, "wires": [["ex3dbg"]]},
        debug("ex3dbg", tab, "answer", 590, 140),
        {"id": "ex3cat", "type": "catch", "z": tab, "name": "", "scope": ["ex3req"], "uncaught": False,
         "x": 390, "y": 220, "wires": [["ex3dbg2"]]},
        debug("ex3dbg2", tab, "error", 590, 220, complete="true"),
    ]


def control_example():
    """Switching examples. Safe on import: writing is off in the config node and no unit is chosen."""
    tab = "ex4tab"
    box = box_config("ex4box")
    box["allowWrite"] = False

    def control(node_id, action, x, y):
        return {"id": node_id, "type": "fritz-rest-control", "z": tab, "name": "", "box": "ex4box", "unit": "",
                "action": action, "defaultMinutes": 30, "x": x, "y": y, "wires": [["ex4dbg"]]}

    def value_inject(node_id, name, value, value_type, target, y):
        return inject(node_id, tab, name, 150, y, [[target]], props=[{"p": "payload", "v": value, "vt": value_type}])

    return [
        {"id": tab, "type": "tab", "label": "FRITZ! control"},
        box,
        comment("ex4c1", tab, "Change thermostats and sockets (writes to the box!)",
                "Nothing happens until you\n1. tick 'Allow writing' in the FRITZ!Box config node and\n"
                "2. choose a unit in each control node ('Load units from box' after the first deploy).\n\n"
                "Set point, boost, window open, on/off: right Smart Home. Comfort/reduced temperature and "
                "weekly schedules: right FRITZ!Box settings. The output shows the state after the change.", 260, 40),
        value_inject("ex4inj1", "21 °C", "21", "num", "ex4set", 100),
        value_inject("ex4inj2", "off (frost protection)", "off", "str", "ex4set", 140),
        control("ex4set", "setPoint", 420, 120),
        value_inject("ex4inj3", "boost 30 min", "true", "bool", "ex4boost", 200),
        value_inject("ex4inj4", "end boost", "false", "bool", "ex4boost", 240),
        control("ex4boost", "boost", 420, 220),
        value_inject("ex4inj5", "toggle socket", "toggle", "str", "ex4sock", 300),
        control("ex4sock", "onOff", 420, 300),
        debug("ex4dbg", tab, "state after change", 680, 200),
    ]


def lamps_blinds_example():
    """Lamps, blinds, templates. Safe on import like the control example."""
    tab = "ex5tab"
    box = box_config("ex5box")
    box["allowWrite"] = False

    def control(node_id, action, x, y):
        return {"id": node_id, "type": "fritz-rest-control", "z": tab, "name": "", "box": "ex5box", "unit": "",
                "action": action, "defaultMinutes": 30, "x": x, "y": y, "wires": [["ex5dbg"]]}

    def value_inject(node_id, name, value, value_type, target, y):
        return inject(node_id, tab, name, 150, y, [[target]], props=[{"p": "payload", "v": value, "vt": value_type}])

    return [
        {"id": tab, "type": "tab", "label": "FRITZ! lamps, blinds, templates"},
        box,
        comment("ex5c1", tab, "Lamps, blinds and templates (writes to the box!)",
                "Nothing happens until you\n1. tick 'Allow writing' in the FRITZ!Box config node and\n"
                "2. choose a lamp, blind or template in each control node ('Load units from box' after the "
                "first deploy; templates are marked [template]).\n\nRight Smart Home is enough. Color only "
                "works if the lamp supports the color mode; otherwise the node refuses before sending.", 260, 40),
        value_inject("ex5inj1", "lamp 30 %", "30", "num", "ex5lvl", 100),
        value_inject("ex5inj2", "lamp 100 %", "100", "num", "ex5lvl", 140),
        control("ex5lvl", "level", 420, 120),
        value_inject("ex5inj3", "blue", '{"hue":240,"saturation":255}', "json", "ex5col", 200),
        control("ex5col", "color", 420, 200),
        value_inject("ex5inj4", "warm white 2700 K", "2700", "num", "ex5ct", 260),
        control("ex5ct", "colorTemperature", 420, 260),
        value_inject("ex5inj5", "blind up", "up", "str", "ex5bl", 320),
        value_inject("ex5inj6", "blind stop", "stop", "str", "ex5bl", 360),
        value_inject("ex5inj7", "blind down", "down", "str", "ex5bl", 400),
        control("ex5bl", "blind", 420, 360),
        value_inject("ex5inj8", "apply template", "true", "bool", "ex5tpl", 460),
        control("ex5tpl", "applyTemplate", 420, 460),
        debug("ex5dbg", tab, "state after change", 680, 280),
    ]


def callmonitor_example():
    """Call monitor: all events, and only the missed calls. Listens only, no login."""
    tab = "ex6tab"
    return [
        {"id": tab, "type": "tab", "label": "FRITZ! call monitor"},
        box_config("ex6box"),
        comment("ex6c1", tab, "Call monitor (listens only)",
                "Switch the call monitor on once: dial #96*5* on a phone connected to the FRITZ!Box.\n"
                "Only the address of the config node is needed, no user and no password.", 180, 40),
        {"id": "ex6call", "type": "fritz-callmonitor", "z": tab, "name": "", "box": "ex6box", "port": 1012,
         "topic": "", "x": 160, "y": 120, "wires": [["ex6dbg1", "ex6sw"]]},
        debug("ex6dbg1", tab, "every event", 430, 100),
        {"id": "ex6sw", "type": "switch", "z": tab, "name": "only missed calls", "property": "payload.type",
         "propertyType": "msg", "rules": [{"t": "eq", "v": "MISSED", "vt": "str"}], "checkall": "true",
         "repair": False, "outputs": 1, "x": 430, "y": 160, "wires": [["ex6dbg2"]]},
        debug("ex6dbg2", tab, "missed call from", 670, 160, complete="payload.caller"),
    ]


def telephony_example():
    """Name of the caller, call list and phonebook. Only reads."""
    tab = "ex7tab"
    return [
        {"id": tab, "type": "tab", "label": "FRITZ! telephony"},
        box_config("ex7box"),
        comment("ex7c1", tab, "Who is calling? Call list, phonebook (only reads)",
                "Enter user and password in the config node. The user needs the right for voice messages, fax messages,\n"
                "FRITZ!App Fon and call list. Enter your own area code in the node \"fritz contact\".", 230, 40),
        {"id": "ex7call", "type": "fritz-callmonitor", "z": tab, "name": "", "box": "ex7box", "port": 1012,
         "topic": "", "x": 140, "y": 120, "wires": [["ex7name"]]},
        {"id": "ex7name", "type": "fritz-contact", "z": tab, "name": "", "box": "ex7box", "phonebook": "",
         "countryCode": "49", "areaCode": "", "maxAge": 60, "x": 350, "y": 120, "wires": [["ex7dbg1"]]},
        debug("ex7dbg1", tab, "call with names", 580, 120),
        inject("ex7in2", tab, "calls of the last 7 days", 170, 200, [["ex7list"]]),
        {"id": "ex7list", "type": "fritz-calllist", "z": tab, "name": "", "box": "ex7box", "days": "7", "max": "",
         "x": 390, "y": 200, "wires": [["ex7dbg2"]]},
        debug("ex7dbg2", tab, "call list", 580, 200),
        inject("ex7in3", tab, "read phonebook", 150, 280, [["ex7book"]]),
        {"id": "ex7book", "type": "fritz-phonebook", "z": tab, "name": "", "box": "ex7box", "phonebook": "0",
         "x": 390, "y": 280, "wires": [["ex7dbg3"]]},
        debug("ex7dbg3", tab, "contacts", 580, 280),
    ]


def tr064_example():
    """Presence of a device and state of the guest WLAN with the generic TR-064 node. Only reads."""
    tab = "ex8tab"
    return [
        {"id": tab, "type": "tab", "label": "FRITZ! TR-064"},
        box_config("ex8box"),
        comment("ex8c1", tab, "Is a device at home? Guest WLAN on? (only reads)",
                "Replace the MAC address in the inject node by the one of your phone (shown in the FRITZ!Box under Home Network).\n"
                "Switch off changing (private) MAC addresses for your WLAN on the phone.\n"
                "Guest WLAN is WLANConfiguration:3 on boxes with two WLAN bands, otherwise :2 or :4.", 230, 40),
        inject("ex8in1", tab, "MAC address", 130, 120, [["ex8host"]],
               props=[{"p": "payload", "v": '{"NewMACAddress":"02:00:00:00:00:01"}', "vt": "json"}]),
        {"id": "ex8host", "type": "fritz-tr064", "z": tab, "name": "", "box": "ex8box",
         "service": "urn:dslforum-org:service:Hosts:1", "action": "GetSpecificHostEntry",
         "x": 370, "y": 120, "wires": [["ex8dbg1"]]},
        debug("ex8dbg1", tab, "device at home", 620, 120, complete="payload.NewActive"),
        inject("ex8in2", tab, "guest WLAN", 120, 200, [["ex8wlan"]]),
        {"id": "ex8wlan", "type": "fritz-tr064", "z": tab, "name": "", "box": "ex8box",
         "service": "urn:dslforum-org:service:WLANConfiguration:3", "action": "GetInfo",
         "x": 370, "y": 200, "wires": [["ex8dbg2"]]},
        debug("ex8dbg2", tab, "guest WLAN on", 620, 200, complete="payload.NewEnable"),
    ]


def write_example(file_name, flow):
    """Write one example file (pretty JSON, UTF-8)."""
    path = EXAMPLES_DIR / file_name
    path.write_text(json.dumps(flow, indent=4, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")
    print(f"written {path.name} ({len(flow)} nodes)")


def main():
    EXAMPLES_DIR.mkdir(exist_ok=True)
    write_example("01 Current values.json", overview_example())
    write_example("02 Weekly schedules.json", schedule_example())
    write_example("03 Generic request.json", request_example())
    write_example("04 Control.json", control_example())
    write_example("05 Lamps, blinds, templates.json", lamps_blinds_example())
    write_example("06 Call monitor.json", callmonitor_example())
    write_example("07 Telephony.json", telephony_example())
    write_example("08 TR-064.json", tr064_example())


if __name__ == "__main__":
    main()
