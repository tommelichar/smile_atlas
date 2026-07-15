#!/usr/bin/env python3
"""
Offline preprocessor for the static CT atlas viewer.

Reads a folder of *decompressed* DICOM CT slices + one RTSTRUCT, and produces:
  data/manifest.json   - geometry, window, structure list
  data/contours.json   - contour polylines in pixel coords, indexed by slice
  data/slices/NNN.webp - one bone-windowed 8-bit grayscale image per slice

Everything the browser needs is static after this runs. Nothing here happens
at runtime -- this is the "cache/compute beforehand" step.

Usage:
  python3 preprocess.py --dicom /path/to/decompressed/dicom --out data
  python3 preprocess.py --dicom Study2/Case1/dicom --out data --no-images   # contours+manifest only

Bone window defaults: center 400, width 2000 (good for facial bone).
"""

import argparse
import glob
import json
import os
import sys

import numpy as np
import pydicom


def find_series(dicom_dir):
    """Split a folder into (sorted CT slices, rtstruct dataset)."""
    cts, rt = [], None
    for f in sorted(glob.glob(os.path.join(dicom_dir, "*.dcm"))):
        try:
            ds = pydicom.dcmread(f, stop_before_pixels=True, force=True)
        except Exception as e:
            print(f"  skip {os.path.basename(f)}: {e}", file=sys.stderr)
            continue
        mod = ds.get("Modality", "")
        if mod == "RTSTRUCT":
            rt = pydicom.dcmread(f, force=True)
        elif mod == "CT":
            cts.append((f, ds))
    # sort axial slices by patient-Z (feet->head increasing)
    cts.sort(key=lambda t: float(t[1].ImagePositionPatient[2]))
    return cts, rt


def bone_window(hu, center, width):
    """Map HU array -> uint8 using a linear window."""
    lo = center - width / 2.0
    hi = center + width / 2.0
    out = (hu - lo) / (hi - lo)
    np.clip(out, 0.0, 1.0, out=out)
    return (out * 255.0 + 0.5).astype(np.uint8)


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
        # perpendicular distance of each point to the start-end line (2D cross)
        d = np.abs(line[0] * diff[:, 1] - line[1] * diff[:, 0]) / ll
    idx = int(np.argmax(d))
    if d[idx] > eps:
        left = rdp(points[: idx + 1], eps)
        right = rdp(points[idx:], eps)
        return np.vstack([left[:-1], right])
    return np.vstack([start, end])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dicom", required=True, help="folder with decompressed CT + RTSTRUCT")
    ap.add_argument("--out", default="data", help="output data folder")
    ap.add_argument("--wc", type=float, default=400.0, help="window center (HU)")
    ap.add_argument("--ww", type=float, default=2000.0, help="window width (HU)")
    ap.add_argument("--format", default="webp", choices=["webp", "jpeg", "png"])
    ap.add_argument("--quality", type=int, default=90)
    ap.add_argument("--simplify", type=float, default=0.4, help="RDP epsilon in pixels (0 = off)")
    ap.add_argument("--no-images", action="store_true", help="skip slice images (contours+manifest only)")
    args = ap.parse_args()

    cts, rt = find_series(args.dicom)
    if not cts:
        sys.exit("No CT slices found in " + args.dicom)
    if rt is None:
        print("WARNING: no RTSTRUCT found; contours will be empty", file=sys.stderr)

    slices_dir = os.path.join(args.out, "slices")
    os.makedirs(slices_dir, exist_ok=True)

    ref = cts[0][1]
    rows, cols = int(ref.Rows), int(ref.Columns)
    ps = [float(x) for x in ref.PixelSpacing]          # [row_spacing, col_spacing]
    ipp0 = [float(x) for x in ref.ImagePositionPatient]
    # z of every slice, in output order, for mapping contours -> slice index
    zs = [float(ds.ImagePositionPatient[2]) for _, ds in cts]

    # ---- images ----
    ext = {"webp": "webp", "jpeg": "jpg", "png": "png"}[args.format]
    if not args.no_images:
        from PIL import Image
        for i, (f, hdr) in enumerate(cts):
            ds = pydicom.dcmread(f, force=True)
            arr = ds.pixel_array.astype(np.float32)
            slope = float(ds.get("RescaleSlope", 1))
            inter = float(ds.get("RescaleIntercept", 0))
            hu = arr * slope + inter
            img = Image.fromarray(bone_window(hu, args.wc, args.ww), mode="L")
            path = os.path.join(slices_dir, f"{i:03d}.{ext}")
            if args.format == "png":
                img.save(path, optimize=True)
            elif args.format == "webp":
                img.save(path, quality=args.quality, method=6)
            else:  # jpeg
                img.save(path, quality=args.quality)
            if i % 20 == 0:
                print(f"  image {i+1}/{len(cts)}")
        print(f"wrote {len(cts)} images to {slices_dir}")
    else:
        print("skipping images (--no-images)")

    # ---- contours (all three planes) ----
    import cv2

    nz = len(cts)
    z_arr = np.array(zs)
    z_tol = 1.5  # mm; a contour's z must land within this of a slice
    sz = float(np.median(np.diff(z_arr))) if nz > 1 else 1.0

    structures = []
    per_slice = [[] for _ in cts]                 # axial: dense, one list per slice
    # full-resolution axial polygons per structure, used to rasterize 3D masks
    struct_polys = []                             # struct_polys[s] = list of (sliceIdx, Nx2 int array)

    if rt is not None:
        roi_name = {r.ROINumber: r.ROIName for r in rt.StructureSetROISequence}
        for rc in rt.ROIContourSequence:
            num = rc.ReferencedROINumber
            color = [int(c) for c in rc.get("ROIDisplayColor", [255, 255, 0])]
            s_idx = len(structures)
            structures.append({"name": roi_name.get(num, f"ROI{num}"), "color": color})
            polys = []
            for c in rc.get("ContourSequence", []):
                data = np.array(c.ContourData, dtype=np.float64).reshape(-1, 3)
                z = data[:, 2].mean()
                si = int(np.argmin(np.abs(z_arr - z)))
                if abs(z_arr[si] - z) > z_tol:
                    continue
                # patient (mm) -> pixel (col=x, row=y); orientation assumed axial [1,0,0,0,1,0]
                px = (data[:, 0] - ipp0[0]) / ps[1]
                py = (data[:, 1] - ipp0[1]) / ps[0]
                poly = np.column_stack([px, py])
                polys.append((si, poly))
                # axial display polyline (simplified, 1-decimal)
                dpoly = rdp(poly, args.simplify) if (args.simplify > 0 and len(poly) > 3) else poly
                per_slice[si].append({"s": s_idx, "p": [round(float(v), 1) for v in dpoly.reshape(-1)]})
            struct_polys.append(polys)

    # extract contours of a binary cross-section image -> list of flat int polylines
    def cross_contours(img):
        cs, _ = cv2.findContours(img, cv2.RETR_CCOMP, cv2.CHAIN_APPROX_SIMPLE)
        out = []
        for cnt in cs:
            if len(cnt) < 3:
                continue
            if args.simplify > 0:
                cnt = cv2.approxPolyDP(cnt, args.simplify, True)
            out.append([int(v) for v in cnt.reshape(-1)])
        return out

    # rasterize each structure into a 3D mask, then slice coronal (fixed y) & sagittal (fixed x)
    coronal, sagittal = {}, {}                    # index(str) -> list of {"s","p"}
    mask = np.zeros((nz, rows, cols), np.uint8)
    for s_idx, polys in enumerate(struct_polys):
        mask.fill(0)
        for si, poly in polys:
            pts = np.round(poly).astype(np.int32).reshape(-1, 1, 2)
            cv2.fillPoly(mask[si], [pts], 1)
        # coronal: plane y = const; cross-section is (z rows, x cols) -> points (x, z)
        for y in np.where(mask.any(axis=(0, 2)))[0]:
            cross = np.ascontiguousarray(mask[:, y, :])
            for p in cross_contours(cross):
                coronal.setdefault(str(int(y)), []).append({"s": s_idx, "p": p})
        # sagittal: plane x = const; cross-section is (z rows, y cols) -> points (y, z)
        for x in np.where(mask.any(axis=(0, 1)))[0]:
            cross = np.ascontiguousarray(mask[:, :, x])
            for p in cross_contours(cross):
                sagittal.setdefault(str(int(x)), []).append({"s": s_idx, "p": p})
        print(f"  masked structure {s_idx + 1}/{len(struct_polys)}")

    manifest = {
        "nx": cols, "ny": rows, "nz": nz,           # volume dimensions (voxels)
        "spacing": {"x": ps[1], "y": ps[0], "z": sz},  # mm per voxel
        "imagePositionPatient": ipp0,
        "sliceZ": [round(z, 3) for z in zs],
        "window": {"center": args.wc, "width": args.ww},
        "imageExt": ext,
        "structures": structures,
    }

    os.makedirs(args.out, exist_ok=True)
    with open(os.path.join(args.out, "manifest.json"), "w") as fh:
        json.dump(manifest, fh)
    with open(os.path.join(args.out, "contours.json"), "w") as fh:
        json.dump({"axial": per_slice, "coronal": coronal, "sagittal": sagittal}, fh)

    def count(planes):
        if isinstance(planes, dict):
            planes = planes.values()
        return sum(len(p["p"]) // 2 for pl in planes for p in pl)
    print(f"wrote manifest.json ({len(structures)} structures) and contours.json "
          f"(axial {count(per_slice)}, coronal {count(coronal)}, sagittal {count(sagittal)} pts) to {args.out}")


if __name__ == "__main__":
    main()
