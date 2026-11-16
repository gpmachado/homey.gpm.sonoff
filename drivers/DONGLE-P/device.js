'use strict';

const { ZigBeeDevice } = require('homey-zigbeedriver');
const { installNamedLogging } = require('../../lib/zclDebug');
const availability = require('../../lib/availability');
const { HEARTBEAT_FAST_MS } = require('../../lib/constants');
const ActivePoll = require('../../lib/ActivePoll');

// No polling: the dongle reports Basic.zclVersion on its own every 10 min, and any frame from it
// keeps it available (25 min timeout) or brings it back. Tested on a paired unit (2026-11-16, at
// 119 s): reports every 119 s; after a power cut the first report came on its own (ZCL seq 0) and
// restored it, so the reporting configuration survives a power cut. The first report after a
// configuration or a boot took about twice the interval, still under the timeout at 600 s.
// That report is the only way back: on boot the router firmware (ti.router, swBuildId 20250403)
// sends no Device_annce, only a 180 s Mgmt_Permit_Joining_req and link status (sniffer,
// donglep/), and Homey hands neither to the app.
// The report needs the Basic binding of the manifest (endpoint 8 -> coordinator), which Homey
// creates only when pairing: a Dongle P paired before it must be removed and paired again.
// The Dongle E keeps the active poll: it reports only with the binding too, and a unit paired
// before has none (tested 2026-11-16).
const HEARTBEAT_MAX_S = 600;
const HEARTBEAT_REPORTING = { zclVersion: { minInterval: 0, maxInterval: HEARTBEAT_MAX_S } };
// Named with the interval: a unit configured at another interval is configured again once.
const REPORTING_STORE_KEY = `reporting_configured_basic_${HEARTBEAT_MAX_S}`;
const CONFIGURE_RETRY_MS = 5 * 60 * 1000;
// Interview: the Dongle P has no endpoint 1 - Basic and Identify are on endpoint 8 (Green Power
// on 242). ActivePoll.basicCluster picks it.

class SonoffDongleDevice extends ZigBeeDevice {

  async onNodeInit() {
    installNamedLogging(this);
    this.log('Sonoff Zigbee Dongle P initialized - acts as a Zigbee router to extend network range');
    this.printNode();

    this._availability = await availability.install(this, { timeout: HEARTBEAT_FAST_MS });
    this._configureHeartbeat();
  }

  // Sent straight through the cluster (not configureAttributeReporting, which resends and prints
  // an [err] per failure). Once accepted it is not resent on later starts. Until then it is
  // retried every 5 min: without it the dongle sends nothing and could never come back.
  async _configureHeartbeat() {
    if (this.getStoreValue(REPORTING_STORE_KEY) || this._configuringReporting || this._deleted) return;
    this._configuringReporting = true;
    try {
      const basic = ActivePoll.basicCluster(this.zclNode);
      if (!basic) throw new Error('no endpoint with a Basic cluster');
      await basic.configureReporting(HEARTBEAT_REPORTING);
      await this.setStoreValue(REPORTING_STORE_KEY, true).catch(() => {});
      this.log(`[Reporting] Basic zclVersion heartbeat configured (max ${HEARTBEAT_MAX_S} s)`);
    } catch (err) {
      this.log('[Reporting] Basic heartbeat configureReporting failed, retry in 5 min:', err.message);
      if (!this._configureRetry && !this._deleted) {
        this._configureRetry = this.homey.setTimeout(() => {
          this._configureRetry = null;
          this._configureHeartbeat();
        }, CONFIGURE_RETRY_MS);
      }
    } finally {
      this._configuringReporting = false;
    }
  }

  onBecameAvailable() {
    this._configureHeartbeat();
  }

  async _teardown() {
    this._deleted = true;
    if (this._configureRetry) this.homey.clearTimeout(this._configureRetry);
    this._configureRetry = null;
    await this._availability?.uninstall().catch(() => {});
  }

  onEndDeviceAnnounce() {
    super.onEndDeviceAnnounce();
    this._availability?.notifyActivity('announce');
    this.setStoreValue(REPORTING_STORE_KEY, false).catch(() => {});
    this._configureHeartbeat();
  }

  async onUninit() {
    await this._teardown();
  }

  async onDeleted() {
    await this._teardown();
    this.log('Sonoff Dongle removed');
  }

}

module.exports = SonoffDongleDevice;
