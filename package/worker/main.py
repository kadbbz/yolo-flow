import logging
import os
import tempfile
import threading
import time
from pathlib import Path
from urllib.parse import urlparse
from uuid import uuid4

import paho.mqtt.client as mqtt
import requests

from .trainer import train

LOG = logging.getLogger("yolo-flow.worker")


class TaskClient:
    def __init__(self, root: str, secret: str, task: dict):
        self.url = f"{root}/api/worker/jobs/{task['id']}"
        self.headers = {"Authorization":"Bearer "+secret,"X-Job-Lease":task["lease"]}
        self.stop = threading.Event()
        self.lost = threading.Event()

    def heartbeat(self):
        while not self.stop.wait(15):
            try:
                response = requests.put(self.url+"/heartbeat",headers=self.headers,timeout=8)
                if response.status_code == 409:
                    self.lost.set()
                    break
                response.raise_for_status()
            except requests.RequestException as ex:
                LOG.warning("训练心跳失败 %s",ex)

    def download(self, endpoint: str, dest: Path):
        if self.lost.is_set():
            raise RuntimeError("训练租约失效")
        with requests.get(self.url+"/"+endpoint,headers=self.headers,stream=True,timeout=(10,60)) as response:
            response.raise_for_status()
            with dest.open("wb") as file:
                for block in response.iter_content(128*1024):
                    file.write(block)

    def upload(self, weights: Path):
        with weights.open("rb") as data:
            response = requests.put(self.url+"/weights",headers={**self.headers,
                                    "Content-Type":"application/octet-stream"},data=data,timeout=(10,180))
        response.raise_for_status()

    def complete(self, result: dict):
        if not self.lost.is_set():
            response = requests.post(self.url+"/complete",headers=self.headers,json=result,timeout=(5,30))
            response.raise_for_status()


def main():
    import torch

    logging.basicConfig(level=logging.INFO,format="%(asctime)s %(levelname)s %(message)s")
    root = os.environ.get("WORKER_URL","http://centre:8080").rstrip("/")
    token_path = Path(os.environ.get("WORKER_TOKEN_FILE","/run/yolo-flow/worker-token"))
    while not token_path.is_file():
        time.sleep(1)
    secret = token_path.read_text().strip()
    worker_id = "worker-"+uuid4().hex
    wake = threading.Event()
    mqtt_url = os.environ.get("WORKER_MQTT","mqtt://centre:1883")
    client = None
    if mqtt_url:
        endpoint = urlparse(mqtt_url)
        client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2,client_id=worker_id)
        client.username_pw_set("worker",secret)
        if endpoint.scheme == "mqtts":
            client.tls_set()
        client.on_connect = lambda con,_data,_flags,reason,_props: (
            con.subscribe("yolo-flow/training/jobs",qos=1) if reason.value == 0 else None
        )
        client.on_message = lambda *_params: wake.set()
        client.connect_async(endpoint.hostname or "centre",endpoint.port or 1883,keepalive=20)
        client.loop_start()
    session = requests.Session()
    session.headers["Authorization"] = "Bearer "+secret
    gpu = torch.cuda.is_available()
    try:
        while True:
            try:
                response = session.put(root+"/api/worker/status/"+worker_id,
                                       json={"gpu":gpu,"job_id":None},timeout=8)
                response.raise_for_status()
                response = session.post(root+"/api/worker/claim",json={"worker_id":worker_id},timeout=8)
                response.raise_for_status()
                task = response.json()
                if task:
                    session.put(root+"/api/worker/status/"+worker_id,json={
                        "gpu":gpu,"job_id":task["id"],"device":task["settings"]["device"],
                    },timeout=8)
                    run_task(root,secret,task)
                    continue
            except requests.RequestException as ex:
                LOG.warning("Worker 暂时无法连接 Centre %s",ex)
            wake.wait(4)
            wake.clear()
    finally:
        if client:
            client.loop_stop()
        session.close()


def run_task(root: str, secret: str, task: dict):
    client = TaskClient(root,secret,task)
    keepalive = threading.Thread(target=client.heartbeat,daemon=True)
    keepalive.start()
    try:
        with tempfile.TemporaryDirectory(prefix="yolo-flow-training-") as directory:
            weights,score,baseline = train(Path(directory),task,client)
            if not client.lost.is_set():
                client.upload(weights)
                client.complete({"success":True,"metrics":score,"baseline":baseline})
    except Exception as ex:
        LOG.exception("训练失败 %s",task["id"])
        try:
            client.complete({"success":False,"failure":str(ex)[:1500]})
        except requests.RequestException:
            LOG.warning("训练失败状态未送达，将由租约处理 %s",task["id"])
    finally:
        client.stop.set()
        keepalive.join(10)


if __name__ == "__main__":
    main()
