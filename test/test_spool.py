import tempfile
import unittest
from datetime import datetime,timezone
from pathlib import Path

from edge.spool import Spool, write_json
from edge.types import Box,Detection,Event,Frame


class SpoolTests(unittest.TestCase):
    def test_normal_record_contains_no_image_in_outbox(self):
        with tempfile.TemporaryDirectory() as directory:
            store=Spool(Path(directory),"edge-test")
            frame=Frame("f1","2026-12-24T08:00:00.000Z",100,100,b"realish image")
            cfg={"station_id":"s1","config_version":1,"retention_days":7}
            detections=[Detection(1,"scratch",.22,Box(.2,.2,.3,.3))]
            result=Event("inspection",{"inspection_id":"i1","work_mode":"DISCRETE",
                                      "workpiece_id":"w1","has_defect":False},frame,detections)
            event=store.add(result,cfg)
            self.assertEqual(store.add(result,cfg),event)
            self.assertFalse({"frame_id","detections","raw_image_url"}&event.keys())
            self.assertEqual(list(store.outbox.glob("*.jpg")),[])
            self.assertEqual(len(list((store.normal/"s1"/"20261224-08").glob("*.jpg"))),1)
            self.assertEqual(store.purge_normal({"s1":7},datetime(2027,1,2,tzinfo=timezone.utc)),1)
            self.assertEqual(len(store.pending()),1)
            store.receipt(event["event_id"],"RECEIVED","i1")
            self.assertEqual(store.pending(),[])

    def test_retention_keeps_the_active_hour_and_removes_legacy_records(self):
        with tempfile.TemporaryDirectory() as directory:
            store = Spool(Path(directory),"edge-test")
            station = store.normal/"s1"
            legacy = station/"old.json"
            write_json(legacy,{"capture_time":"2026-12-24T08:00:00Z"})
            for frame_id,captured_at in (("expired","2026-12-25T09:10:00Z"),("kept","2026-12-25T09:40:00Z")):
                data = {"inspection_id":frame_id,"work_mode":"DISCRETE","workpiece_id":frame_id,"has_defect":False}
                store.add(Event("inspection",data,Frame(frame_id,captured_at,100,100,b"jpg")),{"station_id":"s1"})
            self.assertEqual(store.purge_normal({"s1":7},datetime(2027,1,1,9,30,tzinfo=timezone.utc)),2)
            self.assertFalse(legacy.exists())
            self.assertEqual(len(list(station.rglob("*.jpg"))),1)

    def test_problem_released_only_after_archive(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory)
            store=Spool(root,"edge-test")
            frame=Frame("f1","2026-12-24T08:00:00.000Z",100,100,b"photo")
            second=Frame("f2","2026-12-24T07:59:59.000Z",100,100,b"other angle")
            boxes=[Detection(1,"scratch",.9,Box(.2,.2,.3,.3))]
            event=store.add(Event("inspection",{"inspection_id":"i1","work_mode":"DISCRETE",
                              "workpiece_id":"w1","has_defect":True},frame,boxes,[(second,boxes)]),{"station_id":"s1"})
            store=Spool(root,"edge-test")
            event_id=event["event_id"]
            self.assertIsNone(store.receipt(event_id,"ARCHIVED","i2"))
            path = store.receipt(event_id,"RECEIVED","i1")
            self.assertEqual(path.read_bytes(),b"photo")
            image2=store.photo(event_id,"f2")
            self.assertEqual(image2.read_bytes(),b"other angle")
            store.receipt(event_id,"ARCHIVED","i1")
            self.assertFalse(path.exists())
            self.assertFalse(image2.exists())
            self.assertEqual(store.pending(),[])
