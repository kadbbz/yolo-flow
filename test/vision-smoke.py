"""使用合成权重执行真实 YOLO 推理、两种跟踪器和视觉里程。"""
import os
import tempfile
import time
from pathlib import Path

import cv2
import numpy as np
from ultralytics import YOLO
from ultralytics.engine.results import Boxes

from edge.pipeline import Pipeline
from edge.spool import write_json
from edge.types import Box, now_iso
from edge.vision import CameraFeed,VisionModel,VisualOdometer,crop_region,encode

mode=os.environ.get("YOLO_TEST_TRAIN_DEVICE","CPU")
with tempfile.TemporaryDirectory(prefix="yolo-vision-") as directory:
    root=Path(directory)
    cfg=root/"test.yaml"
    cfg.write_text("""nc: 2
backbone:
  - [-1, 1, Conv, [8, 3, 2]]
  - [-1, 1, Conv, [16, 3, 2]]
  - [-1, 1, Conv, [24, 3, 2]]
head:
  - [[2], 1, Detect, [nc]]
""",encoding="utf-8")
    baseline=YOLO(str(cfg),task="detect")
    baseline.model.names={0:"part",1:"scratch"}
    weights=root/"test.pt"
    baseline.save(str(weights))
    image=np.zeros((128,128,3),dtype=np.uint8)
    for method in ("bytetrack.yaml","botsort.yaml"):
        detector=VisionModel(weights,{"work_mode":"DISCRETE","tracker":method,"infer_threshold":.20,
                             "part_classes":[0],"defect_classes":[1],"lost_frames":12},mode)
        assert detector.predict(image).data.ndim==2
        # 固定候选框测试跟踪与缺陷旁路的集成，真实模型推理在上一步执行。
        proposals=[[25,25,85,85,.95,0],[40,40,50,50,.62,1]]
        detector.predict=lambda _img: Boxes(np.array(proposals,dtype=np.float32),image.shape[:2])
        parts,defects=detector.analyze(image)
        assert len(parts)==1 and len(defects)==1 and defects[0].class_id==1
        track_id=parts[0].track_id
        proposals[0][1]+=2
        proposals[0][3]+=2
        assert detector.analyze(image)[0][0].track_id==track_id
        detector.predict=lambda _img: Boxes(np.zeros((0,6),dtype=np.float32),image.shape[:2])
        assert detector.analyze(image)==([],[])
    texture=np.random.default_rng(171).integers(0,256,(300,400,3),dtype=np.uint8)
    detector=VisualOdometer({"fov":150,"origin":0,"direction":[0,1],"still_pixels":.5})
    band,_=crop_region(texture,[0,.25,1,.75])
    assert detector.measure(texture,band.shape)==0
    shifted=cv2.warpAffine(texture,np.float32([[1,0,0],[0,1,7]]),(400,300),borderMode=cv2.BORDER_WRAP)
    assert abs(detector.measure(shifted,band.shape)-7)<.7
    assert abs(detector.measure(texture,band.shape))<.7
    frame=encode(texture,crop=Box(.1,.2,.9,.8))
    assert frame.width==400 and frame.height==300 and len(frame.jpg)>100
    print("Vision",mode,"YOLO forward, ByteTrack, BoT-SORT, visual displacement and image encoding passed.")

    strip_cfg = {"work_mode":"CONTINUOUS","source":"TRIGGER_DIRECTORY","station_id":"encoder",
                 "batch_id":"roll-smoke","position_source":"ENCODER","origin":0,"fov":600,"step":500,
                 "position_tolerance":15,"x_tolerance":.04,"infer_threshold":.99,
                 "defect_threshold":.99,"alarm_threshold":1.,"defect_classes":[1]}
    strip_model = VisionModel(weights,strip_cfg,mode)
    pipeline = Pipeline(strip_cfg,root,strip_model)
    triggers = root/"triggers"/"encoder"
    triggers.mkdir(parents=True)
    results = []
    for index in range(2):
        jpg = triggers/f"{index:06d}.jpg"
        marker = triggers/f"{index:06d}.json"
        assert cv2.imwrite(str(jpg),texture)
        write_json(marker,{"batch_id":"roll-smoke","slice_index":index,"position_mm":500*index,
                           "capture_time":now_iso(),"file":jpg.name})
        pipeline.process(results.append)
        assert not marker.exists() and not jpg.exists()
    write_json(triggers/"end.json",{"batch_id":"roll-smoke","end_position":920})
    pipeline.process(results.append)
    assert [(event.kind,event.data["segment_start"],event.data["segment_end"]) for event in results]==[
        ("inspection",0,500),("inspection",500,920),
    ]
    assert all(event.data["position_unit"]=="mm" and not event.data["has_defect"] for event in results)
    print("Encoder directory, YOLO processing and partial tail settlement passed.")

    if source := os.environ.get("YOLO_TEST_RTSP"):
        feed = CameraFeed({"station_id":"rtsp-test","source_uri":source,"max_fps":25,
                           "buffer_frames":4,"buffer_mb":16,"buffer_ms":500})
        try:
            deadline = time.monotonic()+15
            while time.monotonic()<deadline:
                item, _, error = feed.take()
                if item is not None and not error:
                    break
                time.sleep(.05)
            else:
                raise TimeoutError("未收到 RTSP 画面")
            _, captured, sample = item
            assert sample.shape[:2]==(360,640) and captured.endswith("Z")
            time.sleep(.7)
            with feed.condition:
                assert 1<len(feed.frames)<=4 and 0<feed.bytes<=16*1024**2
                assert feed.gaps>0
            print("RTSP H.264 capture, frame metadata and bounded queue passed.")
        finally:
            feed.close()
