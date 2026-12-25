# YOLO flow

工业视觉质检系统。Edge 在现场完成推理、逐件或分段判定，Centre 提供监控、核查、训练与模型发布。工作模式和判定规则见[方案](doc/solution.md)，部署和接口设计见[架构](doc/architecture.md)。

## 启动

在仓库根目录执行。

```powershell
docker compose -f docker/centre/compose.yaml up -d --build
```

打开 [Web 控制台](http://localhost:8080)，首次访问时创建管理员。Centre 的 MQTT 端口默认为 1883。MySQL、MinIO 和训练 Worker 随 Centre 启动。MinIO 镜像从固定版本的官方源码构建，首次构建需要网络连接。

在每台边缘主机复制仓库，在 `docker/edge/.env` 中填写 Centre 的 MQTT 地址。

```dotenv
CENTRE_URL=mqtt://centre.example.com:1883
```

```powershell
docker compose --env-file docker/edge/.env -f docker/edge/compose.yaml up -d --build
```

Edge 首次连接后自动出现在「边缘节点」，并写入注册审计。在节点详情中添加工位、选择工作模式并启用。首次体验可选「演示画面」，系统会生成合成画面并走完整的判定和归档流程。

默认编排使用 CPU。GPU 主机装好 NVIDIA 驱动和容器运行时后，在对应命令追加同目录的 `-f docker/edge/gpu.yaml` 或 `-f docker/centre/gpu.yaml`，并重新构建服务。随后在控制台选择 A 的推理设备或 D 的训练设备。覆盖文件只负责向容器提供 CUDA 和 GPU 设备。

默认 MQTT 与 HTTP 用于隔离产线网络和本机验证。需要加密通信时，追加 `-f docker/centre/tls.yaml`，设置 `MQTT_TLS_DIRECTORY` 指向包含 `server.key` 与 `fullchain.pem` 的目录。使用 HTTPS 代理暴露 Centre，将 HTTPS 地址填入 `CENTRE_PUBLIC_URL`，为 Edge 使用 `mqtts://` 地址及对应 MQTT 端口。覆盖文件使用 Worker 定时领取任务，避免外部 MQTT 证书与内网服务名不符。

## 工位与样本

- 离散工件工位选择 ByteTrack 或 BoT-SORT，配置主体及缺陷类别、ROI、方向和离开线。主模型应同时提供主体框和缺陷框。
- 连续工件使用编码器定距触发或 RTSP 视觉里程。视觉里程失去参考后保留缺口，从新的已知批次位置重建进度。不同移动方向及材料纹理条件应单独标定。
- 现场报警写入 Edge 容器的 `/var/lib/yolo-flow/alerts`，供同机产线适配器读取。该目录承载已判定的报警事件和采集、推理等运行异常。
- 正常件原图与明细保存在 Edge 的 `/var/lib/yolo-flow/normal/<station_id>/<UTC 年月日-小时>`。默认滚动保留 7 天，可在工位设置中修改。Centre 只接收正常件轻量判定。问题件原图经确认后归档到 MinIO。
- 核查员在「问题件核查」调整、删除或补画标注框。「模型与训练」支持导入受信任的 `.pt` 权重、历史样本和黄金集。导入的类别顺序应与权重一致。

### 编码器采集适配

A 的「硬件触发目录」接收工业相机或 PLC 采集适配器提交的画面和触发元数据。把宿主机采集目录挂载到 Edge 的 `/var/lib/yolo-flow/triggers/<station_id>`。适配器先写图像，再通过原子重命名提交同目录的 JSON，文件名用补零的切片序号排序。

```json
{
  "batch_id": "roll-1",
  "slice_index": 0,
  "position_mm": 0,
  "file": "000000.jpg",
  "capture_time": "2026-01-01T08:00:00.120+08:00"
}
```

收到卷尾位置后，提交携带 `batch_id` 和 `end_position` 的 JSON，单位为毫米，文件名排在该卷最后一帧之后。A 持久化本轮事件与进度后清理输入文件，解析失败的元数据保留为 `.rejected`。工位停用或改参数时，可在控制台配置等待结算的最长时间。相机厂商 SDK、PLC 点位和剔除执行器由现场适配器对接。

E 保留 MQTT 判定接口契约，字段见[JSON Schema](package/contracts/e-result.schema.json)。

## 测试

```powershell
npm ci
npm run typecheck
npm test
npm run build
$env:PYTHONPATH = 'package'
python -m unittest discover -s test -p 'test_*.py'
```

集成脚本使用独立的测试 Centre。默认访问 HTTP 18080 和 MQTT 11883，可通过 `YOLO_TEST_ORIGIN`、`YOLO_TEST_MQTT` 覆盖。

```powershell
$env:CENTRE_HTTP_BIND = '127.0.0.1'
$env:CENTRE_MQTT_BIND = '127.0.0.1'
$env:CENTRE_HTTP_PORT = '18080'
$env:CENTRE_MQTT_PORT = '11883'
$env:CENTRE_PUBLIC_URL = 'http://centre:8080'
docker compose -p yolo-flow-verify -f docker/centre/compose.yaml up -d --build
node test/centre-e2e.mjs
```

| 脚本 | 验证内容 |
| --- | --- |
| `node test/centre-e2e.mjs` | 两台 Edge 自动注册、主题隔离、MQTT 重投去重、MySQL、MinIO 和核查归档。设置已完成训练的 `YOLO_TEST_DEPLOY_PROFILE` 可验证发布审批、影子回执与回滚状态 |
| `python test/worker-e2e.py` | 导入合成数据，执行真实训练和黄金集评测。Centre 与本脚本使用同一个新建的 `YOLO_TEST_PROFILE` 时，经审核的 P0 样本触发训练 |
| `python test/vision-smoke.py` | 运行真实 YOLO 前向推理，验证两个跟踪器、视觉里程和编码器卷尾。设置 `YOLO_TEST_RTSP` 可同时验证 H.264 拉流与队列上限 |
| `node test/serve-web.mjs` | 验证登录、模式、阈值、留存和 A、D 设备配置。先执行 Centre 集成脚本和 `npx playwright install chromium`。也可设置 `YOLO_BROWSER_CHANNEL=msedge` 使用本机 Edge 浏览器 |
| `node test/edge-device-e2e.mjs` | 在 GPU Edge 上实测 CPU、GPU 切换与编码器结算。使用独立的 `yolo-flow-verify-edge-gpu` 测试编排和已导入的合成权重 |

Python 集成脚本可直接使用训练镜像中的依赖。设置 `YOLO_TEST_TRAIN_DEVICE=GPU` 时，在对应 Compose 中启用 GPU 覆盖，并在以下 Docker 命令追加 `--gpus all -e YOLO_TEST_TRAIN_DEVICE`，使用 `yolo-flow-vision:gpu`。验证 P0 自动触发时，在构建后以同一个未使用过的 `YOLO_TEST_PROFILE` 先运行 Centre 脚本，再在训练命令追加 `-e YOLO_TEST_PROFILE`。

```powershell
$mount = 'type=bind,source=' + (Get-Location).Path + ',target=/verify,readonly'
docker run --rm --network yolo-flow-verify_default --mount $mount -e PYTHONPATH=/verify/package -e YOLO_TEST_ORIGIN=http://centre:8080 yolo-flow-vision:cpu python /verify/test/worker-e2e.py
docker run --rm --mount $mount -e PYTHONPATH=/verify/package yolo-flow-vision:cpu python /verify/test/vision-smoke.py
```

用两套 Edge 编排验证停网补传。

```powershell
$env:CENTRE_URL = 'mqtt://centre:1883'
docker compose -p yolo-flow-verify-edge-a -f docker/edge/compose.yaml -f test/edge-sim.compose.yaml up -d --build
docker compose -p yolo-flow-verify-edge-b -f docker/edge/compose.yaml -f test/edge-sim.compose.yaml up -d --build
$env:YOLO_OFFLINE_TEST = '1'
npx tsx test/live-edges.ts
```

GPU 镜像已构建且测试 Centre 已导入合成权重时，可验证实际设备切换。

```powershell
$env:CENTRE_URL = 'mqtt://centre:1883'
docker compose -p yolo-flow-verify-edge-gpu -f docker/edge/compose.yaml -f test/edge-sim.compose.yaml -f docker/edge/gpu.yaml up -d --no-build
node test/edge-device-e2e.mjs
```
