/**
 * Trajectory extraction + projection helpers used by the TrajectoryPlot panel.
 *
 * Supports:
 *   - nav_msgs/msg/Odometry            → pose.pose.position.{x,y}
 *   - geometry_msgs/msg/PoseStamped    → pose.position.{x,y}
 *   - geometry_msgs/msg/PoseWithCovarianceStamped → pose.pose.position.{x,y}
 *   - geometry_msgs/msg/Pose           → position.{x,y}
 *   - geometry_msgs/msg/Point          → x,y
 *   - geometry_msgs/msg/PointStamped   → point.{x,y}
 *   - geometry_msgs/msg/TransformStamped → transform.translation.{x,y}
 *   - sensor_msgs/msg/NavSatFix        → equirectangular projection of lat/lon
 *                                       anchored at the first valid sample
 *
 * Orientation (quaternion → yaw, in the world frame) is extracted when the
 * message carries one, so the panel can draw a heading arrow at the playhead.
 */

import { headerStampNs } from './frameExport';

export interface TrajectoryPoint {
  /** Bag-relative time of the sample in nanoseconds (matches msg.timestamp). */
  t: bigint;
  /** Planar x in metres (or projected metres for NavSatFix). */
  x: number;
  /** Planar y in metres. */
  y: number;
  /** Heading in radians, if the message provides one. */
  yaw?: number;
  /** `header.stamp` in nanoseconds, if the message carries a filled-in one. */
  stamp?: bigint;
}

export interface TrajectoryExtractionResult {
  points: TrajectoryPoint[];
  /** Human-readable hint about which projection / field was used. */
  source: string;
  /** True if the trajectory came from NavSatFix; the panel adds a "GPS" hint. */
  projected: boolean;
  /**
   * Anchor lat/lon used as the (0, 0) of the equirectangular projection
   * when `projected` is true. Null on non-GPS trajectories (and on GPS
   * trajectories where no valid fix arrived). Consumers need this to
   * back-project canvas pixel coords to lat/lon for tile underlays.
   */
  navSatRef: { lat: number; lon: number } | null;
}

interface Vec3Like {
  x?: unknown;
  y?: unknown;
  z?: unknown;
}
interface QuatLike {
  x?: unknown;
  y?: unknown;
  z?: unknown;
  w?: unknown;
}

const EARTH_RADIUS_M = 6378137;

// Type-name predicates live in `messages.ts` (single source of truth);
// `isTrajectoryCapableType` and `isTrajectoryType` are the same list, so
// this module re-exports the canonical one under its historical name.
export { isTrajectoryCapableType as isTrajectoryType } from './messages';

/** Walk the type-specific path down to the position vector and optional quaternion. */
function findPose(v: Record<string, unknown>, type: string): { pos?: Vec3Like; quat?: QuatLike } {
  let pos: Vec3Like | undefined;
  let quat: QuatLike | undefined;

  if (type.endsWith('/Odometry') || type.endsWith('/PoseWithCovarianceStamped')) {
    const outer = v.pose as { pose?: { position?: Vec3Like; orientation?: QuatLike } } | undefined;
    pos = outer?.pose?.position;
    quat = outer?.pose?.orientation;
  } else if (type.endsWith('/PoseStamped')) {
    const pose = v.pose as { position?: Vec3Like; orientation?: QuatLike } | undefined;
    pos = pose?.position;
    quat = pose?.orientation;
  } else if (type.endsWith('/Pose')) {
    pos = v.position as Vec3Like | undefined;
    quat = v.orientation as QuatLike | undefined;
  } else if (type.endsWith('/PointStamped')) {
    pos = v.point as Vec3Like | undefined;
  } else if (type.endsWith('/Point')) {
    pos = v as Vec3Like;
  } else if (type.endsWith('/TransformStamped')) {
    const t = v.transform as { translation?: Vec3Like; rotation?: QuatLike } | undefined;
    pos = t?.translation;
    quat = t?.rotation;
  }
  return { pos, quat };
}

/** Extract (x, y, yaw) from one deserialized message, given its known type. */
function extractOne(
  value: Record<string, unknown> | null,
  type: string,
  navSatRef: { lat: number; lon: number } | null,
): { x: number; y: number; yaw?: number } | null {
  if (!value) return null;
  const v = value as Record<string, unknown>;

  if (type.endsWith('/NavSatFix')) {
    const lat = Number(v.latitude);
    const lon = Number(v.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    // Treat (0, 0) as "no fix" - most GPS modules emit it before lock.
    if (lat === 0 && lon === 0) return null;
    if (!navSatRef) return { x: 0, y: 0 };
    const dLat = ((lat - navSatRef.lat) * Math.PI) / 180;
    const dLon = ((lon - navSatRef.lon) * Math.PI) / 180;
    const x = dLon * Math.cos((navSatRef.lat * Math.PI) / 180) * EARTH_RADIUS_M;
    const y = dLat * EARTH_RADIUS_M;
    return { x, y };
  }

  const { pos, quat } = findPose(v, type);
  if (!pos) return null;
  const x = Number(pos.x);
  const y = Number(pos.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const yaw = quat ? quaternionToYaw(quat) : undefined;
  return { x, y, yaw };
}

/** Z-axis rotation from a quaternion using the standard ZYX convention. */
function quaternionToYaw(q: QuatLike): number | undefined {
  const x = Number(q.x);
  const y = Number(q.y);
  const z = Number(q.z);
  const w = Number(q.w);
  if (![x, y, z, w].every(Number.isFinite)) return undefined;
  return Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z));
}

/**
 * Pull a list of trajectory points out of a topic's decoded message stream.
 *
 * For NavSatFix we anchor at the first valid lat/lon so x/y comes out as
 * metres of east/north offset - handy for visualising a GPS track on a
 * canvas without needing a tile basemap.
 */
export function extractTrajectory(
  messages: { timestamp: bigint; value: Record<string, unknown> | null }[],
  type: string,
  /** Project GPS fixes around this point instead of the first fix, so two tracks share one frame. */
  anchor?: { lat: number; lon: number } | null,
): TrajectoryExtractionResult {
  const points: TrajectoryPoint[] = [];
  const projected = type.endsWith('/NavSatFix');
  let navSatRef = (projected && anchor) || null;

  if (projected && !navSatRef) {
    for (const m of messages) {
      const v = m.value;
      if (!v) continue;
      const lat = Number(v.latitude);
      const lon = Number(v.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      if (lat === 0 && lon === 0) continue;
      navSatRef = { lat, lon };
      break;
    }
  }

  for (const m of messages) {
    const p = extractOne(m.value, type, navSatRef);
    if (!p) continue;
    const stamp = headerStampNs(m.value);
    points.push({ t: m.timestamp, x: p.x, y: p.y, yaw: p.yaw, stamp: stamp && stamp !== '0' ? BigInt(stamp) : undefined });
  }

  let source = type.split('/').pop() ?? type;
  if (projected) source = `${source} (equirectangular projection)`;
  return { points, source, projected, navSatRef };
}

export interface TrajectoryBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export function computeBounds(points: readonly { x: number; y: number }[]): TrajectoryBounds | null {
  if (points.length === 0) return null;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  // Avoid a zero-size box when every point is identical (e.g. a single sample).
  if (minX === maxX) {
    minX -= 0.5;
    maxX += 0.5;
  }
  if (minY === maxY) {
    minY -= 0.5;
    maxY += 0.5;
  }
  return { minX, maxX, minY, maxY };
}

/**
 * Binary search for the point whose timestamp is closest to `targetNs`.
 * Returns -1 when `points` is empty.
 */
export function nearestPointIndex(points: readonly { t: bigint }[], targetNs: bigint): number {
  if (points.length === 0) return -1;
  let lo = 0;
  let hi = points.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].t < targetNs) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0) {
    const a = points[lo - 1].t;
    const b = points[lo].t;
    if (targetNs - a < b - targetNs) return lo - 1;
  }
  return lo;
}

/**
 * The poses in TUM format, one `time x y z qx qy qz qw` line each: what evo and
 * the TUM RGB-D tools read. Times are header stamps when every pose has one,
 * else log times, written from the integer nanoseconds so no digit is lost.
 * A message with no orientation gets the identity rotation.
 */
export function trajectoryToTum(
  messages: { timestamp: bigint; value: Record<string, unknown> | null }[],
  type: string,
): string {
  const { points, navSatRef } = extractTrajectory(messages, type);
  const stamped = points.every((p) => p.stamp !== undefined);
  let baseAlt: number | null = null;
  let out = '';
  for (const m of messages) {
    const p = extractOne(m.value, type, navSatRef);
    if (!p || !m.value) continue;
    const { pos, quat } = findPose(m.value, type);
    let z = Number(pos?.z ?? 0);
    if (type.endsWith('/NavSatFix')) {
      const alt = Number(m.value.altitude);
      if (Number.isFinite(alt)) baseAlt ??= alt;
      z = alt - (baseAlt ?? 0);
    }
    const q = [quat?.x, quat?.y, quat?.z, quat?.w].map(Number);
    const norm = Math.hypot(...q);
    // Written as is unless it is no rotation at all (all zeros, or missing).
    const rot = norm > 0 && Number.isFinite(norm) ? q : [0, 0, 0, 1];
    const t = stamped ? BigInt(headerStampNs(m.value)) : m.timestamp;
    const time = `${t / 1_000_000_000n}.${(t % 1_000_000_000n).toString().padStart(9, '0')}`;
    out += `${[time, p.x, p.y, Number.isFinite(z) ? z : 0, ...rot].join(' ')}\n`;
  }
  return out;
}
