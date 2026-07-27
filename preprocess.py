#!/usr/bin/env python3
"""
Offline preprocessor for the static CT atlas viewer.

Reads a NIfTI CT volume + a DICOM RTSTRUCT (contours), and produces:
  data/manifest.json   - volume geometry (nx/ny/nz + mm spacing), default window, structures
  data/contours.json   - contour polylines per plane { axial:[...], coronal:{}, sagittal:{} }
  data/volume.i16.gz   - gzipped raw Int16 HU volume ([z,y,x]); windowed live in the browser

Everything the browser needs is static after this runs. Nothing here happens at
runtime -- this is the "cache/compute beforehand" step.

The NIfTI is reoriented to LPS voxel order (x=Left+, y=Posterior+, z=Superior+) so the
axial/coronal/sagittal conventions match. Contours (DICOM patient/LPS mm) are mapped into
that grid through the NIfTI affine, so they line up regardless of how the scan was exported.

Usage:
  python3 preprocess.py --nifti scan.nii.gz --rtstruct /path/with/rtstruct --out data
  python3 preprocess.py --nifti scan.nii.gz --rtstruct rt.dcm --drop External --crop-margin 15

Bone window defaults: center 400, width 2000 (good for facial bone).
"""

import argparse
import glob
import gzip
import json
import os
import sys

import numpy as np
import nibabel as nib
import pydicom
import cv2


def load_rtstruct(path):
    """Return an RTSTRUCT dataset from a .dcm file or the first one found in a folder."""
    if os.path.isdir(path):
        for f in sorted(glob.glob(os.path.join(path, "*.dcm"))):
            ds = pydicom.dcmread(f, stop_before_pixels=True, force=True)
            if ds.get("Modality") == "RTSTRUCT":
                return pydicom.dcmread(f, force=True)
        sys.exit("No RTSTRUCT found in " + path)
    return pydicom.dcmread(path, force=True)


def rdp(points, eps):
    """Ramer-Douglas-Peucker polyline simplification. points: Nx2 float array."""
    if len(points) < 3:
        return points
    start, end = points[0], points[-1]
    line = end - start
    ll = np.hypot(*line)
    diff = points - start
    if ll == 0:
        d = np.hypot(diff[:, 0], diff[:, 1])
    else:
        d = np.abs(line[0] * diff[:, 1] - line[1] * diff[:, 0]) / ll
    idx = int(np.argmax(d))
    if d[idx] > eps:
        left = rdp(points[: idx + 1], eps)
        right = rdp(points[idx:], eps)
        return np.vstack([left[:-1], right])
    return np.vstack([start, end])


def cross_contours(img, eps):
    """Extract contours of a binary cross-section -> list of flat int polylines."""
    cs, _ = cv2.findContours(img, cv2.RETR_CCOMP, cv2.CHAIN_APPROX_SIMPLE)
    out = []
    for cnt in cs:
        if len(cnt) < 3:
            continue
        if eps > 0:
            cnt = cv2.approxPolyDP(cnt, eps, True)
        out.append([int(v) for v in cnt.reshape(-1)])
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--nifti", required=True, help="CT volume (.nii/.nii.gz)")
    ap.add_argument("--rtstruct", required=True, help="RTSTRUCT .dcm or folder containing one")
    ap.add_argument("--out", default="data")
    ap.add_argument("--wc", type=float, default=400.0, help="default window center (HU); adjustable in viewer")
    ap.add_argument("--ww", type=float, default=2000.0, help="default window width (HU); adjustable in viewer")
    ap.add_argument("--simplify", type=float, default=0.4, help="contour tolerance in voxels (0=off)")
    ap.add_argument("--drop", default="External,Lower face,Mid-face,Skull_base,Dentition",
                    help="comma list of structure names to exclude")
    ap.add_argument("--crop-margin", type=float, default=15.0,
                    help="mm margin kept around the non-air (> -1024 HU) region, top/sides (<0 = no crop)")
    ap.add_argument("--floor-mm", type=float, default=25.0,
                    help="inferior crop: mm kept below the base of the mandible")
    ap.add_argument("--floor-match", default="mandible",
                    help="substring of the structure name whose lowest slice sets the floor")
    ap.add_argument("--crop-thr", type=float, default=150.0,
                    help="HU threshold for skull bone; the largest connected component sets the crop box")
    args = ap.parse_args()
    drop = {s.strip().lower() for s in args.drop.split(",") if s.strip()}

    # ---- load + reorient volume to LPS voxel order (x=L+, y=P+, z=S+) ----
    nii = nib.load(args.nifti)
    data = nii.get_fdata().astype(np.float32)              # indexed [i, j, k]
    affine = nii.affine
    cur = nib.io_orientation(affine)
    lps = nib.orientations.axcodes2ornt(("L", "P", "S"))
    xf = nib.orientations.ornt_transform(cur, lps)
    data = nib.orientations.apply_orientation(data, xf)
    affine = affine @ nib.orientations.inv_ornt_aff(xf, nii.shape)
    inv = np.linalg.inv(affine)                            # RAS mm -> voxel (x, y, z)
    sx, sy, sz = (float(np.linalg.norm(affine[:3, c])) for c in range(3))
    vol = np.ascontiguousarray(np.transpose(data, (2, 1, 0)))  # -> [z, y, x]
    NZ, NY, NX = vol.shape
    print(f"volume {NX}x{NY}x{NZ}  spacing {sx:.3f}/{sy:.3f}/{sz:.3f} mm")

    # ---- read contours, map DICOM patient (LPS mm) -> voxel (x, y, z) ----
    rt = load_rtstruct(args.rtstruct)
    roi_name = {r.ROINumber: r.ROIName for r in rt.StructureSetROISequence}
    structures = []
    struct_polys = []            # per struct: list of (z_slice, Nx2 xy float array)
    for rc in rt.ROIContourSequence:
        name = roi_name.get(rc.ReferencedROINumber, f"ROI{rc.ReferencedROINumber}")
        if name.lower() in drop:
            continue
        color = [int(c) for c in rc.get("ROIDisplayColor", [255, 255, 0])]
        polys = []
        for c in rc.get("ContourSequence", []):
            p = np.array(c.ContourData, float).reshape(-1, 3)
            ras = np.column_stack([-p[:, 0], -p[:, 1], p[:, 2], np.ones(len(p))])  # LPS->RAS
            v = (inv @ ras.T).T                                                    # -> voxel xyz
            z = int(round(v[:, 2].mean()))
            if z < 0 or z >= NZ:
                continue
            polys.append((z, v[:, :2]))
        if polys:
            structures.append({"name": name, "color": color})
            struct_polys.append(polys)
    print(f"kept {len(structures)} structures (dropped: {sorted(drop)})")

    # ---- crop ----
    # The x/y box is set by the largest connected bone component (the skull). That gives the
    # whole head while ignoring stray bone-valued material -- e.g. an anonymisation "shell"
    # silhouette or detached spine -- that a plain HU threshold would sweep in. The inferior
    # limit is a fixed distance below the mandible (keeps shoulders out); a margin pads sides.
    if args.crop_margin >= 0:
        mask = vol > args.crop_thr
        try:
            from scipy import ndimage
            lab, n = ndimage.label(mask)
            if n > 1:
                counts = np.bincount(lab.ravel()); counts[0] = 0
                mask = lab == int(counts.argmax())   # keep the skull, drop stray components
        except Exception as e:
            print(f"  (scipy unavailable; using raw threshold: {e})", file=sys.stderr)
        mand_z = [z for s, polys in zip(structures, struct_polys)
                  if args.floor_match.lower() in s["name"].lower()
                  for (z, _) in polys]
        if mand_z:
            z_floor = max(0, min(mand_z) - int(np.ceil(args.floor_mm / sz)))
            mask[:z_floor] = False               # exclude everything below when sizing the box
        else:
            z_floor = None
            print(f"  (no structure matching '{args.floor_match}'; using threshold for the floor)")
        zz, yy, xx = np.where(mask)
        mtop, my, mx = (int(np.ceil(args.crop_margin / s)) for s in (sz, sy, sx))
        z0 = z_floor if z_floor is not None else max(0, zz.min() - mtop)
        z1 = min(NZ, zz.max() + 1 + mtop)
        y0, y1 = max(0, yy.min() - my), min(NY, yy.max() + 1 + my)
        x0, x1 = max(0, xx.min() - mx), min(NX, xx.max() + 1 + mx)
        vol = np.ascontiguousarray(vol[z0:z1, y0:y1, x0:x1])
        NZ, NY, NX = vol.shape
        floor_desc = f"{args.floor_mm}mm below {args.floor_match}" if mand_z else "threshold"
        print(f"cropped to {NX}x{NY}x{NZ} (origin x{x0} y{y0} z{z0}); floor: {floor_desc}")
    else:
        x0 = y0 = z0 = 0

    # shift contours into the cropped grid
    for polys in struct_polys:
        for i, (z, xy) in enumerate(polys):
            polys[i] = (z - z0, xy - np.array([x0, y0]))

    # ---- axial display polylines (per cropped slice) ----
    per_slice = [[] for _ in range(NZ)]
    for s_idx, polys in enumerate(struct_polys):
        for z, xy in polys:
            if 0 <= z < NZ:
                d = rdp(xy, args.simplify) if (args.simplify > 0 and len(xy) > 3) else xy
                per_slice[z].append({"s": s_idx, "p": [round(float(v), 1) for v in d.reshape(-1)]})

    # ---- coronal / sagittal contours via 3D masks (cropped grid) ----
    coronal, sagittal = {}, {}
    mask = np.zeros((NZ, NY, NX), np.uint8)
    for s_idx, polys in enumerate(struct_polys):
        mask.fill(0)
        for z, xy in polys:
            if 0 <= z < NZ:
                pts = np.round(xy).astype(np.int32).reshape(-1, 1, 2)
                cv2.fillPoly(mask[z], [pts], 1)
        for y in np.where(mask.any(axis=(0, 2)))[0]:
            for p in cross_contours(np.ascontiguousarray(mask[:, y, :]), args.simplify):
                coronal.setdefault(str(int(y)), []).append({"s": s_idx, "p": p})
        for x in np.where(mask.any(axis=(0, 1)))[0]:
            for p in cross_contours(np.ascontiguousarray(mask[:, :, x]), args.simplify):
                sagittal.setdefault(str(int(x)), []).append({"s": s_idx, "p": p})
        print(f"  masked structure {s_idx + 1}/{len(struct_polys)}")

    # ---- raw HU volume (gzipped Int16, C-order [z, y, x]) for in-browser windowing ----
    os.makedirs(args.out, exist_ok=True)
    # drop a stale baked-image folder from older builds, if present
    old_slices = os.path.join(args.out, "slices")
    if os.path.isdir(old_slices):
        for f in glob.glob(os.path.join(old_slices, "*.*")):
            os.remove(f)
        os.rmdir(old_slices)
    vol[vol < -800] = -1024   # unify air / anonymisation-shell / background: gzips far better, no in-window change
    vol_i16 = np.ascontiguousarray(np.clip(vol, -32768, 32767).astype("<i2"))  # little-endian int16
    with gzip.open(os.path.join(args.out, "volume.i16.gz"), "wb", compresslevel=6) as fh:
        fh.write(vol_i16.tobytes())
    hu_min, hu_max = int(vol_i16.min()), int(vol_i16.max())
    print(f"wrote volume.i16.gz ({vol_i16.nbytes/1e6:.1f} MB raw, HU {hu_min}..{hu_max})")

    manifest = {
        "nx": NX, "ny": NY, "nz": NZ,
        "spacing": {"x": sx, "y": sy, "z": sz},
        "window": {"center": args.wc, "width": args.ww},   # default level/width
        "hu": {"min": hu_min, "max": hu_max},
        "volume": "volume.i16.gz",
        "structures": structures,
    }
    with open(os.path.join(args.out, "manifest.json"), "w") as fh:
        json.dump(manifest, fh)
    with open(os.path.join(args.out, "contours.json"), "w") as fh:
        json.dump({"axial": per_slice, "coronal": coronal, "sagittal": sagittal}, fh)

    def count(planes):
        planes = planes.values() if isinstance(planes, dict) else planes
        return sum(len(p["p"]) // 2 for pl in planes for p in pl)
    print(f"wrote manifest.json ({len(structures)} structures) and contours.json "
          f"(axial {count(per_slice)}, coronal {count(coronal)}, sagittal {count(sagittal)} pts)")


if __name__ == "__main__":
    main()
