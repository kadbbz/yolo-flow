from dataclasses import dataclass, field
from hashlib import sha256
from math import hypot
from uuid import uuid4

from .types import Box, Detection, Event, Frame, Part, limits


@dataclass
class Passage:
    inspection_id: str
    workpiece_id: str
    serial: str | None
    box: Box
    previous: tuple[float, float]
    upstream: bool = False
    crossed: bool = False
    reported: bool = False
    seen: int = 0
    lost: int = 0
    alarm_sent: bool = False
    hits: dict[int, int] = field(default_factory=dict)
    best_conf: float = -1.
    best: Frame | None = None
    evidence: list[Detection] = field(default_factory=list)
    by_class: dict[int, tuple[float, Frame, list[Detection]]] = field(default_factory=dict)
    exit_frame: tuple[Frame, list[Detection]] | None = None


class DiscreteInspection:
    def __init__(self, config: dict):
        self.cfg = config
        self.roi = Box(*config["roi"])
        self.a, self.b = config["exit_line"]
        dx, dy = self.b[0] - self.a[0], self.b[1] - self.a[1]
        length = hypot(dx, dy)
        nx, ny = -dy / length, dx / length
        direction = config["direction"]
        sign = 1 if nx * direction[0] + ny * direction[1] > 0 else -1
        self.normal = (nx * sign, ny * sign)
        self.tracks: dict[int, Passage] = {}

    @property
    def idle(self) -> bool:
        return all(p.reported for p in self.tracks.values())

    def _distance(self, point: tuple[float, float]) -> float:
        return sum((p - a) * normal for p, a, normal in zip(point, self.a, self.normal))

    def _crosses(self, previous: tuple, center: tuple) -> bool:
        old, new = self._distance(previous), self._distance(center)
        if old > 0 or new <= 0:
            return False
        scale = -old / (new - old)
        x, y = (start + (end - start) * scale for start, end in zip(previous, center))
        dx, dy = self.b[0] - self.a[0], self.b[1] - self.a[1]
        return 0 <= ((x - self.a[0]) * dx + (y - self.a[1]) * dy) / (dx * dx + dy * dy) <= 1

    def _new(self, part: Part, workpiece: str | None = None) -> Passage:
        serial = part.serial
        identifier = workpiece or ("sn-"+sha256(serial.encode()).hexdigest()[:32] if serial else uuid4().hex)
        return Passage(uuid4().hex, identifier, serial, part.box, part.box.center)

    def _key(self, passage: Passage) -> dict:
        return {"inspection_id": passage.inspection_id, "work_mode": "DISCRETE",
                "workpiece_id": passage.workpiece_id, "product_sn": passage.serial}

    def _recover(self, part: Part, visible: set[int]) -> Passage | None:
        matches = []
        for track_id, state in self.tracks.items():
            if track_id in visible:
                continue
            if part.serial and state.serial:
                if part.serial == state.serial:
                    matches.append(track_id)
            elif state.box.iou(part.box) >= .25:
                matches.append(track_id)
        if len(matches) == 1:
            return self.tracks.pop(matches[0])
        return None

    def _assign(self, parts: list[Part], defects: list[Detection]) -> tuple[dict, set[int]]:
        grouped: dict[int, list[Detection]] = {p.track_id: [] for p in parts}
        ambiguous: set[int] = set()
        for defect in defects:
            if defect.class_id not in self.cfg["defect_classes"] or defect.confidence < self.cfg["infer_threshold"]:
                continue
            containing = [p for p in parts if p.box.contains(defect.box.center)]
            ranking = sorted(((p.box.iou(defect.box), p.track_id) for p in containing), reverse=True)
            if len(ranking) == 1 or len(ranking) > 1 and ranking[0][0] > 1.15 * ranking[1][0]:
                grouped[ranking[0][1]].append(defect)
            elif ranking and defect.confidence >= limits(self.cfg, defect.class_id)[0]:
                ambiguous.update(tid for _, tid in ranking)
        return grouped, ambiguous

    def observe(self, frame: Frame, parts: list[Part], defects: list[Detection]) -> list[Event]:
        outputs = []
        visible = {p.track_id for p in parts}
        grouped, ambiguous = self._assign(parts, defects)
        part_labels = [Detection(p.class_id, p.name, p.confidence, p.box, "PART") for p in parts]
        for part in parts:
            center = part.box.center
            distance = self._distance(center)
            state = self.tracks.get(part.track_id)
            if state is None:
                state = self._recover(part, visible)
                if state is None:
                    if not self.roi.contains(center) or distance >= -self.cfg["line_deadband"]:
                        continue
                    state = self._new(part)
                self.tracks[part.track_id] = state
            state.lost = 0
            if state.reported:
                if distance <= -self.cfg["reset_distance"] and self.roi.contains(center):
                    state = self.tracks[part.track_id] = self._new(part, state.workpiece_id)
                else:
                    state.box, state.previous = part.box, center
                    continue
            if part.track_id in ambiguous and self.roi.contains(center):
                outputs.append(Event("alert", {**self._key(state), "reason": "ambiguous_defect_owner"}))
                self._release(state)
                continue
            if distance < -self.cfg["line_deadband"]:
                state.upstream = True
                state.crossed = False
                state.exit_frame = None
            crossing = state.upstream and not state.crossed and self._crosses(state.previous, center)
            if self.roi.contains(center) and (not state.crossed or crossing):
                state.seen += 1
                boxes = grouped[part.track_id]
                detected = [d for d in boxes if d.confidence >= limits(self.cfg, d.class_id)[0]]
                peak = max((d.confidence for d in detected), default=-1.)
                labels = part_labels + boxes
                if state.best is None or peak > state.best_conf or (state.best_conf < 0 and peak < 0):
                    state.best, state.best_conf, state.evidence = frame, peak, labels
                for defect in detected:
                    saved = state.by_class.get(defect.class_id)
                    if saved is None or defect.confidence > saved[0]:
                        state.by_class[defect.class_id] = defect.confidence, frame, labels
                over = {d.class_id for d in detected if d.confidence > limits(self.cfg, d.class_id)[1]}
                state.hits = {class_id: state.hits.get(class_id, 0) + 1 for class_id in over}
                if not state.alarm_sent and max(state.hits.values(), default=0) >= self.cfg["alarm_frames"]:
                    state.alarm_sent = True
                    outputs.append(Event("alarm", {**self._key(state), "reason": "defect_threshold"}, frame))
            if crossing:
                state.crossed = True
                if self.roi.contains(center):
                    state.exit_frame = frame, part_labels + grouped[part.track_id]
            if state.crossed and distance >= self.cfg["line_deadband"]:
                result = {**self._key(state), "has_defect": state.best_conf >= 0}
                if state.best is None or state.exit_frame is None or state.seen < self.cfg["min_roi_frames"]:
                    outputs.append(Event("alert", {**self._key(state), "reason": "incomplete_roi_coverage"}))
                else:
                    evidence_frame = state.best
                    evidence = state.evidence
                    if self.cfg.get("representative") == "EXIT":
                        evidence_frame, evidence = state.exit_frame
                    extra = {saved.frame_id: (saved, labels) for _, saved, labels in state.by_class.values()
                             if saved.frame_id != evidence_frame.frame_id}
                    if len(extra) > 64:
                        outputs.append(Event("alert", {**self._key(state), "reason": "too_many_evidence_frames"}))
                    else:
                        outputs.append(Event("inspection", result, evidence_frame, evidence, list(extra.values())))
                self._release(state)
            state.box, state.previous = part.box, center

        for track_id in self.tracks.keys() - visible:
            state = self.tracks[track_id]
            state.lost += 1
            state.hits.clear()
            if state.lost > self.cfg["lost_frames"]:
                if not state.reported:
                    outputs.append(Event("alert", {**self._key(state), "reason": "track_lost"}))
                del self.tracks[track_id]
        return outputs

    @staticmethod
    def _release(state: Passage):
        state.reported, state.best, state.evidence = True, None, []
        state.by_class.clear()
        state.exit_frame = None

    def interrupt(self, reason: str) -> list[Event]:
        outputs = [Event("alert", {**self._key(state), "reason": reason})
                   for state in self.tracks.values() if not state.reported]
        self.tracks.clear()
        return outputs
