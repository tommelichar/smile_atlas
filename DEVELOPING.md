# CT Atlas viewer

A self-contained, static CT scan viewer with **linked axial / coronal / sagittal** panes:
scroll through the scan, see the RTSTRUCT delineations overlaid on every plane, and toggle
individual structures on/off. Hosts on GitHub Pages with no server and no runtime dependencies.

## How it works

All the heavy lifting is done **once, offline** by `preprocess.py`, so the browser never
parses a DICOM. At runtime the page:

- fetches one gzipped Int16 **HU volume** (~1.9 MB) and gunzips it into memory,
- reslices the coronal / sagittal planes on the fly (an ~80k-pixel copy per frame), mapping
  HU → gray through an adjustable **window/level** lookup table as it copies, and
- strokes precomputed contour polylines for the enabled structures on each plane.

A full 3-pane redraw (LUT rebuild included) is ~0.5 ms, and rendering is on demand (no
animation loop), so scrolling and dragging window/level both stay pinned to the refresh rate.

Storing raw HU (not a baked 8-bit window) is what makes window/level adjustable. The volume
is lossless, so the coronal/sagittal reslices are pixel-crisp — there are no separate oblique
image sets, and no lossy compression anywhere.

```
atlas_viewer/
  index.html        the page (CSS grid: axial 2x2 left, coronal + sagittal 1x1 right)
  viewer.js         vanilla JS + Canvas viewer (no framework)
  preprocess.py     offline build step (NOT served / not needed at runtime)
  data/
    manifest.json   geometry (nx/ny/nz + mm spacing), default window, HU range, structures
    contours.json   contour polylines per plane: { axial:[...], coronal:{}, sagittal:{} }
    volume.i16.gz   gzipped raw Int16 HU volume ([z,y,x], little-endian)
```

## Regenerating the data

Needs `nibabel`, `pydicom`, `numpy`, `opencv-python`, `scipy`. Give it a NIfTI CT volume
and a DICOM RTSTRUCT (a `.dcm` file, or a folder containing one):

```
python3 preprocess.py --nifti data/shell_composite_d15mm.nii --rtstruct /path/to/LD_Facial_Atlas --out data
```

The NIfTI is reoriented to LPS voxel order and the contours are mapped into it through the
NIfTI affine, so any CT sharing the RTSTRUCT's frame of reference lines up automatically.
The crop's x/y box comes from the **largest connected bone component** (the skull), which
gives the whole head while ignoring stray bone-valued material — e.g. an anonymisation
"shell" silhouette or detached spine — that a plain HU threshold would otherwise sweep in.
Air / shell / background (< −800 HU) is unified to −1024 before saving so the volume gzips
well (no in-window change).

Useful options:

| Option | Default | Meaning |
|---|---|---|
| `--drop` | `External, Lower face, Mid-face, Skull_base, Dentition` | comma list of structure names to exclude (unions + dropped ROIs) |
| `--crop-thr` | `150` | HU threshold for skull bone; the largest connected component sets the crop box |
| `--crop-margin` | `15` | mm margin padded around the skull box (top/sides); `-1` = no crop |
| `--floor-mm` | `25` | inferior crop: mm kept below the base of the mandible (keeps shoulders out) |
| `--floor-match` | `mandible` | substring of the structure name whose lowest slice sets the floor |
| `--wc` / `--ww` | `400` / `2000` | **default** window center / width (HU); adjustable live in the viewer |
| `--simplify` | `0.4` | contour simplification tolerance in voxels (`0` = off) |

## Viewing locally

`fetch` needs HTTP (not `file://`), so serve the folder:

```
cd atlas_viewer
python3 -m http.server 8000
# open http://localhost:8000/
```

## Deploying to GitHub Pages

The `atlas_viewer/` folder **is** the site — nothing to build.

1. Commit `index.html`, `viewer.js`, and `data/` to your repo.
2. Repo Settings → Pages → set the source branch/folder to wherever this folder lives.
   (If you put these files at the repo root of a `gh-pages`-served repo, they publish as-is.)
3. `preprocess.py`, the DICOMs, and the old PHP/WASM tool do not need to be published.

## Controls

- **Scroll wheel over a pane** — move through that plane (axial/coronal/sagittal independently)
- **↑↓ / ←→ arrows** — move through whichever pane the cursor is over
- **Left-click / drag on a pane** — re-center the crosshair (shown only while the button is held); the other two panes jump to that point
- **Right-drag on a pane** — window/level (horizontal = width, vertical = level)
- **Ctrl-drag (or Ctrl-scroll / pinch)** — zoom the pane, pivoting on the cursor
- **Window/Level sliders + Bone/Soft/Brain presets** — in the sidebar (default is the bone window)
- **Checkboxes** — show/hide individual structures; **All** / **None** buttons

The layout targets a ~3:2 window (axial ends up square); other window shapes just letterbox
each pane. To flip scroll direction, change the `e.deltaY > 0 ? 1 : -1` line in `viewer.js`.
