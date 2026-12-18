"""Download PlantDoc as a zip and extract it with Windows-safe file names
(some files in the repo contain '?', which git cannot check out on Windows).

  python fetch_plantdoc.py <data_dir>
"""
import io, re, sys, urllib.request, zipfile
from pathlib import Path

DATA = Path(sys.argv[1] if len(sys.argv) > 1 else "../../ml_data").resolve()
URL = "https://codeload.github.com/pratikkayal/PlantDoc-Dataset/zip/refs/heads/master"

for attempt in range(5):
    try:
        raw = urllib.request.urlopen(URL, timeout=120).read()
        break
    except Exception as e:
        print("download failed, retrying:", e)
else:
    sys.exit("PlantDoc download failed")

n = 0
with zipfile.ZipFile(io.BytesIO(raw)) as z:
    for info in z.infolist():
        if info.is_dir():
            continue
        rel = info.filename.split("/", 1)[1]  # drop "PlantDoc-Dataset-master/"
        rel = re.sub(r'[?<>:"|*]', "_", rel)
        dst = DATA / "plantdoc" / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_bytes(z.read(info))
        n += 1
print("extracted", n, "files")
