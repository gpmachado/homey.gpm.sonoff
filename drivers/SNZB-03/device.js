'use strict';

const SonoffBase = require('../sonoffbase');
const { BasicSilentBoundCluster } = require('../../lib/TimeCluster');
const IASZoneHelper = require('../../lib/IASZoneHelper');

class SonoffSNZB03 extends SonoffBase {

    async onNodeInit({ zclNode }) {

        await super.onNodeInit({ zclNode }, { noAttribCheck: true });

        // Silence cluster 0 frames to avoid "cluster_unavailable" errors
        try { 
            if (zclNode.endpoints[1]?.clusters?.basic) {
                zclNode.endpoints[1].bind('basic', new BasicSilentBoundCluster()); 
            }
        } catch { /* best-effort: only silences binding_unavailable logs */ }

        // Fix upgrade from older versions that used alarm_contact
        if (this.hasCapability('alarm_contact') === true) {
            await this.removeCapability('alarm_contact');
            await this.addCapability('alarm_motion');
        }

        // The SNZB-03 is a sleepy end-device. It sends battery reports
        // autonomously; configureReporting often races the sleep window and
        // the Homey Zigbee stack logs an error before our catch can handle it.
        // Listen for battery reports
        const powerConfig = zclNode.endpoints[1].clusters.powerConfiguration;
        if (powerConfig) {
            this._absorbLateGlobalResponses(powerConfig);
            this._onBatteryPercentage ??= value => {
                this._markSeen();
                if (typeof value !== 'number' || value > 200) return; // 0xFF = unknown
                const pct = Math.round(value / 2);
                this.log(`[Battery] ${pct}% (raw=${value})`);
                this.setCapabilityValue('measure_battery', pct).catch(this.error);
            };
            powerConfig.removeListener('attr.batteryPercentageRemaining', this._onBatteryPercentage);
            powerConfig.on('attr.batteryPercentageRemaining', this._onBatteryPercentage);
        }

        this._iasZone = new IASZoneHelper(this, {
            endpointId: 1,
            zoneId: 1,
            sendEnrollOnInit: false,  // Defer to when device wakes up
            readInitialState: false,  // Defer to when device wakes up
            onActivity: () => this._handleWakeActivity(),
            onStatus: zoneStatus => this.zoneStatusChangeNotification(zoneStatus),
        });
        await this._iasZone.init(zclNode);
        this._absorbLateGlobalResponses(zclNode.endpoints[1].clusters.iasZone);

        // Mark enrollment as pending for retry on wake
        this._enrollPending = true;
        this._enrollRetrying = false;

        this.log('SNZB-03 initialized (end-device, operations deferred to wake)');
    }

    async _retryEnrollAndRead() {
        // Try to send enroll response when device wakes up
        if (!this._enrollPending || this._enrollRetrying || !this._iasZone) return;

        this._enrollRetrying = true;
        try {
            const success = await this._iasZone.sendEnrollResponse('wake');
            if (success) this._enrollPending = false;
        } finally {
            this._enrollRetrying = false;
        }
    }

    _handleWakeActivity() {
        this._markSeen();
        this._retryEnrollAndRead().catch(err => {
            this.log('[IAS] Wake enrollment retry failed:', err.message);
        });
    }

    zoneStatusChangeNotification(zoneStatus) {
        const motion = IASZoneHelper.hasAlarm1(zoneStatus);
        this.setCapabilityValue('alarm_motion', motion).catch(this.error);
    }

    _absorbLateGlobalResponses(cluster) {
        if (!cluster || cluster._homeSuiteLateResponseHandlers) return;
        cluster._homeSuiteLateResponseHandlers = true;

        const noop = () => {};
        cluster['onReadAttributes.response'] = noop;
        cluster['onReadAttributesStructured.response'] = noop;
        cluster['onWriteAttributes.response'] = noop;
        cluster['onWriteAttributesAtomic.response'] = noop;
        cluster['onConfigureReporting.response'] = noop;
        cluster.onDefaultResponse = noop;
    }

    onEndDeviceAnnounce() {
        this._markSeen();
        this.log('Device rejoined network (End Device Announce)');
        // Retry enrollment when device wakes up. Battery is handled by
        // autonomous reports/read attempts, not configureReporting.
        this._retryEnrollAndRead();
        const powerConfig = this.zclNode?.endpoints?.[1]?.clusters?.powerConfiguration;
        if (powerConfig) {
            powerConfig.readAttributes(['batteryPercentageRemaining'])
                .then(attrs => {
                    if (attrs.batteryPercentageRemaining <= 200) { // 0xFF = unknown
                        const pct = Math.round(attrs.batteryPercentageRemaining / 2);
                        this.log(`[Battery] Rejoin: ${pct}% (raw=${attrs.batteryPercentageRemaining})`);
                        this.setCapabilityValue('measure_battery', pct).catch(this.error);
                    }
                })
                .catch(err => this.log('[Battery] Could not read on rejoin (will retry):', err.message));
        }
    }

    async _teardown() {
        this._iasZone?.dispose();
        await super._teardown();
    }

    async onDeleted() {
        await this._teardown();
        this.log('SNZB-03 removed');
    }

}

module.exports = SonoffSNZB03;
