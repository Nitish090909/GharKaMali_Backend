"""
Fine-tune EfficientNet-B0 (ImageNet-pretrained) for leaf disease classification.

  python train.py <data_dir> [epochs]

Reads <data_dir>/index.csv from prepare_data.py and writes
<data_dir>/runs/best.pt and labels.json. Best epoch is chosen on field_val
(real-world PlantDoc photos), since lab accuracy alone overstates quality.
"""
import csv, json, math, sys, time
from collections import Counter, defaultdict
from pathlib import Path

import timm
import torch
import torch.nn as nn
from PIL import Image
from torch.utils.data import DataLoader, Dataset, WeightedRandomSampler
from torchvision import transforms as T

DATA = Path(sys.argv[1] if len(sys.argv) > 1 else "../../ml_data").resolve()
EPOCHS = int(sys.argv[2]) if len(sys.argv) > 2 else 10
OUT = DATA / "runs"
OUT.mkdir(exist_ok=True)
SIZE, BATCH = 224, 64
MEAN, STD = (0.485, 0.456, 0.406), (0.229, 0.224, 0.225)
FIELD_WEIGHT = 6.0  # oversample real-world PlantDoc photos vs lab PlantVillage

train_tf = T.Compose([
    T.RandomResizedCrop(SIZE, scale=(0.25, 1.0)),
    T.RandomHorizontalFlip(), T.RandomVerticalFlip(),
    T.TrivialAugmentWide(),
    T.ToTensor(), T.Normalize(MEAN, STD),
    T.RandomErasing(p=0.25),
])
# Must match src/services/plantDisease.service.js preprocessing.
eval_tf = T.Compose([T.Resize(256), T.CenterCrop(SIZE), T.ToTensor(), T.Normalize(MEAN, STD)])


class Rows(Dataset):
    def __init__(self, rows, tf, idx):
        self.rows, self.tf, self.idx = rows, tf, idx

    def __len__(self):
        return len(self.rows)

    def __getitem__(self, i):
        r = self.rows[i]
        return self.tf(Image.open(r["path"]).convert("RGB")), self.idx[r["label"]]


def crop_of(label):
    return label.split("___")[0]


@torch.no_grad()
def evaluate(model, loader, labels, dev):
    """Top-1 accuracy, and accuracy when the user tells us the crop
    (softmax restricted to that crop's classes)."""
    model.eval()
    crops = defaultdict(list)
    for i, l in enumerate(labels):
        crops[crop_of(l)].append(i)
    ok = ok_crop = n = 0
    for x, y in loader:
        x, y = x.to(dev), y.to(dev)
        with torch.autocast("cuda", dtype=torch.float16):
            logits = model(x) + model(torch.flip(x, dims=[3]))  # same TTA as the server
        pred = logits.argmax(1)
        ok += (pred == y).sum().item()
        for lg, t in zip(logits, y.tolist()):
            ids = crops[crop_of(labels[t])]
            ok_crop += int(ids[lg[ids].argmax().item()] == t)
        n += len(y)
    return ok / max(n, 1), ok_crop / max(n, 1)


def main():
    rows = list(csv.DictReader(open(DATA / "index.csv", encoding="utf-8")))
    labels = sorted(set(r["label"] for r in rows))
    idx = {l: i for i, l in enumerate(labels)}
    by = defaultdict(list)
    for r in rows:
        by[r["split"]].append(r)
    print({k: len(v) for k, v in by.items()}, "classes", len(labels))

    tr = by["train"]
    cls_n = Counter(r["label"] for r in tr)
    # balance classes (sqrt) and boost field photos
    w = [(1.0 / math.sqrt(cls_n[r["label"]])) * (FIELD_WEIGHT if r["source"] == "plantdoc" else 1.0) for r in tr]
    sampler = WeightedRandomSampler(w, num_samples=len(tr), replacement=True)
    # Windows: every worker process loads the CUDA DLLs, so keep the count low
    # (too many exhausts the paging file: WinError 1455).
    dl_tr = DataLoader(Rows(tr, train_tf, idx), sampler=sampler, drop_last=True, batch_size=BATCH,
                       num_workers=4, pin_memory=True, persistent_workers=True)
    dl = {s: DataLoader(Rows(by[s], eval_tf, idx), shuffle=False, batch_size=BATCH, num_workers=2)
          for s in ("val", "field_val", "field_test")}

    dev = "cuda" if torch.cuda.is_available() else "cpu"
    model = timm.create_model("efficientnet_b0.ra_in1k", pretrained=True, num_classes=len(labels), drop_rate=0.3).to(dev)
    opt = torch.optim.AdamW(model.parameters(), lr=1e-3, weight_decay=0.02)
    steps = EPOCHS * len(dl_tr)
    warm = len(dl_tr) // 2
    sched = torch.optim.lr_scheduler.LambdaLR(
        opt, lambda s: (s + 1) / warm if s < warm else 0.5 * (1 + math.cos(math.pi * (s - warm) / (steps - warm))))
    scaler = torch.amp.GradScaler("cuda")
    crit = nn.CrossEntropyLoss(label_smoothing=0.1)

    best = -1
    for ep in range(EPOCHS):
        model.train()
        t0, tot, n = time.time(), 0.0, 0
        for i, (x, y) in enumerate(dl_tr):
            x, y = x.to(dev, non_blocking=True), y.to(dev, non_blocking=True)
            with torch.autocast("cuda", dtype=torch.float16):
                loss = crit(model(x), y)
            opt.zero_grad(set_to_none=True)
            scaler.scale(loss).backward()
            scaler.step(opt)
            scaler.update()
            sched.step()
            tot += loss.item() * len(y); n += len(y)
            if i % 200 == 0:
                print(f"  ep{ep+1} step {i}/{len(dl_tr)} loss {tot/n:.3f}", flush=True)
        va, _ = evaluate(model, dl["val"], labels, dev)
        fv, fv_crop = evaluate(model, dl["field_val"], labels, dev)
        score = fv + 0.5 * va
        print(f"epoch {ep+1}/{EPOCHS} loss {tot/n:.3f} | lab val {va:.3f} | field val {fv:.3f} "
              f"(crop given {fv_crop:.3f}) | {time.time()-t0:.0f}s", flush=True)
        if score > best:
            best = score
            torch.save(model.state_dict(), OUT / "best.pt")
            print("  saved best", flush=True)

    model.load_state_dict(torch.load(OUT / "best.pt"))
    ft, ft_crop = evaluate(model, dl["field_test"], labels, dev)
    va, va_crop = evaluate(model, dl["val"], labels, dev)
    metrics = {"lab_val_acc": va, "lab_val_acc_crop_given": va_crop,
               "field_test_acc": ft, "field_test_acc_crop_given": ft_crop}
    print("FINAL", json.dumps(metrics, indent=2))
    json.dump(labels, open(OUT / "labels.json", "w"), indent=1)
    json.dump(metrics, open(OUT / "metrics.json", "w"), indent=1)


if __name__ == "__main__":
    main()
