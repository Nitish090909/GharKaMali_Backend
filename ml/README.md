# Leaf disease model

`POST /api/plants/diagnose` runs `src/ml/models/leaf_disease.onnx` (EfficientNet-B0, ~16 MB) on the server with `onnxruntime-node`. There is no external API and no per-scan cost. A scan takes about 50–100 ms on CPU.

## What it knows

- 38 classes from PlantVillage, covering 14 crops: tomato, potato, capsicum, corn, apple, grape, citrus, cherry, peach, squash, strawberry, blueberry, raspberry and soybean, each healthy or with a specific disease.
- A `not_plant` class, trained on Imagenette, so non-leaf photos are rejected.
- For any other plant (rose, hibiscus, money plant and so on), the user picks **Other**. The service then adds up the class probabilities by symptom type (leaf spot, blight, powdery mildew, rust, leaf mould, virus, yellowing, pests, healthy) and returns generic treatment for that type.

Care text and treatments are in `src/ml/diseaseInfo.js`. The decision thresholds are at the top of `src/services/plantDisease.service.js`.

## Retrain

Training needs an NVIDIA GPU. A 6 GB laptop GPU takes about 1–2 hours.

```bash
python -m venv .venv && .venv/Scripts/pip install torch torchvision --index-url https://download.pytorch.org/whl/cu124
.venv/Scripts/pip install timm onnx onnxruntime pillow

# data (about 2 GB), kept outside the repo
mkdir ../ml_data && cd ../ml_data
git clone --depth 1 --filter=blob:none --sparse https://github.com/spMohanty/PlantVillage-Dataset.git pv && (cd pv && git sparse-checkout set raw/color)
git clone --depth 1 https://github.com/pratikkayal/PlantDoc-Dataset.git plantdoc
curl -L https://s3.amazonaws.com/fast-ai-imageclas/imagenette2-320.tgz | tar xz

cd <backend>/ml
python prepare_data.py ../../ml_data       # builds index.csv
python train.py ../../ml_data 10           # writes ml_data/runs/best.pt
python export_onnx.py ../../ml_data ../src/ml/models
```

To improve accuracy on GharKaMali's own customers, add labelled photos of real scans (the `plant_identifications` rows where `scan_type='diagnose'`) as an extra source in `prepare_data.py`. Real customer photos are the single best improvement.
