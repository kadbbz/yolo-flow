import json
import os
import shutil
from pathlib import Path

import yaml


def export_specs(work: Path, snapshot: dict) -> tuple[Path, Path]:
    # Ultralytics 的内部验证来自训练池。黄金集仅用于模型比较。
    names = snapshot["class_names"]
    weights = {entry["id"]:entry.get("sample_weight",1) for entry in snapshot["train"]}
    train_files = sorted((work/"images"/"training").glob("*"))
    holdout = work/"images"/"holdout"
    ordinary = [src for src in train_files if weights.get(src.stem,1)==1]
    if len(train_files) >= 5 and ordinary:
        holdout.mkdir(parents=True, exist_ok=True)
        holdout_labels = work/"labels"/"holdout"
        holdout_labels.mkdir(parents=True,exist_ok=True)
        for src in ordinary[::5]:
            shutil.move(src,holdout/src.name)
            label = src.stem+".txt"
            shutil.move(work/"labels"/"training"/label,holdout_labels/label)
    manifest = work/"training.txt"
    occurrences = [str(src) for src in sorted((work/"images"/"training").glob("*"))
                   for _ in range(weights.get(src.stem,1))]
    manifest.write_text("\n".join(occurrences)+"\n",encoding="utf-8")
    training = work/"train.yaml"
    evaluation = work/"golden.yaml"
    for path, train, val in (
        (training, "training.txt", "images/holdout" if holdout.exists() else "images/training"),
        (evaluation, "images/golden", "images/golden"),
    ):
        path.write_text(yaml.safe_dump({"path":str(work),"train":train,"val":val,"names":names},allow_unicode=True),
                        encoding="utf-8")
    return training,evaluation


def validate_labels(label: str, count: int) -> set[int]:
    classes = set()
    for entry in label.splitlines():
        if not entry.strip():
            continue
        values = entry.split()
        if len(values) != 5 or not values[0].isdigit() or int(values[0]) >= count:
            raise ValueError("样本标签与模型类别不一致")
        classes.add(int(values[0]))
    return classes


def evaluate(model, spec: Path, options: dict, snapshot: dict, device: str, directory: Path) -> dict:
    report = model.val(data=str(spec),device=device,imgsz=options["imgsz"],batch=options["batch_size"],
                       workers=0,plots=False,verbose=False,project=str(directory),exist_ok=True)
    per_class = dict(zip(map(int, report.box.ap_class_index),map(float,report.box.r)))
    return {
        "map50":max(0.,min(1.,float(report.box.map50))),
        "recall":max(0.,min(1.,min(per_class.get(c,0.) for c in snapshot["critical_classes"]))),
        "images":len(snapshot["golden"]),
        "critical_classes":snapshot["critical_classes"],
    }


def train(work: Path, task: dict, task_client) -> tuple[Path,dict,dict]:
    import torch
    from ultralytics import YOLO

    options,snapshot = task["settings"],task["snapshot"]
    gpu = options["device"] == "GPU"
    if gpu and not torch.cuda.is_available():
        raise RuntimeError("当前 Worker 无可用 GPU")
    device = "0" if gpu else "cpu"
    torch.set_num_threads(int(os.environ.get("OMP_NUM_THREADS","2")))
    base = work/"base.pt"
    task_client.download("base",base)
    golden_classes = set()
    for dest,samples in (("training",snapshot["train"]),("golden",snapshot["golden"])):
        (work/"images"/dest).mkdir(parents=True)
        (work/"labels"/dest).mkdir(parents=True)
        for sample in samples:
            key = sample["id"]
            ext = ".png" if sample["image_path"].endswith(".png") else ".jpg"
            task_client.download(f"samples/{key}/image",work/"images"/dest/(key+ext))
            label = work/"labels"/dest/(key+".txt")
            task_client.download(f"samples/{key}/label",label)
            found = validate_labels(label.read_text(encoding="utf-8"),len(snapshot["class_names"]))
            if dest == "golden":
                golden_classes.update(found)
    missing = set(snapshot["critical_classes"])-golden_classes
    if missing:
        raise ValueError("黄金集缺少核心类别 " + json.dumps(sorted(missing)))
    training,golden = export_specs(work,snapshot)
    model = YOLO(str(base))
    names = model.names
    if len(names) != len(snapshot["class_names"]) or list(names.values()) != snapshot["class_names"]:
        raise ValueError("模型中的类别名称和导入配置不一致")
    baseline = evaluate(model,golden,options,snapshot,device,work/"baseline")
    model.train(data=str(training),epochs=options["epochs"],imgsz=options["imgsz"],
                freeze=options["freeze"],batch=options["batch_size"],device=device,
                workers=0,plots=False,project=str(work),name="fine_tune",exist_ok=True,
                amp=False,verbose=False)
    weights = work/"fine_tune"/"weights"/"best.pt"
    if not weights.is_file():
        raise RuntimeError("训练未生成可评测的权重")
    score = evaluate(YOLO(str(weights)),golden,options,snapshot,device,work/"comparison")
    return weights,score,baseline
