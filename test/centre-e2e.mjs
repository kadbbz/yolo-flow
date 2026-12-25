import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import mqtt from 'mqtt';

const origin = process.env.YOLO_TEST_ORIGIN ?? 'http://127.0.0.1:18080';
const mqttUrl = process.env.YOLO_TEST_MQTT ?? 'mqtt://127.0.0.1:11883';
const password = process.env.YOLO_TEST_ADMIN_PASSWORD ?? 'isolated-test-account-27';
let cookie = '';
async function api(path, {body, method = body ? 'POST' : 'GET', headers, raw, expected = 200} = {}) {
  const res = await fetch(origin+'/api'+path,{
    method,headers:{...(body ? {'Content-Type':'application/json'} : {}),Cookie:cookie,...headers},
    body:body ? JSON.stringify(body) : raw,
  });
  if (res.headers.has('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
  if (res.status !== expected) throw new Error(path+' HTTP '+res.status+' '+await res.text());
  return res;
}
async function waitFor(fn,label,timeout=20000) {
  const start = Date.now();
  do {
    const result = await fn();
    if (result) return result;
    await delay(150);
  } while(Date.now()-start<timeout);
  throw new Error('Timeout '+label);
}

const state = await (await api('/session')).json();
await api(state.initialized?'/login':'/setup',{body:{username:'test-admin',password}});
const credentials = () => ({id:'edge-'+randomBytes(16).toString('hex'), secret:randomBytes(32).toString('base64url')});
const a=credentials(),b=credentials();
const clients=[];
async function connect(identity) {
  const client=mqtt.connect(mqttUrl,{clientId:identity.id,username:identity.id,password:identity.secret,reconnectPeriod:0,connectTimeout:5000});
  clients.push(client);
  const deliveries=[];
  client.on('message',(topic,buffer)=>deliveries.push({topic,value:JSON.parse(buffer.toString())}));
  await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('MQTT connection timed out')),6500);
    client.once('connect',()=>{clearTimeout(timer);resolve();});
    client.once('error',e=>{clearTimeout(timer);reject(e);});
    client.once('close',()=>{clearTimeout(timer);reject(new Error('MQTT connection closed'));});
  });
  return {
    client,deliveries,subscribe:(name)=>client.subscribeAsync('yolo-flow/edge/'+identity.id+'/'+name,{qos:1}),
    publish:(name,body)=>client.publishAsync('yolo-flow/edge/'+identity.id+'/'+name,JSON.stringify(body),{qos:1}),
  };
}

async function verifyDeployment(edgeId, client, profile) {
  const {defaults} = await import('../dist/server/contracts/index.js');
  const models = (await (await api('/models')).json()).filter(model=>model.profile===profile);
  const base = models.find(model=>model.state==='IMPORTED');
  const candidate = models.find(model=>model.base_version===base?.version_id);
  assert(base&&candidate,'先执行该检测方案的 Worker 集成测试');
  const station = 'deployment-check';
  const target = async ()=>{
    const edge = await (await api('/edges/'+edgeId+'/config')).json();
    return edge.stations.find(row=>row.station_id===station);
  };
  async function applied() {
    const cfg = await target();
    await client.publish('status',{online:true,stations:[{station_id:station,config_version:cfg.config_version,
      model_version:cfg.model_version,device:'CPU',state:'RUNNING'}]});
    await waitFor(async ()=>(await target()).applied?.config_version===cfg.config_version,'Edge applied configuration');
  }
  const request = {edge_id:edgeId,station_id:station,model_version:candidate.version_id};
  const issue = (action,expected=202)=>api('/deployments',{body:{...request,action},expected});
  async function command(action) {
    const {id} = await (await issue(action)).json();
    return (await waitFor(()=>client.deliveries.find(row=>row.value.command_id===id&&row.topic.endsWith('/command')),action)).value;
  }
  const complete = (cmd,state,details={})=>client.publish('ack',{command_id:cmd.command_id,model_version:cmd.model_version,state,details});
  async function state(cmd, expected) {
    await waitFor(async ()=>{
      const rows = await (await api('/deployments')).json();
      return rows.some(row=>row.id===cmd.command_id&&row.state===expected);
    },expected);
  }
  await client.subscribe('command');
  await api('/edges/'+edgeId+'/stations/'+station,{method:'PUT',body:{
    ...defaults(station),profile,enabled:true,model_version:base.version_id,
  }});
  await applied();
  await issue('ACTIVATE',409);
  const shadow = await command('SHADOW');
  await complete(shadow,'RUNNING');
  await state(shadow,'RUNNING');
  // 模拟满足时间和性能条件的 Edge 回执，验证 Centre 的发布状态机。
  await complete(shadow,'PASSED',{elapsed_seconds:86400,samples:100,p95_ms:25});
  await state(shadow,'PASSED');
  const activate = await command('ACTIVATE');
  await complete(activate,'SUCCEEDED');
  await state(activate,'SUCCEEDED');
  assert.equal((await target()).model_version,candidate.version_id);
  await applied();
  const rollback = await command('ROLLBACK');
  assert.equal(rollback.model_version,base.version_id);
  await complete(rollback,'SUCCEEDED');
  await state(rollback,'SUCCEEDED');
  assert.equal((await target()).model_version,base.version_id);
  console.log('Centre e2e: 黄金集门槛、影子回执门槛、发布和回滚状态通过');
}

try {
  const [first,second]=await Promise.all([connect(a),connect(b)]);
  await Promise.all(['receipt','config'].map((name)=>first.subscribe(name)));
  await second.subscribe('receipt');
  const nodeRows = await (await api('/edges')).json();
  assert(nodeRows.some(n=>n.edge_id===a.id));
  assert(nodeRows.some(n=>n.edge_id===b.id));
  const grants = await second.client.subscribeAsync('yolo-flow/edge/'+a.id+'/config',{qos:1}).catch(()=>[]);
  assert(grants.every(grant=>grant.qos===128));
  const availableConfig = await waitFor(()=>first.deliveries.find(e=>e.topic.endsWith('/config')),'config');
  assert.equal(availableConfig.value.device,'CPU');

  const profile = process.env.YOLO_TEST_PROFILE;
  let configVersion = 0;
  if (profile) {
    const {defaults} = await import('../dist/server/contracts/index.js');
    const configured = await api('/edges/'+a.id+'/stations/e2e-line',{
      method:'PUT',body:{...defaults('e2e-line'),profile},
    });
    configVersion = (await configured.json()).version;
  }
  const fields = {
    edge_id:a.id,station_id:'e2e-line',work_mode:'DISCRETE',workpiece_id:'part1',inspection_id:'i1',
    event_id:'e1',model_version:'demo',config_version:configVersion,has_defect:false,
    capture_time:new Date(Date.now()-250).toISOString(),timestamp:new Date().toISOString(),
  };
  await first.publish('inspection',fields);
  await first.publish('inspection',{...fields,replayed:true});
  const normalAck = await waitFor(()=>first.deliveries.find(e=>e.value.event_id==='e1'),'normal receipt');
  assert.equal(normalAck.value.status,'RECEIVED');
  assert.equal(normalAck.value.upload_path,undefined);
  assert.equal(second.deliveries.some(m=>m.value.event_id==='e1'),false);
  const normalImage = '/edge/images/i1/f1';
  const auth = {Authorization:'Edge '+a.id+':'+a.secret,'Content-Type':'application/octet-stream'};
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAK0lEQVR4nGNI7d1KU8QwasGoBaMWjFowasGoBaMWjFowasGoBaMW9A4RCwDlLpxboPgYuAAAAABJRU5ErkJggg==','base64');
  await api(normalImage,{method:'PUT',headers:auth,raw:png,expected:404});

  const problem={...fields,inspection_id:'i2',event_id:'e2',has_defect:true,frame_id:'f2',image_width:32,image_height:32,
    detections:[{class_id:1,class_name:'scratch',confidence:.51,bbox_xyxy:[3,5,27,21]}]};
  problem.additional_frames=[{frame_id:'f3',image_width:32,image_height:32,capture_time:fields.capture_time,
    detections:problem.detections}];
  await first.publish('inspection',problem);
  const problemAck = await waitFor(()=>first.deliveries.find(e=>e.value.event_id==='e2'),'problem receipt');
  const records=await (await api('/inspections?review=true')).json();
  const record=records.find(p=>p.event.edge_id===a.id&&p.event.inspection_id==='i2');
  assert(record);
  if (profile) assert.equal(record.profile,profile);
  await api('/inspections/'+record.id+'/review',{method:'PUT',body:{labels:[],confirm_empty:true},expected:409});
  const imagePath = problemAck.value.upload_path.slice(4);
  await api(imagePath,{method:'PUT',headers:{...auth,Authorization:'Edge '+b.id+':'+b.secret},raw:png,expected:404});
  const partial = await (await api(imagePath,{method:'PUT',headers:auth,raw:png})).json();
  assert.equal(partial.status,'RECEIVED');
  await api('/inspections/'+record.id+'/review',{method:'PUT',body:{labels:[],confirm_empty:true},expected:409});
  const complete=await (await api(partial.upload_path.slice(4),{method:'PUT',headers:auth,raw:png})).json();
  assert.equal(complete.status,'ARCHIVED');
  const duplicate=await (await api(imagePath,{method:'PUT',headers:auth,raw:png})).json();
  assert.equal(duplicate.status,'ARCHIVED');
  const photo = await api('/inspections/'+record.id+'/image');
  assert.deepEqual(Buffer.from(await photo.arrayBuffer()),png);
  const labels = [{class_id:1,bbox_xyxy:[3,5,27,21]}];
  await api('/inspections/'+record.id+'/review',{method:'PUT',body:{priority:true,labels}});
  await api('/inspections/'+record.id+'/review',{method:'PUT',body:{frame_id:'f3',labels}});
  const finished = await (await api('/overview')).json();
  const rollup = finished.stations.find(r=>r.edge_id===a.id);
  assert.equal(Number(rollup.normal_count),1);
  assert.equal(Number(rollup.problem_count),1);
  const samples = await (await api('/training/samples')).json();
  assert(samples.some(r=>r.profile===record.profile&&r.kind==='REVIEWED'&&Number(r.priority_count)>=1));
  const audits=await (await api('/audit')).json();
  assert(audits.some(x=>x.action==='edge_register'&&x.actor===a.id));
  const unauth = await fetch(origin+'/api/inspections');
  assert.equal(unauth.status,401);
  console.log('Centre e2e: 2 Edge 节点自动接入、主题隔离、MQTT 重投、正常件拒绝归档、问题件 MinIO 归档、核查和授权通过');
  if (process.env.YOLO_TEST_DEPLOY_PROFILE) {
    await verifyDeployment(a.id,first,process.env.YOLO_TEST_DEPLOY_PROFILE);
  }
} finally {
  await Promise.all(clients.map(c=>c.endAsync(true)));
}
