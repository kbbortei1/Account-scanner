"""Download the public assets used to generate training images for the amount reader.

    python scripts/fetch_training_assets.py

- Handwriting fonts from Google Fonts (SIL Open Font License / Apache 2.0)
- MNIST handwritten digits (Yann LeCun, Corinna Cortes, Christopher Burges; CC BY-SA 3.0)

Everything goes to data/training/assets/ (not committed).
"""
from __future__ import annotations

import gzip
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "data" / "training" / "assets"
GF = "https://raw.githubusercontent.com/google/fonts/main/"
FONTS = [
    "ofl/caveat/Caveat[wght].ttf",
    "ofl/indieflower/IndieFlower-Regular.ttf",
    "ofl/kalam/Kalam-Regular.ttf",
    "ofl/kalam/Kalam-Light.ttf",
    "ofl/patrickhand/PatrickHand-Regular.ttf",
    "ofl/shadowsintolight/ShadowsIntoLight.ttf",
    "ofl/gochihand/GochiHand-Regular.ttf",
    "ofl/nanumpenscript/NanumPenScript-Regular.ttf",
    "ofl/reeniebeanie/ReenieBeanie.ttf",
    "apache/homemadeapple/HomemadeApple-Regular.ttf",
    "apache/rocksalt/RockSalt-Regular.ttf",
    "ofl/coveredbyyourgrace/CoveredByYourGrace.ttf",
    "ofl/architectsdaughter/ArchitectsDaughter-Regular.ttf",
    "apache/justanotherhand/JustAnotherHand-Regular.ttf",
    "ofl/dekko/Dekko-Regular.ttf",
    "ofl/handlee/Handlee-Regular.ttf",
    "ofl/nothingyoucoulddo/NothingYouCouldDo.ttf",
    "ofl/waitingforthesunrise/WaitingfortheSunrise.ttf",
    "apache/schoolbell/Schoolbell-Regular.ttf",
    "ofl/sueellenfrancisco/SueEllenFrancisco.ttf",
    "ofl/zeyada/Zeyada.ttf",
    "ofl/labelleaurore/LaBelleAurore.ttf",
    "ofl/neucha/Neucha.ttf",
    "ofl/delius/Delius-Regular.ttf",
    "ofl/kristi/Kristi.ttf",
    "ofl/mynerve/Mynerve-Regular.ttf",
    "ofl/caveatbrush/CaveatBrush-Regular.ttf",
    "ofl/annieuseyourtelescope/AnnieUseYourTelescope.ttf",
    "ofl/loversquarrel/LoversQuarrel-Regular.ttf",
    "ofl/gloriahallelujah/GloriaHallelujah.ttf",
]
MNIST = "https://ossci-datasets.s3.amazonaws.com/mnist/"
MNIST_FILES = ["train-images-idx3-ubyte.gz", "train-labels-idx1-ubyte.gz",
               "t10k-images-idx3-ubyte.gz", "t10k-labels-idx1-ubyte.gz"]


def get(url: str, dest: Path) -> bool:
    if dest.exists() and dest.stat().st_size > 0:
        return True
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "account-scanner-training"})
        data = urllib.request.urlopen(req, timeout=60).read()
    except Exception as e:  # noqa: BLE001
        print(f"  skip {url.rsplit('/', 1)[-1]}: {e}")
        return False
    dest.write_bytes(data)
    return True


def main() -> None:
    (OUT / "fonts").mkdir(parents=True, exist_ok=True)
    (OUT / "mnist").mkdir(parents=True, exist_ok=True)
    ok = sum(get(GF + f.replace("[", "%5B").replace("]", "%5D"), OUT / "fonts" / Path(f).name) for f in FONTS)
    print(f"fonts: {ok}/{len(FONTS)}")
    for f in MNIST_FILES:
        gz = OUT / "mnist" / f
        if get(MNIST + f, gz):
            raw = gz.with_suffix("")
            if not raw.exists():
                raw.write_bytes(gzip.decompress(gz.read_bytes()))
    print("mnist:", sorted(p.name for p in (OUT / "mnist").iterdir() if not p.name.endswith(".gz")))


if __name__ == "__main__":
    sys.exit(main())
