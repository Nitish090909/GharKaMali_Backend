"""
Build the training index for the leaf-disease model.

Sources (download them first, see ml/README.md):
  PlantVillage  <data>/pv/raw/color/<Class>/*.jpg     54k lab photos, 38 classes
  PlantDoc      <data>/plantdoc/{train,test}/<Class>/  ~2.5k real-world photos
  Imagenette    <data>/imagenette2-320/{train,val}/    non-plant photos -> "not_plant"

Writes <data>/index.csv with columns: path,label,split,source
  split: train | val | field_val | field_test
  field_val  = 15% of PlantDoc train (used to pick the best epoch)
  field_test = PlantDoc test (reported only, never used for selection)

PlantDoc and Imagenette images are resized once to a 320px short side into
<data>/cache so training is not bottlenecked on decoding large JPEGs.
"""
import csv, random, sys
from pathlib import Path
from PIL import Image

DATA = Path(sys.argv[1] if len(sys.argv) > 1 else "../../ml_data").resolve()
CACHE = DATA / "cache"
random.seed(42)

# PlantDoc folder name -> PlantVillage class name
PLANTDOC_MAP = {
    "Apple Scab Leaf": "Apple___Apple_scab",
    "Apple leaf": "Apple___healthy",
    "Apple rust leaf": "Apple___Cedar_apple_rust",
    "Bell_pepper leaf": "Pepper,_bell___healthy",
    "Bell_pepper leaf spot": "Pepper,_bell___Bacterial_spot",
    "Blueberry leaf": "Blueberry___healthy",
    "Cherry leaf": "Cherry_(including_sour)___healthy",
    "Corn Gray leaf spot": "Corn_(maize)___Cercospora_leaf_spot Gray_leaf_spot",
    "Corn leaf blight": "Corn_(maize)___Northern_Leaf_Blight",
    "Corn rust leaf": "Corn_(maize)___Common_rust_",
    "Peach leaf": "Peach___healthy",
    "Potato leaf early blight": "Potato___Early_blight",
    "Potato leaf late blight": "Potato___Late_blight",
    "Raspberry leaf": "Raspberry___healthy",
    "Soyabean leaf": "Soybean___healthy",
    "Squash Powdery mildew leaf": "Squash___Powdery_mildew",
    "Strawberry leaf": "Strawberry___healthy",
    "Tomato Early blight leaf": "Tomato___Early_blight",
    "Tomato Septoria leaf spot": "Tomato___Septoria_leaf_spot",
    "Tomato leaf": "Tomato___healthy",
    "Tomato leaf bacterial spot": "Tomato___Bacterial_spot",
    "Tomato leaf late blight": "Tomato___Late_blight",
    "Tomato leaf mosaic virus": "Tomato___Tomato_mosaic_virus",
    "Tomato leaf yellow virus": "Tomato___Tomato_Yellow_Leaf_Curl_Virus",
    "Tomato mold leaf": "Tomato___Leaf_Mold",
    "Tomato two spotted spider mites leaf": "Tomato___Spider_mites Two-spotted_spider_mite",
    "grape leaf": "Grape___healthy",
    "grape leaf black rot": "Grape___Black_rot",
}
IMG_EXT = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}


def images(folder: Path):
    return sorted(p for p in folder.rglob("*") if p.suffix.lower() in IMG_EXT)


def cached(src: Path, rel: str) -> str | None:
    dst = (CACHE / rel).with_suffix(".jpg")
    if not dst.exists():
        try:
            im = Image.open(src).convert("RGB")
            s = 320 / min(im.size)
            if s < 1:
                im = im.resize((round(im.width * s), round(im.height * s)), Image.BILINEAR)
            dst.parent.mkdir(parents=True, exist_ok=True)
            im.save(dst, quality=92)
        except Exception as e:  # PlantDoc has a few broken files
            print("skip", src, e)
            return None
    return str(dst)


rows = []

# PlantVillage: stratified 85/15 train/val
pv_root = DATA / "pv" / "raw" / "color"
pv_classes = sorted(d.name for d in pv_root.iterdir() if d.is_dir())
assert len(pv_classes) == 38, pv_classes
for c in pv_classes:
    files = images(pv_root / c)
    random.shuffle(files)
    n_val = max(1, int(len(files) * 0.15))
    for i, f in enumerate(files):
        rows.append((str(f), c, "val" if i < n_val else "train", "pv"))

# PlantDoc: train -> train/field_val, test -> field_test
for split in ("train", "test"):
    root = DATA / "plantdoc" / split
    for d in sorted(root.iterdir()):
        if not d.is_dir():
            continue
        label = PLANTDOC_MAP.get(d.name)
        if label is None:
            print(f"PlantDoc class not mapped, skipped: {d.name!r}")
            continue
        files = images(d)
        random.shuffle(files)
        for i, f in enumerate(files):
            p = cached(f, f"plantdoc/{split}/{d.name}/{f.stem}")
            if not p:
                continue
            s = "field_test" if split == "test" else ("field_val" if i < len(files) * 0.15 else "train")
            rows.append((p, label, s, "plantdoc"))

# Imagenette -> not_plant (capped; it only has to teach "this is not a leaf")
for split, cap in (("train", 3000), ("val", 600)):
    files = images(DATA / "imagenette2-320" / split)
    random.shuffle(files)
    for f in files[:cap]:
        rows.append((str(f), "not_plant", "train" if split == "train" else "val", "imagenette"))

with open(DATA / "index.csv", "w", newline="", encoding="utf-8") as fh:
    w = csv.writer(fh)
    w.writerow(["path", "label", "split", "source"])
    w.writerows(rows)

from collections import Counter
print(Counter((r[2], r[3]) for r in rows))
print("classes:", len(set(r[1] for r in rows)))
