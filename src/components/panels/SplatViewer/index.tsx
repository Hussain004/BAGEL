/**
 * SplatViewer - renders `.ply` (splat-flavored), `.splat`, `.ksplat`, and `.spz`
 * gaussian splat files.
 *
 * Splats are a fundamentally different render path from point clouds: each
 * splat carries spherical-harmonics color, opacity, an anisotropic scale,
 * and a rotation, and correct display requires depth-sorted alpha-blended
 * screen-space billboards, not fixed-size dots. Rather than teach
 * ThreeDScene's `decodePointCloud2` pipeline (positions + packed RGB only)
 * a second data shape, this panel hands the raw file straight to
 * `@mkkellogg/gaussian-splats-3d`, which does its own parsing, sorting
 * (off the main thread), and rendering.
 *
 * The library's `DropInViewer` is built to be added to someone else's
 * three.js scene as a plain `Object3D` rather than own the render loop, so
 * it slots into the same `useScene()` renderer/camera/OrbitControls this
 * app already uses for ThreeDScene. `sharedMemoryForWorkers` (worker/main-
 * thread sort data uses a `SharedArrayBuffer` instead of being copied every
 * frame) needs COOP/COEP response headers; BAGEL ships those (see
 * vercel.json and vite.config.ts, originally required for sql.js) so it's on
 * whenever the page is actually cross-origin isolated. That's checked at
 * runtime (`window.crossOriginIsolated`) rather than assumed, so the splat
 * path degrades to the slower copy-based path instead of throwing if those
 * headers are ever removed for an unrelated reason (e.g. sql.js stops
 * needing them). `gpuAcceleratedSort` stays off despite needing the same
 * headers: it renders a blank panel with no console error under this app's
 * own Playwright/SwiftShader test setup (likely a WebGL2 transform-feedback
 * quirk under software rendering), and there's no way to verify from here
 * whether that's specific to software rendering or a broader compatibility
 * issue, so it's not worth the silent-failure risk for real users.
 * `dynamicScene: true` is on so the up-axis correction (see
 * ORIENTATION_PRESETS below) can actually be cycled after load instead of
 * requiring a hardcoded guess baked in once at load time.
 *
 * `maxScreenSpaceSplatSize` is lowered from the library's 1024px default
 * (see SPLAT_MAX_SCREEN_SPACE_SIZE below) - zooming in close to any splat
 * is the single most fill-rate-expensive thing this panel can do, since
 * every covered pixel is an alpha-blended shader invocation, and 1024px
 * lets one splat balloon to nearly the size of the whole panel.
 */
import { useEffect, useRef, useState } from 'react';
import { SceneList, type SceneInfo, type SceneTransform } from './SceneList';
import * as THREE from 'three';
import * as GaussianSplats3D from '@mkkellogg/gaussian-splats-3d';
import { useScene, type SceneRefs } from '../ThreeDScene/useScene';
import { createGroundGrid, createWorldAxes, disposeObject } from '../ThreeDScene/sceneObjects';
import { PanelShell } from '../PanelShell';
import { useBagStore, resolveBagEntry } from '../../../store/bagStore';
import type { BagSource } from '../../../parsers';

interface SplatViewerProps {
  panelId: string;
  topicName: string;
  type: string;
  /** Which bag the panel reads from (multi-bag). Defaults to focused bag. */
  bagId?: string;
}

type LoadState =
  | { status: 'idle' }
  | { status: 'loading'; percent: number }
  | { status: 'loaded'; splatCount: number }
  | { status: 'error'; message: string };

function sourceFileName(source: BagSource): string {
  return source.kind === 'file' ? source.file.name : source.displayName;
}

/** Splats are always one file; a split recording never reaches this panel. */

function sceneFormatFor(name: string): GaussianSplats3D.SceneFormat {
  const ext = name.split('.').pop()?.toLowerCase();
  if (ext === 'splat') return GaussianSplats3D.SceneFormat.Splat;
  if (ext === 'ksplat') return GaussianSplats3D.SceneFormat.KSplat;
  if (ext === 'spz') return GaussianSplats3D.SceneFormat.Spz;
  return GaussianSplats3D.SceneFormat.Ply;
}

/** `SharedArrayBuffer` only exists when the page is cross-origin isolated
 * (COOP/COEP headers), which is what actually gates the library's faster
 * sort path - checking this directly is more robust than assuming the
 * headers are present just because BAGEL currently ships them. */
const HAS_SHARED_ARRAY_BUFFER = typeof window !== 'undefined' && window.crossOriginIsolated === true;

/**
 * Gaussian splat training pipelines (the INRIA reference implementation and
 * everything descended from it: nerfstudio/gsplat, Postshot, Polycam, Luma,
 * ...) inherit their world frame from COLMAP/OpenGL camera math, which is
 * conventionally Y-up, while BAGEL's whole scene is Z-up (ROS convention,
 * `camera.up` is fixed to (0,0,1) in useScene.ts) for every other panel. But
 * "conventionally" is doing a lot of work there - there's no single
 * standard every capture tool actually follows, so a single hardcoded guess
 * isn't reliable enough to commit to as the only option. This is a small
 * cycle of plausible corrections the user can step through with a key press
 * until one looks right.
 *
 * Mutating a loaded scene's `quaternion` only reaches the renderer if the
 * viewer was constructed with `dynamicScene: true` (see the DropInViewer
 * options below) - with the library's default (static) scenes, the vertex
 * shader never reads a scene's transform at all, so the same mutation
 * silently changes nothing on screen while still changing what
 * `getSplatCenter()` reports (that CPU accessor applies the scene transform
 * regardless of mode), which made a stale-render bug here easy to mistake
 * for a working fix. `dynamicScene: true` forgoes a few static-scene
 * optimizations (a per-vertex transform multiply, extra sort-worker
 * bookkeeping) in exchange for `updateTransforms()` actually mattering.
 */
const ORIENTATION_PRESETS: { label: string; quaternion: THREE.Quaternion }[] = [
  { label: 'Y-up', quaternion: new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2) },
  { label: 'Y-up (flipped)', quaternion: new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2) },
  { label: 'Z-up (as loaded)', quaternion: new THREE.Quaternion() },
  { label: 'Z-up (flipped)', quaternion: new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI) },
];

/** Fixed world axes for the B/N/I/K/U/J splat-spin keys below - `camera.up`
 * is itself always (0,0,1) (see useScene.ts's Z-up convention, set once and
 * never reassigned), so spinning around "world Z" and around `camera.up`
 * are the same thing; X and Y get their own constants since nothing else
 * already exposes them as a live camera property. */
const WORLD_X_AXIS = new THREE.Vector3(1, 0, 0);
const WORLD_Y_AXIS = new THREE.Vector3(0, 1, 0);

/**
 * Splats with essentially-zero opacity are near-universal noise in real
 * captures (the training optimizer rarely converges exactly to 0), and
 * unlike genuinely-translucent surface detail, they're just as likely to be
 * scattered far from the subject as near it - exactly the kind of outlier
 * that wrecks a bounding-box-based camera fit. The library's own load-time
 * filter (default 1 - only near-fully-transparent splats) is raised
 * slightly to catch more of this class before it ever reaches the fit
 * calculation or the renderer, without touching splats with any real
 * visible contribution (this is still under 2% opacity).
 */
const SPLAT_ALPHA_REMOVAL_THRESHOLD = 5;

/**
 * Cap on a single splat's rendered size in screen-space pixels. The
 * library's own default (1024) is sized for a full-screen viewer; BAGEL's
 * panels are usually a fraction of that, so an up-close splat hitting the
 * default cap can still cover most of the panel in one alpha-blended
 * fragment shader invocation per pixel - exactly the kind of fill-rate cost
 * that makes zooming in feel laggy on integrated/CPU-bound graphics. 256px
 * still lets a close-up splat read as large and soft (real captures rarely
 * have a reason to view a single splat larger than that), while bounding
 * the worst case well below "fills the whole panel."
 */
const SPLAT_MAX_SCREEN_SPACE_SIZE = 256;

/** Cap on how many splat centers to sample for the robust fit below. Real
 * scenes can carry millions of splats; a few thousand evenly-strided samples
 * are plenty to estimate the dense cluster's extent without reading every one. */
const FIT_SAMPLE_CAP = 20_000;

/**
 * Robust centroid + spread of a splat mesh, ignoring stray outliers.
 *
 * `computeBoundingBox()`'s min/max is not safe to fit a camera to: real
 * trained gaussian splat scenes very commonly carry stray "floater" splats
 * far from the main subject (a well-known training artifact), and even one
 * of them inflates the box enough to push the camera back until the actual
 * scene is a barely-visible speck. Sample splat centers directly and take
 * the coordinate-wise **median** as the centroid - unlike a box center or a
 * mean, a handful of outliers can't drag a median far.
 *
 * The spread uses the **median distance** from that centroid (not a high
 * percentile like the 90th): a median has a 50% breakdown point, meaning it
 * stays a meaningful "typical distance" even if up to half the sampled
 * splats are stray noise, whereas a 90th-percentile cutoff is only safe up
 * to 10% contamination before the cutoff itself starts being pulled outward
 * by the very outliers it's supposed to exclude. Real captures can have a
 * lot more low-level noise than a "handful of floaters" - the caller
 * multiplies this by a padding factor to get an actual fit radius, since
 * "median distance" alone is tighter than the point where most splats
 * actually sit.
 */
function robustSplatBounds(
  viewer: GaussianSplats3D.DropInViewer,
): { center: THREE.Vector3; radius: number } | null {
  const mesh = viewer.splatMesh;
  const count = mesh?.getSplatCount() ?? 0;
  if (!mesh || count === 0) return null;

  const stride = Math.max(1, Math.floor(count / FIT_SAMPLE_CAP));
  const tmp = new THREE.Vector3();
  const xs: number[] = [];
  const ys: number[] = [];
  const zs: number[] = [];
  for (let i = 0; i < count; i += stride) {
    mesh.getSplatCenter(i, tmp, true);
    xs.push(tmp.x);
    ys.push(tmp.y);
    zs.push(tmp.z);
  }
  if (xs.length === 0) return null;

  xs.sort((a, b) => a - b);
  ys.sort((a, b) => a - b);
  zs.sort((a, b) => a - b);
  const mid = Math.floor(xs.length / 2);
  const center = new THREE.Vector3(xs[mid], ys[mid], zs[mid]);

  const dists = xs.map((_, i) => center.distanceTo(new THREE.Vector3(xs[i], ys[i], zs[i]))).sort((a, b) => a - b);
  const radius = dists[Math.floor(dists.length * 0.5)];
  return { center, radius };
}

/** Fit the scene's camera (position + orbit target) to the splat mesh. */
function fitCameraToSplats(
  refs: { resetCamera: (target: THREE.Vector3, radius: number) => void },
  viewer: GaussianSplats3D.DropInViewer,
): void {
  const bounds = robustSplatBounds(viewer);
  if (!bounds) return;
  refs.resetCamera(bounds.center, Math.max(bounds.radius * 2.0, 3));
}

/**
 * Fit the camera to the current splat bounds and create/move the ground
 * grid + axes reference geometry to match. Called after initial load and
 * again after every V-cycle orientation change, since rotating the scene
 * moves its bounds.
 */
function applyOrientationFit(
  refs: {
    resetCamera: (target: THREE.Vector3, radius: number) => void;
    worldGroup: THREE.Group;
  },
  viewer: GaussianSplats3D.DropInViewer,
  referenceGeometryRef: { current: { grid: THREE.GridHelper; axes: THREE.AxesHelper } | null },
): void {
  const bounds = robustSplatBounds(viewer);
  const fitRadius = bounds ? Math.max(bounds.radius * 2.0, 3) : 10;
  const center = bounds?.center ?? new THREE.Vector3();
  refs.resetCamera(center, fitRadius);

  const existing = referenceGeometryRef.current;
  if (existing) {
    existing.grid.position.set(center.x, center.y, center.z - fitRadius * 0.7);
    existing.axes.position.copy(center);
  } else {
    // Splats have no floor/wall geometry of their own to judge movement
    // against (unlike a real room, there's nothing here that visually
    // recedes or gets taller as the camera moves), so without some
    // reference, "forward" and "up" both just look like "the blob changed
    // size" - the same problem doesn't exist for ThreeDScene's point clouds
    // because those are almost always sparse/thin enough that empty space
    // around them already reads as space. Reuse ThreeDScene's own ground
    // grid + axes helpers, sized off the fitted radius so they're a
    // sensible reference regardless of whether the scene is tabletop-sized
    // or room-sized.
    const gridSize = Math.max(fitRadius * 4, 10);
    const grid = createGroundGrid(gridSize, Math.round(Math.min(Math.max(gridSize / 2, 10), 100)));
    grid.position.set(center.x, center.y, center.z - fitRadius * 0.7);
    const axes = createWorldAxes(Math.max(fitRadius * 0.3, 1));
    axes.position.copy(center);
    refs.worldGroup.add(grid);
    refs.worldGroup.add(axes);
    referenceGeometryRef.current = { grid, axes };
  }
}

/** Load the splat scene with an initial up-axis correction, then fit the
 * camera and reference geometry to it. */
async function loadSplatScene(
  refs: {
    resetCamera: (target: THREE.Vector3, radius: number) => void;
    worldGroup: THREE.Group;
    renderOnce: () => void;
  },
  viewer: GaussianSplats3D.DropInViewer,
  path: string,
  format: GaussianSplats3D.SceneFormat,
  initialQuaternion: THREE.Quaternion,
  referenceGeometryRef: { current: { grid: THREE.GridHelper; axes: THREE.AxesHelper } | null },
  onProgress: (percent: number) => void,
): Promise<number> {
  await viewer.addSplatScene(path, {
    format,
    showLoadingUI: false,
    splatAlphaRemovalThreshold: SPLAT_ALPHA_REMOVAL_THRESHOLD,
    rotation: initialQuaternion.toArray() as [number, number, number, number],
    onProgress: (percent) => {
      onProgress(percent);
      refs.renderOnce();
    },
  });
  applyOrientationFit(refs, viewer, referenceGeometryRef);
  return viewer.splatMesh?.getSplatCount() ?? 0;
}

/**
 * Wait until the library has finished indexing the last change.
 *
 * Every added scene starts a background tree build. Adding another during it
 * makes the older build "finish" early and take over the newer one's half-made
 * tree: the newer one then throws, and picking a pivot stops working. (Removing
 * is safe: it starts over with a new mesh.) Gives up after 10 s so a lost worker
 * cannot block adding for good.
 */
async function splatTreeIdle(viewer: GaussianSplats3D.DropInViewer): Promise<void> {
  const deadline = performance.now() + 10_000;
  while (viewer.splatMesh?.baseSplatTree && performance.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
}

export function SplatViewer({ panelId, topicName, type, bagId }: SplatViewerProps) {
  const entry = useBagStore((s) => resolveBagEntry(s, bagId));
  const source = entry?.source ?? null;
  const { containerRef, sceneRef } = useScene();
  const [loadState, setLoadState] = useState<LoadState>({ status: 'idle' });
  const [pivot, setPivot] = useState<{ x: number; y: number; z: number } | null>(null);
  const [orientationIndex, setOrientationIndex] = useState(0);
  const orientationIndexRef = useRef(0);
  const viewerRef = useRef<GaussianSplats3D.DropInViewer | null>(null);
  const pivotMarkerRef = useRef<THREE.Mesh | null>(null);
  const isHoveringRef = useRef(false);
  const referenceGeometryRef = useRef<{ grid: THREE.GridHelper; axes: THREE.AxesHelper } | null>(null);
  // Every splat file in the panel: the bag's own first, then any added by hand.
  const [scenes, setScenes] = useState<SceneInfo[]>([]);
  const [activeScene, setActiveScene] = useState(0);
  const activeSceneRef = useRef(0);
  // Bumped when a scene's transform changes outside React (the spin keys), so the fields re-read it.
  const [transformVersion, setTransformVersion] = useState(0);
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const extraUrlsRef = useRef<string[]>([]);

  useEffect(() => {
    const refs = sceneRef.current;
    if (!refs || !source) return;

    let cancelled = false;
    let objectUrl: string | null = null;
    const viewer = new GaussianSplats3D.DropInViewer({
      threeScene: refs.scene,
      renderer: refs.renderer,
      camera: refs.camera,
      sharedMemoryForWorkers: HAS_SHARED_ARRAY_BUFFER,
      gpuAcceleratedSort: false,
      dynamicScene: true,
      maxScreenSpaceSplatSize: SPLAT_MAX_SCREEN_SPACE_SIZE,
    });
    refs.scene.add(viewer);
    viewerRef.current = viewer;
    orientationIndexRef.current = 0;
    setOrientationIndex(0);
    setScenes([]);
    setActiveScene(0);
    activeSceneRef.current = 0;
    setAddError(null);
    setLoadState({ status: 'loading', percent: 0 });

    if (source.kind === 'multi') return;
    const path =
      source.kind === 'file'
        ? (objectUrl = URL.createObjectURL(source.file))
        : source.url;
    const format = sceneFormatFor(sourceFileName(source));

    loadSplatScene(
      refs,
      viewer,
      path,
      format,
      ORIENTATION_PRESETS[0].quaternion,
      referenceGeometryRef,
      (percent) => {
        if (cancelled) return;
        setLoadState({ status: 'loading', percent });
      },
    )
      .then((splatCount) => {
        if (cancelled) return;
        setLoadState({ status: 'loaded', splatCount });
        setScenes([{ name: sourceFileName(source), count: splatCount }]);
        refs.renderOnce();
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const message = err instanceof Error ? err.message : 'Failed to load splat scene.';
        setLoadState({ status: 'error', message });
      });

    return () => {
      cancelled = true;
      if (viewerRef.current === viewer) viewerRef.current = null;
      refs.scene.remove(viewer);
      viewer.dispose().catch(() => {});
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      for (const url of extraUrlsRef.current) URL.revokeObjectURL(url);
      extraUrlsRef.current = [];
      const ref = referenceGeometryRef.current;
      if (ref) {
        refs.worldGroup.remove(ref.grid);
        refs.worldGroup.remove(ref.axes);
        disposeObject(ref.grid);
        disposeObject(ref.axes);
        referenceGeometryRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- sceneRef/source drive this; refs is a ref object
  }, [source]);

  // Shift+Click -> pick a custom orbit pivot, matching ThreeDScene's point-
  // cloud panel. Splats have no raycastable geometry through the public
  // library API (its own splat-tree raycaster isn't exported), so the pick
  // point comes from a plane facing the camera through the current orbit
  // target's depth instead. That always resolves to a hit and keeps the
  // pivot roughly where the user is looking, without assuming any floor/up
  // convention - unlike ThreeDScene's z=0 ground-plane fallback, real
  // captured splat scenes aren't reliably floor-aligned.
  useEffect(() => {
    const refs = sceneRef.current;
    if (!refs) return;
    const canvas = refs.renderer.domElement;
    const raycaster = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    const plane = new THREE.Plane();
    const planeHit = new THREE.Vector3();
    const viewDir = new THREE.Vector3();

    const handlePointerDown = (event: PointerEvent) => {
      if (!event.shiftKey || event.button !== 0) return;
      // Block OrbitControls from interpreting this as a drag-start.
      event.preventDefault();
      event.stopPropagation();

      const rect = canvas.getBoundingClientRect();
      ndc.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
      ndc.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(ndc, refs.camera);

      refs.camera.getWorldDirection(viewDir);
      plane.setFromNormalAndCoplanarPoint(viewDir, refs.controls.target);
      if (!raycaster.ray.intersectPlane(plane, planeHit)) return;

      refs.setOrbitTarget(planeHit);
      setPivot({ x: planeHit.x, y: planeHit.y, z: planeHit.z });
    };

    canvas.addEventListener('pointerdown', handlePointerDown);
    return () => canvas.removeEventListener('pointerdown', handlePointerDown);
  }, [sceneRef]);

  // Keyboard fly-through: mouse-drag orbit alone is awkward for exploring a
  // splat scene the way it's fine for a bounded point-cloud scan - splats are
  // usually a walkable room/space, and OrbitControls' pan speed (scaled by
  // camera-to-target distance) makes fine-grained movement through one hard
  // to control. W/S move forward/back, A/D strafe left/right, Q/E turn
  // left/right (rotating the view around the camera's own position, not
  // orbiting around the target - a real "turn your head", distinct from
  // mouse-drag rotate), R/F move up/down, Z/C orbit left/right around the
  // current pivot (target stays fixed, camera swings around it - the
  // keyboard equivalent of mouse-drag rotate, unlike Q/E).
  //
  // B/N, I/K, U/J spin the splat itself around the pivot on each of the
  // three world axes (Z, X, Y respectively) - camera and reference grid stay
  // completely still, only the object turns, which is the point: Z/C moves
  // your viewpoint around the object, these move the object under a fixed
  // viewpoint, useful for lining the scene up against the grid without the
  // camera's perspective distortion changing mid-adjustment. Fixed world
  // axes rather than camera-relative ones, so a given key always does the
  // same thing regardless of which way the camera is currently facing -
  // consistent with Z/C already orbiting around `camera.up`, which is
  // itself a fixed world axis, not a view-relative one.
  //
  // V cycles the up-axis orientation preset (see ORIENTATION_PRESETS) -
  // there's no single convention every gaussian-splatting capture tool
  // actually follows, so rather than commit to one hardcoded guess, this is
  // a fast, no-reload way to step through the plausible ones until one looks
  // right. Deliberately NOT bound to arrow keys/Space - those are already
  // global app shortcuts (playhead step, play/pause) bound on `window`, and
  // reusing them here would fire both at once ('A' used to be About, freed
  // up for strafe - see useKeyboardShortcuts.ts). Active only while the
  // pointer is over this panel, so it doesn't hijack keys from other panels
  // or the rest of the app; keys are read on `window` (hover alone doesn't
  // grant keyboard focus) but gated by the hover flag.
  useEffect(() => {
    const refs = sceneRef.current;
    if (!refs) return;
    const heldKeys = new Set<string>();
    const FLY_CODES = new Set([
      'KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE', 'KeyR', 'KeyF', 'KeyZ', 'KeyC',
      'KeyB', 'KeyN', 'KeyI', 'KeyK', 'KeyU', 'KeyJ',
    ]);
    const TURN_SPEED = 1.5; // radians/sec

    const isTypingTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      if (target.isContentEditable) return true;
      return target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT';
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (!isHoveringRef.current || isTypingTarget(e.target)) return;
      if (e.code === 'KeyV') {
        const viewer = viewerRef.current;
        const mesh = viewer?.splatMesh;
        if (!mesh || mesh.getSplatCount() === 0) return;
        const next = (orientationIndexRef.current + 1) % ORIENTATION_PRESETS.length;
        const scene = mesh.getScene(activeIndex(viewer));
        // Resets position too, not just quaternion: the spin keys (B/N/I/K/
        // U/J) can leave the scene's position offset from origin (they
        // rotate position along with quaternion to spin around the pivot
        // rather than the object's own local origin - see
        // spinSplatAroundPivot in the fly-through tick loop). A preset
        // should always be a clean, canonical orientation, not compounded
        // with whatever spinning happened before this press.
        scene.position.set(0, 0, 0);
        scene.quaternion.copy(ORIENTATION_PRESETS[next].quaternion);
        mesh.updateTransforms();
        orientationIndexRef.current = next;
        setOrientationIndex(next);
        applyOrientationFit(refs, viewer, referenceGeometryRef);
        refs.renderOnce();
        return;
      }
      if (!FLY_CODES.has(e.code)) return;
      heldKeys.add(e.code);
      startTickLoop();
    };
    const onKeyUp = (e: KeyboardEvent) => heldKeys.delete(e.code);
    const onBlur = () => heldKeys.clear();

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);

    const forward = new THREE.Vector3();
    const right = new THREE.Vector3();
    const offset = new THREE.Vector3();
    const delta = new THREE.Vector3();
    const spinQuat = new THREE.Quaternion();
    const spinOffset = new THREE.Vector3();
    let lastTime = performance.now();
    // The tick loop only runs while a fly key is actually held: keydown
    // starts it, tick reschedules itself only when keys are still down, and
    // the last keyup (or window blur) ends it on the next frame. An
    // always-on loop would burn a core re-scheduling itself at 60fps doing
    // nothing whenever the panel sits idle, which is the common case.
    let rafId: number | null = null;

    const startTickLoop = () => {
      if (rafId !== null) return;
      // Reset the dt baseline so the first frame after a pause doesn't
      // treat the whole idle gap as elapsed time (dt is clamped anyway,
      // but this keeps movement speed consistent across hold/release).
      lastTime = performance.now();
      rafId = requestAnimationFrame(tick);
    };

    // Spin the splat itself around the pivot (camera and target both stay
    // put) - the object-space counterpart to Z/C's camera orbit, shared by
    // all three spin axes below. Rotating just the scene's quaternion would
    // swing the cloud around its own (usually off-center) local origin
    // instead of the pivot the user is actually looking at, so the position
    // is counter-rotated too: the point currently sitting at the pivot stays
    // there, everything else swings around it.
    // The scene the spin keys and V act on: the one picked in the scene list (the first by default).
    function activeIndex(viewer: GaussianSplats3D.DropInViewer | null): number {
      return Math.min(activeSceneRef.current, Math.max((viewer?.getSceneCount() ?? 1) - 1, 0));
    }

    function spinSplatAroundPivot(live: SceneRefs, axis: THREE.Vector3, angle: number) {
      const mesh = viewerRef.current?.splatMesh;
      if (!mesh || mesh.getSplatCount() === 0) return;
      const scene = mesh.getScene(activeIndex(viewerRef.current));
      spinQuat.setFromAxisAngle(axis, angle);
      spinOffset.copy(scene.position).sub(live.controls.target);
      spinOffset.applyQuaternion(spinQuat);
      scene.position.copy(live.controls.target).add(spinOffset);
      scene.quaternion.premultiply(spinQuat);
      mesh.updateTransforms();
    }

    function tick(now: number) {
      if (heldKeys.size === 0) {
        // Nothing held: stop instead of rescheduling. The next keydown
        // restarts the loop via startTickLoop.
        rafId = null;
        return;
      }
      rafId = requestAnimationFrame(tick);
      const dt = Math.min((now - lastTime) / 1000, 0.1);
      lastTime = now;
      const live = sceneRef.current;
      if (!live) return;

      const distance = live.camera.position.distanceTo(live.controls.target);
      const moveSpeed = Math.min(Math.max(distance * 0.6, 0.5), 200);

      live.camera.getWorldDirection(forward);
      right.crossVectors(forward, live.camera.up).normalize();
      delta.set(0, 0, 0);
      if (heldKeys.has('KeyW')) delta.addScaledVector(forward, moveSpeed * dt);
      if (heldKeys.has('KeyS')) delta.addScaledVector(forward, -moveSpeed * dt);
      if (heldKeys.has('KeyD')) delta.addScaledVector(right, moveSpeed * dt);
      if (heldKeys.has('KeyA')) delta.addScaledVector(right, -moveSpeed * dt);
      if (heldKeys.has('KeyR')) delta.addScaledVector(live.camera.up, moveSpeed * dt);
      if (heldKeys.has('KeyF')) delta.addScaledVector(live.camera.up, -moveSpeed * dt);
      if (delta.lengthSq() > 0) {
        live.camera.position.add(delta);
        live.controls.target.add(delta);
      }

      let yaw = 0;
      if (heldKeys.has('KeyQ')) yaw += TURN_SPEED * dt;
      if (heldKeys.has('KeyE')) yaw -= TURN_SPEED * dt;
      if (yaw !== 0) {
        offset.copy(live.controls.target).sub(live.camera.position);
        offset.applyAxisAngle(live.camera.up, yaw);
        live.controls.target.copy(live.camera.position).add(offset);
      }

      // Orbit around the pivot (target stays fixed, camera swings around
      // it) - the keyboard equivalent of mouse-drag rotate, as distinct from
      // Q/E above which turns in place around the camera itself. Unlike
      // W/A/S/D/R/F/Q/E, this never moves the target, so it doesn't
      // invalidate a custom shift+click pivot - orbiting around exactly
      // that point is the point.
      let orbit = 0;
      if (heldKeys.has('KeyZ')) orbit += TURN_SPEED * dt;
      if (heldKeys.has('KeyC')) orbit -= TURN_SPEED * dt;
      if (orbit !== 0) {
        offset.copy(live.camera.position).sub(live.controls.target);
        offset.applyAxisAngle(live.camera.up, orbit);
        live.camera.position.copy(live.controls.target).add(offset);
      }

      // Spin the splat itself around the pivot on each of the three world
      // axes - B/N around Z (up), I/K around X, U/J around Y. Fixed world
      // axes (not camera-relative) so a given key always spins the same way
      // regardless of which direction the camera currently faces.
      let objectSpinZ = 0;
      if (heldKeys.has('KeyB')) objectSpinZ += TURN_SPEED * dt;
      if (heldKeys.has('KeyN')) objectSpinZ -= TURN_SPEED * dt;
      if (objectSpinZ !== 0) spinSplatAroundPivot(live, live.camera.up, objectSpinZ);

      let objectSpinX = 0;
      if (heldKeys.has('KeyI')) objectSpinX += TURN_SPEED * dt;
      if (heldKeys.has('KeyK')) objectSpinX -= TURN_SPEED * dt;
      if (objectSpinX !== 0) spinSplatAroundPivot(live, WORLD_X_AXIS, objectSpinX);

      let objectSpinY = 0;
      if (heldKeys.has('KeyU')) objectSpinY += TURN_SPEED * dt;
      if (heldKeys.has('KeyJ')) objectSpinY -= TURN_SPEED * dt;
      if (objectSpinY !== 0) spinSplatAroundPivot(live, WORLD_Y_AXIS, objectSpinY);

      const objectSpun = objectSpinZ !== 0 || objectSpinX !== 0 || objectSpinY !== 0;

      if (delta.lengthSq() > 0 || yaw !== 0) {
        setPivot(null);
      }
      if (objectSpun) setTransformVersion((v) => v + 1);
      if (delta.lengthSq() > 0 || yaw !== 0 || orbit !== 0 || objectSpun) {
        live.controls.update();
        live.renderOnce();
      }
    }

    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [sceneRef]);

  // Visual marker at the custom pivot - wireframe sphere, depthTest off so it
  // stays visible against the splat cloud, matching ThreeDScene's convention.
  useEffect(() => {
    const refs = sceneRef.current;
    if (!refs) return;
    const geometry = new THREE.SphereGeometry(0.15, 12, 8);
    const material = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      wireframe: true,
      transparent: true,
      opacity: 0.85,
      depthTest: false,
    });
    const marker = new THREE.Mesh(geometry, material);
    marker.renderOrder = 999;
    marker.visible = false;
    refs.worldGroup.add(marker);
    pivotMarkerRef.current = marker;
    return () => {
      refs.worldGroup.remove(marker);
      geometry.dispose();
      material.dispose();
      pivotMarkerRef.current = null;
    };
  }, [sceneRef]);

  useEffect(() => {
    const marker = pivotMarkerRef.current;
    if (!marker) return;
    if (pivot) {
      marker.position.set(pivot.x, pivot.y, pivot.z);
      marker.visible = true;
    } else {
      marker.visible = false;
    }
    sceneRef.current?.renderOnce();
  }, [pivot, sceneRef]);

  const pickScene = (index: number) => {
    activeSceneRef.current = index;
    setActiveScene(index);
  };

  /** Add splat files to the scene beside the ones already open. They load at the same orientation and the origin; nudge them into place from the scene list. */
  const addSplatFiles = async (files: File[]) => {
    const viewer = viewerRef.current;
    const refs = sceneRef.current;
    if (!viewer || !refs || loadState.status !== 'loaded' || adding) return;
    setAdding(true);
    setAddError(null);
    for (const file of files) {
      if (!/\.(ply|splat|ksplat|spz)$/i.test(file.name)) {
        setAddError(`${file.name} is not a splat file (.ply, .splat, .ksplat or .spz).`);
        continue;
      }
      const url = URL.createObjectURL(file);
      extraUrlsRef.current.push(url);
      const before = viewer.splatMesh?.getSplatCount() ?? 0;
      try {
        await splatTreeIdle(viewer);
        if (viewerRef.current !== viewer) return;
        await viewer.addSplatScene(url, {
          format: sceneFormatFor(file.name),
          showLoadingUI: false,
          splatAlphaRemovalThreshold: SPLAT_ALPHA_REMOVAL_THRESHOLD,
          rotation: ORIENTATION_PRESETS[orientationIndexRef.current].quaternion.toArray() as [number, number, number, number],
        });
      } catch (err) {
        setAddError(`${file.name}: ${err instanceof Error ? err.message : 'could not be loaded.'}`);
        continue;
      }
      // The panel was closed or reloaded while this was loading.
      if (viewerRef.current !== viewer) return;
      const count = (viewer.splatMesh?.getSplatCount() ?? before) - before;
      setScenes((prev) => [...prev, { name: file.name, count }]);
      refs.renderOnce();
    }
    setAdding(false);
  };

  const removeScene = async (index: number) => {
    const viewer = viewerRef.current;
    if (!viewer || index === 0 || index >= scenes.length) return;
    await viewer.removeSplatScene(index, false);
    if (viewerRef.current !== viewer) return;
    setScenes((prev) => prev.filter((_, i) => i !== index));
    const next = activeSceneRef.current === index ? 0 : activeSceneRef.current > index ? activeSceneRef.current - 1 : activeSceneRef.current;
    pickScene(next);
    sceneRef.current?.renderOnce();
  };

  /** A scene's transform, read from the viewer each render (`transformVersion` makes it re-read). */
  const readSceneTransform = (index: number): SceneTransform | null => {
    void transformVersion;
    const mesh = viewerRef.current?.splatMesh;
    if (!mesh || index >= scenes.length) return null;
    const h = mesh.getScene(index);
    return { x: h.position.x, y: h.position.y, z: h.position.z, scale: h.scale.x };
  };

  const moveScene = (index: number, change: (handle: GaussianSplats3D.SplatSceneHandle) => void) => {
    const mesh = viewerRef.current?.splatMesh;
    if (!mesh) return;
    change(mesh.getScene(index));
    mesh.updateTransforms();
    sceneRef.current?.renderOnce();
    setTransformVersion((v) => v + 1);
  };

  const handleResetPivot = () => {
    const refs = sceneRef.current;
    const viewer = viewerRef.current;
    if (!refs) return;
    const bounds = viewer ? robustSplatBounds(viewer) : null;
    refs.setOrbitTarget(bounds ? bounds.center : new THREE.Vector3(0, 0, 0));
    setPivot(null);
  };

  const handleResetCamera = () => {
    const refs = sceneRef.current;
    const viewer = viewerRef.current;
    if (!refs) return;
    if (viewer) {
      fitCameraToSplats(refs, viewer);
    } else {
      refs.resetCamera(new THREE.Vector3(0, 0, 0), 10);
    }
    // Fit re-centres the orbit on the whole scene, which implicitly
    // overrides any manual pivot - drop the marker so the user isn't left
    // wondering why orbiting no longer happens around their picked point.
    setPivot(null);
  };

  return (
    <PanelShell panelId={panelId} kind="splat" topicName={topicName} type={type} bagId={bagId}>
      <div className="flex-1 flex flex-col min-h-0">
        <div
          className="flex-1 min-h-[260px] relative bg-bg-primary/60 overflow-hidden"
          onMouseEnter={() => { isHoveringRef.current = true; }}
          onMouseLeave={() => { isHoveringRef.current = false; }}
          // Dropping splat files here adds them as further scenes beside the open one.
          onDragOver={(e) => {
            if (loadState.status === 'loaded' && e.dataTransfer.types.includes('Files')) e.preventDefault();
          }}
          onDrop={(e) => {
            if (loadState.status !== 'loaded' || e.dataTransfer.files.length === 0) return;
            e.preventDefault();
            void addSplatFiles(Array.from(e.dataTransfer.files));
          }}
        >
          <div ref={containerRef} className="absolute inset-0" />

          {loadState.status === 'loaded' && (
            <div className="absolute top-2 left-2 text-xs mono text-text-tertiary pointer-events-none leading-relaxed">
              <div>shift+click sets orbit centre</div>
              <div>hover + W/S forward/back, A/D strafe, Q/E turn, R/F up/down, Z/C orbit</div>
              <div>B/N, I/K, U/J spin the splat (Z/X/Y), V cycle orientation</div>
            </div>
          )}

          <div className="absolute top-2 right-2 flex flex-col gap-1.5 items-end">
            <div className="flex gap-1">
              {pivot && (
                <button
                  onClick={handleResetPivot}
                  className="px-2 py-1 rounded-md text-xs mono bg-surface/80 border border-border hover:border-accent-blue/40 hover:text-accent-blue text-text-secondary transition-colors"
                  title="Return orbit centre to the auto-fit point"
                >
                  Reset pivot
                </button>
              )}
              <button
                onClick={handleResetCamera}
                className="px-2 py-1 rounded-md text-xs mono bg-surface/80 border border-border hover:border-accent-blue/40 hover:text-accent-blue text-text-secondary transition-colors"
                title="Reset camera"
              >
                Fit
              </button>
            </div>
            {loadState.status === 'loaded' && (
              <SceneList
                scenes={scenes}
                active={activeScene}
                onPick={pickScene}
                onRemove={(i) => void removeScene(i)}
                onAddFiles={(files) => void addSplatFiles(files)}
                adding={adding}
                error={addError}
                readTransform={readSceneTransform}
                onTransform={(i, patch) =>
                  moveScene(i, (h) => {
                    if (patch.x !== undefined) h.position.x = patch.x;
                    if (patch.y !== undefined) h.position.y = patch.y;
                    if (patch.z !== undefined) h.position.z = patch.z;
                    if (patch.scale !== undefined) h.scale.set(patch.scale, patch.scale, patch.scale);
                  })
                }
              />
            )}
          </div>

          {loadState.status === 'loading' && (
            <div className="absolute inset-0 flex items-center justify-center bg-bg-primary/40 pointer-events-none">
              <div className="px-3 py-1.5 rounded-md text-xs mono bg-surface/90 border border-border text-text-secondary">
                Loading splats... {Math.round(loadState.percent)}%
              </div>
            </div>
          )}

          {loadState.status === 'error' && (
            <div className="absolute inset-0 flex items-center justify-center bg-bg-primary/40 pointer-events-none">
              <div className="px-3 py-1.5 rounded-md text-xs mono bg-surface/90 border border-accent-rose/40 text-accent-rose max-w-md text-center">
                {loadState.message}
              </div>
            </div>
          )}

          {loadState.status === 'idle' && (
            <div className="absolute inset-0 flex items-center justify-center bg-bg-primary/40 pointer-events-none">
              <div className="px-3 py-1.5 rounded-md text-xs mono bg-surface/90 border border-border text-text-secondary max-w-md text-center">
                No splat file open. Load a .ply, .splat, .ksplat, or .spz file to view splats.
              </div>
            </div>
          )}

          {loadState.status === 'loaded' && (
            <div className="absolute bottom-2 left-2 flex items-center gap-2 px-2 py-1 rounded-md text-xs mono bg-surface/80 border border-border text-text-secondary pointer-events-none">
              <span>{scenes.reduce((n, s) => n + s.count, 0).toLocaleString()} splats</span>
              {scenes.length > 1 ? (
                <span className="text-text-tertiary">· {scenes.length} scenes</span>
              ) : (
                <span className="text-text-tertiary">· {ORIENTATION_PRESETS[orientationIndex].label} (V to cycle)</span>
              )}
            </div>
          )}
        </div>
      </div>
    </PanelShell>
  );
}
