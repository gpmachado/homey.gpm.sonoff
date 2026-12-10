'use strict';

const Homey = require('homey');
const { Cluster, TimeCluster } = require('zigbee-clusters');
const SonoffCluster = require('./lib/SonoffCluster');
const SonoffOnOffCluster = require('./lib/SonoffOnOffCluster');
const SonoffPollControlCluster = require('./lib/SonoffPollControlCluster');
const { ZCL_DEBUG } = require('./lib/constants');
const { setupZclDebug } = require('./lib/zclDebug');

module.exports = class MyApp extends Homey.App {

  /**
   * onInit is called when the app is initialized.
   */
  async onInit() {
    // zigbee-clusters frame dumps follow the single ZCL_DEBUG switch in lib/constants.js.
    setupZclDebug(ZCL_DEBUG);

    // First line of every log: which build is running (and whether frame dumps are on).
    this.log(`My Sonoff Devices v${this.homey.manifest?.version ?? "?"} started (ZCL_DEBUG ${ZCL_DEBUG ? 'on' : 'off'})`);

    // Must run before any device's onNodeInit - registers SonoffCluster
    // (0xFC11) globally so zclNode.endpoints[1].clusters['SonoffCluster']
    // resolves for every driver that uses it.
    Cluster.addCluster(SonoffCluster);

    // Time (0x000A) self-registers when zigbee-clusters is required, but
    // registering it explicitly here documents the dependency the same way
    // as SonoffCluster above, instead of relying on that implicit side effect.
    Cluster.addCluster(TimeCluster);

    // Overrides the built-in OnOff cluster (0x0006) with the Sonoff-specific
    // powerOnBehavior attribute - must run before any device's onNodeInit,
    // same as SonoffCluster above.
    Cluster.addCluster(SonoffOnOffCluster);

    // Overrides the built-in Poll Control cluster (0x0020) with the check-in
    // commands it lacks (SNZB-04PR2 hourly check-in) - same timing as above.
    Cluster.addCluster(SonoffPollControlCluster);

    this.log('MyApp has been initialized');

    // Updates the onoff capability in the UI only, without sending a Zigbee
    // command - used to correct the displayed state on devices where
    // detach_mode decouples the physical switch from the relay.
    this.homey.flow.getActionCard('set_ui_onoff')
      .registerRunListener(async (args) => {
        let newValue;
        if (args.status === 'toggle') {
          newValue = !args.device.getCapabilityValue('onoff');
        } else {
          newValue = args.status === 'on';
        }
        await args.device.setCapabilityValue('onoff', newValue);
        return true;
      });

  }

};
