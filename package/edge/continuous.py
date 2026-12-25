from dataclasses import dataclass
from math import isfinite
from uuid import uuid4

from .types import Detection, Event, Frame, limits


@dataclass(frozen=True)
class Trigger:
    index: int
    target: float
    covered: bool
    previous: bool = False


class DistanceSampler:
    def __init__(self, step: float, origin: float, tolerance: float, index: int = 0):
        self.step, self.origin, self.tolerance = step, origin, tolerance
        self.next_index = index
        self.previous: float | None = None

    def feed(self, position: float, *, use_previous: bool = True) -> list[Trigger]:
        if not isfinite(position) or position >= self.origin + (self.next_index + 4096) * self.step:
            raise ValueError("material position jump")
        triggers = []
        while position >= self.origin + self.next_index * self.step:
            target = self.origin + self.next_index * self.step
            exact = abs(position - target) < 1e-6
            previous = use_previous and self.previous is not None and 0 <= target - self.previous <= self.tolerance
            current = exact or not use_previous and abs(position - target) <= self.tolerance
            triggers.append(Trigger(self.next_index, target, current or previous, previous and not current))
            self.next_index += 1
        self.previous = position
        return triggers


@dataclass
class Defect:
    defect_id: str
    position: float
    x: float
    start: float
    end: float
    detection: Detection
    frame: Frame
    source_index: int
    last_index: int
    settled: bool = False


@dataclass
class Cut:
    index: int
    start: float
    frame: Frame
    inspection_id: str
    view_start: float


class StripInspection:
    def __init__(self, config: dict):
        self.cfg = config
        self.step, self.fov = config["step"], config["fov"]
        dx, dy = config.get("direction", [0,1])
        self.axis = 1 if abs(dy) >= abs(dx) else 0
        direction = dy if self.axis == 1 else dx
        # 材料向画面下游移动时，下一段里程出现在相机画面的上游侧。
        self.reverse_image_axis = direction > 0 if config["position_source"] == "VISION" else (
            direction < 0
        ) != (config.get("encoder_axis") == "AGAINST_MOTION")
        self.scale = (config.get("mm_per_px") or 1) if config["position_source"] == "VISION" else 1
        self.unit = "px" if config["position_source"] == "VISION" and not config.get("mm_per_px") else "mm"
        self.pending: Cut | None = None
        self.defects: list[Defect] = []
        self.last_index = -1

    @property
    def idle(self) -> bool:
        return self.pending is None

    def _range(self, cut: Cut, end: float) -> dict:
        return {
            "work_mode": "CONTINUOUS", "inspection_id": cut.inspection_id,
            "batch_id": self.cfg["batch_id"], "slice_index": cut.index,
            "position_source": self.cfg["position_source"], "position_unit": self.unit,
            "segment_start": cut.start * self.scale, "segment_end": end * self.scale,
            "view_start": cut.view_start * self.scale, "view_end": (cut.view_start + self.fov) * self.scale,
        }

    def _candidate(self, item: Detection, cut: Cut) -> Defect:
        bounds = [item.box.y0, item.box.y1] if self.axis else [item.box.x0, item.box.x1]
        if self.reverse_image_axis:
            bounds = [1 - bounds[1], 1 - bounds[0]]
        lo, hi = [cut.view_start + p * self.fov for p in bounds]
        return Defect(uuid4().hex, (lo + hi)/2, item.box.center[1-self.axis],
                      lo, hi, item, cut.frame, cut.index, cut.index)

    def _merge(self, cut: Cut, detections: list[Detection]) -> None:
        matched: set[str] = set()
        for item in detections:
            if item.class_id not in self.cfg["defect_classes"] or item.confidence < self.cfg["infer_threshold"]:
                continue
            candidate = self._candidate(item, cut)
            choices = [d for d in self.defects if d.last_index != cut.index
                       and d.defect_id not in matched and d.detection.class_id == item.class_id
                       and abs(d.x - candidate.x) < self.cfg["x_tolerance"]
                       and abs(d.position - candidate.position) <= self.cfg["position_tolerance"]
                       and d.end >= candidate.start and candidate.end >= d.start
                       and d.end >= cut.view_start]
            if not choices:
                self.defects.append(candidate)
                continue
            chosen = min(choices, key=lambda d: abs(d.position - candidate.position)
                         + self.fov * abs(d.x - candidate.x))
            matched.add(chosen.defect_id)
            chosen.last_index = cut.index
            if item.confidence > chosen.detection.confidence and not chosen.settled:
                chosen.detection, chosen.frame, chosen.source_index = item, cut.frame, cut.index
                chosen.x, chosen.start, chosen.end = candidate.x, candidate.start, candidate.end

    def _settle(self, cut: Cut, end: float) -> list[Event]:
        candidates = [d for d in self.defects if cut.start <= d.position < end and not d.settled]
        for d in candidates:
            d.settled = True
        positive = [d for d in candidates if d.detection.confidence >= limits(self.cfg, d.detection.class_id)[0]]
        data = self._range(cut, end)
        data["has_defect"] = bool(positive)
        best = max(positive, key=lambda d: d.detection.confidence, default=None)
        alerts = []
        if best:
            data["defects"] = [
                {"defect_id": d.defect_id, "class_id": d.detection.class_id,
                 "position": d.position * self.scale, "confidence": d.detection.confidence,
                 "source_slice_index": d.source_index} for d in positive
            ]
            for d in positive:
                if d.detection.confidence > limits(self.cfg, d.detection.class_id)[1]:
                    alerts.append(Event("alarm", {**self._range(cut, end), "defect_id": d.defect_id,
                                                  "reason": "defect_threshold"}, d.frame))
        frame = best.frame if best else cut.frame
        detections = [d.detection for d in candidates if d.frame.frame_id == frame.frame_id]
        extra: dict[str,tuple[Frame,list[Detection]]] = {}
        for defect in positive:
            other = defect.frame
            if other.frame_id != frame.frame_id and other.frame_id not in extra:
                extra[other.frame_id] = (other,[d.detection for d in candidates if d.frame.frame_id==other.frame_id])
        if len(extra)>64:
            return [Event("alert",{**self._range(cut,end),"reason":"too_many_evidence_frames"})]
        return [*alerts, Event("inspection", data, frame, detections,list(extra.values()))]

    def submit(self, index: int, start: float, frame: Frame, detections: list[Detection],
               view_start: float | None = None) -> list[Event]:
        if index <= self.last_index:
            return []
        view_start = start if view_start is None else view_start
        if view_start > start or view_start + self.fov < start + self.step:
            return self.missing(index, start)
        cut = Cut(index, start, frame, uuid4().hex, view_start)
        events = []
        if self.pending and index > self.pending.index + 1:
            events.extend(self.interrupt("missing_neighbor"))
        self._merge(cut, detections)
        if self.pending:
            events.extend(self._settle(self.pending, self.pending.start + self.step))
        self.defects = [d for d in self.defects if d.end >= cut.view_start]
        self.pending, self.last_index = cut, index
        return events

    def finish(self, end: float | None = None) -> list[Event]:
        if self.pending is None:
            return []
        cut = self.pending
        physical_end = cut.start + self.step if end is None else end
        if physical_end <= cut.start or physical_end > cut.view_start + self.fov:
            return self.interrupt("uncovered_tail")
        events = self._settle(cut, physical_end)
        self.pending = None
        self.defects.clear()
        return events

    def missing(self, index: int, start: float) -> list[Event]:
        if index <= self.last_index:
            return []
        previous = self.interrupt("missing_neighbor")
        self.last_index = index
        return [*previous, Event("alert", {
            "work_mode":"CONTINUOUS", "batch_id": self.cfg["batch_id"], "slice_index":index,
            "inspection_id": uuid4().hex, "segment_start": start * self.scale,
            "segment_end": (start + self.step) * self.scale, "position_unit": self.unit,
            "reason":"missing_slice",
        })]

    def interrupt(self, reason: str) -> list[Event]:
        events = []
        if self.pending:
            cut = self.pending
            events.append(Event("alert", {**self._range(cut, cut.start+self.step), "reason": reason}))
        self.pending = None
        self.defects.clear()
        return events
