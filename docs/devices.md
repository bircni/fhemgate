# Devices

The plugin looks at the set commands, readings and attributes of each device the
[filter](configuration.md#filter) selects and works out what it is in HomeKit. This page lists what
is recognised without any help, and how to say what a device is when the guess is wrong or there is
none.

- [Saying what a device is: genericDeviceType](#saying-what-a-device-is-genericdevicetype)
- [What is recognised automatically](#what-is-recognised-automatically)
- [HomeMatic IP and HomeMatic by way of HMCCU](#homematic-ip-and-homematic-by-way-of-hmccu)
- [Names and identity](#names-and-identity)
- [Checking what was detected](#checking-what-was-detected)

For anything the detection does not get right in detail, readings with other names or commands of
your own, use the [`homebridgeMapping` attribute](mapping.md).

## Saying what a device is: genericDeviceType

```
attr <device> genericDeviceType <type>
```

The plugin adds the attribute to FHEM the first time it connects. If FHEM refuses it as an unknown
attribute, start Homebridge once with the platform configured.

| `genericDeviceType` | HomeKit service |
| --- | --- |
| `switch` | Switch |
| `outlet` | Outlet |
| `light` | Lightbulb |
| `blind` | WindowCovering |
| `window` | Window |
| `garage` | GarageDoorOpener |
| `lock` | LockMechanism |
| `thermostat` | Thermostat |
| `thermometer` | TemperatureSensor |
| `contact` | ContactSensor |
| `motion` | MotionSensor |
| `presence` | OccupancySensor |
| `smoke` | SmokeSensor |
| `leak` | LeakSensor |
| `security` | SecuritySystem |
| `ignore` | none: the device is not published |

The name of any other HomeKit service works as well, written as HAP-NodeJS names it, for example
`Fan`, `Television`, `CarbonMonoxideSensor` or `StatelessProgrammableSwitch`. The drop-down list in
FHEM does not offer these, nor `motion`, `presence`, `smoke` and `leak`; type them with
`attr <device> genericDeviceType motion`. Such a service usually needs a `homebridgeMapping` that
says where its characteristics come from. The [sensors](#sensors) of the table do not. A name that is no service is reported in the log
with `service name ... unknown`, and the device becomes a switch.

Notes:

- `genericDeviceType` is mostly needed to tell a light from a switch: a device with `on` and `off`
  is a switch unless it can be dimmed or coloured.
- A device without `genericDeviceType` that has a `genericDisplayType` attribute is given that type.
- Devices of the FHEM types `structure`, `SVG` and `THRESHOLD` are only published with a
  `genericDeviceType`.
- A device nothing is recognised for is not published. The log has
  `<device>: no service type detected`.

## What is recognised automatically

The first match in this table decides the service, unless `genericDeviceType` says otherwise. The
characteristics of the later matches are added all the same: a switch with a `temperature` reading
is a switch that also shows a temperature.

### Lights

| Device has | Becomes | Details |
| --- | --- | --- |
| `set dim` with a slider from 0 to 99 (ZWave) | light with brightness | brightness from the `state` reading (`dim 50`), a state of `on` keeps the last brightness (100 % without one), 100 % is sent as `dim 99` |
| `set bri` (HUEDevice) | light with brightness | on from `onoff`, brightness from `bri`, set with `set pct` |
| type `Shelly` with a `light` reading, or `light_0` and `light_1` | light with brightness | on from `light`, brightness from `pct`, which the module keeps while the light is off. Several channels are [one light each](#switches) |
| `set pct` (HomeMatic) | light with brightness | on and brightness from `pct` |
| `set dim06%` ... `dim100%` (FS20) | light with brightness | brightness from `state`, set to the nearest of the sixteen steps |
| type `EnOcean` with `set dim` and a `dim` reading | light with brightness | brightness from `dim`, range from the slider of the command |
| a MQTT device with `set brightness` and a `brightness` reading, as the zigbee2mqtt templates make one | light with brightness | range from the widget of the command, 0 to 254 or 255; also for a light with `set rgb`. A `homebridgeMapping` for `Brightness`, as a template can bring one, is kept as it is |
| attribute `model` is `fs20di` | light | |
| `set hue` | light with hue | range from the slider of the command, else 0 to 359 |
| `set sat` | light with saturation | range from the slider of the command, else 0 to 100 |
| type `MilightDevice` with `set dim` | light | brightness from `brightness`; hue and saturation if `set hue` and `set saturation` exist |
| type `WifiLight` with `set HSV` | light | hue, saturation and brightness, sent together as `set HSV h,s,v` |
| `set rgb` or `set RGB`, and no `set hue` | light | hue, saturation and brightness worked out from the `rgb` or `RGB` reading |
| type `SWAP_0000002200000003` with `set rgb` | light | as above, from the reading `0B-RGBlevel` |
| `set ct` and a `ct` reading | light with colour temperature | in mired, range from the widget of the command within the 140 to 500 HomeKit allows; a widget in kelvin, with numbers above 1000, converts the values to mired and back |

A light that reports the readings `colormode` and `xy` or `ct`, like a HUEDevice, also shows the
right colour in HomeKit after it was set as xy colour or as colour temperature.

### Switches

| Device has | Becomes | Details |
| --- | --- | --- |
| type `Shelly` with a `relay` reading | switch | on from `relay`, not from `state`, which also reports errors |
| type `Shelly` with several channels, `relay_0`, `relay_1` and so on | one switch per channel | set with the number of the channel, `set on 0`. With an `On` or `Brightness` in its `homebridgeMapping` the device is one switch, and the attribute says what it does |
| `set on` and `set off` | switch | off when `state` matches `off` in any case, `A0` or `000000`, on otherwise |
| attribute `setList` with exactly two commands | switch | the first command switches on, the second off; on when `state` is the first. A FHEMWEB widget on a command (`on:noArg`) is left out. Also a light or an outlet by `genericDeviceType`, but no sensor and no `MQTT2_DEVICE` |
| type `SONOSPLAYER` | switch | on while `transportState` is `PLAYING`; `set play` and `set pause` |
| type `harmony`, the hub | one switch per activity | on while `activity` is that activity; `set activity <name>` and `set off`. There is none for `PowerOff`. With an `On` in its `homebridgeMapping` the attribute says what is switched |
| type `harmony`, a device of the hub | not published | with a `genericDeviceType`: on from `power`, `set on` and `set off` |
| type `LightScene` | one switch per scene | on while `state` is that scene; switching it on sends `set scene <name>`, switching it off sends nothing. With an `On` in its `homebridgeMapping` the attribute says what is switched |

The `eventMap` attribute of a device is honoured for entries that map to `on` or `off`.

### Blinds, windows and doors

| Device has | Becomes | Details |
| --- | --- | --- |
| the commands `stop`, `open` and `close` (or `closed`, or `opens` and `closes`), and `set pct` or `set position` | blind | Shelly, ROLLO, zigbee2mqtt, EnOcean and others |
| type `DUOFERN`, `SOMFY` or `Siro` with `set position` | blind | SOMFY is set with `set pos` |
| type `ZWave` with `set positionBlinds` and a `position` reading like `Blind 50 Slat 30`, as a Fibaro FGRM-222 or FGR-223 has with venetian blinds | blind with slats | set with `set positionBlinds` and `set positionSlat`. The slats are a horizontal tilt angle from -90 (0 %) to 90 (100 %). 100 % is sent as 99 |
| type `tahoma` with `set dim` and a `ClosureState` reading | blind | position from `ClosureState`, set with `set dim` |
| `genericDeviceType blind`, or attribute `subType` `blind` or `blindActuator` (HomeMatic), or internal `type` `blind` | blind | `position` and `set position` if the command exists, else `pct` and `set pct`. A ZWave blind is read from `state` (`dim 50`) and set with `set dim`. A device with neither is opened and closed: the lower half of the slider sends `close` (or `closed`, `closes`, `down`), the upper half `open` (or `opens`, `up`), unless it has a `homebridgeMapping`. A HMCCU blind keeps its position from [its datapoints](#homematic-ip-and-homematic-by-way-of-hmccu) |
| a blind with `set stop` | | can be stopped from HomeKit |
| type `Shelly` with two blinds, `pct_0` and `pct_1` | two blinds | set with the number of the channel, `set pct 50 1` |
| reading `motor`, `moving` or `direction` | | which way the blind is moving. For Shelly and ROLLO it is taken from a `state` of `drive-up` or `drive-down`. A blind or window without any of them stands still in HomeKit |
| attribute `model` is `HM-SEC-WIN` | window | position from `state`, 0 for `locked`; position 0 sends `set lock` |
| `genericDeviceType window` with `set pct` | window | position from `pct` |
| `genericDeviceType garage` | garage door | the two commands of the `setList` attribute open and close, without their FHEMWEB widget (`open:noArg`); `on off` for a device that can have a `setList` and has none. Any other door follows its `doorState`, else its `state`, and is set with `open` and `close` if the commands exist, else with `on` and `off`; a door without them only follows the device, unless its `homebridgeMapping` gives `TargetDoorState` a command |
| reading `doorState` | | current door state: `open`, `closed`, `opening`, `closing`. For `genericDeviceType GarageDoorOpener` the target door state follows it as well: open while the door is open or opening, closed otherwise |

While a blind moves, the Home app shows it as opening or closing. The plugin keeps the target
HomeKit asked for until the blind stops. A blind that something else moves, like a switch on the
wall, is shown on its way to the end if it reports which way it is moving.

HomeKit counts how far a blind is open: 100 is open. These count how far it is closed, and are
turned round:

- DUOFERN, EnOcean and Siro
- SOMFY, unless it has `attr positionInverse 1`
- ROLLO, unless it has `attr rl_type HomeKit`
- tahoma, unless it has `attr levelInvert 1`
- Shelly with `attr pct100 closed`
- a device with `levelInverse` in its attribute `param`

EnOcean, Siro, ROLLO, tahoma and Shelly are not turned round if the `homebridgeMapping` has a
`CurrentPosition` or `TargetPosition`: then it says which way they count, with `invert` if needed.

See [blinds in the troubleshooting](troubleshooting.md#blinds) for others that count the other way.

### Locks

| Device has | Becomes | Details |
| --- | --- | --- |
| attribute `model` starts with `HM-SEC-KEY` | lock | state from the `lock` reading; `set lock`, `set unlock`, and `set open` as a push button |
| type `NUKIDevice`, or `genericDeviceType lock` with the commands `lock` and `unlock` | lock | state from `state` (`locked` or `lock`); `set lock`, `set unlock`, and `set open` or `set unlatch` as a push button if there is one |
| any other `genericDeviceType lock` | lock | state from `state` (`locked`, or `lock locked` as a dummy shows it after locking); `set lock locked`, `set lock unlocked`, `set open` |

A lock behind a CCU is recognised by [its role](#homematic-ip-and-homematic-by-way-of-hmccu).

### Remote controls

| Device has | Becomes | Details |
| --- | --- | --- |
| type `HUEDevice` with the internal `type` `ZLLSwitch`, `ZGPSwitch` or `ZHASwitch`, a remote or wall switch of a hue bridge or deCONZ | one programmable switch per button | short and long press from the number in `state`: `2002` is a short press of button 2, `2003` a long one. `ZHASwitch` also has the double press |

- The Home app can start scenes and automations with each press. The press itself is still sent to
  FHEM only, so a `notify` there goes on working.
- A hue bridge says how many buttons a remote has. For deCONZ it is known for the common models of
  Philips, IKEA, Aqara and others. Any other model gets one button; map the rest as shown in
  [a remote control button](mapping.md#a-remote-control-button).
- The cube of Aqara is not published by itself, as it has no buttons.

### Thermostats

| Device has | Becomes | Details |
| --- | --- | --- |
| `set desired-temp` (HomeMatic, Comet DECT) | thermostat | target from `desired-temp`, or from `temperature` if that reading does not exist; valve from `actuator` or `ValvePosition`; with a `set mode` without a widget the modes off, heat and auto |
| `set desiredTemperature` (MAX) | thermostat | target from `desiredTemperature`; valve from `valveposition`; the modes auto and heat from `mode`. Heat sends `mode manual`, which keeps the temperature, auto sends `desiredTemperature auto` |
| type `HUEDevice` with `set heatsetpoint` (deCONZ) | thermostat | target from `heatsetpoint`, 5 to 30 degrees; valve from `valve`. The command [has to be added in FHEM](#a-thermostat-of-deconz) |
| `set desired` (PID20) | thermostat | target from `desired`; current from `measured`; valve from `actuation` |
| `genericDeviceType thermostat` or attribute `subType` `thermostat` | thermostat | needs one of the commands above, or a mapping for `TargetTemperature` |

- The range and the steps of the target temperature are taken from the widget of the set command.
- The current temperature comes from `measured-temp` or `temperature`.
- A thermostat with a valve position is shown as heating while the valve is open. One without is
  always shown as heating.
- The modes come from the values the widget of `set mode` or `set controlMode` lists, if it lists
  two or more of them: `off`, `heat` or `manual`, `cool`, `auto`. zigbee2mqtt has
  `mode:heat,auto,off`, HomeMatic `controlMode:auto,manual,...`. A ZWave thermostat with the
  commands `tmOff` and `tmHeating` can be off or heating.
- A thermostat that is off is not shown as heating. A `running_state` reading says whether it heats.
- HomeKit only offers the modes the device has commands for. See
  [thermostat modes](troubleshooting.md#a-thermostat-offers-modes-it-does-not-have).
- A device that is a thermostat but has no command for the target temperature is reported with
  `is NOT a thermostat`. A command given in the `homebridgeMapping` attribute is taken as it is,
  also when the device does not list it, like a reading of the `readingList` of a dummy.

#### A thermostat of deCONZ

The HUEDevice module reads these thermostats, but has no command to set them until the attribute
`configList` adds one. Without it the device is a thermometer. For the temperature and the modes:

```
attr <device> configList /heatsetpoint (.*)/:perl:{'{"heatsetpoint":'. $VALUE1 * 100 .'}'}\
/mode (.*)/:auto,heat,off:{"mode":"$1"}
```

### Sensors

| Device has | Becomes | Details |
| --- | --- | --- |
| reading `measured-temp` or `temperature` | temperature sensor | down to -270 degrees, as low as homekit goes |
| reading `humidity` | humidity sensor | |
| reading `pressure` | | air pressure, shown by the Eve app |
| reading `luminance`, `illuminance`, `luminosity` or `lux` | light sensor | a device that is something else as well, like a motion detector, shows it as a light sensor next to it |
| type `EnOcean` with the `subType` `occupSensor` or `lightSensor` | | the `brightness` reading as a light sensor |
| attribute `model` is `HM-Sen-LI-O` | light sensor | from the `brightness` reading |
| reading `voc` or `co2` (CO20, netatmo) | air quality sensor | judged from the ppm value: up to 600 excellent, 800 good, 1000 fair, 1500 inferior, above poor; `co2` also as carbon dioxide level |
| type `CUL_FHTTK` | contact sensor | from the `Window` reading |
| type `MAX` with internal `type` `ShutterContact` | contact sensor | from `state` |
| attribute `subType` is `threeStateSensor` (HomeMatic) | contact sensor | from the `contact` reading; tilted counts as open |
| the same with a `model` of `HM-SEC-WDS`, the water detector | leak sensor | `damp` and `wet` are a leak |
| type `CUL_HM` with the `subType` `motionDetector` or `motionAndBtn` | motion sensor | from `motion` |
| type `CUL_HM` with the `subType` `smokeDetector` | smoke sensor | `state` begins with `smoke` |
| type `HUEDevice`, a sensor of a hue bridge or deCONZ, by the end of its internal `type` | | `OpenClose` contact, `Presence` motion, `Water` leak, `Fire` smoke, `CarbonMonoxide` carbon monoxide |
| type `EnOcean`, by its `subType` | | `contact` and `windowHandle` contact, `occupSensor` motion, `smokeDetector` and `FRW` smoke, `liquidLeakage` leak |
| type `MQTT2_DEVICE` without `set on`, with a reading that is `true` or `false`, as zigbee2mqtt has them | | `contact` contact (`true` is closed), `occupancy` motion, `presence` occupancy, `water_leak` leak, `smoke` smoke, `carbon_monoxide` carbon monoxide |
| `genericDeviceType leak` on a rain sensor, like the HomeMatic HM-SEN-RD-O | leak sensor | `rain` in `state` is a leak. HomeKit has no rain sensor, and announces a leak as an alarm, so this is not done by itself |
| `genericDeviceType` `contact`, `motion`, `presence`, `smoke` or `leak`, or the service it stands for | that sensor | from the reading of that name, `occupancy` and `water_leak` as well, else from `state`: a contact from `open`, `closed`, `tilted`, `auf`, `zu`, `offen`, `geschlossen` or `gekippt`, the others from `on`, `1`, `true` or their own word. A contact with any other value is reported in the log with `not handled in values` |
| type `PRESENCE` | occupancy sensor | `state` is `present` |
| type `ROOMMATE` or `GUEST` | occupancy sensor | `presence` is `present` |
| type `RESIDENTS` | security system | `home`, `awoken` and `none` disarmed, `gotosleep` and `asleep` night, `absent` stay, `gone` away; can be set from HomeKit |

### Added to any device

| Device has | Adds |
| --- | --- |
| reading `battery`, `batteryState` or `batteryPercent` | low battery, and the level if there is a number. See [battery](troubleshooting.md#the-battery-is-shown-as-low-although-it-is-fine). |
| reading `volume` or `Volume` | a volume from 0 to 100 the Eve app shows, set with `set volume` or `set Volume` |
| reading `power`, `energy`, `voltage`, `current` | the values the Eve app shows for a plug. `energy` in Wh is converted to kWh, also for a Shelly, which gives no unit. A Shelly with several channels shows `power_0`, `energy_0` and so on with each of them. A `voltage` above 1000 is taken for the millivolt of a battery. |
| reading `firmware` or `D-firmware` | the firmware revision, if the reading holds a version number |
| reading `reachable` | while it is not `1`, `true`, `on` or `online`, reads from HomeKit are answered with an error and the accessory shows as not responding |

For SONOS the `Volume` reading is asked from FHEM on every read, as the module sends no events for
it. With `attr <device> generateVolumeEvent 1` it is followed like any other reading.

## HomeMatic IP and HomeMatic by way of HMCCU

Devices of the types `HMCCUCHN` and `HMCCUDEV` are mapped from their CCU datapoints instead of the
readings of CUL_HM, so HomeMatic IP devices are detected automatically:

| Type | Datapoints | Set command |
| --- | --- | --- |
| switch, outlet | `STATE` | `on` and `off`, else `datapoint <ch>.STATE` |
| dimmer | `pct` or `LEVEL` | `pct`, else `datapoint <ch>.LEVEL` |
| light without `LEVEL`, as `genericDeviceType light` makes a switch actuator | `STATE` | `on` and `off`, else `datapoint <ch>.STATE` |
| blind, shutter | `pct` or `LEVEL`, `LEVEL_2`, `ACTIVITY_STATE` or `DIRECTION` | `pct`, else `datapoint <ch>.LEVEL` |
| thermostat | `SET_POINT_TEMPERATURE`, `SET_TEMPERATURE` or `SETPOINT`, `ACTUAL_TEMPERATURE`, `HUMIDITY`, `LEVEL`, `CONTROL_MODE` or `SET_POINT_MODE` | `desired-temp`, else `datapoint <ch>.<set point datapoint>` |
| garage door (role `DOOR_RECEIVER`, as HmIP-MOD-HO has) | `DOOR_STATE` | `open` and `close`, else `datapoint <ch>.DOOR_COMMAND` |
| lock (role `DOOR_LOCK_STATE_TRANSMITTER`, as HmIP-DLD has, or `KEYMATIC`) | `LOCK_STATE`, or `STATE` for a KeyMatic | `lock`, `unlock` and `open`, else `datapoint <ch>.LOCK_TARGET_LEVEL` |
| contact | `STATE` | read only |
| motion | `MOTION`, `ILLUMINATION` | read only |
| presence | `PRESENCE_DETECTION_STATE`, `ILLUMINATION` | read only |
| smoke | `SMOKE_DETECTOR_ALARM_STATUS`, where `INTRUSION_ALARM` (the detector as siren of the burglar alarm) is no smoke | read only |
| leak | `WATERLEVEL_DETECTED`, `MOISTURE_DETECTED` | read only |
| weather station (role `WEATHER_TRANSMIT`, as HmIP-SWO-PR, HmIP-SWO-B and HmIP-SWO-PL have) | temperature and humidity as for any device, `ILLUMINATION` as a light sensor of its own | read only |

`LOW_BAT` and the datapoints `POWER`, `CURRENT`, `VOLTAGE` and `ENERGY_COUNTER` are mapped as well.
A device with a `VOLTAGE` datapoint shows it as its voltage, not the reading `voltage` that HMCCU
fills with the operating voltage of the device.
The ccu reports `CURRENT` in milliampere, so it is shown in ampere under any reading name, e.g. a
bare `current` with `ccureadingformat datapointlc`.

- The reading names are looked up by datapoint, so any `ccureadingformat` works: `STATE`, `state`,
  `1.STATE` and `ABC1234567:1.STATE` are all recognised.
- On a HMCCUDEV with several channels that carry the same datapoint, select the one to use with
  `attr <device> controldatapoint <channel>.<datapoint>`.
- HMCCU scales `LEVEL` and `LEVEL_2` from the 0.0 to 1.0 of the CCU to 0 to 100 on its own, so
  they are read and set in percent. Once `attr <device> ccuscaleval` is set, HMCCU scales only the
  datapoints the attribute has a rule for; a level without one stays 0.0 to 1.0 and is scaled to
  0 to 100 for HomeKit.
- HMCCU converts `MOTION` to `motion` and `noMotion`, and `PRESENCE_DETECTION_STATE` to `presence`
  and `noPresence`. Both the words and the raw values are understood.
- HMCCU puts words into `LEVEL` at the ends of its range, as the state values of the device say:
  `off` or `closed` is taken for 0, `on` or `open` for the full level.
- A dimmer or blind that is set with `pct` and has a `pct` reading, as
  `attr <device> ccureadingname LEVEL:+pct` makes one, is read from `pct` instead of `LEVEL`. It is
  the level in percent and stays a number.
- Venetian blinds report the slat position as `LEVEL_2`. It is shown as a horizontal tilt angle
  from -90 (slats closed) to 90 (slats open). It is read from the state channel and set on the
  control channel (`cd=` in the definition of a HMCCUDEV, as HmIP-DRBLI4 has). Use
  `homebridgeMapping` for blinds with vertical slats.
- Switching a dimmer on sends `on`, which is full brightness, whatever it had before. HomeKit shows
  the 100 % as soon as FHEM took the command, as a lamp can take some seconds to report it.
- A HmIP-RGBW is a dimmer until its `homebridgeMapping` asks for the colour. The first channel has
  the datapoints `HUE` and `SATURATION` also when the device drives plain white lights, and nothing
  FHEM shows tells which it is. Give the readings the names the device has them under:
  `attr <device> homebridgeMapping Hue=HUE Saturation=SATURATION`. The CCU only takes a colour
  together with the brightness, so all three are set with `set <device> color <brightness> <hue>
  <saturation>`, like `color 60 120 100`. A colour switches a light on that is off. An HMCCU without
  the command `color` for the device only shows the colour.
- The type is taken from the channel roles in the internals `ccurolectrl` and `ccurolestate`
  (or the internal or attribute `ccurole`), then from `ccutype`, then from the datapoints that
  are there. Set `genericDeviceType` if the result is wrong.
- A bare `STATE` or `LEVEL` datapoint is only taken for an actuator if the device also has a
  command to set it, so sensors do not become switches.
- A garage door is open in `OPEN` and `VENTILATION_POSITION`, and stopped in `POSITION_UNKNOWN`,
  where it halted on its way. Its target stays what it was while the position is unknown.
- `values=` in the `homebridgeMapping` attribute take the place of the conversion detected for
  the characteristic.
- The target temperature of a thermostat ranges from 4.5 to 30.5 degrees in steps of 0.5. A set
  point that HMCCU shows as `off` is read as 4.5 degrees, one it shows as `on` as 30.5. The
  modes auto and heat are offered when the device has the commands `auto` and `manu`, and off
  when it also has the command `off`.

At the usual log level every such device gets a line like
`Lamp (HmIP-BDT/DIMMER_VIRTUAL_RECEIVER) mapped as HMCCU light; LEVEL=1.LEVEL x1`.

## Names and identity

| HomeKit shows | Taken from |
| --- | --- |
| name | the `siriName` attribute, else `alias`, else the name of the device |
| manufacturer | `FHEM:<type of the device>` |
| model | the `model` reading, attribute or internal |
| serial number | what identifies the hardware where FHEM knows it (HomeMatic, ZWave, HUE, MAX, SONOS and others), else the `FUUID` of the device |

HomeKit recognises an accessory by its serial number. The one a device was first published with is
kept in `fhemgate-identities.json` in the storage directory of Homebridge, so that the accessory
keeps its room and its automations. Manufacturer, model, serial number and firmware revision can be
set with a mapping, see [accessory information](mapping.md#accessory-information).

## Checking what was detected

1. **The log.** Every published device has a line at the usual log level:

   ```
   [FHEM] Lamp is light
   ```

   Other lines say why a device is missing: `ignoring <device>`, `no accessory created for
   <device> (<type>)`, `<device>: no service type detected`, `<device> is already published`.

2. **The debug log.** With the debug mode of Homebridge on (see
   [log level](configuration.md#log-level)) the plugin lists each device with its mappings:

   ```
   [FHEM] Lamp has
   [FHEM]   On [pct;on,off]
   [FHEM]   Brightness [pct]
   ```

   followed by the services and characteristics it creates, with their first values.

3. **The debug page.** `http://127.0.0.1:8282/cached` on the Homebridge machine shows every reading the plugin follows
   with its value in FHEM and in HomeKit. See [debug page](configuration.md#debug-page).

4. **In FHEM.** `list <devspec of the filter>` shows which devices the plugin is given, and
   `jsonlist2 <device>` what it sees of one: the readings, attributes and `PossibleSets` the
   tables above refer to.
