# Writes trajectory-ate.json with evo 1.38.3 (pip install evo): python make_trajectory_ate.py trajectory-ate.json
import json, sys, copy
import numpy as np
from evo.core import sync, metrics
from evo.core.trajectory import PoseTrajectory3D, Plane
rng = np.random.default_rng(7)
def path(t): return np.stack([8*np.sin(0.35*t), 5*np.sin(0.7*t)+0.2*t], 1)
t_ref = np.arange(0.1, 20, 0.1)  # inside the estimate, so nothing is extrapolated
t_est = np.arange(0.013, 21, 0.02) + rng.uniform(-0.004, 0.004, 1050)[:len(np.arange(0.013, 21, 0.02))]
a, s = 0.8, 0.6
R = np.array([[np.cos(a), -np.sin(a)], [np.sin(a), np.cos(a)]])
ref = path(t_ref)
est = (path(t_est) + np.stack([0.02*t_est, 0.1*np.sin(t_est)], 1) + rng.normal(0, .02, (len(t_est), 2))) @ R.T * s + [3, -4]
ref, est, t_ref, t_est = (np.round(v, 6) for v in (ref, est, t_ref, t_est))
def traj(xy, t): return PoseTrajectory3D(np.c_[xy, np.zeros(len(xy))], np.tile([1., 0, 0, 0], (len(xy), 1)), t)
out = {"ref": np.c_[t_ref, ref].tolist(), "est": np.c_[t_est, est].tolist(), "expected": {}}
for mode in ("none", "rigid", "scale"):
    r, e = sync.associate_trajectories(traj(ref, t_ref), traj(est, t_est), max_diff=0.05, sync_method=sync.SyncMethod.interpolation)
    c = 1.0
    if mode != "none":
        _, _, c = e.align(r, correct_scale=mode == "scale")
    m = metrics.APE(metrics.PoseRelation.translation_part); m.process_data((r, e))
    st = m.get_all_statistics()
    out["expected"][mode] = {k: float(st[k]) for k in ("rmse", "mean", "median", "max")} | {"n": len(m.error), "scale": float(c)}
json.dump(out, open(sys.argv[1], "w"))
print(json.dumps(out["expected"], indent=1))
