import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {defaults} from '../dist/server/contracts/index.js';

const origin = process.env.YOLO_TEST_ORIGIN ?? 'http://127.0.0.1:18080';
const container = process.env.YOLO_TEST_GPU_EDGE_CONTAINER ?? 'yolo-flow-verify-edge-gpu-edge-1';
const password = process.env.YOLO_TEST_ADMIN_PASSWORD ?? 'isolated-test-account-27';
let cookie = '';
async function api(path, method = 'GET', body) {
  const res = await fetch(origin+'/api'+path,{method,headers:{Cookie:cookie,'Content-Type':'application/json'},
    body:body===undefined?undefined:JSON.stringify(body)});
  if (res.headers.has('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
  if (!res.ok) throw new Error(path+' '+res.status+' '+await res.text());
  return res.json();
}
async function until(label, check) {
  const deadline = Date.now()+45000;
  do {
    const result = await check();
    if (result) return result;
    await delay(350);
  } while (Date.now()<deadline);
  throw new Error('Timeout '+label);
}

await api('/login','POST',{username:'test-admin',password});
const peek = "from edge.spool import read_json; from pathlib import Path; print(read_json(Path('/var/lib/yolo-flow/identity.json'))['edge_id'])";
const edge = execFileSync('docker',['exec',container,'python','-c',peek],{encoding:'utf8',timeout:12000}).trim();
await until('GPU-enabled Edge registered',async()=>(await api('/edges')).find(row=>row.edge_id===edge&&row.status?.gpu));
const endpoint = '/edges/'+edge;
const {device: original} = await api(endpoint+'/config');
const profile = process.env.YOLO_TEST_DEPLOY_PROFILE;
const base = (await api('/models')).find(model=>model.state==='IMPORTED'&&
  (profile ? model.profile===profile : /^(p0-|train-check-)/.test(model.profile)));
assert(base,'先执行测试 Centre 的 Worker 集成脚本');
const name = 'device-check-'+randomUUID().slice(0,8);
const config = {...defaults(name),profile:base.profile,enabled:true,model_version:base.version_id,
  work_mode:'CONTINUOUS',source:'TRIGGER_DIRECTORY',infer_threshold:.99,defect_threshold:.99,
  alarm_threshold:1,gray_low:.99,gray_high:1};
const stationPath = endpoint+'/stations/'+name;
const {version} = await api(stationPath,'PUT',config);
async function switchTo(device) {
  await api(endpoint+'/device','PUT',{device});
  await until('applied '+device,async()=>{
    const {stations} = await api(endpoint+'/config');
    const {applied} = stations.find(row=>row.station_id===name);
    if (applied?.state==='CONFIG_ERROR') throw new Error(applied.message);
    return applied?.config_version===version&&applied?.device===device&&applied?.state==='RUNNING';
  });
}

try {
  await switchTo('CPU');
  await switchTo('GPU');
  const capture = `from pathlib import Path
from edge.spool import write_json
from edge.types import now_iso
import sys, cv2, numpy as np
root = Path('/var/lib/yolo-flow/triggers') / sys.argv[1]
root.mkdir(parents=True, exist_ok=True)
for i in range(2):
    image = root / f'{i:06d}.jpg'
    assert cv2.imwrite(str(image), np.full((128,128,3), 80+i, dtype=np.uint8))
    write_json(image.with_suffix('.json'), {'batch_id':sys.argv[2], 'slice_index':i, 'position_mm':i*500,
                'file':image.name, 'capture_time':now_iso()})
write_json(root/'end.json', {'batch_id':sys.argv[2], 'end_position':920})`;
  execFileSync('docker',['exec',container,'python','-c',capture,name,config.batch_id],{timeout:20000});
  await until('GPU inference and encoder results',async()=>{
    const {stations} = await api('/overview');
    return stations.some(row=>row.edge_id===edge&&row.station_id===name&&Number(row.normal_count)===2);
  });
  await switchTo('CPU');
  console.log('Edge e2e: CPU→GPU→CPU 实际生效，GPU 编码器工位完成推理和卷尾结算');
} finally {
  await api(stationPath,'PUT',{...config,enabled:false});
  await api(endpoint+'/device','PUT',{device:original});
}
