import unittest
from copy import deepcopy

from edge.discrete import DiscreteInspection
from edge.continuous import DistanceSampler, StripInspection
from edge.types import Box, Detection, Frame, Part

CFG = {
    "station_id": "L1", "part_classes": [0], "defect_classes": [1],
    "infer_threshold": 0.2, "defect_threshold": 0.4, "alarm_threshold": 0.65,
    "thresholds": {}, "alarm_frames": 3, "roi": [0.1, 0.1, 0.9, 0.9],
    "exit_line": [[0.1, 0.8], [0.9, 0.8]], "direction": [0, 1],
    "line_deadband": 0.025, "reset_distance": 0.20, "lost_frames": 4, "min_roi_frames": 1,
    "batch_id": "roll-1", "position_source": "ENCODER",
    "fov": 600, "step": 500, "origin": 0, "x_tolerance": 0.03,
    "position_tolerance": 15, "settle_timeout_s": 15,
}


def packet(i, y, confidence=None, track_id=105, serial=None):
    part = Part(track_id, Box(.3, y - .035, .6, y + .035), 0, serial)
    defects = [] if confidence is None else [
        Detection(1, "scratch", confidence, Box(.41, y - .012, .44, y + .012))
    ]
    return Frame(str(i), "2026-12-24T08:00:00.001Z", 100, 100, b"jpg"), [part], defects


class DiscreteTests(unittest.TestCase):
    def test_latched_detection_alarm_and_exit(self):
        detector = DiscreteInspection(deepcopy(CFG))
        events = []
        for i, (y, conf) in enumerate(zip(
            [.25,.40,.55,.70,.79,.805,.79,.81,.84,.80,.84],
            [.71,.82,.74,None,None,None,None,None,None,None,None],
        )):
            events += detector.observe(*packet(i, y, conf))
        alarms = [event for event in events if event.kind == "alarm"]
        results = [event for event in events if event.kind == "inspection"]
        self.assertEqual(len(alarms), 1)
        self.assertEqual(len(results), 1)
        self.assertEqual(alarms[0].frame.frame_id, "2")
        self.assertTrue(results[0].data["has_defect"])
        self.assertEqual(results[0].frame.frame_id, "1")

    def test_id_switch_preserves_history_and_upstream_reset(self):
        detector = DiscreteInspection(deepcopy(CFG))
        items = [(11,.40,.75),(11,.66,None),(12,.69,None),(12,.84,None),
                 (12,.78,None),(12,.84,None),(12,.50,None),(12,.85,None)]
        results = []
        for i, (tid, y, conf) in enumerate(items):
            results += [e for e in detector.observe(*packet(i,y,conf,tid,"SN1")) if e.kind == "inspection"]
        self.assertEqual([e.data["has_defect"] for e in results], [True, False])
        self.assertNotEqual(results[0].data["inspection_id"], results[1].data["inspection_id"])
        self.assertEqual(results[0].data["workpiece_id"], results[1].data["workpiece_id"])

    def test_starting_beyond_line_cannot_generate_normal(self):
        detector = DiscreteInspection(deepcopy(CFG))
        self.assertEqual(detector.observe(*packet(0,.86)), [])
        self.assertFalse(any(e.kind == "inspection" for e in detector.interrupt("capture_lost")))

    def test_distinct_simultaneous_objects_do_not_share_defect(self):
        detector = DiscreteInspection(deepcopy(CFG))
        verdicts = []
        for i,y in enumerate((.3,.55,.86)):
            frame, parts, defects = packet(i,y,.5 if i==1 else None)
            parts.append(Part(301,Box(.66,y-.03,.82,y+.03),0))
            verdicts.extend(e for e in detector.observe(frame,parts,defects) if e.kind=="inspection")
        self.assertEqual(sorted(e.data["has_defect"] for e in verdicts),[False,True])

    def test_exit_frame_does_not_discard_other_defect_evidence(self):
        cfg = {**deepcopy(CFG), "defect_classes": [1, 2], "representative": "EXIT"}
        detector = DiscreteInspection(cfg)
        results = []
        for i, y in enumerate([.35, .52, .68, .805, .79, .86]):
            frame, parts, defects = packet(i, y, .85 if i == 0 else None)
            if i == 1:
                defects.append(Detection(2, "dent", .56, Box(.4, y-.01, .5, y+.02)))
            results.extend(e for e in detector.observe(frame, parts, defects) if e.kind == "inspection")
        self.assertEqual(len(results), 1)
        result = results[0]
        self.assertTrue(result.data["has_defect"])
        self.assertEqual(result.frame.frame_id, "3")
        self.assertEqual(
            {frame.frame_id: [d.class_id for d in labels if d.role == "DEFECT"]
             for frame, labels in result.extra_evidence},
            {"0": [1], "1": [2]},
        )


class ContinuousTests(unittest.TestCase):
    def test_directional_sampling_preserves_remainder(self):
        sampler = DistanceSampler(160, origin=0, tolerance=8)
        outputs = []
        for p in [0,80,160,160,110,160,239,317,400,480]:
            outputs.extend(sampler.feed(p))
        self.assertEqual([(t.index,t.target,t.covered) for t in outputs],[
            (0,0,True),(1,160,True),(2,320,True),(3,480,True),
        ])
        jump = sampler.feed(900)
        self.assertEqual([t.index for t in jump],[4,5])
        self.assertTrue(all(not t.covered for t in jump))

    def test_overlap_assigns_defect_to_one_interval_and_keeps_better_image(self):
        strip = StripInspection(deepcopy(CFG))
        first = Detection(1, "scratch", .84, Box(.41,.89,.44,.91))
        second = Detection(1, "scratch", .73, Box(.41,39/600,.44,41/600))
        original = Frame("f205","2026-12-24T08:00:00.000Z",100,100,b"jpg1")
        events = strip.submit(205,102500,original,[first])
        self.assertFalse(any(e.kind=="inspection" for e in events))
        other = Frame("f206","2026-12-24T08:00:01.000Z",100,100,b"jpg2")
        events += strip.submit(206,103000,other,[second])
        events += strip.finish()
        results = [e for e in events if e.kind=="inspection"]
        self.assertEqual([e.data["has_defect"] for e in results],[False,True])
        self.assertEqual(results[1].data["segment_start"],103000)
        self.assertEqual(results[1].frame.frame_id,"f205")
        self.assertEqual(len(results[1].detections),1)
        self.assertAlmostEqual(results[1].data["defects"][0]["position"],103040)
        self.assertEqual(len([e for e in events if e.kind=="alarm"]),1)

    def test_gap_is_alert_only(self):
        strip = StripInspection(deepcopy(CFG))
        self.assertEqual(strip.missing(0,0)[0].data["reason"],"missing_slice")
        self.assertFalse(any(e.data.get("has_defect") is False for e in strip.finish()))

    def test_visual_position_maps_along_the_material(self):
        strip = StripInspection({**deepcopy(CFG), "position_source": "VISION", "fov": 200, "step": 160})
        first = Detection(1, "scratch", .85, Box(.40, .09, .45, .11))
        second = Detection(1, "scratch", .7, Box(.40, .89, .45, .91))
        first_frame = Frame("f0", "2026-12-24T08:00:00.000Z", 100, 100, b"f0")
        second_frame = Frame("f1", "2026-12-24T08:00:00.100Z", 100, 100, b"f1")
        strip.submit(0, 0, first_frame, [first])
        out = strip.submit(1, 160, second_frame, [second]) + strip.finish()
        results = [event for event in out if event.kind == "inspection"]
        self.assertEqual([event.data["has_defect"] for event in results], [False, True])
        self.assertEqual(len(results[1].data["defects"]), 1)
        self.assertAlmostEqual(results[1].data["defects"][0]["position"], 180)
        self.assertEqual(results[1].frame.frame_id, "f0")

    def test_large_position_jump_cannot_allocate_an_unbounded_batch(self):
        sampler = DistanceSampler(160, origin=0, tolerance=8)
        with self.assertRaises(ValueError):
            sampler.feed(10**9)
        self.assertEqual(sampler.next_index, 0)
