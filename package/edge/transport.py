import hashlib
import json
import logging
import queue
import re
import threading
import time
from pathlib import Path
from urllib.parse import urlparse
from uuid import uuid4

import paho.mqtt.client as mqtt
import requests

from .spool import Spool, read_json, write_atomic

LOG = logging.getLogger("yolo-flow.edge")
_VERSION = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$")


class CentreConnection:
    def __init__(self, url: str, identity: dict, spool: Spool):
        endpoint = urlparse(url)
        if endpoint.scheme not in ("mqtt","mqtts") or not endpoint.hostname or endpoint.username or endpoint.password:
            raise ValueError("CENTRE_URL 应为 mqtt:// 或 mqtts:// 地址")
        self.endpoint = endpoint
        self.identity, self.spool = identity, spool
        self.api = self._api_address(8080)
        self.prefix = "yolo-flow/edge/"+identity["edge_id"]+"/"
        self.commands: queue.Queue = queue.Queue(maxsize=256)
        self.receipts: queue.Queue = queue.Queue(maxsize=512)
        self.online = threading.Event()
        self.stop = threading.Event()
        self.client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2,client_id=identity["edge_id"],
                                  protocol=mqtt.MQTTv311, clean_session=True)
        self.client.username_pw_set(identity["edge_id"],identity["secret"])
        if endpoint.scheme == "mqtts":
            self.client.tls_set()
        self.client.reconnect_delay_set(1,20)
        self.client.max_inflight_messages_set(16)
        self.client.max_queued_messages_set(64)
        self.client.will_set(self.prefix+"status",json.dumps({"online":False}),qos=1,retain=True)
        self.client.on_connect = self._connected
        self.client.on_disconnect = lambda *_params: self.online.clear()
        self.client.on_message = self._received
        self.http = requests.Session()
        self.http.headers["Authorization"] = "Edge "+identity["edge_id"]+":"+identity["secret"]
        self.io = threading.Thread(target=self._deliver,name="centre-outbox",daemon=True)
        self.last_sent: dict[str,float] = {}

    def _api_address(self, port: int) -> str:
        host = self.endpoint.hostname
        if ":" in host:
            host = "["+host+"]"
        scheme = "https" if self.endpoint.scheme == "mqtts" else "http"
        return f"{scheme}://{host}:{port}"

    def set_api(self, config: dict):
        address = config.get("public_url") or self._api_address(int(config.get("http_port",8080)))
        parsed = urlparse(address)
        if parsed.scheme not in ("http","https") or not parsed.hostname or parsed.username or parsed.password:
            raise ValueError("Centre HTTP 地址无效")
        if self.endpoint.scheme == "mqtts" and parsed.scheme != "https":
            raise ValueError("MQTTS 连接需要 HTTPS 文件接口")
        self.api = address.rstrip("/")

    def start(self):
        self.client.connect_async(self.endpoint.hostname,self.endpoint.port or (8883 if self.endpoint.scheme=="mqtts" else 1883),
                                  keepalive=15)
        self.client.loop_start()
        self.io.start()

    def close(self):
        self.stop.set()
        self.client.disconnect()
        self.client.loop_stop()
        self.io.join(3)

    def _connected(self, client,_userdata,_flags,reason,_properties):
        if reason.value != 0:
            LOG.warning("Centre MQTT 拒绝连接 %s",reason)
            return
        client.subscribe([(self.prefix+kind,1) for kind in ("config","command","receipt")])
        self.last_sent.clear()
        self.online.set()
        self.publish("status",{"online":True,"software_version":"0.1.0"},retain=True)

    def _received(self,_client,_userdata,message):
        topic = message.topic.removeprefix(self.prefix)
        try:
            body = json.loads(message.payload)
            if isinstance(body,dict):
                target = self.receipts if topic=="receipt" else self.commands
                target.put_nowait((topic,body))
        except (ValueError,queue.Full):
            LOG.warning("未处理 Centre 消息 %s",topic)

    def publish(self, kind: str, body: dict, *, retain: bool = False, qos: int = 1):
        if not self.online.is_set():
            return False
        result = self.client.publish(self.prefix+kind,json.dumps(body,ensure_ascii=False),qos=qos,retain=retain)
        return result.rc == mqtt.MQTT_ERR_SUCCESS

    def _delivery_receipt(self, body: dict):
        if body.get("status")=="ACK_RECORDED":
            command_id = body.get("command_id","")
            if isinstance(command_id,str) and re.fullmatch(r"[a-f0-9-]{36}",command_id):
                path = self.spool.root/"acks"/(command_id+".json")
                if path.is_file():
                    current = read_json(path)
                    if current.get("state")==body.get("state"):
                        write_atomic(path.with_suffix(".received"),current["state"].encode("ascii"))
            return
        event = body.get("event_id","")
        status = body.get("status","")
        if not isinstance(event,str) or not isinstance(status,str):
            return
        representative = self.spool.receipt(event,status,body.get("inspection_id"))
        if not representative:
            return
        uploads = body.get("uploads") or [{"path":body.get("upload_path","")}]
        for upload in uploads:
            path = upload.get("path","")
            if not isinstance(path,str) or not re.fullmatch(r"/api/edge/images/[\w.-]+/[\w.-]+",path):
                continue
            image = self.spool.photo(event,upload["frame_id"]) if upload.get("frame_id") else representative
            if image is None or not image.exists():
                continue
            try:
                with image.open("rb") as file:
                    response = self.http.put(self.api+path,data=file,headers={"Content-Type":"application/octet-stream"},
                                             timeout=(4,20),allow_redirects=False)
                if response.status_code == 200 and response.json().get("status") == "ARCHIVED":
                    self.spool.receipt(event,"ARCHIVED",body.get("inspection_id"))
                    break
                if response.status_code != 200:
                    LOG.warning("问题图像待重试 %s HTTP %s",event,response.status_code)
            except (OSError,ValueError,requests.RequestException) as ex:
                LOG.warning("问题图像待重试 %s %s",event,type(ex).__name__)

    def _deliver(self):
        while not self.stop.wait(.20):
            if not self.online.is_set():
                continue
            try:
                for _ in range(8):
                    if self.receipts.empty():
                        break
                    _,body = self.receipts.get_nowait()
                    self._delivery_receipt(body)
                current = time.monotonic()
                if len(self.last_sent) > 1000:
                    self.last_sent = {k:t for k,t in self.last_sent.items() if current-t<30}
                for ack in (self.spool.root/"acks").glob("*.json"):
                    if current-self.last_sent.get(ack.stem,-100) < 5:
                        continue
                    content = read_json(ack)
                    confirmation = ack.with_suffix(".received")
                    if confirmation.exists() and confirmation.read_text(encoding="ascii")==content["state"]:
                        continue
                    if self.publish("ack",content):
                        self.last_sent[ack.stem] = current
                for path,entry in self.spool.pending(96):
                    payload = dict(entry["payload"])
                    key = payload["event_id"]
                    if current-self.last_sent.get(key,-100) < 3:
                        continue
                    payload["replayed"] = entry["sent"] or entry.get("offline",False)
                    if self.publish(entry["topic"],payload):
                        self.last_sent[key] = current
                        self.spool.mark_sent(path)
            except (OSError,ValueError):
                LOG.exception("待发队列暂时无法读取")
        self.http.close()

    def model(self, folder: Path, version: str, sha: str) -> Path:
        if not _VERSION.fullmatch(version) or not re.fullmatch(r"[a-f0-9]{64}",sha):
            raise ValueError("模型标识或校验值无效")
        target = folder/(version+"-"+sha+".pt")
        if target.is_file():
            with target.open("rb") as cached:
                if hashlib.file_digest(cached,"sha256").hexdigest() == sha:
                    return target
        folder.mkdir(parents=True,exist_ok=True)
        download = folder/("."+uuid4().hex+".tmp")
        try:
            digest = hashlib.sha256()
            with requests.get(self.api+"/api/edge/models/"+version,
                              headers={"Authorization":self.http.headers["Authorization"]},
                              stream=True,timeout=(10,60),allow_redirects=False) as response:
                response.raise_for_status()
                with download.open("xb") as handle:
                    for block in response.iter_content(128*1024):
                        digest.update(block)
                        handle.write(block)
            if digest.hexdigest() != sha:
                raise ValueError("模型校验失败")
            download.replace(target)
            return target
        finally:
            download.unlink(missing_ok=True)
