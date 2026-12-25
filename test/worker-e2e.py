"""使用隔离的 Centre 和真实 Ultralytics Worker 执行一轮训练。"""
import os
import json
import tempfile
import time
from pathlib import Path
from uuid import uuid4

import cv2
import numpy as np
import requests
from ultralytics import YOLO
from worker.trainer import export_specs

origin=os.environ.get("YOLO_TEST_ORIGIN","http://127.0.0.1:18080")
password=os.environ.get("YOLO_TEST_ADMIN_PASSWORD","isolated-test-account-27")
automatic_profile = os.environ.get("YOLO_TEST_PROFILE")
profile = automatic_profile or "train-check-"+uuid4().hex[:10]

def require(res):
    if not res.ok:
        raise RuntimeError(f"{res.status_code}: {res.text}")
    return res.json()


def verify_sampling(work):
    images, labels = work/"images"/"training", work/"labels"/"training"
    images.mkdir(parents=True)
    labels.mkdir(parents=True)
    samples = []
    for i in range(5):
        sample = f"sample-{i}"
        (images/(sample+".jpg")).touch()
        (labels/(sample+".txt")).touch()
        samples.append({"id":sample,"sample_weight":3 if i==0 else 1})
    export_specs(work,{"train":samples,"class_names":["scratch"]})
    manifest = (work/"training.txt").read_text(encoding="utf-8").splitlines()
    assert sum(Path(image).stem=="sample-0" for image in manifest)==3
    assert len(list((work/"images"/"holdout").glob("*.jpg")))==1


with tempfile.TemporaryDirectory(prefix="yolo-flow-worker-check-") as location, requests.Session() as session:
    path=Path(location)
    verify_sampling(path/"sampling")
    def request(method,endpoint,**kwargs):
        return require(session.request(method,origin+"/api"+endpoint,timeout=25,**kwargs))
    state=request("GET","/session")
    request("POST","/login" if state["initialized"] else "/setup",json={"username":"test-admin","password":password})
    model_spec=path/"tiny.yaml"
    model_spec.write_text("""nc: 2
backbone:
  - [-1, 1, Conv, [8, 3, 2]]
  - [-1, 1, Conv, [16, 3, 2]]
  - [-1, 1, Conv, [24, 3, 2]]
head:
  - [[2], 1, Detect, [nc]]
""")
    model=YOLO(str(model_spec),task="detect")
    model.model.names={0:"part",1:"scratch"}
    weights=path/"base.pt"
    model.save(str(weights))
    with weights.open("rb") as reader:
        request("POST","/models", data={"metadata":json.dumps({
            "profile":profile,"version_id":profile+"-base","class_names":["part","scratch"],
        })},files={"weights":("base.pt",reader)})
    for i in range(9):
        image=np.full((128,128,3),(39+i,51,65),dtype=np.uint8)
        cv2.rectangle(image,(10,12),(112,110),(179,185,186),-1)
        cv2.rectangle(image,(49+i,52),(68+i,72),(37,43,51),-1)
        encoded=cv2.imencode(".png",image)[1].tobytes()
        labels=f"0 .4765625 .4765625 .796875 .765625\n1 {(58.5+i)/128} .484375 .1484375 .15625\n"
        request("POST","/training/samples",data={"profile":profile,"kind":"HISTORY" if i<6 else "GOLDEN"},
                files={"image":(f"{i}.png",encoded,"image/png"),"label":(f"{i}.txt",labels,"text/plain")})
    settings=request("GET","/training/settings")
    try:
        device = os.environ.get("YOLO_TEST_TRAIN_DEVICE","CPU")
        request("PUT","/training/settings",json={**settings,"epochs":1,"imgsz":96,"freeze":0,
                "device":device,"batch_size":2,"auto_samples":0,
                "auto_p0_samples":1 if automatic_profile else 0,"p0_weight":3})
        job_id = None
        if not automatic_profile:
            job=request("POST","/training/jobs",json={"profile":profile,
                "base_version":profile+"-base","critical_classes":[1]})
            job_id = job["id"]
        expires=time.monotonic()+480
        while time.monotonic()<expires:
            tasks = [task for task in request("GET","/training/jobs") if task["profile"]==profile]
            if not tasks:
                time.sleep(2)
                continue
            assert len(tasks)==1,"同一轮训练条件只应创建一个任务"
            task = tasks[0]
            if job_id is None:
                job_id = task["id"]
            assert task["id"]==job_id and task["training_settings"]["device"]==device
            if task["status"]=="FAILED":
                raise AssertionError(task["failure"])
            if task["status"]=="SUCCEEDED":
                assert task["metrics"]["images"]==3
                assert 0<=task["metrics"]["map50"]<=1 and 0<=task["metrics"]["recall"]<=1
                assert task["model_version"].startswith("train-")
                trigger = "P0 自动触发" if automatic_profile else "手动触发"
                print(f"Worker {device} e2e: {trigger}、过采样、真实微调、黄金集评测和权重归档通过",
                      task["metrics"],flush=True)
                break
            time.sleep(2)
        else:
            raise TimeoutError("训练任务未完成")
    finally:
        request("PUT","/training/settings",json=settings)
