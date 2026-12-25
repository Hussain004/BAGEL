import type { AlignMode, TrajectoryComparison } from '../../../utils/trajectoryCompare';

export interface CompareCandidate {
  bagId: string;
  bagName: string;
  topic: string;
  type: string;
}

interface Props {
  candidates: CompareCandidate[];
  selected: CompareCandidate | null;
  onSelect: (c: CompareCandidate | null) => void;
  align: AlignMode;
  onAlign: (mode: AlignMode) => void;
  /** Colour the other path is drawn in. */
  color: string;
  loading: boolean;
  error: string | null;
  comparison: TrajectoryComparison | null;
  errorAtPlayhead: number | null;
  truncated: boolean;
  onExport: () => void;
}

const SELECT = 'bg-bg-secondary border border-border rounded px-1.5 py-0.5 text-text-primary';

const metres = (v: number) => (v < 1 ? `${(v * 100).toFixed(1)} cm` : `${v.toFixed(2)} m`);

/** Pick a second path, see how far it is from this one (planar ATE), and export poses for evo. */
export function CompareBar(p: Props) {
  const manyBags = new Set(p.candidates.map((c) => c.bagId)).size > 1;
  const c = p.comparison;
  return (
    <div className="px-4 py-1.5 border-t border-border flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs mono text-text-muted flex-shrink-0">
      {p.candidates.length > 0 && (
        <label className="flex items-center gap-1.5 min-w-0">
          compare with
          <select
            value={p.selected ? p.candidates.indexOf(p.selected) : -1}
            onChange={(e) => p.onSelect(p.candidates[Number(e.target.value)] ?? null)}
            className={`${SELECT} max-w-[220px]`}
          >
            <option value={-1}>nothing</option>
            {p.candidates.map((o, i) => (
              <option key={`${o.bagId}${o.topic}`} value={i}>
                {manyBags ? `${o.topic} (${o.bagName})` : o.topic}
              </option>
            ))}
          </select>
        </label>
      )}
      {p.selected && (
        <label
          className="flex items-center gap-1.5"
          title="Rotate and shift the other path onto this one before measuring, as topics in different frames need. Scale is for monocular SLAM."
        >
          <span className="w-2 h-2 rounded-full" style={{ backgroundColor: p.color }} aria-hidden="true" />
          align
          <select value={p.align} onChange={(e) => p.onAlign(e.target.value as AlignMode)} className={SELECT}>
            <option value="rigid">best fit</option>
            <option value="scale">best fit + scale</option>
            <option value="none">as recorded</option>
          </select>
        </label>
      )}
      {p.selected && (
        <span role="status" className="flex flex-wrap gap-x-3">
          {p.loading ? (
            'loading…'
          ) : p.error ? (
            <span className="text-accent-rose">{p.error}</span>
          ) : !c ? (
            <span className="text-accent-amber">
              The two never overlap in time.{manyBags ? ' Aligning the timeline by bag start may help.' : ''}
            </span>
          ) : (
            <>
              <span
                className="text-text-primary"
                title={`Absolute trajectory error in the plane, over ${c.errors.length.toLocaleString()} poses matched by ${c.clock}`}
              >
                ATE {metres(c.rmse)} rmse
              </span>
              <span>mean {metres(c.mean)}</span>
              <span>max {metres(c.max)}</span>
              {p.errorAtPlayhead !== null && <span>here {metres(p.errorAtPlayhead)}</span>}
              {p.align === 'scale' && <span>scale {c.scale.toFixed(3)}</span>}
              <span>
                {c.errors.length.toLocaleString()} poses by {c.clock}
              </span>
              {p.truncated && <span className="text-accent-amber">first 50,000 messages only</span>}
            </>
          )}
        </span>
      )}
      <button
        type="button"
        onClick={p.onExport}
        title="Download this path as a TUM trajectory file (time x y z qx qy qz qw), for evo and other SLAM tools"
        className="ml-auto px-2 py-1 rounded-md border border-border hover:border-border-hover hover:text-text-primary transition-colors"
      >
        export tum
      </button>
    </div>
  );
}
