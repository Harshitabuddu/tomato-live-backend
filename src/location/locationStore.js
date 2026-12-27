import { encodeGeohash, geohashCellsInRadius, haversineKm } from './geo.js';

/**
 * High-frequency rider location store (in-memory Geohash spatial grid + write-behind batch flush to SQLite).
 *
 * Mirrors a Redis GEO + ZSET heartbeat architecture:
 * - Hot path (pings every 5s): O(1) Map update + geohash cell bucket move, zero disk I/O.
 * - Persistence path: dirty rider locations are coalesced (latest-wins) and flushed in a single SQLite transaction.
 * - Offline detection: riders silent for > offlineSeconds are excluded immediately in queries AND swept periodically.
 */
export class LocationStore {
  constructor(database, config, realtimeHub = null) {
    this.database = database;
    this.config = config;
    this.realtimeHub = realtimeHub;
    this.precision = config.geohashPrecision || 6;
    this.offlineMs = (config.riderOfflineSeconds || 60) * 1000;

    /** @type {Map<string, {riderId: string, lat: number, lng: number, geohash: string, heading: number|null, speed_mps: number|null, lastSeenAt: number, pingTs: number, isOnline: boolean}>} */
    this.riders = new Map();
    /** @type {Map<string, Set<string>>} */
    this.cells = new Map();
    /** @type {Map<string, object>} Coalesced latest-wins write buffer */
    this.dirty = new Map();

    this.metrics = {
      pingsIngested: 0,
      stalePingsIgnored: 0,
      flushesCompleted: 0,
      rowsFlushed: 0,
      ridersMarkedOffline: 0
    };

    this.flushTimer = null;
    this.sweepTimer = null;
    this._prepareStatements();
    this._hydrateFromDb();
  }

  _prepareStatements() {
    const db = this.database.db;
    this.stmtUpdateRiderLoc = db.prepare(`
      UPDATE riders
      SET lat = ?, lng = ?, geohash = ?, heading = ?, speed_mps = ?,
          last_seen_at = ?, last_ping_ts = ?, is_online = ?, updated_at = ?
      WHERE id = ?
    `);
    this.stmtMarkOffline = db.prepare(`
      UPDATE riders SET is_online = 0, updated_at = ? WHERE id = ?
    `);
    this.stmtLoadOnline = db.prepare(`
      SELECT id, lat, lng, geohash, heading, speed_mps, last_seen_at, last_ping_ts, is_online
      FROM riders
      WHERE is_online = 1 AND lat IS NOT NULL AND lng IS NOT NULL
    `);
  }

  _hydrateFromDb() {
    const now = Date.now();
    const rows = this.stmtLoadOnline.all();
    for (const row of rows) {
      if (now - row.last_seen_at > this.offlineMs) {
        this.stmtMarkOffline.run(now, row.id);
        continue;
      }
      const geohash = row.geohash || encodeGeohash(row.lat, row.lng, this.precision);
      const entry = {
        riderId: row.id,
        lat: row.lat,
        lng: row.lng,
        geohash,
        heading: row.heading ?? null,
        speed_mps: row.speed_mps ?? null,
        lastSeenAt: row.last_seen_at,
        pingTs: row.last_ping_ts || row.last_seen_at,
        isOnline: true
      };
      this.riders.set(row.id, entry);
      this._addToCell(geohash, row.id);
    }
  }

  start() {
    if (!this.flushTimer) {
      this.flushTimer = setInterval(() => {
        try {
          this.flush();
        } catch {
          // Keep timer alive on transient errors; dirty entries remain buffered
        }
      }, this.config.locationFlushIntervalMs || 1000);
      this.flushTimer.unref();
    }
    if (!this.sweepTimer) {
      this.sweepTimer = setInterval(() => {
        try {
          this.sweepOffline();
        } catch {
          // Keep sweeper alive
        }
      }, this.config.locationSweepIntervalMs || 5000);
      this.sweepTimer.unref();
    }
  }

  stop() {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.flush();
  }

  _addToCell(geohash, riderId) {
    let bucket = this.cells.get(geohash);
    if (!bucket) {
      bucket = new Set();
      this.cells.set(geohash, bucket);
    }
    bucket.add(riderId);
  }

  _removeFromCell(geohash, riderId) {
    if (!geohash) return;
    const bucket = this.cells.get(geohash);
    if (!bucket) return;
    bucket.delete(riderId);
    if (bucket.size === 0) this.cells.delete(geohash);
  }

  updateLocation(riderId, { lat, lng, heading = null, speed_mps = null, timestamp = null }, now = Date.now()) {
    const pingTs = typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : now;
    const existing = this.riders.get(riderId);

    // Reject out-of-order stale pings if we already have a newer coordinate
    if (existing && pingTs < existing.pingTs) {
      this.metrics.stalePingsIgnored += 1;
      return { accepted: false, stale: true, location: existing };
    }

    const wasOnline = Boolean(
  existing &&
  existing.isOnline &&
  now - existing.lastSeenAt <= this.offlineMs
);

const geohash = encodeGeohash(lat, lng, this.precision);
const isOnline = now - pingTs <= this.offlineMs;
const becameOnline = isOnline && !wasOnline;

    if (existing && existing.geohash !== geohash) {
      this._removeFromCell(existing.geohash, riderId);
    }

    const entry = {
      riderId,
      lat,
      lng,
      geohash,
      heading: heading ?? existing?.heading ?? null,
      speed_mps: speed_mps ?? existing?.speed_mps ?? null,
      lastSeenAt: now,
      pingTs,
      isOnline
    };

    this.riders.set(riderId, entry);
    if (isOnline) {
      this._addToCell(geohash, riderId);
    } else {
      this._removeFromCell(geohash, riderId);
    }

    // Latest-wins coalescing buffer
    this.dirty.set(riderId, entry);
    this.metrics.pingsIngested += 1;

    return {
  accepted: true,
  stale: false,
  becameOnline,
  location: entry
};
  }

  getLocation(riderId, now = Date.now()) {
    const entry = this.riders.get(riderId);
    if (!entry) return null;
    const online = entry.isOnline && now - entry.lastSeenAt <= this.offlineMs;
    return {
      rider_id: entry.riderId,
      lat: entry.lat,
      lng: entry.lng,
      geohash: entry.geohash,
      heading: entry.heading,
      speed_mps: entry.speed_mps,
      is_online: online,
      last_seen_at: entry.lastSeenAt,
      age_seconds: Math.max(0, Math.round((now - entry.lastSeenAt) / 1000))
    };
  }

  /**
   * Returns riders within radiusKm of (lat, lng) sorted by ascending distance.
   * Uses geohash cell buckets when radius is tight; automatically falls back to full scan
   * only for very wide radii or coarser prefixes.
   */
  findNearbyRiders(lat, lng, radiusKm, now = Date.now()) {
    const results = [];
    const checked = new Set();

    const useGrid = radiusKm <= 25 && this.riders.size > 0;
    if (useGrid) {
      const cells = geohashCellsInRadius(lat, lng, radiusKm, this.precision);
      const sampleLen = cells.values().next().value?.length || this.precision;

      if (sampleLen === this.precision) {
        for (const cell of cells) {
          const bucket = this.cells.get(cell);
          if (!bucket) continue;
          for (const riderId of bucket) {
            checked.add(riderId);
            const entry = this.riders.get(riderId);
            if (!entry || !entry.isOnline || now - entry.lastSeenAt > this.offlineMs) continue;
            const dist = haversineKm(lat, lng, entry.lat, entry.lng);
            if (dist <= radiusKm) {
              results.push({ ...entry, distanceKm: dist });
            }
          }
        }
      } else {
        // Coarser prefix fallback
        for (const entry of this.riders.values()) {
          if (!entry.isOnline || now - entry.lastSeenAt > this.offlineMs) continue;
          if (!cells.has(entry.geohash.slice(0, sampleLen))) continue;
          const dist = haversineKm(lat, lng, entry.lat, entry.lng);
          if (dist <= radiusKm) {
            results.push({ ...entry, distanceKm: dist });
          }
        }
      }
    } else {
      for (const entry of this.riders.values()) {
        if (!entry.isOnline || now - entry.lastSeenAt > this.offlineMs) continue;
        const dist = haversineKm(lat, lng, entry.lat, entry.lng);
        if (dist <= radiusKm) {
          results.push({ ...entry, distanceKm: dist });
        }
      }
    }

    results.sort((a, b) => a.distanceKm - b.distanceKm);
    return results;
  }

  getOnlineRiderCount(now = Date.now()) {
    let count = 0;
    for (const entry of this.riders.values()) {
      if (entry.isOnline && now - entry.lastSeenAt <= this.offlineMs) count += 1;
    }
    return count;
  }

  /**
   * Computes live surge multiplier for a zone around (lat, lng).
   * Based on demand (open READY orders) vs supply (online nearby riders).
   */
  computeSurgeMultiplier(lat, lng, openReadyOrdersInZone, radiusKm = 5, now = Date.now()) {
    const nearbyCount = Math.max(1, this.findNearbyRiders(lat, lng, radiusKm, now).length);
    const ratio = openReadyOrdersInZone / nearbyCount;
    if (ratio <= 0.8) return 1.0;
    if (ratio <= 1.5) return 1.15;
    if (ratio <= 2.5) return 1.35;
    if (ratio <= 4.0) return 1.6;
    return 1.9;
  }

  flush() {
    if (this.dirty.size === 0) return 0;
    const batch = Array.from(this.dirty.values());
    this.dirty.clear();
    const now = Date.now();

    this.database.withTransaction(() => {
      for (const loc of batch) {
        this.stmtUpdateRiderLoc.run(
          loc.lat,
          loc.lng,
          loc.geohash,
          loc.heading,
          loc.speed_mps,
          loc.lastSeenAt,
          loc.pingTs,
          loc.isOnline ? 1 : 0,
          now,
          loc.riderId
        );
      }
    });

    this.metrics.flushesCompleted += 1;
    this.metrics.rowsFlushed += batch.length;
    return batch.length;
  }

  sweepOffline(now = Date.now()) {
    const wentOffline = [];
    for (const entry of this.riders.values()) {
      if (entry.isOnline && now - entry.lastSeenAt > this.offlineMs) {
        entry.isOnline = false;
        this._removeFromCell(entry.geohash, entry.riderId);
        this.dirty.delete(entry.riderId);
        wentOffline.push(entry.riderId);
      }
    }

    if (wentOffline.length > 0) {
      this.database.withTransaction(() => {
        for (const riderId of wentOffline) {
          this.stmtMarkOffline.run(now, riderId);
        }
      });
      this.metrics.ridersMarkedOffline += wentOffline.length;
      if (this.realtimeHub) {
        for (const riderId of wentOffline) {
          this.realtimeHub.publishRiderStatus(riderId, {
            rider_id: riderId,
            is_online: false,
            reason: 'SILENT_TIMEOUT',
            offline_after_seconds: Math.round(this.offlineMs / 1000)
          });
        }
      }
    }
    return wentOffline;
  }
}
