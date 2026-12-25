import logging
from math import ceil
import os
import queue
import re
import secrets
import shutil
import signal
import threading
import time
from datetime import datetime,timezone
from importlib.util import find_spec
from pathlib import Path
from uuid import UUID,uuid4

from .pipeline import Pipeline
from .spool import Spool, read_json, write_json
from .transport import CentreConnection
from .types import Event

LOG = logging.getLogger("yolo-flow.edge")


def resident_mb() -> float:
    try:
        status = Path("/proc/self/status").read_text()
        rss = next(line for line in status.splitlines() if line.startswith("VmRSS:"))
        return float(rss.split()[1])/1024
    except (OSError,StopIteration,ValueError):
        return 0.


class Shadow:
    def __init__(self, command, model, latency_ms, buffer_mb):
        self.command,self.model,self.latency_ms = command,model,latency_ms
        self.frames = queue.Queue(maxsize=1)
        self.started = time.monotonic()
        self.samples = 0
        self.times: list[float] = []
        self.initial_memory = resident_mb()
        self.max_memory = self.initial_memory
        self.max_vram = 0.
        self.memory_allowance = max(128,buffer_mb)
        self.reason: str | None = None
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self.run,daemon=True)
        self.thread.start()

    def run(self):
        if self.model.device != "cpu":
            import torch
        while not self.stop.is_set():
            try:
                image = self.frames.get(timeout=.5)
            except queue.Empty:
                continue
            try:
                now = time.monotonic()
                self.model.predict(image)
                elapsed = 1000*(time.monotonic()-now)
                self.samples += 1
                self.times = [*self.times[-511:],elapsed]
                self.max_memory = max(self.max_memory,resident_mb())
                if self.model.device != "cpu":
                    self.max_vram = max(self.max_vram,torch.cuda.max_memory_allocated()/1024**2)
                if self.samples>10 and self.initial_memory and self.max_memory-self.initial_memory>self.memory_allowance:
                    self.reason = "candidate_memory_growth"
                    return
                if elapsed>self.latency_ms:
                    self.reason = "candidate_latency_exceeded"
                    return
            except Exception as error:
                self.reason = str(error)[:500]
                return

    def feed(self,image):
        if self.frames.empty():
            try:
                self.frames.put_nowait(image)
            except queue.Full:
                pass

    def report(self):
        values=sorted(self.times)
        return {"elapsed_seconds":time.monotonic()-self.started,"samples":self.samples,
                "p95_ms":values[ceil(.95*len(values))-1] if values else self.latency_ms+1,
                "max_memory_mb":self.max_memory,"max_vram_mb":self.max_vram}


class Station:
    def __init__(self,station_id,root,connection,spool,gpu):
        self.station_id,self.root,self.connection,self.spool,self.gpu = station_id,root,connection,spool,gpu
        self.lock = threading.Lock()
        self.inbox: queue.Queue = queue.Queue(maxsize=24)
        self.stop = threading.Event()
        self.cfg: dict | None = None
        self.pipeline: Pipeline | None = None
        self.requested = None
        self.state = "WAITING"
        self.message = ""
        self.device = "CPU"
        self.shadow: Shadow | None = None
        self.command = None
        self.known_commands: dict[str,dict] = {}
        self.persisted = root/"stations"/(station_id+".json")
        self.thread = threading.Thread(target=self.run,name="station-"+station_id,daemon=True)
        self.thread.start()

    def offer(self,cfg,device):
        with self.lock:
            first_offered = self.requested[2] if self.requested else time.monotonic()
            self.requested = cfg,device,first_offered

    def command_ack(self,command,state,details=None):
        body = {"command_id":command["command_id"],"state":state,
                "model_version":command["model_version"],"details":details or {}}
        self.known_commands[command["command_id"]] = body
        write_json(self.root/"acks"/(command["command_id"]+".json"),body)
        self.connection.publish("ack",body)

    def snapshot(self):
        cfg = self.cfg or {}
        return {"station_id":self.station_id,"config_version":cfg.get("config_version",0),
                "state":self.state,"message":self.message[:590],"model_version":cfg.get("model_version"),
                "device":self.device}

    def model(self,cfg,device,track=True):
        if device == "GPU" and not self.gpu:
            raise ValueError("当前 Edge 无可用 GPU")
        if cfg["source"]=="DEMO":
            return None
        import numpy as np
        from .vision import VisionModel
        weights = self.connection.model(self.root/"models",cfg["model_version"],cfg["model_sha256"])
        model = VisionModel(weights,cfg,device,track=track)
        model.predict(np.zeros((256,256,3),dtype=np.uint8))
        return model

    def _apply(self,cfg,device):
        prior = self.cfg
        model = self.model(cfg,device) if cfg["enabled"] else None
        new = Pipeline(cfg,self.root,model,self.pipeline) if cfg["enabled"] else None
        try:
            if self.pipeline:
                self.pipeline.process(self._store,interrupt="configuration_changed")
            write_json(self.persisted,{"config":cfg,"device":device})
        except OSError:
            if new:
                new.close()
            raise
        if self.pipeline:
            self.pipeline.close()
        self.pipeline = new
        self.cfg,self.device = dict(cfg),device
        self.state,self.message = ("RUNNING" if cfg["enabled"] else "DISABLED"),""
        if prior and self.shadow:
            self.command_ack(self.shadow.command,"FAILED",{"reason":"configuration_changed"})
            self.shadow.stop.set()
            self.shadow = None

    def _write(self,events):
        if not self.cfg:
            return
        for event in events:
            try:
                self._store(event)
            except OSError as ex:
                self.state,self.message = "ERROR","本地存储不可用"
                LOG.error("%s 本地持久化失败 %s",self.station_id,ex)

    def _store(self,event):
        self.spool.add(event,self.cfg,offline=not self.connection.online.is_set())
        if event.kind in ("alarm","alert"):
            LOG.warning("%s %s %s",self.station_id,event.kind,event.data["reason"])

    def _accept_command(self,cmd):
        cid = cmd["command_id"]
        uuid_value = UUID(cid)
        completed = self.root/"acks"/(str(uuid_value)+".json")
        if cid in self.known_commands:
            self.connection.publish("ack",self.known_commands[cid])
            return
        if completed.exists():
            past = read_json(completed)
            if past["state"]!="RUNNING":
                self.connection.publish("ack",past)
                return
        if (not self.cfg or not self.pipeline or cmd["expected_config"]!=self.cfg["config_version"]
            or datetime.fromisoformat(cmd["expires_at"])<=datetime.now(timezone.utc)):
            self.command_ack(cmd,"FAILED",{"reason":"工位配置不匹配或指令已过期"})
            return
        target = {**self.cfg,"model_version":cmd["model_version"],"model_sha256":cmd["model_sha256"]}
        try:
            if cmd["action"]=="SHADOW":
                model = self.model(target,self.device,track=False)
                if model is None:
                    raise ValueError("演示源不能验证候选模型")
                self.shadow = Shadow(cmd,model,self.cfg["latency_ms"],self.cfg["buffer_mb"])
                self.command_ack(cmd,"RUNNING")
            else:
                self.command = cmd,target,time.monotonic()
        except Exception as error:
            self.command_ack(cmd,"FAILED",{"reason":str(error)[:500]})

    def _shadow_check(self,image,elapsed,events):
        shadow = self.shadow
        if not shadow:
            return
        if image is not None and elapsed>shadow.latency_ms:
            shadow.reason = "main_latency_exceeded"
        for event in events:
            reason = event.data.get("reason","")
            if event.kind=="alert" and reason in {"camera_disconnected","inference_backlog","inspection_deadline",
                                                    "visual_position_lost","missing_slice","incomplete_roi_coverage"}:
                shadow.reason = reason
                break
        if shadow.reason:
            self.command_ack(shadow.command,"FAILED",{"reason":shadow.reason})
        elif time.monotonic()-shadow.started>=86400:
            report = shadow.report()
            self.command_ack(shadow.command,"PASSED" if report["samples"] else "FAILED",report)
        else:
            if image is not None:
                shadow.feed(image)
            return
        shadow.stop.set()
        self.shadow = None

    def run(self):
        safe = True
        last_error = 0.
        while not self.stop.is_set():
            if not self.inbox.empty():
                try:
                    self._accept_command(self.inbox.get_nowait())
                except (ValueError,KeyError):
                    LOG.warning("%s 指令无效",self.station_id)
            with self.lock:
                update = None
                can_switch = not self.pipeline or not self.pipeline.saving
                wait = (self.cfg or {}).get("settle_timeout_s",15)
                if self.requested and can_switch and (safe or time.monotonic()-self.requested[2]>=wait):
                    update = self.requested
                    self.requested = None
            if update:
                cfg,mode,_ = update
                if self.cfg and cfg.get("config_version",0) < self.cfg.get("config_version",0):
                    continue
                if self.cfg != cfg or self.device != mode:
                    try:
                        self._apply(cfg,mode)
                    except Exception as ex:
                        self.state = "CONFIG_ERROR"
                        self.message = str(ex)[:570]
                        LOG.warning("%s 配置未应用 %s",self.station_id,type(ex).__name__)
            if self.command and self.pipeline and not self.pipeline.saving and (safe or time.monotonic()-self.command[2]>=wait):
                cmd,target,_ = self.command
                self.command = None
                try:
                    if (cmd["expected_config"] != self.cfg["config_version"]
                        or datetime.fromisoformat(cmd["expires_at"]) <= datetime.now(timezone.utc)):
                        raise ValueError("工位配置不匹配或指令已过期")
                    if self.cfg["model_version"]!=target["model_version"]:
                        self._apply(target,self.device)
                    self.command_ack(cmd,"SUCCEEDED")
                except Exception as ex:
                    self.command_ack(cmd,"FAILED",{"reason":str(ex)[:500]})
            if self.pipeline is None:
                safe = True
                self.stop.wait(.1)
                continue
            try:
                started = time.monotonic()
                events,image = self.pipeline.process(self._store)
                if self.message == "本地存储不可用":
                    self.state,self.message = "RUNNING",""
                safe = self.pipeline.idle or bool(any(e.kind=="inspection" for e in events) and self.cfg["work_mode"]=="CONTINUOUS")
                self._shadow_check(image,1000*(time.monotonic()-started),events)
            except OSError as ex:
                if self.message != "本地存储不可用":
                    LOG.error("%s 本地持久化失败 %s",self.station_id,ex)
                self.state,self.message = "ERROR","本地存储不可用"
                self.stop.wait(.5)
            except Exception as ex:
                if time.monotonic()-last_error>10:
                    LOG.exception("%s 检测异常",self.station_id)
                    try:
                        self.pipeline.process(self._store,interrupt="inference_error")
                    except OSError as storage_error:
                        LOG.error("%s 本地持久化失败 %s",self.station_id,storage_error)
                    self._write([Event("alert",{"reason":"inference_error"})])
                    self.state,self.message,last_error = "ERROR",type(ex).__name__,time.monotonic()
                safe = True
                self.stop.wait(.5)
        if self.shadow:
            self.shadow.stop.set()
        if self.pipeline:
            try:
                if self.pipeline.saving:
                    self.pipeline.process(self._store)
                self.pipeline.process(self._store,interrupt="edge_stopped")
            except OSError as ex:
                LOG.error("%s 停机前本地持久化失败 %s",self.station_id,ex)
            finally:
                self.pipeline.close()


def main():
    logging.basicConfig(level=logging.INFO,format="%(asctime)s %(levelname)s %(message)s")
    root = Path(os.environ.get("EDGE_DATA","data")).resolve()
    identity_file = root/"identity.json"
    if not identity_file.is_file():
        write_json(identity_file,{"edge_id":"edge-"+uuid4().hex,"secret":secrets.token_urlsafe(32)})
        try:
            identity_file.chmod(0o600)
        except OSError:
            pass
    identity = read_json(identity_file)
    spool = Spool(root,identity["edge_id"])
    connection = CentreConnection(os.environ["CENTRE_URL"],identity,spool)
    if (root/"centre.json").is_file():
        connection.set_api(read_json(root/"centre.json"))
    connection.start()
    gpu = False
    if find_spec("torch") is not None:
        import torch
        gpu = torch.cuda.is_available()
    stations: dict[str,Station] = {}
    def station(station_id):
        if station_id not in stations:
            if not re.fullmatch(r"[a-zA-Z0-9][\w.-]{0,95}",station_id):
                raise ValueError("工位名称无效")
            stations[station_id] = Station(station_id,root,connection,spool,gpu)
        return stations[station_id]
    for file in (root/"stations").glob("*.json"):
        local = read_json(file)
        station(local["config"]["station_id"]).offer(local["config"],local["device"])
    stopped = threading.Event()
    signal.signal(signal.SIGTERM,lambda *_:stopped.set())
    signal.signal(signal.SIGINT,lambda *_:stopped.set())
    last_beat,last_clean,node_version = 0.,0.,-1
    disk_alert: set[str] = set()
    cleanup = None

    def purge_normal(policies):
        try:
            spool.purge_normal(policies)
        except OSError as ex:
            LOG.error("正常件清理失败 %s",ex)

    try:
        while not stopped.wait(.15):
            try:
                topic,body = connection.commands.get_nowait()
            except queue.Empty:
                topic,body = None,None
            try:
                if topic=="config" and body["version"]>node_version:
                    connection.set_api(body)
                    write_json(root/"centre.json",{"http_port":body["http_port"],"public_url":body["public_url"]})
                    for config in body["stations"]:
                        cfg = {k:v for k,v in config.items() if k!="applied"}
                        station(cfg["station_id"]).offer(cfg,body["device"])
                    node_version=body["version"]
                elif topic=="command":
                    station(body["station_id"]).inbox.put_nowait(body)
            except (ValueError,KeyError,queue.Full):
                LOG.warning("Centre 控制消息无效")
            now=time.monotonic()
            if now-last_beat>=4:
                disk=shutil.disk_usage(root)
                percent_used=round(100*disk.used/disk.total,2)
                for sid,service in stations.items():
                    if service.cfg and percent_used>=service.cfg["disk_warn_percent"]:
                        if sid not in disk_alert:
                            disk_alert.add(sid)
                            service._write([Event("alert",{"reason":"storage_low"})])
                    else:
                        disk_alert.discard(sid)
                status={"online":True,"software_version":"0.1.0","gpu":gpu,
                        "pending":sum(1 for _ in spool.outbox.glob("*.json")),
                        "disk_percent":percent_used,
                        "stations":[s.snapshot() for s in stations.values()]}
                connection.publish("heartbeat",status,qos=0)
                last_beat=now
            if now-last_clean>=60 and (cleanup is None or not cleanup.is_alive()):
                policies = {sid:s.cfg["retention_days"] for sid,s in stations.items() if s.cfg}
                cleanup = threading.Thread(target=purge_normal,args=(policies,),daemon=True)
                cleanup.start()
                last_clean=now
    finally:
        for s in stations.values():
            s.stop.set()
        for s in stations.values():
            s.thread.join(7)
        connection.close()


if __name__=="__main__":
    main()
