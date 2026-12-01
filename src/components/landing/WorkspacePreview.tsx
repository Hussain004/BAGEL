import { motion, useMotionValueEvent, useReducedMotion, useTime, useTransform, type MotionValue } from 'framer-motion';
import { useRef } from 'react';

const TOPICS = [
  { name: '/lidar/points', type: 'PointCloud2', color: '#f2b544', count: '10 Hz' },
  { name: '/camera/front', type: 'Image', color: '#7aa2ff', count: '30 Hz' },
  { name: '/vehicle/speed', type: 'Float64', color: '#5ee0b8', count: '50 Hz' },
  { name: '/imu/yaw_rate', type: 'Imu', color: '#c597ff', count: '200 Hz' },
  { name: '/odom', type: 'Odometry', color: '#ff9f7a', count: '50 Hz' },
  { name: '/tf', type: 'TFMessage', color: '#8c96ad', count: '100 Hz' },
];
const SPEED_COLOR = TOPICS[2]!.color;
const YAW_COLOR = TOPICS[3]!.color;

/** One loop of the pretend recording, in ms. Everything in the preview reads this one clock. */
const LOOP_MS = 14_000;
/** The pretend recording is 12:48.219 long. */
const DURATION_S = 768.219;
/** Where a reduced-motion viewer sees the playhead parked. */
const PARKED = 0.42;

/** The robot's route across the 3D viewport: a cubic Bezier in the SVG's 400x220 box. */
const P0 = [36, 176] as const;
const P1 = [130, 92] as const;
const P2 = [250, 210] as const;
const P3 = [372, 70] as const;
const ROUTE_D = `M${P0} C${P1} ${P2} ${P3}`;

function routeAt(t: number): { x: number; y: number; heading: number } {
  const u = 1 - t;
  const at = (i: 0 | 1) => u * u * u * P0[i] + 3 * u * u * t * P1[i] + 3 * u * t * t * P2[i] + t * t * t * P3[i];
  const d = (i: 0 | 1) => 3 * u * u * (P1[i] - P0[i]) + 6 * u * t * (P2[i] - P1[i]) + 3 * t * t * (P3[i] - P2[i]);
  return { x: at(0), y: at(1), heading: (Math.atan2(d(1), d(0)) * 180) / Math.PI };
}

/** A deterministic signal for the plot strip, sampled across the whole recording (x 0..100, y 0..40). */
function series(fn: (x: number) => number): string {
  return Array.from({ length: 121 }, (_, i) => {
    const x = (i / 120) * 100;
    return `${x.toFixed(2)},${(20 - fn(x) * 15).toFixed(2)}`;
  }).join(' ');
}
const SPEED = series((x) => 0.55 * Math.sin(x / 9) + 0.25 * Math.sin(x / 2.7 + 1) - 0.1);
const YAW = series((x) => 0.6 * Math.sin(x / 5.5 + 2) * Math.cos(x / 17));

function clock(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds - m * 60;
  return `00:${String(m).padStart(2, '0')}:${s.toFixed(3).padStart(6, '0')}`;
}

export function WorkspacePreview() {
  const reduceMotion = useReducedMotion();
  const time = useTime();
  // 0..1 through the recording. Reduced motion parks it instead of looping.
  const progress = useTransform(time, (ms) => (reduceMotion ? PARKED : (ms % LOOP_MS) / LOOP_MS));

  return (
    <motion.section
      className="workspace-preview"
      initial={reduceMotion ? false : { opacity: 0, y: 24, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ delay: 0.25, duration: 0.9, ease: [0.16, 1, 0.3, 1] }}
      aria-label="BAGEL workspace preview"
    >
      <div className="workspace-preview__bar">
        <span className="workspace-preview__lights" aria-hidden="true"><i /><i /><i /></span>
        <span className="workspace-preview__file">warehouse_run_07.mcap</span>
        <span className="workspace-preview__bar-stats"><span>4.7M messages</span><span>8.2 GB</span></span>
      </div>

      <div className="workspace-preview__body">
        <aside className="topic-rail" aria-label="Preview topics">
          <div className="topic-rail__label">Topics <span>64</span></div>
          {TOPICS.map((topic, index) => (
            <motion.div
              key={topic.name}
              className={index === 0 ? 'topic-rail__item topic-rail__item--active' : 'topic-rail__item'}
              initial={reduceMotion ? false : { opacity: 0, x: -6 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ delay: 0.55 + index * 0.06, duration: 0.4 }}
            >
              <span className="topic-rail__swatch" style={{ background: topic.color }} />
              <span className="topic-rail__copy"><strong>{topic.name}</strong><small>{topic.type}</small></span>
              <small>{topic.count}</small>
            </motion.div>
          ))}
        </aside>

        <div className="workspace-preview__panels">
          <div className="viewport-card">
            <div className="panel-chrome">
              <span>3D</span>
              <span className="panel-chrome__meta"><i /> map frame</span>
            </div>
            <div className="viewport-card__scene">
              <div className="viewport-card__grid" />
              <div className="viewport-card__scan viewport-card__scan--one" />
              <div className="viewport-card__scan viewport-card__scan--two" />
              <RouteLayer progress={progress} />
              <div className="viewport-card__axis"><i className="axis-x" /><i className="axis-y" /><i className="axis-z" /></div>
              <Readout progress={progress} />
            </div>
          </div>

          <div className="plot-card">
            <div className="panel-chrome">
              <span>Plot</span>
              <span className="plot-card__legend">
                <span><i style={{ background: SPEED_COLOR }} />speed</span>
                <span><i style={{ background: YAW_COLOR }} />yaw rate</span>
              </span>
            </div>
            <div className="plot-card__body">
              <svg viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true">
                <line x1="0" x2="100" y1="20" y2="20" className="plot-card__zero" />
                <polyline points={SPEED} style={{ stroke: SPEED_COLOR }} />
                <polyline points={YAW} style={{ stroke: YAW_COLOR }} />
              </svg>
              <Cursor progress={progress} className="plot-card__cursor" />
            </div>
          </div>
        </div>
      </div>

      <div className="preview-timeline" aria-label="Playback timeline preview">
        <span className="preview-play" aria-hidden="true">
          <svg viewBox="0 0 16 16" fill="currentColor"><path d="M4.7 2.9v10.2L13 8 4.7 2.9Z" /></svg>
        </span>
        <Clock progress={progress} />
        <div className="preview-timeline__track">
          <div className="preview-timeline__density" />
          <Cursor progress={progress} className="preview-timeline__fill" asWidth />
          <Cursor progress={progress} className="preview-timeline__playhead" />
        </div>
        <span className="preview-time preview-time--muted">{clock(DURATION_S)}</span>
        <span className="preview-speed">1.0x</span>
      </div>
    </motion.section>
  );
}

function Cursor({ progress, className, asWidth = false }: { progress: MotionValue<number>; className: string; asWidth?: boolean }) {
  const pct = useTransform(progress, (p) => `${p * 100}%`);
  return <motion.span className={className} style={asWidth ? { width: pct } : { left: pct }} />;
}

function Clock({ progress }: { progress: MotionValue<number> }) {
  const text = useTransform(progress, (p) => clock(p * DURATION_S));
  return <motion.span className="preview-time">{text}</motion.span>;
}

function vehicleTransform(p: number): string {
  const { x, y, heading } = routeAt(p);
  return `translate(${x.toFixed(2)} ${y.toFixed(2)}) rotate(${heading.toFixed(1)})`;
}

function RouteLayer({ progress }: { progress: MotionValue<number> }) {
  // An SVG transform attribute, written directly: framer-motion would turn a
  // motion value here into a CSS transform with a different origin.
  const vehicle = useRef<SVGGElement>(null);
  useMotionValueEvent(progress, 'change', (p) => vehicle.current?.setAttribute('transform', vehicleTransform(p)));
  return (
    <svg className="viewport-card__route" viewBox="0 0 400 220" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
      <path d={ROUTE_D} className="route-planned" />
      <motion.path d={ROUTE_D} className="route-driven" style={{ pathLength: progress }} />
      <g ref={vehicle} transform={vehicleTransform(progress.get())}>
        <path d="M6 0 L52 -24 L52 24 Z" className="vehicle-fov" />
        <rect x="-11" y="-7" width="22" height="14" rx="3" className="vehicle-body" />
        <line x1="0" y1="0" x2="14" y2="0" className="vehicle-heading" />
      </g>
    </svg>
  );
}

function Readout({ progress }: { progress: MotionValue<number> }) {
  const x = useTransform(progress, (p) => `X ${(routeAt(p).x / 10 - 4).toFixed(3)}`);
  const y = useTransform(progress, (p) => `Y ${(12 - routeAt(p).y / 10).toFixed(3)}`);
  return (
    <div className="viewport-card__readout">
      <motion.span>{x}</motion.span>
      <motion.span>{y}</motion.span>
      <span>Z 0.034</span>
    </div>
  );
}
