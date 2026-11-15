'use strict';

const { BoundCluster } = require('zigbee-clusters');

const ZIGBEE_EPOCH = 946684800;

function getZigbeeUtcSeconds() {
  return Math.floor(Date.now() / 1000) - ZIGBEE_EPOCH;
}

// Offset from UTC (seconds, DST included) of an IANA zone such as 'America/Sao_Paulo'. The app
// runs on the Homey, whose own process zone is UTC, so the user's zone (homey.clock.getTimezone())
// is what has to be reported, or a device that rolls its day over on local time rolls it at UTC midnight.
function getTimezoneOffsetSeconds(timeZone) {
  const now = new Date();
  if (!timeZone) return now.getTimezoneOffset() * -60;
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    }).formatToParts(now);
    const v = Object.fromEntries(parts.map(p => [p.type, Number(p.value)]));
    const asUtc = Date.UTC(v.year, v.month - 1, v.day, v.hour, v.minute, v.second);
    return Math.round((asUtc - Math.floor(now.getTime() / 1000) * 1000) / 1000);
  } catch (err) {
    return now.getTimezoneOffset() * -60;
  }
}

/**
 * TimeServerBoundCluster - a real Time server (ZCL Time cluster, 0x000A).
 *
 * Registered via endpoint.bind('time', new TimeServerBoundCluster()) so the
 * app answers a device's Time queries with live UTC time, timezone offset
 * and a synchronized status - not just a placeholder. Most Tuya/Sonoff
 * devices have an *output* binding to the coordinator's Time cluster
 * (confirmed via device interview) expecting Homey to act as Time server;
 * without any BoundCluster registered here, zigbee-clusters throws
 * binding_unavailable for every such query instead of answering it.
 */
class TimeServerBoundCluster extends BoundCluster {
  // getTimeZone: () => IANA zone name, read on every query so a changed Homey zone is picked up.
  constructor({ onReadAttributes, getTimeZone } = {}) {
    super();
    this._onReadAttributes = onReadAttributes;
    this._getTimeZone = getTimeZone;
  }

  async readAttributes(args) {
    if (args?.attributes?.some(attrId => attrId === 0 || attrId === 7)) {
      this._onReadAttributes?.(args);
    }
    return super.readAttributes(args);
  }

  get time() {
    return getZigbeeUtcSeconds();
  }

  get timeStatus() {
    return { master: true, synchronized: true, masterZoneDst: true };
  }

  get timeZone() {
    return getTimezoneOffsetSeconds(this._getTimeZone?.());
  }

  get standardTime() {
    return this.localTime;
  }

  get localTime() {
    return getZigbeeUtcSeconds() + this.timeZone;
  }

  get lastSetTime() {
    return this.time;
  }

  get validUntilTime() {
    return this.time + 86400;
  }
}

/**
 * BasicSilentBoundCluster - an empty Basic (0x0000) server bound on the endpoint.
 *
 * zigbee-clusters routes a frame by direction: one sent to the server side (the device reading
 * or commanding Homey's Basic) goes to a bound cluster, and without one it is answered with an
 * UNSUPPORTED_CLUSTER error response. With this bound, such a request is handled by BoundCluster
 * instead (a read gets an UNSUPPORTED_ATTRIBUTE record per attribute, not an error frame).
 * Reports from the device (direction to client) go to the client cluster and are not affected.
 */
class BasicSilentBoundCluster extends BoundCluster {
  // No handlers - base class absorbs all incoming frames silently.
}

/**
 * SonoffTimeServerBoundCluster - extends TimeServerBoundCluster with DST attributes.
 *
 * Used by MINI-ZB1GP and similar Sonoff devices that request dstStart/dstEnd/dstShift
 * during Time cluster reads. Without these getters, zigbee-clusters logs
 * "not_implemented" for each missing attribute.
 */
class SonoffTimeServerBoundCluster extends TimeServerBoundCluster {
  get dstStart() {
    return 0;
  }

  get dstEnd() {
    return 0;
  }

  get dstShift() {
    return 0;
  }
}

module.exports = { TimeServerBoundCluster, SonoffTimeServerBoundCluster, BasicSilentBoundCluster };
