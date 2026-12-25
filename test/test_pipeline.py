import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from edge.pipeline import Pipeline
from edge.spool import read_json, write_json
from edge.types import Frame

def config(source="DEMO"):
    return {
        "work_mode": "CONTINUOUS", "source": source,
        "station_id": "strip", "batch_id": "roll-1", "step": 500,
        "fov": 600, "origin": 0, "position_source": "ENCODER",
        "x_tolerance": 0.03, "position_tolerance": 15, "defect_classes": [1],
        "infer_threshold": 0.2, "defect_threshold": 0.4, "alarm_threshold": 0.65,
    }


class PipelineTests(unittest.TestCase):
    def test_batch_progress_cannot_be_reused_with_a_different_step(self):
        with tempfile.TemporaryDirectory() as location, patch("edge.pipeline.time.sleep"):
            root = Path(location)
            pipeline = Pipeline(config(), root, None)
            pipeline.process(lambda event: None)
            with self.assertRaises(ValueError):
                Pipeline({**config(),"step":450}, root, None)
            new_roll = Pipeline({**config(),"batch_id":"roll-2","step":450}, root, None)
            self.assertEqual(new_roll.sequence, 0)

    def test_progress_waits_for_results_to_be_persisted(self):
        with tempfile.TemporaryDirectory() as location, patch("edge.pipeline.time.sleep"):
            pipeline = Pipeline(config(), Path(location), None)
            self.assertEqual(pipeline.process(lambda event: None)[0], [])
            self.assertEqual(read_json(pipeline.marker)["next_index"], 1)
            attempted = []

            def storage_unavailable(event):
                attempted.append(event)
                raise OSError("disk unavailable")

            with self.assertRaises(OSError):
                pipeline.process(storage_unavailable)
            self.assertEqual(read_json(pipeline.marker)["next_index"], 1)

            saved = []
            pipeline.process(saved.append)
            self.assertEqual(saved, attempted)
            self.assertEqual(saved[0].data["slice_index"], 0)
            self.assertEqual(read_json(pipeline.marker)["next_index"], 2)

    def test_encoder_tail_is_committed_before_input_removal_and_stays_closed(self):
        with tempfile.TemporaryDirectory() as location, patch("edge.pipeline.time.sleep"):
            root = Path(location)
            pipeline = Pipeline(config("TRIGGER_DIRECTORY"), root, None)
            frame = Frame("frame", "2026-01-01T00:00:00Z", 100, 100, b"image")
            pipeline.engine.submit(0, 0, frame, [])
            pipeline.sequence = 1
            close_batch = root / "triggers" / "strip" / "999-end.json"
            write_json(close_batch, {"batch_id": "roll-1", "end_position": 530})
            saved = []

            def persist(event):
                self.assertTrue(close_batch.exists())
                saved.append(event)

            pipeline.process(persist)
            self.assertEqual(len(saved), 1)
            self.assertEqual(saved[0].data["segment_end"], 530)
            self.assertFalse(close_batch.exists())

            restarted = Pipeline(config("TRIGGER_DIRECTORY"), root, None)
            self.assertTrue(restarted.finished)
            self.assertEqual(restarted.process(saved.append)[0], [])


if __name__ == "__main__":
    unittest.main()
