import json
import os
import re
from datetime import datetime, timedelta, timezone
from itertools import islice
from pathlib import Path
from threading import RLock
from uuid import uuid4

from .types import Event

_SAFE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$")
_HOUR = re.compile(r"^\d{8}-\d{2}$")
_HOUR_FORMAT = "%Y%m%d-%H"


def write_atomic(path: Path, data: bytes):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name("." + path.name + "." + uuid4().hex)
    try:
        with temporary.open("xb") as writer:
            writer.write(data)
            writer.flush()
            os.fsync(writer.fileno())
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def write_json(path: Path, data: dict):
    write_atomic(path, json.dumps(data, ensure_ascii=False, separators=(",",":")).encode("utf-8"))


def read_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


class Spool:
    def __init__(self, root: Path, edge_id: str):
        self.root, self.edge_id = root, edge_id
        self.lock = RLock()
        self.outbox = root / "pending"
        self.normal = root / "normal"
        for directory in (self.outbox,self.normal):
            directory.mkdir(parents=True,exist_ok=True)
        self.order = dict.fromkeys(sorted(self.outbox.glob("*.json"),key=lambda p:p.stat().st_mtime))
        self.archive_count: dict[str,int] = {}

    def add(self, event: Event, cfg: dict, *, timestamp: str | None = None, offline: bool = False) -> dict:
        with self.lock:
            return self._add(event,cfg,timestamp=timestamp,offline=offline)

    def _add(self, event: Event, cfg: dict, *, timestamp: str | None, offline: bool) -> dict:
        station_id = cfg["station_id"]
        if not _SAFE.fullmatch(station_id):
            raise ValueError("invalid station id")
        event_id = event.event_id
        marker = self.outbox/(event_id+".json")
        if marker.exists():
            return read_json(marker)["payload"]
        payload = {"edge_id":self.edge_id,"station_id":station_id,"event_id":event_id,
                   "timestamp":timestamp or event.timestamp, **event.data}
        is_inspection = event.kind == "inspection"
        is_problem = is_inspection and payload["has_defect"]
        if is_inspection:
            if event.frame is None:
                raise ValueError("inspection requires a frame")
            payload.update(model_version=cfg.get("model_version") or "demo",
                           config_version=cfg.get("config_version",0),capture_time=event.frame.capture_time)
            if is_problem:
                if not event.frame.jpg or not event.detections:
                    raise ValueError("problem evidence missing")
                payload.update(frame_id=event.frame.frame_id,image_width=event.frame.width,image_height=event.frame.height,
                               image_status="PENDING", raw_image_url=None,
                               detections=[d.as_json(event.frame) for d in event.detections])
                write_atomic(self.outbox/(event_id+".jpg"), event.frame.jpg)
                if event.extra_evidence:
                    metadata = []
                    for frame,detections in event.extra_evidence:
                        if not _SAFE.fullmatch(frame.frame_id):
                            raise ValueError("invalid evidence frame id")
                        write_atomic(self.outbox/event_id/(frame.frame_id+".jpg"),frame.jpg)
                        metadata.append({
                            "frame_id":frame.frame_id,"capture_time":frame.capture_time,
                            "image_width":frame.width,"image_height":frame.height,
                            "detections":[d.as_json(frame) for d in detections],
                        })
                    payload["additional_frames"] = metadata
            else:
                # 本地索引与出站载荷分别构建，避免误传正常件明细或图片。
                count = self.archive_count.get(station_id,0)
                archive = count % cfg.get("archive_every",1) == 0
                captured = datetime.fromisoformat(event.frame.capture_time).astimezone(timezone.utc)
                prefix = self.normal/station_id/captured.strftime(_HOUR_FORMAT)/event_id
                if archive and event.frame.jpg:
                    write_atomic(prefix.with_suffix(".jpg"),event.frame.jpg)
                rnd = int(event_id[:8],16) / 2**32
                write_json(prefix.with_suffix(".json"), {
                    **payload,"frame_id":event.frame.frame_id,"image_saved":archive and bool(event.frame.jpg),
                    "detections":[d.as_json(event.frame) for d in event.detections],
                    "blind_sample":rnd < cfg.get("blind_sample_ratio",0.02),
                    "gray_area":any(cfg.get("gray_low",.25)<=d.confidence<=cfg.get("gray_high",.65)
                                    for d in event.detections if d.role == "DEFECT"),
                })
        topic = "inspection" if is_inspection else "alert"
        if not is_inspection:
            payload.pop("edge_id",None)
            if event.kind == "alarm":
                payload["reason"] = event.data.get("reason","defect_threshold")
            write_json(self.root/"alerts"/(event_id+".json"),payload)
        write_json(marker, {
            "topic":topic,"payload":payload,"photo":bool(is_problem),"sent":False,"offline":offline,
        })
        if is_inspection and not is_problem:
            self.archive_count[station_id] = count + 1
        self.order[marker] = None
        return payload

    def pending(self, limit: int = 128) -> list[tuple[Path,dict]]:
        with self.lock:
            recent = list(islice(reversed(self.order),max(1,limit//5)))
            selected = dict.fromkeys([*recent,*islice(self.order,limit)])
            return [(path,read_json(path)) for path in islice(selected,limit)]

    def mark_sent(self, path: Path):
        with self.lock:
            if path.exists():
                row = read_json(path)
                if not row["sent"]:
                    row["sent"] = True
                    write_json(path,row)

    def receipt(self, event_id: str, status: str, inspection_id: str | None = None) -> Path | None:
        if not _SAFE.fullmatch(event_id):
            return None
        with self.lock:
            path = self.outbox/(event_id+".json")
            if not path.exists():
                return None
            row = read_json(path)
            if inspection_id and inspection_id != row["payload"].get("inspection_id"):
                return None
            if status == "ARCHIVED" or (status == "RECEIVED" and not row["photo"]):
                path.unlink()
                self.order.pop(path,None)
                path.with_suffix(".jpg").unlink(missing_ok=True)
                extra = self.outbox/event_id
                if extra.exists():
                    for evidence in extra.glob("*.jpg"):
                        evidence.unlink(missing_ok=True)
                    extra.rmdir()
                return None
            if status == "RECEIVED" and row["photo"]:
                return path.with_suffix(".jpg")
            return None

    def photo(self,event_id: str, frame_id: str) -> Path | None:
        with self.lock:
            if not _SAFE.fullmatch(event_id) or not _SAFE.fullmatch(frame_id):
                return None
            path = self.outbox/(event_id+".json")
            if not path.exists():
                return None
            data = read_json(path)["payload"]
            if frame_id==data.get("frame_id"):
                return path.with_suffix(".jpg")
            if any(frame["frame_id"]==frame_id for frame in data.get("additional_frames",[])):
                return self.outbox/event_id/(frame_id+".jpg")
            return None

    def purge_normal(self, policies: dict[str,int], as_of: datetime | None = None) -> int:
        removed = 0
        current = (as_of or datetime.now(timezone.utc)).astimezone(timezone.utc)
        for station, days in policies.items():
            directory = self.normal/station
            if not _SAFE.fullmatch(station) or not directory.is_dir():
                continue
            before = current - timedelta(days=days)
            last_hour = before.strftime(_HOUR_FORMAT)
            # 旧版本按工位平铺保存，继续按原抓拍时间淘汰。
            removed += self._purge_records(directory,before)
            for hour in directory.iterdir():
                if not _HOUR.fullmatch(hour.name) or hour.name>last_hour or not hour.is_dir():
                    continue
                removed += self._purge_records(hour,before if hour.name==last_hour else None)
                with self.lock:
                    if not any(hour.iterdir()):
                        hour.rmdir()
        return removed

    @staticmethod
    def _purge_records(directory: Path, before: datetime | None) -> int:
        removed = 0
        for file in directory.glob("*.json"):
            if before is not None:
                try:
                    capture = datetime.fromisoformat(read_json(file)["capture_time"])
                except (FileNotFoundError,ValueError,KeyError):
                    continue
                if capture >= before:
                    continue
            file.with_suffix(".jpg").unlink(missing_ok=True)
            file.unlink(missing_ok=True)
            removed += 1
        return removed
