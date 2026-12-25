import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { extractTrajectory, trajectoryToTum, type TrajectoryPoint } from '../../src/utils/trajectory';
import { compareTrajectories, type AlignMode } from '../../src/utils/trajectoryCompare';

const golden = JSON.parse(readFileSync(new URL('../fixtures/golden/trajectory-ate.json', import.meta.url), 'utf8')) as {
  ref: [number, number, number][];
  est: [number, number, number][];
  expected: Record<AlignMode, { rmse: number; mean: number; median: number; max: number; n: number; scale: number }>;
};

const ns = (s: number) => BigInt(Math.round(s * 1e9));
const pt = ([s, x, y]: readonly [number, number, number]): TrajectoryPoint => ({ t: ns(s), x, y });
const track = (points: TrajectoryPoint[], offsetNs = 0n) => ({ points, offsetNs });
const curve = (n: number, dt = 0.1): TrajectoryPoint[] =>
  Array.from({ length: n }, (_, i) => pt([i * dt, 5 * Math.sin(i * dt), 3 * Math.cos(2 * i * dt)]));

describe('compareTrajectories against evo', () => {
  for (const mode of ['none', 'rigid', 'scale'] as const) {
    it(`gives evo's numbers for "${mode}", with a 50 Hz estimate and 10 Hz reference`, () => {
      const c = compareTrajectories(track(golden.ref.map(pt)), track(golden.est.map(pt)), mode)!;
      const e = golden.expected[mode];
      expect(c.errors).toHaveLength(e.n);
      for (const k of ['rmse', 'mean', 'median', 'max', 'scale'] as const) expect(c[k], k).toBeCloseTo(e[k], 6);
    });
  }
});

describe('compareTrajectories', () => {
  it('recovers a rotated, shifted and scaled copy exactly', () => {
    const ref = curve(100);
    const [cos, sin] = [Math.cos(2), Math.sin(2)];
    const other = ref.map((p) => ({ ...p, x: 0.5 * (cos * p.x - sin * p.y) + 100, y: 0.5 * (sin * p.x + cos * p.y) - 7 }));
    const c = compareTrajectories(track(ref), track(other), 'scale')!;
    expect(c.rmse).toBeLessThan(1e-9);
    expect(c.scale).toBeCloseTo(2, 9);
    expect(c.aligned[40]!.x).toBeCloseTo(ref[40]!.x, 9);
    expect(compareTrajectories(track(ref), track(other), 'rigid')!.rmse).toBeGreaterThan(1);
  });

  it('matches by header stamp, so a publishing delay is not counted as error', () => {
    const ref = curve(100).map((p) => ({ ...p, stamp: p.t }));
    const late = ref.map((p) => ({ ...p, t: p.t + 300_000_000n }));
    const c = compareTrajectories(track(ref), track(late), 'none')!;
    expect(c.clock).toBe('header stamps');
    expect(c.max).toBeLessThan(1e-9);
    // The same poses without stamps can only be matched when they were logged.
    const strip = (ps: TrajectoryPoint[]) => ps.map((p) => ({ ...p, stamp: undefined }));
    const logged = compareTrajectories(track(strip(ref)), track(strip(late)), 'none')!;
    expect(logged.clock).toBe('log times');
    expect(logged.max).toBeGreaterThan(0.5);
  });

  it('falls back to log times when the stamps come from unrelated clocks', () => {
    const ref = curve(50).map((p) => ({ ...p, stamp: p.t + 1_700_000_000_000_000_000n }));
    const sim = curve(50).map((p) => ({ ...p, stamp: p.t }));
    const c = compareTrajectories(track(ref), track(sim), 'none')!;
    expect(c.clock).toBe('log times');
    expect(c.rmse).toBeLessThan(1e-9);
  });

  it('follows the offsets that line two bags up, and is null when they never overlap', () => {
    const later = curve(50).map((p) => ({ ...p, t: p.t + ns(5000) }));
    expect(compareTrajectories(track(curve(50)), track(later), 'none')).toBeNull();
    expect(compareTrajectories(track(curve(50)), track(later, ns(5000)), 'none')!.rmse).toBeLessThan(1e-9);
  });

  it('does not interpolate across a dropout in the denser track', () => {
    const dense = curve(1000, 0.01).filter((p) => p.t < ns(3) || p.t > ns(6));
    const c = compareTrajectories(track(curve(100)), track(dense), 'none')!;
    expect(c.errors.length).toBeLessThan(75);
    expect(c.errors.some((e) => e.t > ns(3.1) && e.t < ns(5.9))).toBe(false);
  });

  it('copes with out-of-order and repeated stamps', () => {
    const p = curve(60);
    const messy = [...p.slice(30), ...p.slice(0, 30), p[10]!, p[59]!];
    expect(compareTrajectories(track(p), track(messy), 'none')!.rmse).toBeLessThan(1e-9);
  });

  it('only shifts a track that never moves, and handles too few poses', () => {
    const still = curve(50).map((p) => ({ ...p, x: 9, y: 9 }));
    for (const mode of ['rigid', 'scale'] as const) {
      const c = compareTrajectories(track(curve(50)), track(still), mode)!;
      expect(Number.isFinite(c.rmse)).toBe(true);
      expect(c.scale).toBe(1);
    }
    expect(compareTrajectories(track(curve(50)), track([]), 'rigid')).toBeNull();
    expect(compareTrajectories(track(curve(1)), track(curve(50)), 'rigid')).toBeNull();
  });
});

describe('GPS tracks', () => {
  const fix = (s: number, latitude: number, longitude: number, altitude = NaN) => ({ timestamp: ns(s), value: { latitude, longitude, altitude } });
  it('share a frame when projected around the same anchor', () => {
    const type = 'sensor_msgs/msg/NavSatFix';
    const a = extractTrajectory([fix(0, 60, 10), fix(1, 60.001, 10)], type);
    const b = extractTrajectory([fix(0, 60.001, 10), fix(1, 60.002, 10)], type, a.navSatRef);
    expect(b.points[0]!.y).toBeCloseTo(a.points[1]!.y, 9);
  });
  it('export height above the first fix', () => {
    const rows = trajectoryToTum([fix(0, 60, 10, 100), fix(1, 60, 10, 103.5), fix(2, 60, 10)], 'sensor_msgs/msg/NavSatFix').trim().split('\n');
    expect(rows.map((r) => r.split(' ')[3])).toEqual(['0', '3.5', '0']);
  });
});

describe('trajectoryToTum', () => {
  const pose = (t: bigint, stamp: { sec: number; nanosec: number } | null, w = 0.8) => ({
    timestamp: t,
    value: { ...(stamp ? { header: { stamp } } : {}), pose: { position: { x: 1.5, y: -2, z: 3 }, orientation: { x: 0, y: 0, z: w && 0.6, w } } },
  });
  it('writes all six degrees of freedom with every digit of the stamp', () => {
    expect(trajectoryToTum([pose(5n, { sec: 1700000000, nanosec: 123456789 })], 'geometry_msgs/msg/PoseStamped')).toBe(
      '1700000000.123456789 1.5 -2 3 0 0 0.6 0.8\n',
    );
  });
  it('uses log times unless every pose is stamped, and never writes a zero quaternion', () => {
    const msgs = [pose(1_000_000_007n, { sec: 9, nanosec: 0 }), { timestamp: 2n, value: null }, pose(2_000_000_000n, null, 0)];
    expect(trajectoryToTum(msgs, 'geometry_msgs/msg/PoseStamped')).toBe('1.000000007 1.5 -2 3 0 0 0.6 0.8\n2.000000000 1.5 -2 3 0 0 0 1\n');
  });
  it('is empty for a topic with no poses', () => expect(trajectoryToTum([], 'nav_msgs/msg/Odometry')).toBe(''));
});
