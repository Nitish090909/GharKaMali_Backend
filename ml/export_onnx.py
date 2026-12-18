"""
Export the trained model to ONNX for the Node backend and check it matches PyTorch.

  python export_onnx.py <data_dir> <backend_model_dir>

Writes leaf_disease.onnx, labels.json and metrics.json into <backend_model_dir>
(src/ml/models by default), which plantDisease.service.js loads.
"""
import json, shutil, sys
from pathlib import Path

import numpy as np
import onnxruntime as ort
import timm
import torch

DATA = Path(sys.argv[1] if len(sys.argv) > 1 else "../../ml_data").resolve()
DST = Path(sys.argv[2] if len(sys.argv) > 2 else "../src/ml/models").resolve()
DST.mkdir(parents=True, exist_ok=True)
runs = DATA / "runs"

labels = json.load(open(runs / "labels.json"))
model = timm.create_model("efficientnet_b0.ra_in1k", pretrained=False, num_classes=len(labels))
model.load_state_dict(torch.load(runs / "best.pt", map_location="cpu"))
model.eval()

x = torch.randn(2, 3, 224, 224)
out = DST / "leaf_disease.onnx"
torch.onnx.export(model, x, str(out), input_names=["input"], output_names=["logits"],
                  dynamic_axes={"input": {0: "batch"}, "logits": {0: "batch"}}, opset_version=17, dynamo=False)

sess = ort.InferenceSession(str(out), providers=["CPUExecutionProvider"])
diff = np.abs(sess.run(None, {"input": x.numpy()})[0] - model(x).detach().numpy()).max()
print(f"onnx vs torch max diff {diff:.2e}")
assert diff < 1e-3

shutil.copy(runs / "labels.json", DST / "labels.json")
shutil.copy(runs / "metrics.json", DST / "metrics.json")
print("wrote", out, f"{out.stat().st_size/1e6:.1f} MB")
