'use strict';

const SonoffCluster = require('../../lib/SonoffCluster');
const {
    RELAY_SETTINGS, INCHING_KEYS, attributesForSettings, settingsFromAttributes, inchingFrame,
} = require('../../lib/sonoffRelaySettings');
const { CLUSTER, BoundCluster } = require('zigbee-clusters');
const SonoffBase = require('../sonoffbase');
const { triggerRejoin } = require('../../lib/rejoin');
const availability = require('../../lib/availability');
const { HEARTBEAT_MEDIUM_MS } = require('../../lib/constants');
const { writeAttributesVerbose } = require('../../lib/zclDebug');
const { getNodeDevices, updateSiblingNames } = require('../../lib/connectedDevices');
const { FrameMiddleware, FRAME_PRIORITY } = require('../../lib/FrameMiddleware');

/**
 * SonoffMINIZB2GS - MINI-ZB2GS (DUO) 2-gang switch, one Homey device per gang.
 *
 * Two sub-devices share a single Zigbee node (same pattern as the NovaDigital
 * multi-gang switches):
 *   - main device  -> endpoint 1 (subDeviceId: undefined), channel 1
 *   - secondSwitch -> endpoint 2, channel 2
 *
 * Both endpoints carry onOff (0x0006) and SonoffCluster (0xFC11), so per-gang
 * settings (switch mode, power-on behaviour/delay, inching) live on the gang's
 * own endpoint. Device-wide settings (turbo mode, network LED) and the detach
 * relay bitmap (detachRelayMode2, bit0 = ch1, bit1 = ch2) live on endpoint 1
 * - see zigbee-herdsman-converters' MINI-ZB2GS definition.
 *
 * Availability, active poll and rejoin detection run on the main device only;
 * lib/availability.js cascades availability to the second gang and
 * triggerRejoin (lib/rejoin.js) fires the rejoin card on both tiles.
 */

const GANG_ENDPOINT = {
    secondSwitch: 2,
};

// Handles external switch commands (detach relay mode) sent directly to the hub
class MyOnOffBoundCluster extends BoundCluster {
    constructor(device) {
        super();
        this._device = device;
        this._click = device.homey.flow.getDeviceTriggerCard('MINI-ZB2GS:click');
    }
    toggle() {
        this._device.log(`[detach_mode] toggle received (external switch, ep${this._device._endpointId})`);
        this._click.trigger(this._device, {}, {}).catch(this._device.error);
    }
    setOn() {
        this._device.log(`[detach_mode] setOn received (external switch, ep${this._device._endpointId})`);
        this._device.setCapabilityValue('onoff', true).catch(this._device.error);
    }
    setOff() {
        this._device.log(`[detach_mode] setOff received (external switch, ep${this._device._endpointId})`);
        this._device.setCapabilityValue('onoff', false).catch(this._device.error);
    }
    onWithTimedOff({ onOffControl, onTime, offWaitTime }) {
        this._device.log('[detach_mode] onWithTimedOff received', { onOffControl, onTime, offWaitTime });
    }
    offWithEffect() {
        this._device.log(`[detach_mode] offWithEffect received (external switch, ep${this._device._endpointId})`);
        this._device.setCapabilityValue('onoff', false).catch(this._device.error);
    }
}

// Sonoff-cluster settings per gang (on the gang's own endpoint) and for the whole device (endpoint 1,
// main device only). Conversions in lib/sonoffRelaySettings.js.
const GANG_SETTING_KEYS = ['power_on_delay_state', 'power_on_delay_time', 'switch_mode'];
const MAIN_SETTING_KEYS = ['TurboMode', 'network_led'];

class SonoffMINIZB2GS extends SonoffBase {

    async onNodeInit({ zclNode }) {

        const { subDeviceId } = this.getData();
        this._endpointId = GANG_ENDPOINT[subDeviceId] ?? 1;
        this._isMainDevice = !subDeviceId;

        super.onNodeInit({ zclNode });
        this.log(`MINI-ZB2GS init - gang ${this._endpointId} (${this._isMainDevice ? 'main' : subDeviceId})`);

        if (this.hasCapability('onoff')) {
            // Same fire-and-forget wiring as ZBMINIR2: this family's firmware
            // doesn't reliably answer setOn/setOff with a ZCL Default Response,
            // so registerCapability's 10s wait would time out. The onOff report
            // that follows the switch updates the capability.
            const _onOffCluster = zclNode.endpoints[this._endpointId].clusters.onOff;

            this._onOnOff ??= value => {
                this.log(`handle report (cluster: onOff, capability: onoff, ep${this._endpointId}), parsed payload: ${value}`);
                this.setCapabilityValue('onoff', value).catch(this.error);
            };
            _onOffCluster.removeListener('attr.onOff', this._onOnOff);
            _onOffCluster.on('attr.onOff', this._onOnOff);

            this.registerCapabilityListener('onoff', async value => {
                this.log(`set onoff -> ${value} (cluster: onOff, endpoint: ${this._endpointId})`);
                if (value) {
                    return _onOffCluster.setOn({}, { waitForResponse: false });
                }
                return _onOffCluster.setOff({}, { waitForResponse: false });
            });
        }

        // Deferred 30 s: mesh routes are stale immediately after boot (see ZBMINIR2).
        // Plus 0-60 s of random spread: with 21 relays the fixed 30 s fired 21 writes in 240 ms, and
        // once all of them failed with 'Could not reach device' at the same time.
        this.homey.setTimeout(() => {
            if (!this.zclNode) return;
            this.zclNode.endpoints[this._endpointId].clusters.onOff.configureReporting({
                onOff: { minInterval: 0, maxInterval: 1800, minChange: 1 }, // 30 min
            }).catch(err => this.log('[Reporting] boot config failed:', err.message));
        }, 30_000 + Math.floor(Math.random() * 60_000));

        this.zclNode.endpoints[this._endpointId].bind(CLUSTER.ON_OFF.NAME, new MyOnOffBoundCluster(this));

        // The node is shared by both gangs: its frame handlers belong to the main device.
        if (this._isMainDevice) {
            this._installAckSuppressHandler();
            this._installBootSignatureHandler();
        }

        // Read initial data so the settings UI reflects the device's actual
        // configuration rather than Homey's stored defaults.
        await this.checkAttributes();

        if (this._isMainDevice) {
            // Both gangs report onOff every <=30 min; 90 min gives 3x that as
            // buffer (medium tier, same as ZBMINIR2). The watchdog cascades to
            // the second gang (lib/availability.js, sibling cascade).
            this._availability = await availability.install(this, { timeout: HEARTBEAT_MEDIUM_MS });
            this._startActivePoll();
        } else {
            // Show the main gang's device-wide settings as read-only labels.
            const main = getNodeDevices(this).find(d => d._isMainDevice);
            if (main) main._propagateGlobalLabels();

        }

        updateSiblingNames(this).catch(() => {});

        this.log(`MINI-ZB2GS gang ${this._endpointId} initialized`);
    }

    /**
     * Power-cut detection: on power-up both endpoints report onOff 0x4003 (startUpOnOff) with the
     * ZCL sequence restarted - EP1 seq 0x02, then EP2 seq 0x04 within ~80 ms (field logs
     * 2026-10-22/23: 11 power cuts, no false hit among 49 0x4003 reports; a settings write reports
     * one endpoint with a high seq). The ZBMINIR2 pattern (0xFC11 within 200 ms of an onOff
     * report, lib/rejoin.js) never matches here: this unit dumps every 500 ms.
     * No End Device Announce is sent.
     *
     * Only observes. A re-init registers the same id again, so the new instance takes over.
     */
    _installBootSignatureHandler() {
        let bootEp1At = -Infinity;
        FrameMiddleware.for(this.node).register('rejoin', FRAME_PRIORITY.REJOIN, (endpointId, clusterId, frame) => {
            if (clusterId !== CLUSTER.ON_OFF.ID || !Buffer.isBuffer(frame) || frame.length < 5) return;
            const mfrSpecific = (frame[0] & 0x04) !== 0;
            if (mfrSpecific || frame[2] !== 0x0A || frame.readUInt16LE(3) !== 0x4003) return;
            const seq = frame[1];
            if (endpointId === 1 && seq === 0x02) bootEp1At = Date.now();
            else if (endpointId === 2 && seq === 0x04 && Date.now() - bootEp1At < 500) this._notifyRejoin();
        });
    }

    async onSettings({ newSettings, changedKeys }) {
        const ep = this.zclNode.endpoints[this._endpointId];

        const writes = [];

        if (changedKeys.includes('power_on_behavior')) {
            writes.push(['power-on behavior', () => writeAttributesVerbose(this, ep.clusters.onOff,
                { powerOnBehavior: newSettings.power_on_behavior })]);
        }

        const gangWrite = attributesForSettings(GANG_SETTING_KEYS, newSettings, changedKeys);
        if (Object.keys(gangWrite).length) {
            writes.push([Object.keys(gangWrite).join(', '), () => this.writeAttributes(SonoffCluster, gangWrite)]);
        }

        const mainWrite = attributesForSettings(MAIN_SETTING_KEYS, newSettings, changedKeys);
        if (Object.keys(mainWrite).length) {
            writes.push([Object.keys(mainWrite).join(', '), () => this.writeAttributes(SonoffCluster, mainWrite)]);
        }

        if (changedKeys.includes('detach_mode')) {
            writes.push(['detach mode', () => this._setDetachRelay(Boolean(newSettings.detach_mode))]);
        }

        if (changedKeys.some(key => INCHING_KEYS.includes(key))) {
            writes.push(['inching', () => this.setInching(
                newSettings.inching_enabled,
                newSettings.inching_time,
                newSettings.inching_mode
            )]);
        }

        await this._runSettingWrites(writes);
        // onSettings runs before the new values are stored.
        if (Object.keys(mainWrite).length) setImmediate(() => this._propagateGlobalLabels(newSettings));
    }

    /**
     * Detach relay is one bitmap for the whole device (detachRelayMode2 on
     * endpoint 1, bit0 = channel 1, bit1 = channel 2) - read-modify-write so
     * changing one gang leaves the other untouched. Falls back to the other
     * gang's stored setting if the read fails.
     */
    async _setDetachRelay(enabled) {
        const cluster = this.zclNode.endpoints[1].clusters[SonoffCluster.NAME];
        const myBit = 1 << (this._endpointId - 1);
        let current;
        try {
            ({ detachRelayMode2: current } = await cluster.readAttributes(['detachRelayMode2']));
        } catch (err) {
            this.log('[detach_mode] bitmap read failed, using stored settings:', err.message);
        }
        if (typeof current !== 'number') {
            current = 0;
            for (const d of getNodeDevices(this)) {
                if (d !== this && d.getSetting('detach_mode')) current |= 1 << ((d._endpointId ?? 1) - 1);
            }
        }
        const value = enabled ? (current | myBit) : (current & ~myBit);
        this.log(`[detach_mode] gang ${this._endpointId} -> ${enabled} (bitmap 0x${current.toString(16)} -> 0x${value.toString(16)})`);
        return writeAttributesVerbose(this, cluster, { detachRelayMode2: value });
    }

    /**
     * Set inching for this gang: the same frame as the ZBMINIR2 with the channel byte set, sent to the
     * gang's own endpoint.
     * @param {boolean} enabled
     * @param {number} time - seconds, 0.5 s steps
     * @param {'on'|'off'} mode - 'on' (Auto-On) turns back on after the time, 'off' (Auto-Off) turns back off
     */
    async setInching(enabled = false, time = 1, mode = 'on') {
        const data = inchingFrame({ enabled, seconds: time, mode, channel: this._endpointId - 1 });
        this.log('inching ->', { gang: this._endpointId, enabled, mode, seconds: time });
        await this.zclNode.endpoints[this._endpointId].clusters[SonoffCluster.NAME]
            .protocolData({ data }, { disableDefaultResponse: true, waitForResponse: false })
            .catch(err => { this.error('inching write failed:', err.message); throw err; });
    }

    /**
     * Fires the device_rejoined flow trigger (main device; triggerRejoin
     * cascades the card to the second gang).
     * Guard: 5 s cooldown. The signature matches once per boot (the second dump
     * ~11 s later has other sequence numbers); the field test cut power twice
     * within 13 s, which a longer cooldown would merge.
     */
    _notifyRejoin() {
        const now = Date.now();
        if ((now - (this._lastRejoinTs ?? 0)) < 5_000) return;
        this._lastRejoinTs = now;
        this.log('Device rejoined');
        triggerRejoin(this);
    }

    async checkAttributes() {
        this.readAttribute(CLUSTER.ON_OFF, ['powerOnBehavior'], (data) => {
            this.setSettings({ power_on_behavior: data.powerOnBehavior }).catch(this.error);
        });

        const keys = this._isMainDevice ? [...GANG_SETTING_KEYS, ...MAIN_SETTING_KEYS] : GANG_SETTING_KEYS;
        this.readAttribute(SonoffCluster, keys.map(key => RELAY_SETTINGS[key].attribute), (data) => {
            const patch = settingsFromAttributes(keys, data);
            if (!Object.keys(patch).length) return;
            this.setSettings(patch)
                .then(() => { if (this._isMainDevice) this._propagateGlobalLabels(); })
                .catch(this.error);
        });

        // Detach relay bitmap lives on endpoint 1 for both gangs.
        try {
            const { detachRelayMode2: bitmap } = await this.zclNode.endpoints[1].clusters[SonoffCluster.NAME]
                .readAttributes(['detachRelayMode2']);
            if (typeof bitmap === 'number') {
                this.setSettings({ detach_mode: Boolean(bitmap & (1 << (this._endpointId - 1))) }).catch(this.error);
            }
        } catch (err) {
            this.log('[detach_mode] initial read failed:', err.message);
        }
    }

    // -------------------------------------------------------------------------
    // Global settings propagation to secondary device tile
    // (same as _propagateSwitchModeLabel in the NovaDigital 2/3-gang drivers)
    // -------------------------------------------------------------------------

    /**
     * Mirror the main gang's device-wide settings (turbo mode, network LED) as
     * read-only labels on the second gang ("Global setting -- change from Gang 1").
     * @param {object} [settings] - main gang settings (default: stored ones)
     */
    _propagateGlobalLabels(settings = this.getSettings()) {
        const onOff = value => (value ? 'On' : 'Off');
        const labels = {
            TurboMode_readonly: onOff(settings.TurboMode),
            network_led_readonly: onOff(settings.network_led),
        };
        const siblings = getNodeDevices(this).filter(d => !d._isMainDevice);
        for (const sibling of siblings) {
            sibling.setSettings(labels).catch(() => {});
        }
    }

    onRenamed(name) {
        this.log(`Device renamed to: ${name}`);
        updateSiblingNames(this).catch(() => {});
    }

    async _teardown() {
        await super._teardown(); // stops the active poll before the manager goes away
        await this._availability?.uninstall().catch(() => {});
    }

    async onDeleted() {
        await this._teardown();
        this.log(`MINI-ZB2GS gang ${this._endpointId} removed`);
    }

}

module.exports = SonoffMINIZB2GS;
