'use strict';

/**
 * @file sonoffRelaySettings.js
 * @description Relay settings on the Sonoff cluster 0xFC11 (ZBMINIR2, MINI-ZBD, MINI-ZB2GS): how a
 * Homey setting maps to a device attribute and back, and the inching frame.
 *
 * Protocol facts (attribute ids, value encodings, the inching frame layout) follow the
 * customClusterEwelink definitions and the inchingControlSet converter in
 * zigbee-herdsman-converters (MIT License, Copyright (c) 2018 Koen Kanters), src/devices/sonoff.ts.
 */

/**
 * One entry per setting key. `attribute` is the SonoffCluster attribute name; `toDevice` turns the
 * stored setting into the wire value, `fromDevice` the reported value into the setting.
 */
const RELAY_SETTINGS = {
  // radioPower (0x0012): 0x14 = turbo on, 0x09 = normal. The setting keys predate the z2m names.
  TurboMode: {
    attribute: 'radioPower',
    toDevice: on => (on ? 0x14 : 0x09),
    fromDevice: raw => raw === 0x14,
  },
  network_led: {
    attribute: 'networkLed',
    toDevice: Boolean,
    fromDevice: Boolean,
  },
  power_on_delay_state: {
    attribute: 'delayedPowerOnState',
    toDevice: Boolean,
    fromDevice: Boolean,
  },
  // delayedPowerOnTime (0x0015) counts half seconds; the setting is in seconds. A disabled delay
  // reads 0, below the setting's minimum of 0.5 s.
  power_on_delay_time: {
    attribute: 'delayedPowerOnTime',
    toDevice: seconds => Math.round(Number(seconds) * 2),
    fromDevice: halfSeconds => Math.max(0.5, halfSeconds / 2),
  },
  // externalTriggerMode (0x0016): a dropdown stores it as text.
  switch_mode: {
    attribute: 'externalTriggerMode',
    toDevice: Number,
    fromDevice: String,
  },
  detach_mode: {
    attribute: 'detachRelayMode',
    toDevice: Boolean,
    fromDevice: Boolean,
  },
};

/** Setting keys whose value is written to the inching frame, not to an attribute. */
const INCHING_KEYS = ['inching_enabled', 'inching_mode', 'inching_time'];

/**
 * Attribute values to write for the changed setting keys among `keys`.
 * @param {string[]} keys - Setting keys to consider (e.g. the ones this endpoint owns).
 * @param {object} settings - newSettings from onSettings.
 * @param {string[]} changedKeys
 * @returns {object} attribute name -> wire value; empty when none of `keys` changed.
 */
function attributesForSettings(keys, settings, changedKeys) {
  const out = {};
  for (const key of keys) {
    if (!changedKeys.includes(key)) continue;
    const { attribute, toDevice } = RELAY_SETTINGS[key];
    out[attribute] = toDevice(settings[key]);
  }
  return out;
}

/**
 * Settings patch for the attributes a read returned.
 * @param {string[]} keys - Setting keys to fill.
 * @param {object} data - readAttributes result.
 * @returns {object} setting key -> value; only keys whose attribute was in `data`.
 */
function settingsFromAttributes(keys, data) {
  const out = {};
  for (const key of keys) {
    const { attribute, fromDevice } = RELAY_SETTINGS[key];
    if (data?.[attribute] !== undefined) out[key] = fromDevice(data[attribute]);
  }
  return out;
}

/**
 * The protocolData frame that sets inching (auto-off after on, or auto-on after off) for a channel:
 * command 0x01, sub-command 0x17, 7 data bytes, sequence 0x80, then flags, channel, the time in half
 * seconds (little-endian), two reserved bytes and an XOR of the first ten bytes.
 * @param {object} opts
 * @param {boolean} opts.enabled
 * @param {number} opts.seconds - 0.5 s steps; rounded and kept within 0.5-32767.5 s.
 * @param {'on'|'off'} opts.mode - 'on' (Auto-On) turns the relay back on `seconds` after it goes off, 'off' (Auto-Off) back off after it goes on (checked on a ZBMINIR2).
 * @param {number} [opts.channel=0] - 0 for the first relay, 1 for the second.
 * @returns {Buffer}
 */
function inchingFrame({ enabled, seconds, mode, channel = 0 }) {
  if (typeof enabled !== 'boolean') throw new TypeError(`inching enabled must be boolean, got ${typeof enabled}`);
  if (mode !== 'on' && mode !== 'off') throw new TypeError(`inching mode must be "on" or "off", got "${mode}"`);
  if (typeof seconds !== 'number' || !(seconds >= 0)) throw new RangeError(`inching time must be a number of seconds, got ${seconds}`);

  const halfSeconds = Math.min(0xFFFF, Math.max(1, Math.round(seconds * 2)));
  const flags = (enabled ? 0x80 : 0) | (mode === 'on' ? 0x01 : 0);
  const frame = Buffer.from([0x01, 0x17, 0x07, 0x80, flags, channel, halfSeconds & 0xFF, halfSeconds >> 8, 0, 0, 0]);
  frame[10] = frame.subarray(0, 10).reduce((xor, byte) => xor ^ byte, 0);
  return frame;
}

module.exports = { RELAY_SETTINGS, INCHING_KEYS, attributesForSettings, settingsFromAttributes, inchingFrame };
