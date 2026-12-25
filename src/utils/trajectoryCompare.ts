/**
 * Compare two trajectories: put them on one clock, line them up, and measure
 * how far apart they are. This is the absolute trajectory error (ATE) SLAM and
 * odometry are usually judged by, in the plane, since the view is planar.
 *
 * Matches `evo_ape tum --project_to_plane xy --sync_method interpolation`
 * (checked against evo in tests/utils/trajectoryCompare.test.ts).
 */

import type { TrajectoryPoint } from './trajectory';

/**
 * `none` compares coordinates as recorded. `rigid` first rotates and shifts the
 * other path onto the reference (least squares), for topics in different
 * frames. `scale` also scales it, for monocular SLAM.
 */
export type AlignMode = 'none' | 'rigid' | 'scale';

export interface TrackInput {
  points: readonly TrajectoryPoint[];
  /** Subtracted from every time, so two bags follow the timeline's alignment. */
  offsetNs: bigint;
}

export interface TrajectoryComparison {
  /** The other path moved onto the reference, one point per input point. */
  aligned: { x: number; y: number }[];
  /** Errors in metres at the matched times, in time order. */
  errors: { t: bigint; error: number }[];
  rmse: number;
  mean: number;
  median: number;
  max: number;
  /** Which clock matched the two: message stamps, or when they were logged. */
  clock: 'header stamps' | 'log times';
  scale: number;
}

interface Sample {
  /** Seconds since a time shared by both tracks. */
  s: number;
  x: number;
  y: number;
}

interface Pair {
  s: number;
  ref: Sample;
  other: Sample;
}

/** Sorted by time with repeats dropped, since stamps can repeat or go back. */
function samples(track: TrackInput, useStamp: boolean, baseNs: bigint): Sample[] {
  const all = track.points.map((p) => ({
    s: Number((useStamp ? p.stamp! : p.t) - track.offsetNs - baseNs) / 1e9,
    x: p.x,
    y: p.y,
  }));
  all.sort((a, b) => a.s - b.s);
  return all.filter((p, i) => i === 0 || p.s > all[i - 1]!.s);
}

/** Longest hole in the denser track that is still interpolated across. */
function maxGap(dense: readonly Sample[]): number {
  const gaps = dense.slice(1).map((p, i) => p.s - dense[i]!.s).sort((a, b) => a - b);
  return Math.max(0.1, 3 * (gaps[gaps.length >> 1] ?? 0));
}

/** The denser track interpolated at each time of the sparser one. */
function match(ref: Sample[], other: Sample[]): Pair[] {
  const otherDenser = other.length > ref.length;
  const dense = otherDenser ? other : ref;
  const sparse = otherDenser ? ref : other;
  const limit = maxGap(dense);
  const out: Pair[] = [];
  let i = 0;
  for (const p of sparse) {
    while (i < dense.length && dense[i]!.s < p.s) i++;
    const b = dense[i];
    if (!b) break;
    const a = b.s === p.s ? b : dense[i - 1];
    if (!a || b.s - a.s > limit) continue;
    const k = b === a ? 0 : (p.s - a.s) / (b.s - a.s);
    const at = { s: p.s, x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k };
    out.push(otherDenser ? { s: p.s, ref: p, other: at } : { s: p.s, ref: at, other: p });
  }
  return out;
}

/**
 * Compare `other` against `ref`, or null when fewer than two poses match in
 * time (separate runs, or clocks that never overlap).
 */
export function compareTrajectories(ref: TrackInput, other: TrackInput, mode: AlignMode): TrajectoryComparison | null {
  if (ref.points.length < 2 || other.points.length < 2) return null;

  // A header stamp says when the pose was true; the log time adds each
  // publisher's delay, which at speed looks like position error. But stamps can
  // also come from an unrelated clock, so fall back when they never meet.
  const stamped = [ref, other].every((t) => t.points.every((p) => p.stamp !== undefined));
  let useStamp = stamped;
  const baseFor = (stamp: boolean) => (stamp ? ref.points[0]!.stamp! : ref.points[0]!.t) - ref.offsetNs;
  const pairsFor = (stamp: boolean) =>
    match(samples(ref, stamp, baseFor(stamp)), samples(other, stamp, baseFor(stamp)));
  let pairs = pairsFor(useStamp);
  if (useStamp && pairs.length < 2) {
    useStamp = false;
    pairs = pairsFor(false);
  }
  if (pairs.length < 2) return null;

  const n = pairs.length;
  const mean = (get: (p: Pair) => number) => pairs.reduce((sum, p) => sum + get(p), 0) / n;
  let cos = 1;
  let sin = 0;
  let scale = 1;
  let tx = 0;
  let ty = 0;
  if (mode !== 'none') {
    // Least-squares rotation in the plane has a closed form; no SVD needed.
    const rx = mean((p) => p.ref.x);
    const ry = mean((p) => p.ref.y);
    const ox = mean((p) => p.other.x);
    const oy = mean((p) => p.other.y);
    let dot = 0;
    let cross = 0;
    let spread = 0;
    for (const { ref: r, other: o } of pairs) {
      const ax = o.x - ox;
      const ay = o.y - oy;
      const bx = r.x - rx;
      const by = r.y - ry;
      dot += ax * bx + ay * by;
      cross += ax * by - ay * bx;
      spread += ax * ax + ay * ay;
    }
    const len = Math.hypot(dot, cross);
    // A track that never moves has no direction to rotate to: only shift it.
    if (len > 0) {
      cos = dot / len;
      sin = cross / len;
      if (mode === 'scale' && spread > 0) scale = len / spread;
    }
    tx = rx - scale * (cos * ox - sin * oy);
    ty = ry - scale * (sin * ox + cos * oy);
  }
  const move = (p: { x: number; y: number }) => ({
    x: scale * (cos * p.x - sin * p.y) + tx,
    y: scale * (sin * p.x + cos * p.y) + ty,
  });

  // Errors are looked up by the playhead, so key them by the reference's log time.
  const refByTime = ref.points.map((p) => ({ s: Number((useStamp ? p.stamp! : p.t) - ref.offsetNs - baseFor(useStamp)) / 1e9, t: p.t }));
  refByTime.sort((a, b) => a.s - b.s);
  let i = 0;
  const errors = pairs.map((p) => {
    while (i < refByTime.length - 1 && refByTime[i + 1]!.s <= p.s) i++;
    const o = move(p.other);
    return { t: refByTime[i]!.t, error: Math.hypot(o.x - p.ref.x, o.y - p.ref.y) };
  });
  const sorted = errors.map((e) => e.error).sort((a, b) => a - b);
  const mid = n >> 1;
  return {
    aligned: other.points.map(move),
    errors,
    rmse: Math.sqrt(errors.reduce((sum, e) => sum + e.error ** 2, 0) / n),
    mean: errors.reduce((sum, e) => sum + e.error, 0) / n,
    median: n % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2,
    max: sorted[n - 1]!,
    clock: useStamp ? 'header stamps' : 'log times',
    scale,
  };
}
