const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';
const EARTH_RADIUS_KM = 6371;

export function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

export function encodeGeohash(lat, lng, precision = 6) {
  let latMin = -90;
  let latMax = 90;
  let lngMin = -180;
  let lngMax = 180;
  let hash = '';
  let bits = 0;
  let ch = 0;
  let isEven = true;

  while (hash.length < precision) {
    if (isEven) {
      const mid = (lngMin + lngMax) / 2;
      if (lng >= mid) {
        ch = (ch << 1) | 1;
        lngMin = mid;
      } else {
        ch <<= 1;
        lngMax = mid;
      }
    } else {
      const mid = (latMin + latMax) / 2;
      if (lat >= mid) {
        ch = (ch << 1) | 1;
        latMin = mid;
      } else {
        ch <<= 1;
        latMax = mid;
      }
    }
    isEven = !isEven;
    bits += 1;
    if (bits === 5) {
      hash += BASE32[ch];
      bits = 0;
      ch = 0;
    }
  }
  return hash;
}

export function decodeGeohashBounds(hash) {
  let latMin = -90;
  let latMax = 90;
  let lngMin = -180;
  let lngMax = 180;
  let isEven = true;

  for (let i = 0; i < hash.length; i += 1) {
    const idx = BASE32.indexOf(hash[i]);
    if (idx === -1) throw new Error(`Invalid geohash character: ${hash[i]}`);
    for (let bit = 4; bit >= 0; bit -= 1) {
      const mask = 1 << bit;
      if (isEven) {
        const mid = (lngMin + lngMax) / 2;
        if (idx & mask) lngMin = mid;
        else lngMax = mid;
      } else {
        const mid = (latMin + latMax) / 2;
        if (idx & mask) latMin = mid;
        else latMax = mid;
      }
      isEven = !isEven;
    }
  }
  return { latMin, latMax, lngMin, lngMax };
}

/**
 * Returns the set of geohash cells covering a circle around (lat, lng) of radiusKm.
 * Approximates cell step size from the center cell bounds.
 */
export function geohashCellsInRadius(lat, lng, radiusKm, precision = 6) {
  const centerHash = encodeGeohash(lat, lng, precision);
  const bounds = decodeGeohashBounds(centerHash);
  const cellLatSpan = bounds.latMax - bounds.latMin;
  const cellLngSpan = bounds.lngMax - bounds.lngMin;

  const latDelta = radiusKm / 111.32;
  const cosLat = Math.max(0.1, Math.cos((lat * Math.PI) / 180));
  const lngDelta = radiusKm / (111.32 * cosLat);

  const stepsLat = Math.min(25, Math.ceil(latDelta / cellLatSpan));
  const stepsLng = Math.min(25, Math.ceil(lngDelta / cellLngSpan));

  // If the search radius spans too many cells, use a coarser prefix directly.
  if (stepsLat > 12 || stepsLng > 12) {
    if (precision > 1) {
      return geohashCellsInRadius(lat, lng, radiusKm, precision - 1);
    }
    return new Set([centerHash]);
  }

  const cells = new Set();
  for (let dLat = -stepsLat; dLat <= stepsLat; dLat += 1) {
    const sampleLat = Math.max(-89.9999, Math.min(89.9999, lat + dLat * cellLatSpan));
    for (let dLng = -stepsLng; dLng <= stepsLng; dLng += 1) {
      let sampleLng = lng + dLng * cellLngSpan;
      if (sampleLng > 180) sampleLng -= 360;
      if (sampleLng < -180) sampleLng += 360;
      cells.add(encodeGeohash(sampleLat, sampleLng, precision));
    }
  }
  return cells;
}

/**
 * Estimates remaining ETA in seconds based on order status, rider position,
 * pickup/dropoff coordinates, speed, and city surge/traffic factor.
 * Average city bike speed fallback: 22 km/h (~6.1 m/s).
 */
export function estimateOrderEtaSeconds({
  status,
  riderLocation,
  pickup,
  dropoff,
  surgeMultiplier = 1.0,
  prepMinutesRemaining = 0
}) {
  if (status === 'DELIVERED' || status === 'CANCELLED') return 0;

  const defaultSpeedKmh = 22;
  const speedKmh =
    riderLocation?.speed_mps && riderLocation.speed_mps >= 2.0 && riderLocation.speed_mps <= 25
      ? riderLocation.speed_mps * 3.6
      : defaultSpeedKmh;

  // Mild traffic slowdown proportional to surge (capped at 1.45x).
  const trafficFactor = Math.min(1.45, Math.max(1.0, 1 + (surgeMultiplier - 1) * 0.4));
  const kmToSeconds = (km) => Math.round(((km / speedKmh) * 3600) * trafficFactor);

  const pickupToDropoffKm = haversineKm(pickup.lat, pickup.lng, dropoff.lat, dropoff.lng);
  const deliveryLegSec = kmToSeconds(pickupToDropoffKm);

  if (status === 'PICKED_UP') {
    if (riderLocation) {
      const remainingKm = haversineKm(riderLocation.lat, riderLocation.lng, dropoff.lat, dropoff.lng);
      return Math.max(30, kmToSeconds(remainingKm) + 45);
    }
    return Math.max(60, deliveryLegSec);
  }

  const handoffBufferSec = 90;
  if (status === 'READY') {
    if (riderLocation) {
      const toPickupKm = haversineKm(riderLocation.lat, riderLocation.lng, pickup.lat, pickup.lng);
      return Math.max(60, kmToSeconds(toPickupKm) + handoffBufferSec + deliveryLegSec);
    }
    // No rider assigned yet: include average dispatch search buffer (120s).
    return Math.max(180, 120 + handoffBufferSec + deliveryLegSec);
  }

  // PLACED or ACCEPTED: prep + pickup + handoff + delivery
  const prepSec = Math.max(120, Math.round(prepMinutesRemaining * 60));
  return prepSec + handoffBufferSec + deliveryLegSec;
}
