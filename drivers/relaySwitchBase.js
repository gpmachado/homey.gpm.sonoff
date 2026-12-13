'use strict';

const SonoffCluster = require('../lib/SonoffCluster');
const { CLUSTER, BoundCluster } = require('zigbee-clusters');
const SonoffBase = require('./sonoffbase');
const { writeAttributesVerbose } = require('../lib/zclDebug');
const { installRejoinDetection, triggerRejoin } = require('../lib/rejoin');
const availability = require('../lib/availability');
const { HEARTBEAT_MEDIUM_MS } = require('../lib/constants');
const {
    RELAY_SETTINGS, INCHING_KEYS, attributesForSettings, settingsFromAttributes, inchingFrame,
} = require('../lib/sonoffRelaySettings');

/**
 * @file relaySwitchBase.js
 * @description Shared driver for the ZBMINIR2 and MINI-ZBD (same firmware: z2m lists MINI-ZBD
 * as a white-label of the ZBMINIR2's own device definition, and this file is what running the
 * same code as two files, kept in sync by hand, actually looked like - a 2026-09-27 diff of the
 * two device.js files showed every remaining difference was a driver-id-derived string, an
 * unused `Cluster` import and an import/method ordering difference). MINI-ZB2GS is close but not
 * merged here yet: it is a multi-gang node (main + sub device), which this class does not handle.
 *
 * Each driver keeps its own folder (`driver.compose.json`, icons, settings) for a distinct name
 * and icon per model in the Homey app - only the `device.js` logic is shared. A driver's own
 * device.js is expected to be an empty subclass:
 *   const RelaySwitchBase = require('../relaySwitchBase');
 *   class SonoffZBMINIR2 extends RelaySwitchBase {}
 *   module.exports = SonoffZBMINIR2;
 *
 * Everything driver-specific (the click flow card id, log prefixes, node-level flags) is derived
 * from `this.driver.id`, which Homey sets from the driver's own manifest `id` - confirmed to match
 * the strings the two original files had hardcoded (`ZBMINIR2`, `MINI-ZBD`).
 */

// Settings kept on the Sonoff cluster (see lib/sonoffRelaySettings.js for the conversions).
const RELAY_SETTING_KEYS = ['TurboMode', 'network_led', 'power_on_delay_state', 'power_on_delay_time', 'switch_mode', 'detach_mode'];

// Handles external switch commands (detach_mode) sent directly to the hub
class MyOnOffBoundCluster extends BoundCluster {
    constructor(device) {
        super();
        this._device = device;
        this._click = device.homey.flow.getDeviceTriggerCard(`${device.driver.id}:click`);
    }
    toggle() {
        this._device.log('[detach_mode] toggle received (external switch)');
        this._click.trigger(this._device, {}, {}).catch(this._device.error);
    }
    setOn() {
        this._device.log('[detach_mode] setOn received (external switch)');
        this._device.setCapabilityValue('onoff', true).catch(this._device.error);
    }
    setOff() {
        this._device.log('[detach_mode] setOff received (external switch)');
        this._device.setCapabilityValue('onoff', false).catch(this._device.error);
    }
    onWithTimedOff({ onOffControl, onTime, offWaitTime }) {
        this._device.log('[detach_mode] onWithTimedOff received', { onOffControl, onTime, offWaitTime });
    }
    offWithEffect() {
        this._device.log('[detach_mode] offWithEffect received (external switch)');
        this._device.setCapabilityValue('onoff', false).catch(this._device.error);
    }
}

class RelaySwitchBase extends SonoffBase {

    async onNodeInit({ zclNode }) {

        super.onNodeInit({ zclNode });

        if (this.hasCapability('onoff')) {
            // registerCapability's default send waits up to 10s for a ZCL response and
            // times out here ("Timeout: Expected Response"). A sniffer capture shows
            // this device DOES answer a similarly-shaped On command from a different
            // controller, so it isn't a firmware limitation - waitForResponse: false
            // just stops the JS side from waiting (see zigbee-clusters Cluster.js:
            // `if (opts.waitForResponse === false) return this.sendFrame(payload);`),
            // it doesn't change what's sent on the wire or what the device does.
            // Instead, wire the capability manually:
            //   - SET:    registerCapabilityListener with waitForResponse: false (fire-and-forget)
            //   - REPORT: cluster attr.onOff event -> setCapabilityValue
            const _onOffCluster = zclNode.endpoints[1].clusters.onOff;

            this._onOnOff ??= value => {
                this.log(`handle report (cluster: onOff, capability: onoff), parsed payload: ${value}`);
                this.setCapabilityValue('onoff', value).catch(this.error);
            };
            _onOffCluster.removeListener('attr.onOff', this._onOnOff);
            _onOffCluster.on('attr.onOff', this._onOnOff);

            this.registerCapabilityListener('onoff', async value => {
                this.log(`set onoff -> ${value} (cluster: onOff, endpoint: 1)`);
                if (value) {
                    return _onOffCluster.setOn({}, { waitForResponse: false });
                }
                return _onOffCluster.setOff({}, { waitForResponse: false });
            });
        }

        // Deferred 30 s: mesh routes are stale immediately after boot.
        // Plus 0-60 s of random spread: with 21 relays the fixed 30 s fired 21 writes in 240 ms, and
        // once all of them failed with 'Could not reach device' at the same time.
        // Firing configureAttributeReporting before the route is established generates
        // [err] stack traces from homey-zigbeedriver's executeMethod - harmless but noisy.
        this.homey.setTimeout(() => {
            if (!this.zclNode) return;
            this.zclNode.endpoints[1].clusters.onOff.configureReporting({
                onOff: { minInterval: 0, maxInterval: 1800, minChange: 1 }, // 30 min
            }).catch(err => this.log('[Reporting] boot config failed:', err.message));
        }, 30_000 + Math.floor(Math.random() * 60_000));

        this.zclNode.endpoints[1].bind(CLUSTER.ON_OFF.NAME, new MyOnOffBoundCluster(this));

        // Power-cut detection: OnOff report + SonoffCluster report within 200 ms (sniffer confirmed:
        // ~8ms apart on real boot dumps; periodic 0xFC11 heartbeats arrive alone, gap >> 200ms).
        // Shared helper (lib/FrameMiddleware.js, FRAME_PRIORITY.REJOIN). The write guard reproduces
        // the old per-driver inline hook's behaviour exactly: a settings write's own report burst
        // can otherwise match the same pattern, so a match within 30 s of our last write is
        // ignored - checked before the module's own cooldown is touched, so that false match
        // never consumes it.
        installRejoinDetection(this, {
            sonoffClusterId: SonoffCluster.ID,
            windowMs: 200,
            cooldownMs: 30_000,
            writeGuardMs: 30_000,
            getLastWriteAt: () => this._lastSonoffWriteAt ?? 0,
        });

        // Drop the Sonoff cluster's own 0x0B reply (inching); ZCL default responses pass (see SonoffBase).
        this._installAckSuppressHandler();

        // Read initial data so the settings UI reflects the device's actual
        // configuration rather than Homey's stored defaults.
        await this.checkAttributes();

        // onOff is configured for a 30 min max report interval (see above);
        // 90 min gives 3x that as buffer, matching the "medium tier" used for
        // other Sonoff onOff-reporting mains devices. Confirmed same firmware across both
        // drivers using this base (z2m lists MINI-ZBD as a white-label of the ZBMINIR2), so the
        // same tier applies to both - not yet confirmed with hours of real-hardware logs on a
        // MINI-ZBD unit specifically (see TODO.md).
        this._availability = await availability.install(this, { timeout: HEARTBEAT_MEDIUM_MS });
        // No frequent traffic of its own beyond onOff reports - an active poll
        // every 20 min (see SonoffBase) keeps the last-seen time fresh independent
        // of whether the device happens to report anything.
        this._startActivePoll();

        this.log(`${this.driver.id} initialized`);
    }

    async _teardown() {
        await super._teardown(); // stops the active poll before the manager goes away
        await this._availability?.uninstall().catch(() => {});
    }

    async onSettings({ newSettings, changedKeys }) {
        const writes = [];
        if (changedKeys.includes('power_on_behavior')) {
            writes.push(['power-on behavior', () => writeAttributesVerbose(this, this.zclNode.endpoints[1].clusters.onOff,
                { powerOnBehavior: newSettings.power_on_behavior })]);
        }

        const sonoffWrite = attributesForSettings(RELAY_SETTING_KEYS, newSettings, changedKeys);
        this._lastSonoffWriteAt = Date.now();
        if (Object.keys(sonoffWrite).length) {
            writes.push([Object.keys(sonoffWrite).join(', '), () => {
                // Again here: a power-on write that timed out may have used 10 s of the rejoin guard.
                this._lastSonoffWriteAt = Date.now();
                return this.writeAttributes(SonoffCluster, sonoffWrite);
            }]);
        }

        if (changedKeys.some(key => INCHING_KEYS.includes(key))) {
            writes.push(['inching', () => this.setInching(
                newSettings.inching_enabled,
                newSettings.inching_time,
                newSettings.inching_mode,
            )]);
        }
        await this._runSettingWrites(writes);
    }

    /**
     * Set inching: the relay turns itself back after `time` seconds.
     * @param {boolean} enabled
     * @param {number} time - seconds, 0.5 s steps
     * @param {'on'|'off'} mode - 'on' (Auto-On) turns back on after the time, 'off' (Auto-Off) turns back off
     */
    async setInching(enabled = false, time = 1, mode = 'on') {
        const data = inchingFrame({ enabled, seconds: time, mode });
        this.log('inching ->', { enabled, mode, seconds: time });
        await this.zclNode.endpoints[1].clusters.SonoffCluster
            .protocolData({ data }, { disableDefaultResponse: true, waitForResponse: false })
            .catch(err => { this.error('inching write failed:', err.message); throw err; });
    }

    // Called by the rejoin detection (lib/rejoin.js), whose 30 s cooldown already merges the
    // reports of one boot.
    _notifyRejoin() {
        this.log('Device rejoined');
        triggerRejoin(this);
    }

    // Rejoin is detected from the SonoffCluster boot dump (installRejoinDetection above),
    // not from ZDO Device Announce - the base class's default onEndDeviceAnnounce()
    // (just a log line) is fine as-is.

    async checkAttributes() {
        this.readAttribute(CLUSTER.ON_OFF, ['powerOnBehavior'], (data) => {
            this.setSettings({ power_on_behavior: data.powerOnBehavior }).catch(this.error);
        });

        const attributes = RELAY_SETTING_KEYS.map(key => RELAY_SETTINGS[key].attribute);
        this.readAttribute(SonoffCluster, attributes, (data) => {
            const patch = settingsFromAttributes(RELAY_SETTING_KEYS, data);
            if (Object.keys(patch).length) this.setSettings(patch).catch(this.error);
        });
    }

    async onDeleted() {
        await this._teardown();
        this.log(`${this.driver.id} removed`);
    }

}

module.exports = RelaySwitchBase;
