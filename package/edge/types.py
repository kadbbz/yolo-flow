from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any
from uuid import uuid4


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


@dataclass(frozen=True)
class Box:
    x0: float
    y0: float
    x1: float
    y1: float

    @property
    def center(self) -> tuple[float, float]:
        return (self.x0 + self.x1) / 2, (self.y0 + self.y1) / 2

    def contains(self, point: tuple[float, float]) -> bool:
        x, y = point
        return self.x0 <= x <= self.x1 and self.y0 <= y <= self.y1

    def iou(self, other: "Box") -> float:
        shared = max(0., min(self.x1, other.x1) - max(self.x0, other.x0)) * max(
            0., min(self.y1, other.y1) - max(self.y0, other.y0)
        )
        area = (self.x1 - self.x0) * (self.y1 - self.y0)
        other_area = (other.x1 - other.x0) * (other.y1 - other.y0)
        return shared / max(area + other_area - shared, 1e-9)

    def pixels(self, width: int, height: int) -> list[float]:
        return [self.x0 * width, self.y0 * height, self.x1 * width, self.y1 * height]


@dataclass(frozen=True)
class Frame:
    frame_id: str
    capture_time: str
    width: int
    height: int
    jpg: bytes
    source_index: int | None = None
    crop: Box | None = None


@dataclass(frozen=True)
class Part:
    track_id: int
    box: Box
    class_id: int
    serial: str | None = None
    confidence: float = 1.
    name: str = "part"


@dataclass(frozen=True)
class Detection:
    class_id: int
    name: str
    confidence: float
    box: Box
    role: str = "DEFECT"

    def as_json(self, frame: Frame) -> dict:
        box = self.box
        if frame.crop:
            area = frame.crop
            w, h = area.x1-area.x0, area.y1-area.y0
            box = Box(area.x0+box.x0*w,area.y0+box.y0*h,area.x0+box.x1*w,area.y0+box.y1*h)
        return {"class_id": self.class_id, "class_name": self.name, "confidence": self.confidence,
                "bbox_xyxy": box.pixels(frame.width, frame.height), "role": self.role}


@dataclass
class Event:
    kind: str
    data: dict[str, Any]
    frame: Frame | None = None
    detections: list[Detection] = field(default_factory=list)
    extra_evidence: list[tuple[Frame,list[Detection]]] = field(default_factory=list)
    event_id: str = field(default_factory=lambda: uuid4().hex)
    timestamp: str = field(default_factory=now_iso)


def limits(cfg: dict, class_id: int) -> tuple[float, float]:
    category = cfg.get("thresholds", {}).get(str(class_id), {})
    return category.get("defect", cfg["defect_threshold"]), category.get("alarm", cfg["alarm_threshold"])
