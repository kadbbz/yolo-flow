import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { defaults } from '../package/contracts/index.js';

const origin = process.env.YOLO_TEST_ORIGIN ?? 'http://127.0.0.1:18080';
let cookie='';
async function api<T>(path:string,method='GET',body?:unknown):Promise<T>{
  const res=await fetch(origin+'/api'+path,{method,headers:{Cookie:cookie,'Content-Type':'application/json'},
    body:body==null?undefined:JSON.stringify(body)});
  if(res.headers.has('set-cookie')) cookie=res.headers.get('set-cookie')!.split(';')[0];
  if(!res.ok) throw new Error(path+' '+res.status+' '+await res.text());
  return await res.json() as T;
}
async function until<T>(label:string,observe:()=>Promise<T|undefined>,seconds=40):Promise<T>{
  const end=Date.now()+seconds*1000;
  while(Date.now()<end){
    const result=await observe().catch(()=>undefined);
    if(result!==undefined) return result;
    await delay(350);
  }
  throw new Error('Timeout '+label);
}

type Edge = {edge_id:string;online:number;status?:{software_version?:string;stations?:Array<{station_id:string;state:string;message?:string}>}};
type Station={edge_id:string;station_id:string;normal_count:number;problem_count:number};
type Record={id:number;image_status:string;event:{event_id:string;timestamp:string;station_id:string;edge_id:string;
  work_mode:string;batch_id?:string;workpiece_id?:string}};
type OutboxRow={topic:string;offline:boolean;payload:Record['event']&{has_defect:boolean}};
await api('/login','POST',{username:'test-admin',password:process.env.YOLO_TEST_ADMIN_PASSWORD??'isolated-test-account-27'});
const edges = await until('two live Edge containers',async ()=>{
  const connected = (await api<Edge[]>('/edges')).filter(e=>e.online&&e.status?.software_version==='0.1.0');
  return connected.length>=2?connected.slice(0,2):undefined;
});
const version = randomUUID().slice(0,8);
const a={...defaults('test-discrete-'+version),name:'离散演示',enabled:true};
const b={...defaults('test-continuous-'+version),name:'卷料演示',enabled:true,work_mode:'CONTINUOUS' as const};
for (const [i,cfg] of [a,b].entries()){
  await api('/edges/'+edges[i].edge_id+'/stations/'+cfg.station_id,'PUT',cfg);
}
async function counts(){
  const {stations}=await api<{stations:Station[]}>('/overview');
  return stations.filter(r=>[a.station_id,b.station_id].includes(r.station_id)).map(r=>({
    edge_id:r.edge_id,station_id:r.station_id,normal:Number(r.normal_count),problem:Number(r.problem_count),
  }));
}
const initial = await until('both modes report normal and defect',async()=>{
  const result=await counts();
  return result.length===2&&result.every(r=>r.normal>0&&r.problem>0)?result:undefined;
},75);
const evidence = await until('both modes archive evidence',async()=>{
  const records = await api<Record[]>('/inspections');
  const subset=records.filter(r=>[a.station_id,b.station_id].includes(r.event.station_id)&&r.image_status==='READY');
  return new Set(subset.map(r=>r.event.work_mode)).size===2?subset:undefined;
});
assert(evidence.some(r=>r.event.batch_id&&r.event.work_mode==='CONTINUOUS'));
assert(evidence.some(r=>r.event.workpiece_id&&r.event.work_mode==='DISCRETE'));

if(process.env.YOLO_OFFLINE_TEST==='1'){
  const centreArgs=['compose','-p','yolo-flow-verify','-f','docker/centre/compose.yaml'];
  const dockerEnv={...process.env,CENTRE_HTTP_BIND:'127.0.0.1',CENTRE_MQTT_BIND:'127.0.0.1',
    CENTRE_HTTP_PORT:'18080',CENTRE_MQTT_PORT:'11883',CENTRE_PUBLIC_URL:'http://centre:8080',CENTRE_URL:'mqtt://centre:1883'};
  const run=(args:string[])=>execFileSync('docker',args,{timeout:40000,encoding:'utf8',env:dockerEnv});
  const evidenceDuringOutage: OutboxRow['payload'][] = [];
  run([...centreArgs,'stop','centre']);
  try {
    await delay(7000);
    const probe = "from pathlib import Path; import json; r=Path('/var/lib/yolo-flow'); print(json.dumps([json.loads(f.read_text()) for f in (r/'pending').glob('*.json')]))";
    for (const suffix of ['a','b']){
      const result=run(['compose','-p','yolo-flow-verify-edge-'+suffix,'-f','docker/edge/compose.yaml','-f',
        'test/edge-sim.compose.yaml','exec','-T','edge','python','-c',probe]);
      const queued=(JSON.parse(result) as OutboxRow[]).filter(
        row=>row.topic==='inspection'&&row.offline&&[a.station_id,b.station_id].includes(row.payload.station_id),
      );
      assert(queued.some(row=>!row.payload.has_defect),'断网期间继续结算正常件');
      const problems=queued.filter(row=>row.payload.has_defect);
      assert(problems.length>0,'断网期间有问题件等待补传');
      evidenceDuringOutage.push(...problems.map(row=>row.payload));
    }
  }finally{run([...centreArgs,'start','centre']);}
  await until('offline events replayed',async()=>{
    const progress=await counts();
    if (progress.length!==2 || !progress.every(r=>r.normal>(initial.find(x=>x.edge_id===r.edge_id)?.normal??0)+2)) return;
    const records=await api<Record[]>('/inspections');
    if (evidenceDuringOutage.every(event=>records.some(({event:received,image_status})=>
      image_status==='READY'&&received.edge_id===event.edge_id&&received.event_id===event.event_id&&received.timestamp===event.timestamp))) {
      return progress;
    }
  },75);
  console.log('两台 Edge 在 Centre 停止期间继续检测，Centre 重启后补传通过');
}
console.log('两台 Compose Edge 自动关联，离散和连续模式均生成正常、问题结果并归档证据',initial);
for (const [i,cfg] of [a,b].entries()){
  await api('/edges/'+edges[i].edge_id+'/stations/'+cfg.station_id,'PUT',{...cfg,enabled:false});
}
