import time
import threading
from collections import deque
from math import isfinite
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import cv2
import numpy as np
import yaml

from .types import Box, Detection, Frame, Part, now_iso

_TRACKER_LOCK = threading.Lock()


def encode(image, frame_id=None, capture_time=None, source_index=None, crop=None):
    ok, jpg = cv2.imencode(".jpg",image,[int(cv2.IMWRITE_JPEG_QUALITY),90])
    if not ok:
        raise ValueError("无法编码检测画面")
    h,w = image.shape[:2]
    return Frame(frame_id or uuid4().hex,capture_time or now_iso(),w,h,jpg.tobytes(),source_index,crop)


class VisionModel:
    def __init__(self, weights: Path, cfg: dict, device: str, *, track: bool = True):
        import torch
        from ultralytics import YOLO

        if device == "GPU" and not torch.cuda.is_available():
            raise ValueError("当前推理容器没有可用 GPU")
        self.device = "cpu" if device == "CPU" else "0"
        self.cfg = cfg
        self.model = YOLO(str(weights))
        self.names = self.model.names
        classes = cfg["defect_classes"] + (cfg["part_classes"] if cfg["work_mode"]=="DISCRETE" else [])
        if any(c not in self.names for c in classes):
            raise ValueError("工位类别映射超出模型类别")
        self.tracker = None
        if track and cfg["work_mode"] == "DISCRETE":
            import ultralytics
            from ultralytics.trackers.byte_tracker import BYTETracker
            from ultralytics.trackers.bot_sort import BOTSORT
            from ultralytics.trackers.basetrack import BaseTrack
            config = Path(ultralytics.__file__).parent/"cfg"/"trackers"/cfg["tracker"]
            args = SimpleNamespace(**yaml.safe_load(config.read_text(encoding="utf-8")))
            args.track_buffer = cfg["lost_frames"]
            with _TRACKER_LOCK:
                last_id = BaseTrack._count
                self.tracker = (BYTETracker if cfg["tracker"] == "bytetrack.yaml" else BOTSORT)(args)
                BaseTrack._count = last_id

    def predict(self, image):
        result = self.model.predict(image,device=self.device,conf=self.cfg["infer_threshold"],
                                    imgsz=640,verbose=False)[0]
        return result.boxes.cpu().numpy()

    def analyze(self, image):
        h,w = image.shape[:2]
        boxes = self.predict(image)
        def normal(coords):
            x0,y0,x1,y1 = coords
            return Box(max(0.,min(1.,float(x0)/w)),max(0.,min(1.,float(y0)/h)),
                       max(0.,min(1.,float(x1)/w)),max(0.,min(1.,float(y1)/h)))
        defects = [Detection(int(c),self.names[int(c)],float(p),normal(coords)) for coords,p,c in
                   zip(boxes.xyxy,boxes.conf,boxes.cls) if int(c) in self.cfg["defect_classes"]]
        parts = []
        if self.tracker is not None:
            body = np.isin(boxes.cls,self.cfg["part_classes"])
            # 跟踪器只接收主体框，缺陷取自同一次推理的原始检测。
            with _TRACKER_LOCK:
                tracks = self.tracker.update(boxes[body],image)
            for track in tracks:
                *coords,track_id,confidence,category,_index = track
                parts.append(Part(int(track_id),normal(coords),int(category),None,float(confidence),self.names[int(category)]))
        return parts,defects


class CameraFeed:
    def __init__(self,cfg:dict):
        self.cfg = cfg
        self.frames = deque()
        self.condition = threading.Condition()
        self.stop = threading.Event()
        self.bytes = 0
        self.gaps = 0
        self.error: str | None = None
        self.disconnected = False
        self.thread = threading.Thread(target=self._read,daemon=True,name="rtsp-"+cfg["station_id"])
        self.thread.start()

    def _read(self):
        interval = 1/self.cfg["max_fps"]
        while not self.stop.is_set():
            cap = None
            try:
                cap = cv2.VideoCapture(self.cfg["source_uri"],cv2.CAP_FFMPEG,[
                    cv2.CAP_PROP_OPEN_TIMEOUT_MSEC,5000,cv2.CAP_PROP_READ_TIMEOUT_MSEC,4000,
                    cv2.CAP_PROP_HW_ACCELERATION,cv2.VIDEO_ACCELERATION_ANY,
                ])
                latest = 0.
                while not self.stop.is_set() and cap.isOpened():
                    ok,image = cap.read()
                    if not ok:
                        break
                    now = time.monotonic()
                    if now-latest < interval:
                        continue
                    latest = now
                    with self.condition:
                        self.error = None
                        self.frames.append((now,now_iso(),image))
                        self.bytes += image.nbytes
                        while self.frames and (len(self.frames)>self.cfg["buffer_frames"]
                               or self.bytes>self.cfg["buffer_mb"]*1024**2
                               or now-self.frames[0][0]>self.cfg["buffer_ms"]/1000):
                            _,_,old = self.frames.popleft()
                            self.bytes -= old.nbytes
                            self.gaps += 1
                        self.condition.notify()
            except cv2.error:
                pass
            finally:
                if cap is not None:
                    cap.release()
                with self.condition:
                    self.error="camera_disconnected"
                    self.disconnected = True
                    self.frames.clear()
                    self.bytes=0
                    self.condition.notify()
            self.stop.wait(1.5)

    def take(self):
        with self.condition:
            self.condition.wait_for(lambda: self.frames or self.error or self.stop.is_set(), timeout=.25)
            gaps, self.gaps = self.gaps,0
            if self.disconnected:
                # 网络恢复后仍须让检测线程先处理断流，避免沿用旧轨迹和里程。
                self.disconnected = False
                return None,gaps,"camera_disconnected"
            item = self.frames.popleft() if self.frames else None
            if item:
                self.bytes -= item[2].nbytes
            return item,gaps,self.error

    def close(self):
        self.stop.set()
        with self.condition:
            self.condition.notify_all()
        self.thread.join(timeout=6)


def crop_region(image,region):
    h,w = image.shape[:2]
    x0,y0,x1,y1 = region
    x0,x1,y0,y1 = int(x0*w),int(x1*w),int(y0*h),int(y1*h)
    if x1-x0 < 8 or y1-y0 < 8:
        raise ValueError("检测带过窄")
    return image[y0:y1,x0:x1],Box(x0/w,y0/h,x1/w,y1/h)


class VisualOdometer:
    def __init__(self,cfg):
        self.cfg = cfg
        self.previous = None
        self.band_shape = None
        self.position = cfg["origin"]
        self.small_steps = 0.

    def measure(self, texture,band_shape):
        gray = cv2.cvtColor(texture,cv2.COLOR_BGR2GRAY).astype(np.float32)
        if float(gray.std()) < 2:
            self.previous = None
            raise ValueError("材料纹理不足，视觉里程不可用")
        previous, self.previous = self.previous, gray
        if previous is None:
            self.band_shape = band_shape
            return self.position
        if previous.shape != gray.shape or self.band_shape != band_shape:
            raise ValueError("相机分辨率变化，需重新标定视觉里程")
        (dx,dy),score = cv2.phaseCorrelate(previous,gray)
        if not all(isfinite(value) for value in (dx,dy,score)) or score < .14:
            raise ValueError("视觉里程相关度不足")
        dirx,diry = self.cfg["direction"]
        vert = abs(diry) >= abs(dirx)
        motion = dy if vert else dx
        axis = diry if vert else dirx
        # 小位移累积到噪声阈值，避免匀速低速运行被误判为停线。
        self.small_steps += motion
        if abs(self.small_steps)>=self.cfg["still_pixels"]:
            scale = self.cfg["fov"]/band_shape[0 if vert else 1]
            self.position += self.small_steps*(1 if axis>0 else -1)*scale
            self.small_steps = 0.
        return self.position
