import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { useCallback, useRef, useState } from 'react';
import { useBagStore } from '../../store/bagStore';
import { useLiveStore } from '../../store/liveStore';
import { useLayoutStore, panelLeafId } from '../../store/layoutStore';
import { usePlayheadStore } from '../../store/playheadStore';
import { useUiStore } from '../../store/uiStore';
import { useImagePanelStore, useTimeSeriesPanelStore } from '../../store/panelUiStores';
import { useThreeDPanelStore } from '../../store/threeDPanelStore';
import { overlayKey } from '../panels/ThreeDScene/spatialOverlayTopics';
import { CopyErrorButton } from '../panels/shared/CopyErrorButton';
import { DATASET_HOSTING_DOC_URL } from '../../utils/actionableError';
import { BrandLockup } from './Brand';
import { FileIngestPanel } from './FileIngestPanel';
import { RecentFiles } from './RecentFiles';
import { TelemetryScene } from './TelemetryScene';
import { WorkspacePreview } from './WorkspacePreview';
import { recordRecentUrl } from '../../utils/recentFiles';
import { openBagFiles, type IngestFile } from '../../utils/droppedFiles';
import { useInstallPrompt } from '../../hooks/useInstallPrompt';

const entrance = {
  hidden: { opacity: 0, y: 18 },
  visible: { opacity: 1, y: 0 },
};

export function LandingPage() {
  const loadBag = useBagStore((state) => state.loadBag);
  const loadBagFromUrl = useBagStore((state) => state.loadBagFromUrl);
  const addBagLive = useBagStore((state) => state.addBagLive);
  const isLoading = useBagStore((state) => state.isLoading);
  const loadProgress = useBagStore((state) => state.loadProgress);
  const error = useBagStore((state) => state.error);
  const clearError = useBagStore((state) => state.clearError);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const reduceMotion = useReducedMotion();

  const handleFile = useCallback((file: File) => {
    clearError();
    return loadBag(file);
  }, [clearError, loadBag]);

  // The drop zone can hand over several files or a folder; those may be parts
  // of one split recording, so they go through grouping rather than loadBag.
  const handleFiles = useCallback((items: IngestFile[]) => {
    clearError();
    return openBagFiles(items, 'replace');
  }, [clearError]);

  const handleUrl = useCallback((url: string) => {
    clearError();
    const trimmed = url.trim();
    void recordRecentUrl(trimmed);
    void loadBagFromUrl(trimmed).catch(() => undefined);
  }, [clearError, loadBagFromUrl]);

  const handleLive = useCallback((url: string) => {
    clearError();
    addBagLive(url.trim());
  }, [addBagLive, clearError]);

  return (
    <div className="landing-shell">
      <TelemetryScene />
      <div className="landing-shell__wash" aria-hidden="true" />

      <div className="landing-page">
        <LandingHeader />
        <main className="landing-main">
          <motion.div
            className="landing-copy"
            initial={reduceMotion ? false : 'hidden'}
            animate="visible"
            transition={{ staggerChildren: 0.07, delayChildren: 0.05 }}
          >
            <motion.h1 variants={entrance} transition={{ duration: 0.7, ease: [0.16, 1, 0.3, 1] }}>
              See the whole robot.<br />One timeline.
            </motion.h1>
            <motion.p className="landing-lede" variants={entrance} transition={{ duration: 0.6 }}>
              Open ROS 1 and ROS 2 recordings, point clouds and splat scenes right in your browser.
              Cameras, LiDAR, transforms and plots stay in step as you scrub, and the data never
              leaves this machine.
            </motion.p>

            <motion.div className="launcher" variants={entrance} transition={{ duration: 0.6 }}>
              <FileIngestPanel isLoading={isLoading} progress={loadProgress} onFiles={handleFiles} inputRef={fileInputRef} />
              <SourceDock onUrl={handleUrl} onLive={handleLive} disabled={isLoading} />
            </motion.div>

            <AnimatePresence initial={false}>
              {error && <ErrorCard error={error} onDismiss={clearError} onChooseFile={() => fileInputRef.current?.click()} />}
            </AnimatePresence>

            <motion.div className="landing-actions" variants={entrance} transition={{ duration: 0.6 }}>
              <SampleBagButton onLoad={handleFile} disabled={isLoading} />
              <span className="landing-actions__hint">A 30 second robot run, nothing to download</span>
            </motion.div>
            <motion.div variants={entrance} transition={{ duration: 0.6 }}>
              <RecentFiles onFile={handleFile} onUrl={handleUrl} disabled={isLoading} />
            </motion.div>
          </motion.div>

          <div className="landing-visual">
            <div className="landing-visual__glow" aria-hidden="true" />
            <WorkspacePreview />
            <ul className="landing-facts">
              <li><FactIcon kind="cpu" />Parsed in web workers</li>
              <li><FactIcon kind="stream" />Large files stream over HTTP</li>
              <li><FactIcon kind="shield" />Nothing is uploaded</li>
            </ul>
          </div>
        </main>

        <footer className="landing-footer">
          <span>Free and open source under the MIT license.</span>
          <a href="https://github.com/Hussain004/BAGEL" target="_blank" rel="noreferrer">github.com/Hussain004/BAGEL</a>
        </footer>
      </div>
      <NarrowViewportNotice />
    </div>
  );
}

function LandingHeader() {
  const install = useInstallPrompt();
  return (
    <motion.header className="landing-header" initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.55, ease: [0.16, 1, 0.3, 1] }}>
      <BrandLockup compact />
      <nav className="landing-header__actions" aria-label="Utility navigation">
        {install && <button type="button" onClick={() => void install()}>Install app</button>}
        <button type="button" onClick={() => useUiStore.getState().setModal('shortcuts')}>Shortcuts</button>
        <button type="button" onClick={() => useUiStore.getState().setModal('about')}>About</button>
        <a href="https://github.com/Hussain004/BAGEL" target="_blank" rel="noreferrer">
          <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8Z" /></svg>
          Star on GitHub
        </a>
        <a
          className="landing-header__support"
          href="https://donatr.ee/hussain/"
          target="_blank"
          rel="noreferrer"
          aria-label="Support BAGEL on donatr.ee"
        >
          Support BAGEL
        </a>
      </nav>
    </motion.header>
  );
}

function FactIcon({ kind }: { kind: 'cpu' | 'stream' | 'shield' }) {
  const paths = {
    cpu: <><rect x="5" y="5" width="10" height="10" rx="2" /><path d="M8 1v4m4-4v4m4 3h4m-4 4h4M8 15v4m4-4v4M1 8h4m-4 4h4" /></>,
    stream: <><path d="M3 12h14M13 8l4 4-4 4" /><path d="M3 6h8M3 18h8" /></>,
    shield: <path d="M10 2 3.5 4.7v4.8c0 4.1 2.7 7.1 6.5 8.5 3.8-1.4 6.5-4.4 6.5-8.5V4.7L10 2Zm-3 8 2 2 4-4" />,
  };
  return <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">{paths[kind]}</svg>;
}

function SourceDock({ onUrl, onLive, disabled }: { onUrl: (url: string) => void; onLive: (url: string) => void; disabled: boolean }) {
  const [mode, setMode] = useState<'url' | 'live'>('url');
  const [value, setValue] = useState('');
  const isConnecting = useLiveStore((state) => [...state.statuses.values()].some((status) => status === 'connecting'));
  const valid = mode === 'url' ? /^https?:\/\//i.test(value.trim()) : /^wss?:\/\//i.test(value.trim());

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = value.trim();
    if (disabled || !valid) return;
    if (mode === 'url') onUrl(trimmed);
    else { onLive(trimmed); setValue(''); }
  };

  return (
    <div className="source-dock">
      <div className="source-dock__modes" role="tablist" aria-label="Alternate data sources">
        <button type="button" role="tab" aria-selected={mode === 'url'} onClick={() => { setMode('url'); setValue(''); }}>Remote URL</button>
        <button type="button" role="tab" aria-selected={mode === 'live'} onClick={() => { setMode('live'); setValue(''); }}>Live robot</button>
      </div>
      <form onSubmit={submit}>
        <input value={value} onChange={(event) => setValue(event.target.value)} onBlur={() => setValue((current) => current.trim())} placeholder={mode === 'url' ? 'https://data.example/run.mcap' : 'ws://robot.local:8765'} spellCheck={false} autoComplete="off" disabled={disabled} aria-label={mode === 'url' ? 'Remote bag URL' : 'Live robot WebSocket URL'} />
        <button type="submit" disabled={disabled || !valid}>
          {mode === 'live' && isConnecting ? 'Connecting' : mode === 'url' ? 'Open' : 'Connect'}
        </button>
      </form>
    </div>
  );
}

function ErrorCard({ error, onDismiss, onChooseFile }: { error: NonNullable<ReturnType<typeof useBagStore.getState>['error']>; onDismiss: () => void; onChooseFile: () => void }) {
  return (
    <motion.div className="landing-error" initial={{ opacity: 0, height: 0, y: -6 }} animate={{ opacity: 1, height: 'auto', y: 0 }} exit={{ opacity: 0, height: 0 }} role="alert">
            <div><strong>{error.title}</strong><p>{error.detail}</p></div>
      <div className="landing-error__actions">
        {error.action?.kind === 'choose-file' && (
          <button type="button" onClick={onChooseFile}>{error.action.label}</button>
        )}
        {error.action?.kind === 'hosting-doc' && (
          // The fix for a remote-host CORS or Range failure is a server
          // config, so this opens the doc rather than doing anything in-app.
          <a href={DATASET_HOSTING_DOC_URL} target="_blank" rel="noreferrer">
            {error.action.label}
          </a>
        )}
        {error.action?.kind === 'retry' && (
          <button type="button" onClick={onDismiss}>{error.action.label}</button>
        )}
        <CopyErrorButton text={error.raw} />
        <button type="button" onClick={onDismiss} aria-label="Dismiss error">Dismiss</button>
      </div>
    </motion.div>
  );
}

function SampleBagButton({ onLoad, disabled }: { onLoad: (file: File) => void | Promise<unknown>; disabled: boolean }) {
  const [fetching, setFetching] = useState(false);
  const [sampleError, setSampleError] = useState<string | null>(null);
  const load = async () => {
    if (fetching || disabled) return;
    setFetching(true);
    setSampleError(null);
    try {
      const response = await fetch(`${import.meta.env.BASE_URL ?? '/'}sample-bags/tour.mcap`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const file = new File([await response.blob()], 'bagel-tour.mcap', { type: 'application/octet-stream' });
      await onLoad(file);
      applyCuratedSampleLayout();
    } catch (error) {
      setSampleError(error instanceof Error ? error.message : String(error));
      setFetching(false);
    }
  };
  return (
    <span className="sample-action">
      <button type="button" onClick={load} disabled={fetching || disabled}>
        <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4.7 2.9v10.2L13 8 4.7 2.9Z" /></svg>
        {fetching ? 'Loading sample' : 'Explore sample data'}
      </button>
      {sampleError && <small role="alert">Sample failed: {sampleError}</small>}
    </span>
  );
}

function NarrowViewportNotice() {
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;
  return <div className="narrow-notice" role="note"><span>Small screen: BAGEL shows one panel at a time here. It is roomier on a tablet or desktop.</span><button type="button" onClick={() => setDismissed(true)}>Dismiss</button></div>;
}

function applyCuratedSampleLayout(): void {
  const layout = useLayoutStore.getState();
  layout.openPanel({ kind: '3d', topicName: '/lidar/points', type: 'sensor_msgs/msg/PointCloud2' });
  layout.openPanel({ kind: 'image', topicName: '/camera/image_raw', type: 'sensor_msgs/msg/Image' });
  layout.openPanel({ kind: 'plot', topicName: '/battery', type: 'sensor_msgs/msg/BatteryState' });
  layout.openPanel({ kind: 'state', topicName: '/robot/mode', type: 'std_msgs/msg/String' });
  const imageId = panelLeafId('image', '/camera/image_raw');
  const plotId = panelLeafId('plot', '/battery');
  const stateId = panelLeafId('state', '/robot/mode');
  // A 2x2 grid: 3D and camera on top, the robot's state and battery under them.
  layout.dockPanel(plotId, imageId, 'bottom');
  layout.dockPanel(stateId, panelLeafId('3d', '/lidar/points'), 'bottom');

  // Make the demo show off what is in the bag rather than leaving it to be discovered:
  // detection boxes and the LiDAR projected onto the camera image, colour by
  // intensity, and the planned route, particle cloud and 3D detection boxes over the 3D view.
  // Plot the battery charge alone; the other fields are available as chips.
  useTimeSeriesPanelStore.getState().update(plotId, {
    visibility: Object.fromEntries(
      ['header.stamp.sec', 'header.stamp.nanosec', 'voltage', 'temperature', 'current', 'charge', 'capacity', 'design_capacity', 'power_supply_status', 'power_supply_health', 'power_supply_technology'].map((f) => [f, false]),
    ),
  });
  // The route ahead comes from /camera/annotations, a protobuf foxglove.ImageAnnotations topic.
  useImagePanelStore.getState().update(imageId, { detectionTopic: '/detections', cloudTopic: '/lidar/points', annotationsTopic: '/camera/annotations' });
  const bagId = useBagStore.getState().focusBagId ?? 'b1';
  useThreeDPanelStore.getState().update(panelLeafId('3d', '/lidar/points'), {
    colorMode: 'intensity',
    spatialOverlayTopics: [overlayKey(bagId, '/plan'), overlayKey(bagId, '/particles'), overlayKey(bagId, '/detections_3d')],
  });

  const playhead = usePlayheadStore.getState();
  playhead.seek(playhead.startNs + 3_000_000_000n);
  playhead.setPlaying(true);
  useUiStore.getState().triggerOnboardingHint();
}
