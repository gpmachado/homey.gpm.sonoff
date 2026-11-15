'use strict';

const { ZigBeeDevice } = require('homey-zigbeedriver');
const { CLUSTER } = require('zigbee-clusters');
const { writeAttributesVerbose, installNamedLogging } = require('../lib/zclDebug');
const { ZCL_DEBUG } = require('../lib/constants');
const ActivePoll = require('../lib/ActivePoll');

/**
 * SonoffBase - shared base class for Sonoff Zigbee device drivers.
 * Provides battery-report wiring, retrying attribute reads, filtered
 * attribute writes, and idempotent teardown on uninit/delete.
 *
 * Deliberately does NOT bind anything on the OTA cluster (0x0019): Homey
 * >=13.2 has its own native Zigbee firmware-update mechanism (Device Updates,
 * see https://apps.developer.homey.app/wireless/zigbee/zigbee-firmware-updates)
 * that talks to the device's OTA client directly. An app-level BoundCluster
 * answering queryNextImageRequest itself would race with - and could block -
 * that native flow.
 */
class SonoffBase extends ZigBeeDevice {

  async onNodeInit({ zclNode }, options) {
    installNamedLogging(this);
    this.log(`NodeInit SonoffBase: ${this.getName()}`);
    options = options || {};

    if (ZCL_DEBUG) {
      this.enableDebug();
    }
    this.printNode();
    // The node's address next to the device id of every log line: ties a Zigbee frame, a
    // sniffer capture or a "binding_unavailable" to the device it came from.
    this.log(`[Node] ieee=${this.getData()?.ieeeAddress ?? '-'} nwk=${this.node?.networkAddress ?? '-'}`);

    if (options.noAttribCheck !== true) {
      if ('powerConfiguration' in zclNode.endpoints[1].clusters) {
        // Battery-powered devices report proactively - listen and update capability.
        // Remove-then-add guards against duplicate listeners if onNodeInit runs
        // again on a reused cluster object (node reuse happens on re-init).
        this._onBatteryReport ??= (value) => {
          this._markSeen();
          this.log(`[Battery] ${value / 2}%`);
          this.setCapabilityValue('measure_battery', value / 2).catch(this.error);
        };
        const pc = this.zclNode.endpoints[1].clusters[CLUSTER.POWER_CONFIGURATION.NAME];
        pc.removeListener('attr.batteryPercentageRemaining', this._onBatteryReport);
        pc.on('attr.batteryPercentageRemaining', this._onBatteryReport);
      }
    }

    // Frame hooks: several layers wrap node.handleFrame (this Basic filter, the per-driver
    // frame hooks of ZBMINIR2/MINI-ZBD/MINI-ZB2GS, _installClusterReportInterceptor and the
    // availability manager). Order: this Basic filter first, then the driver's own hook, and
    // the availability manager LAST. The availability manager restores the handler it found
    // when it was installed, so it must be uninstalled first (it is, in _teardown); the
    // others stay for the life of the node and guard against re-wrapping with a flag.
    // Homey's own native Device Updates feature (>=13.2) polls basic.swBuildId
    // directly over the shared Zigbee radio, bypassing our zclNode entirely.
    // Our own 'basic' cluster instance still sees the response frame (shared
    // radio traffic) but has no pending request matching it - no driver here
    // ever reads from 'basic' itself - so it logs 'unknown_command_received'.
    // Accurate (we really didn't ask), but noisy. Drop only frames with no
    // matching _trxHandlers entry, so a genuine future read (ours or the
    // framework's own) is never swallowed.
    if (!this.node._basicReadResponseHookInstalled) {
      this.node._basicReadResponseHookInstalled = true;
      const _basicHook = this.node.handleFrame.bind(this.node);
      this.node.handleFrame = (...args) => {
        const [, clusterId, frame] = args;
        if (clusterId === CLUSTER.BASIC.ID && Buffer.isBuffer(frame) && frame.length >= 3) {
          const mfrSpecific = frame[0] & 0x04;
          const cmdId = mfrSpecific ? (frame.length >= 5 ? frame[4] : -1) : frame[2];
          if (cmdId === 0x01) { // readAttributes response (global)
            const trxSeq = frame[mfrSpecific ? 3 : 1];
            const basicCluster = this.zclNode.endpoints[1].clusters[CLUSTER.BASIC.NAME];
            if (basicCluster && !basicCluster._trxHandlers[trxSeq]) {
              return Promise.resolve();
            }
          }
        }
        return _basicHook(...args);
      };
    }
  }

  // Feeds Homey's native "last seen" on real device activity, at most once per
  // 5 min. For sleepy sensors with no heartbeat there is no availability watchdog
  // here on purpose (a closed door can stay silent for days): whoever reads
  // lastSeenAt decides with its own per-device threshold.
  _markSeen() {
    const now = Date.now();
    if (now - (this._lastSeenPushed ?? 0) < 5 * 60 * 1000) return;
    this._lastSeenPushed = now;
    if (typeof this.setLastSeenAt === 'function') this.setLastSeenAt().catch(() => {});
  }

  // Read an attribute once, only on the device's first-ever init (not on every restart).
  async initAttribute(cluster, attr, handler) {
    if (!this.isFirstInit()) return;
    this.readAttribute(cluster, attr, handler);
  }

  /**
   * Periodically read the Basic cluster (zclVersion - universal, cheap) and
   * feed the result to this._availability as an explicit activity signal.
   * Use for devices with no other frequent traffic of their own (ZBMINIR2,
   * dongles/repeaters) - see AvailabilityManagerPassive/Callback in
   * lib/AvailabilityManager.js, which already covers devices that already
   * poll something else on a short interval (energy meters).
   */
  _startActivePoll(intervalMs = 20 * 60 * 1000) {
    this._activePoll ??= new ActivePoll(this, { intervalMs });
    this._activePoll.start();
  }

  // A power-cycled device announces itself on the network: proof of life, so it
  // restores availability at once instead of waiting for the next frame or poll.
  // Subclasses with their own handler (sleepy sensors) override this.
  onEndDeviceAnnounce() {
    super.onEndDeviceAnnounce();
    this._availability?.notifyActivity('announce');
  }

  // Read one or more attributes with exponential backoff + jitter retry.
  // readAttribute/writeAttributes target this._endpointId (default 1) - set by
  // multi-gang drivers whose sub-devices live on another endpoint.
  async readAttribute(cluster, attr, handler, maxRetries = 3, baseDelay = 3000) {
    if ('NAME' in cluster) cluster = cluster.NAME;
    if (!Array.isArray(attr)) attr = [attr];

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      let value;
      try {
        this.log('Ask attribute', attr);
        value = await this.zclNode.endpoints[this._endpointId ?? 1].clusters[cluster].readAttributes(attr);
        this.log('Got attr', attr, value);
      } catch (e) {
        if (attempt < maxRetries) {
          const delay = baseDelay * Math.pow(2, attempt) * (0.5 + Math.random()); // jitter +/-50%
          this.log(`Retry read attr ${attr} in ${Math.round(delay / 1000)}s (attempt ${attempt + 1}/${maxRetries})`);
          await new Promise(r => this.homey.setTimeout(r, delay));
          continue;
        }
        this.log('Device unreachable - attr read skipped:', attr);
        return;
      }

      // The read succeeded: an error in the caller's handler is not a radio failure and
      // must not trigger another read.
      try {
        handler(value);
      } catch (e) {
        this.error('Read handler failed for', attr, e.message);
      }
      return;
    }
  }

  // Write a single attribute.
  async writeAttribute(cluster, attr, value) {
    const data = {};
    data[attr] = value;
    return this.writeAttributes(cluster, data);
  }

  // Write multiple attributes, silently dropping any key the cluster doesn't
  // declare (and any key not in `filter`, when given).
  async writeAttributes(cluster, attribs, filter = null) {
    let items = {};
    try {
      if ('NAME' in cluster) cluster = cluster.NAME;
      const clust = this.zclNode.endpoints[this._endpointId ?? 1].clusters[cluster];
      items = {};
      for (const key in attribs) {
        if (filter && !filter.includes(key)) continue;
        if (!(key in clust.constructor.attributes)) continue;
        items[key] = attribs[key];
      }

      if (!Object.keys(items).length) {
        this.log('Write attribute', {});
        return undefined;
      }

      this.log('Write attribute', items);
      return await writeAttributesVerbose(this, clust, items);
    } catch (error) {
      this.error('Error write attr', items, error);
      throw error;
    }
  }

  // zigbee-clusters' Cluster#configureReporting throws `new Error(status)` where
  // status is the raw ZCL status string returned by the device. Some of those
  // are definitive ("this attribute/cluster will never support that config")
  // and retrying them changes nothing - only silence/timeout is worth retrying
  // opportunistically on the next sign of device activity.
  static isDefinitiveZclRejection(err) {
    return [
      'UNSUPPORTED_ATTRIBUTE',
      'UNSUPPORTED_CLUSTER',
      'MALFORMED_COMMAND',
      'INVALID_FIELD',
      'INVALID_VALUE',
      'NOT_FOUND',
    ].includes(err?.message);
  }

  // Several Sonoff manufacturer-specific attributes (e.g. acCurrentPowerValue)
  // are transmitted two's-complement but declared/read as uint32 - convert.
  _toSignedInt32(raw) {
    return raw > 0x7fffffff ? raw - 0x100000000 : raw;
  }

  /**
   * Install a node-level `handleFrame` interceptor for a manufacturer-specific
   * cluster whose reportAttributes frames the zigbee-clusters auto-parser
   * can't decode, and/or whose clusterSpecific commands have no BoundCluster
   * handler (causing "binding_unavailable" log spam).
   *
   * The frame handed to handleFrame is the whole ZCL frame: frame control,
   * [manufacturer code (2) if bit 2 is set], sequence number, command id, payload.
   *
   * A global reportAttributes (cmdId 0x0A) is parsed with
   * {@link SonoffBase#_parseReportAttributes} and emits `attr.<name>` events on the
   * cluster instance. Any cluster-specific cmdId listed in `opts.suppressCmdIds`
   * is swallowed silently (global commands with the same id, such as
   * readAttributesResponse 0x01, always reach the framework). Swallowed frames
   * still count as activity: the availability manager and rejoin detection wrap
   * handleFrame outside this hook.
   *
   * Guarded against re-installing on re-init: `this.node` can be reused by the
   * framework across an `onNodeInit` re-run, and wrapping `handleFrame` again
   * on the same node would stack interceptors indefinitely.
   */
  _installClusterReportInterceptor(cluster, { suppressCmdIds = [] } = {}) {
    const endpoint = this.zclNode.endpoints[1];
    const clusterInstance = endpoint.clusters[cluster.NAME];
    if (!clusterInstance) return;

    const installedFlag = `_${cluster.NAME}ReportInterceptorInstalled`;
    if (this.node[installedFlag]) {
      this.log(`[${cluster.NAME}] report interceptor already installed (shared node)`);
      return;
    }

    const attrMap = {};
    for (const [name, def] of Object.entries(cluster.ATTRIBUTES)) {
      if (!attrMap[def.id]) attrMap[def.id] = { name, type: def.type };
    }

    const hook = this.node.handleFrame.bind(this.node);
    this.node.handleFrame = (...args) => {
      const [endpointId, clusterId, frame] = args;
      if (endpointId === 1 && clusterId === cluster.ID && Buffer.isBuffer(frame) && frame.length >= 3) {
        const frameControl = frame[0];
        const clusterSpecific = (frameControl & 0x03) === 0x01;
        const headerLength = (frameControl & 0x04) ? 5 : 3;
        if (frame.length >= headerLength) {
          const cmdId = frame[headerLength - 1];

          if (!clusterSpecific && cmdId === 0x0A) { // reportAttributes
            const { records, complete } = SonoffBase._parseReportAttributes(frame.slice(headerLength), attrMap);
            for (const { name, value } of records) clusterInstance.emit(`attr.${name}`, value);
            if (!complete) this.log(`[${cluster.NAME}] report parsed partially: ${frame.toString('hex')}`);
            return Promise.resolve(); // skip framework auto-parser
          }

          if (clusterSpecific && suppressCmdIds.includes(cmdId)) {
            return Promise.resolve();
          }
        }
      }
      return hook(...args);
    };

    this.node[installedFlag] = true;
  }

  /**
   * Parse a reportAttributes payload (records of attrId u16, type u8, value).
   * Each value is sized from its wire type byte, so a record whose wire type
   * differs from the declared one cannot desync the records after it. A known
   * attribute whose wire type matches its declared one is decoded with that
   * type (the same value the auto-parser would give); a fixed-size number
   * sent with another fixed-size type is decoded generically, and any other
   * mismatch is skipped. Unknown attributes are skipped too. Parsing stops at a type it cannot
   * size (`complete: false`), keeping the records decoded before it.
   *
   * @param {Buffer} data payload after the ZCL header
   * @param {Object<number, {name: string, type: object}>} attrMap
   * @returns {{records: Array<{name: string, value: *}>, complete: boolean}}
   */
  static _parseReportAttributes(data, attrMap) {
    const records = [];
    let offset = 0;
    while (offset + 3 <= data.length) {
      const attrId = data.readUInt16LE(offset);
      const typeId = data[offset + 2];
      offset += 3;
      const size = SonoffBase._zclValueSize(data, offset, typeId);
      if (size === null || offset + size > data.length) return { records, complete: false };
      const attr = attrMap[attrId];
      if (attr) {
        const value = SonoffBase._decodeZclValue(data, offset, size, typeId, attr.type);
        if (value !== undefined) records.push({ name: attr.name, value });
      }
      offset += size;
    }
    return { records, complete: offset === data.length };
  }

  // Bytes taken by a value of ZCL type `typeId` at `offset`, or null when it can't be sized.
  static _zclValueSize(buf, offset, typeId) {
    const fixed = SonoffBase._zclFixedSize(typeId);
    if (fixed !== null) return fixed;
    switch (typeId) {
      case 0x41: case 0x42: // octet / character string, 1-byte length
        return offset + 1 <= buf.length ? 1 + buf[offset] : null;
      case 0x43: case 0x44: // long octet / character string, 2-byte length
        return offset + 2 <= buf.length ? 2 + buf.readUInt16LE(offset) : null;
      case 0x48: case 0x50: case 0x51: { // array / set / bag: element type, u16 count, elements
        if (offset + 3 > buf.length) return null;
        const elementSize = SonoffBase._zclFixedSize(buf[offset]);
        return elementSize === null ? null : 3 + elementSize * buf.readUInt16LE(offset + 1);
      }
      default:
        return null;
    }
  }

  static _zclFixedSize(typeId) {
    if (typeId >= 0x08 && typeId <= 0x0F) return typeId - 0x07; // data8..data64
    if (typeId === 0x10) return 1; // bool
    if (typeId >= 0x18 && typeId <= 0x1F) return typeId - 0x17; // bitmap8..64
    if (typeId >= 0x20 && typeId <= 0x27) return typeId - 0x1F; // uint8..64
    if (typeId >= 0x28 && typeId <= 0x2F) return typeId - 0x27; // int8..64
    const sizes = {
      0x30: 1, 0x31: 2, 0x38: 2, 0x39: 4, 0x3A: 8, // enums, floats
      0xE0: 4, 0xE1: 4, 0xE2: 4, 0xE8: 2, 0xE9: 2, 0xEA: 4, 0xF0: 8, 0xF1: 16,
    };
    return sizes[typeId] ?? null;
  }

  static _decodeZclValue(buf, offset, size, typeId, declaredType) {
    if (declaredType && declaredType.id === typeId) {
      try {
        if (declaredType.length > 0 && declaredType.length === size) return declaredType.fromBuffer(buf, offset);
        if (!(declaredType.length > 0)) {
          const parsed = declaredType.fromBuffer(buf.slice(0, offset + size), offset, true);
          if (parsed && parsed.length === size) return parsed.result;
        }
      } catch (err) {
        // fall through to the generic decoding below
      }
    }
    // Wire type differs from the declared one (or the declared type couldn't decode it).
    const declaredFixed = declaredType?.length > 0;
    const wireFixed = SonoffBase._zclFixedSize(typeId) !== null;
    if (typeId === 0x10) return buf[offset] === 1;
    if (wireFixed && declaredFixed && size <= 6 && typeId < 0x38) {
      const signed = typeId >= 0x28 && typeId <= 0x2F;
      return signed ? buf.readIntLE(offset, size) : buf.readUIntLE(offset, size);
    }
    // Variable-size declared type with no type id of its own (ZCLDataTypes.buffer): raw bytes.
    if (!wireFixed && declaredType && !declaredFixed && Number.isNaN(declaredType.id)) {
      return buf.slice(offset, offset + size);
    }
    // e.g. 0x7002 declared uint32 but sent as a character string: skip rather than hand a
    // listener a value of the wrong kind.
    return undefined;
  }

  // onUninit fires on re-init/restart (onDeleted only on user removal).
  async onUninit() {
    await this._teardown();
  }

  onDeleted() {
    this._teardown();
    this.log('sonoff device removed');
  }

  // Idempotent cleanup - safe to call from both onUninit and onDeleted.
  async _teardown() {
    this.zclNode?.endpoints?.[1]?.clusters?.[CLUSTER.POWER_CONFIGURATION.NAME]
      ?.removeListener('attr.batteryPercentageRemaining', this._onBatteryReport);
    this._activePoll?.stop();
  }

}

module.exports = SonoffBase;
