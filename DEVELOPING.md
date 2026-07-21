# CT Atlas viewer

A self-contained, static CT scan viewer with **linked axial / coronal / sagittal** panes:
scroll through the scan, see the RTSTRUCT delineations overlaid on every plane, and toggle
individual structures on/off. Hosts on GitHub Pages with no server and no runtime dependencies.

## How it works

All the heavy lifting is done **once, offline** by `preprocess.py`, so the browser never
parses a DICOM. At runtime the page:

- fetches the axial images once and assembles them into a 3D volume in memory,
- reslices the coronal / sagittal planes on the fly (an ~80k-pixel copy per frame), and
- strokes precomputed contour polylines for the enabled structures on each plane.

A full 3-pane redraw is ~2 ms, and rendering is on demand (no animation loop), so it's
idle-cheap and scrolling stays pinned to the display refresh rate.

Because the volume is rebuilt from the axial images, the download stays tiny (~1 MB of
images) — there are no separate coronal/sagittal image sets. The obliques are cut from the
lossy WebP volume, so they carry the same mild compression; switch `--format png` if you
want them lossless (larger download).

```
atlas_viewer/
  index.html        the page (CSS grid: axial 2x2 left, coronal + sagittal 1x1 right)
  viewer.js         vanilla JS + Canvas viewer (no framework)
  preprocess.py     offline build step (NOT served / not needed at runtime)
  data/
    manifest.json   volume geometry (nx/ny/nz + mm spacing), window, structures
    contours.json   contour polylines per plane: { axial:[...], coronal:{}, sagittal:{} }
    slices/NNN.webp bone-windowed 8-bit axial grayscale, one per slice
```

## Regenerating the data

Needs `nibabel`, `pydicom`, `numpy`, `opencv-python`, `Pillow`. Give it a NIfTI CT volume
and a DICOM RTSTRUCT (a `.dcm` file, or a folder containing one):

```
python3 preprocess.py --nifti test_image_2.nii.gz --rtstruct /path/to/LD_Facial_Atlas --out data
```

The NIfTI is reoriented to LPS voxel order and the contours are mapped into it through the
NIfTI affine, so any CT sharing the RTSTRUCT's frame of reference lines up automatically.

Useful options:

| Option | Default | Meaning |
|---|---|---|
| `--drop` | `External, Lower face, Mid-face, Skull_base, Dentition` | comma list of structure names to exclude (unions + dropped ROIs) |
| `--crop-margin` | `15` | mm margin kept around the non-air (> −1024 HU) region, top/sides; `-1` = no crop |
| `--floor-mm` | `25` | inferior crop: mm kept below the base of the mandible (keeps shoulders out) |
| `--floor-match` | `mandible` | substring of the structure name whose lowest slice sets the floor |
| `--air` | `-1024` | background HU sentinel used for the crop |
| `--wc` / `--ww` | `400` / `2000` | bone window center / width (HU) baked into images |
| `--format` | `webp` | `webp`, `jpeg`, or `png` (png = lossless, larger) |
| `--quality` | `90` | lossy quality for webp/jpeg |
| `--simplify` | `0.4` | contour simplification tolerance in voxels (`0` = off) |
| `--no-images` | off | rebuild only manifest + contours (skip slice images) |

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
- **Click / drag on a pane** — re-center the crosshair; the other two panes jump to that point
- **Checkboxes** — show/hide individual structures; **All** / **None** buttons
- **Crosshairs** — toggle the linking crosshair lines
- **Shade interiors** — fill contours with translucent color instead of outline only

The layout targets a ~3:2 window (axial ends up square); other window shapes just letterbox
each pane. To flip scroll direction, change the `e.deltaY > 0 ? 1 : -1` line in `viewer.js`.
