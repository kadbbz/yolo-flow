import time
from datetime import datetime,timezone
from math import isfinite
from pathlib import Path
from typing import TYPE_CHECKING, Callable

from .continuous import DistanceSampler, StripInspection
from .demo import preview
from .discrete import DiscreteInspection
from .spool import read_json, write_json
from .types import Box, Detection, Event, Part

if TYPE_CHECKING:
    from .vision import VisionModel


class Pipeline:
    def __init__(self,cfg:dict,root:Path,model:"VisionModel | None",previous_pipeline=None):
        self.cfg,self.root,self.model = cfg,root,model
        self.discrete = cfg["work_mode"] == "DISCRETE"
        self.demo = cfg["source"] == "DEMO"
        self.engine = DiscreteInspection(cfg) if self.discrete else StripInspection(cfg)
        self.feed = None
        self.odometer = None
        self.n = 0
        self.previous = None
        self.last_signal = ""
        self.resume_events: list[Event] = []
        self.finished = False
        self._batch = None
        self._saved_events = 0
        self._checkpoint_due = False
        self._consumed_input: tuple[Path, Path | None] | None = None
        self._rejected_input: Path | None = None
        if not self.discrete:
            if cfg["source"]=="RTSP":
                from .vision import VisualOdometer
                self.odometer = VisualOdometer(cfg)
            self.marker = root/"progress"/cfg["station_id"]/(cfg["batch_id"]+".json")
            checkpoint = read_json(self.marker) if self.marker.exists() else {}
            self.sequence = int(checkpoint.get("next_index",0))
            self.finished = bool(checkpoint.get("finished"))
            self.engine.last_index = self.sequence-1
            self.calibration = {key:cfg.get(key) for key in (
                "origin","step","fov","position_source","encoder_axis","direction","band","texture_roi","mm_per_px",
            )}
            if self.sequence and "calibration" in checkpoint and checkpoint["calibration"]!=self.calibration:
                raise ValueError("该批次已有采样进度，修改里程标定需要新批次 ID")
            same_batch = previous_pipeline and not previous_pipeline.discrete and cfg["batch_id"]==previous_pipeline.cfg["batch_id"]
            previous_vision = same_batch and previous_pipeline.odometer and self.odometer and (
                cfg["source_uri"]==previous_pipeline.cfg["source_uri"] and not previous_pipeline.finished
            )
            if previous_vision:
                self.odometer.position=previous_pipeline.odometer.position
                self.odometer.previous=previous_pipeline.odometer.previous
                self.odometer.band_shape=previous_pipeline.odometer.band_shape
                self.odometer.small_steps=previous_pipeline.odometer.small_steps
                self.previous=previous_pipeline.previous
            elif self.odometer and self.sequence and not self.finished:
                # 视觉里程重启后需要可信的批次位置，避免把间隙判正常。
                self.finished = True
                self.resume_events.append(Event("alert", {"reason":"vision_position_rebase_required",
                    "batch_id":cfg["batch_id"],"work_mode":cfg["work_mode"]}))
            if self.sequence and checkpoint.get("pending") and not same_batch:
                self.resume_events.append(Event("alert",{"reason":"interrupted_pending_slice","batch_id":cfg["batch_id"],
                    "slice_index":self.sequence-1,"work_mode":cfg["work_mode"]}))
            self.sampler = DistanceSampler(cfg["step"],cfg["origin"],cfg["position_tolerance"],self.sequence)
            if previous_vision:
                self.sampler.previous=previous_pipeline.sampler.previous
        if cfg["source"]=="RTSP":
            from .vision import CameraFeed
            self.feed = CameraFeed(cfg)

    @property
    def idle(self):
        return self.engine.idle

    @property
    def saving(self):
        return self._batch is not None

    def process(self, persist: Callable[[Event], None], *, interrupt: str | None = None):
        if self._batch is None:
            self._batch = (self._interrupt(interrupt), None) if interrupt else self._poll()
        events, image = self._batch
        # 先持久化事件，再推进进度并清理相机输入。暂时写入失败时保留本批，等待重试。
        for event in events[self._saved_events:]:
            persist(event)
            self._saved_events += 1
        if self._checkpoint_due:
            write_json(self.marker, {"next_index": self.sequence,
                                     "pending": not self.engine.idle, "finished": self.finished,
                                     "calibration": self.calibration})
            self._checkpoint_due = False
        if self._consumed_input:
            marker, image_path = self._consumed_input
            marker.unlink(missing_ok=True)
            if image_path:
                image_path.unlink(missing_ok=True)
            self._consumed_input = None
        if self._rejected_input:
            self._rejected_input.replace(self._rejected_input.with_suffix(".rejected"))
            self._rejected_input = None
        self._batch = None
        self._saved_events = 0
        return events, image

    def close(self):
        if self.feed:
            self.feed.close()

    def _interrupt(self,reason):
        events = self.engine.interrupt(reason)
        if not self.discrete:
            self._checkpoint_due = True
        return events

    def _record(self,index,events):
        self.sequence = max(self.sequence,index+1)
        self._checkpoint_due = True
        return events

    def _poll(self):
        if self.resume_events:
            events,self.resume_events = self.resume_events,[]
            return events,None
        if self.finished:
            time.sleep(.15)
            return [],None
        if self.demo:
            return self._demo()
        if self.cfg["source"]=="TRIGGER_DIRECTORY":
            return self._trigger_file()
        if not self.feed:
            return [],None
        item,gaps,error = self.feed.take()
        if error:
            if self.last_signal != error:
                self.last_signal = error
                events = self._interrupt(error)
                if self.odometer and self.odometer.previous is not None:
                    self.finished=True
                    events.append(Event("alert",{"reason":"vision_position_rebase_required","batch_id":self.cfg["batch_id"]}))
                time.sleep(.15)
                return events+[Event("alert",{"reason":error})],None
            time.sleep(.15)
        if not item:
            return [],None
        self.last_signal = ""
        observed,captured_at,image = item
        if gaps or (time.monotonic()-observed)*1000 > self.cfg["latency_ms"]:
            events = self._interrupt("inference_backlog")
            if self.odometer:
                self.finished=True
                events.append(Event("alert",{"reason":"vision_position_rebase_required","batch_id":self.cfg["batch_id"]}))
            return events+[Event("alert",{"reason":"inference_backlog"})],None
        if self.discrete:
            from .vision import encode
            parts,defects = self.model.analyze(image)
            if (time.monotonic()-observed)*1000 > self.cfg["latency_ms"]:
                return self._interrupt("inspection_deadline"),None
            frame = encode(image,capture_time=captured_at)
            return self.engine.observe(frame,parts,defects),image
        return self._visual(image,captured_at,observed)

    def _visual(self,image,capture,observed):
        from .vision import crop_region,encode
        crop,box = crop_region(image,self.cfg["band"])
        texture,_ = crop_region(image,self.cfg.get("texture_roi",self.cfg["band"]))
        try:
            location = self.odometer.measure(texture,crop.shape)
            triggers = self.sampler.feed(location)
        except ValueError:
            # 恢复后的像素零点已不可信。保留缺口并等待新批次。
            self.finished = True
            return self._interrupt("visual_position_lost")+[Event("alert",{"reason":"visual_position_lost"})],None
        events = []
        used_image = None
        for trigger in triggers:
            if not trigger.covered:
                events.extend(self._record(trigger.index,self.engine.missing(trigger.index,trigger.target)))
                continue
            if trigger.previous and self.previous:
                raw, band, area, timestamp, position, received = self.previous
            else:
                raw, band, area, timestamp, position, received = image,crop,box,capture,location,observed
            _,defects = self.model.analyze(band)
            if (time.monotonic()-received)*1000 > self.cfg["latency_ms"]:
                events.extend(self._record(trigger.index,self.engine.missing(trigger.index,trigger.target)))
                continue
            frame = encode(raw,capture_time=timestamp,source_index=trigger.index,crop=area)
            events.extend(self._record(trigger.index,self.engine.submit(trigger.index,trigger.target,frame,defects,position)))
            used_image = band
        self.previous = image,crop,box,capture,location,observed
        return events,used_image

    def _trigger_file(self):
        directory = self.root/"triggers"/self.cfg["station_id"]
        directory.mkdir(parents=True,exist_ok=True)
        files = sorted(directory.glob("*.json"))
        if not files:
            time.sleep(.10)
            return [],None
        marker = files[0]
        try:
            data = read_json(marker)
            if data.get("batch_id")!=self.cfg["batch_id"]:
                raise ValueError("批次不匹配")
            if "end_position" in data:
                end = float(data["end_position"])
                if not isfinite(end) or end < self.cfg["origin"]:
                    raise ValueError("卷尾位置无效")
                events = self.engine.finish(end)
                next_start = self.cfg["origin"] + self.sequence * self.cfg["step"]
                if not events and end > next_start:
                    events.append(Event("alert", {"reason": "uncovered_tail", "work_mode": "CONTINUOUS",
                        "batch_id": self.cfg["batch_id"], "slice_index": self.sequence,
                        "segment_start": next_start, "segment_end": end, "position_unit": "mm"}))
                self.finished = True
                self._checkpoint_due = True
                self._consumed_input = marker, None
                return events,None
            idx = int(data["slice_index"])
            filename = Path(data["file"])
            if filename.name != str(filename) or filename.suffix.lower() not in [".png",".jpg",".jpeg"]:
                raise ValueError("触发画面文件名无效")
            image_path = directory/filename
            if image_path.is_symlink():
                raise ValueError("触发画面必须是普通文件")
            if idx < self.sequence:
                self._consumed_input = marker, image_path
                return [],None
            if idx-self.sequence>4096:
                raise ValueError("触发序号不连续")
            import cv2
            from .vision import encode
            image = cv2.imread(str(image_path))
            if image is None:
                raise ValueError("触发画面不可读")
            pos = float(data["position_mm"])
            target = self.cfg["origin"]+idx*self.cfg["step"]
            if not isfinite(pos) or abs(pos-target)>self.cfg["position_tolerance"]:
                raise ValueError("编码器位置与序号不匹配")
            capture_time = datetime.fromisoformat(data["capture_time"])
            if capture_time.tzinfo is None or capture_time>datetime.now(timezone.utc):
                raise ValueError("抓拍时间需要时区且不能晚于 Edge 的当前时间")
            missing = []
            for old in range(self.sequence,idx):
                location = self.cfg["origin"]+old*self.cfg["step"]
                missing.extend(self.engine.missing(old,location))
            _,defects = self.model.analyze(image)
            frame = encode(image,capture_time=capture_time.isoformat(timespec="milliseconds"),source_index=idx)
            events = self._record(idx,[*missing,*self.engine.submit(idx,target,frame,defects,pos)])
            self._consumed_input = marker, image_path
            return events,image
        except (OSError,ValueError,KeyError,TypeError,OverflowError) as ex:
            self._rejected_input = marker
            return self._interrupt("encoder_input_error")+[Event("alert",{"reason":"encoder_input_error: "+str(ex)[:130]})],None

    def _demo(self):
        time.sleep(.06 if self.discrete else .34)
        if self.discrete:
            step = self.n % 11
            group = self.n // 11
            self.n += 1
            if step>=9:
                return self.engine.observe(preview(group),[],[]),None
            center = .23+step*.083
            part = Part(group,Box(.26,center-.061,.74,center+.061),self.cfg["part_classes"][0],
                        f"DEMO-{group:05d}",.95,"part")
            defects = []
            if group % 3 == 1 and 1 <= step <= 6:
                confidence = .71 if step in (3,4,5) else .57
                defects.append(Detection(self.cfg["defect_classes"][0],"scratch",confidence,
                                         Box(.44,center-.025,.58,center+.023)))
            frame=preview(group,part.box,defects[0].box if defects else None)
            return self.engine.observe(frame,[part],defects),None
        idx = self.sequence
        start=self.cfg["origin"]+idx*self.cfg["step"]
        defects = []
        if idx % 4 == 1:
            defects.append(Detection(self.cfg["defect_classes"][0],"scratch",.57,Box(.42,.2,.57,.24)))
        frame=preview(idx,defect=defects[0].box if defects else None)
        return self._record(idx,self.engine.submit(idx,start,frame,defects)),None
