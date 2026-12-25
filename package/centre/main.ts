import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import express, { type ErrorRequestHandler } from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { ZodError } from 'zod';
import { id } from '../contracts/index.js';
import { actorName, actorOf, authRoutes, permit } from './auth.js';
import { startBroker } from './broker.js';
import { HttpError, migrate, poolFromEnv, sql } from './db.js';
import { applyAck, deploymentRoutes, resendCommands, trimDeployments } from './deployments.js';
import { listedEdges, sendConfig, targetConfig, updateDevice, updateStation, updateStatus, type Send } from './edges.js';
import { inspectionRoutes, recordAlert, recordInspection } from './inspections.js';
import { Objects } from './storage.js';
import { autoTraining, trainingRoutes } from './training.js';

async function workerToken() {
  const file = process.env.WORKER_TOKEN_FILE ?? resolve('.local','worker-token');
  await mkdir(dirname(file),{recursive:true});
  try {
    await writeFile(file,randomBytes(32).toString('base64url'),{flag:'wx',mode:0o600});
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  return (await readFile(file,'utf8')).trim();
}

async function untilReady(name:string, task:()=>Promise<void>) {
  for (let i=0;;i++) {
    try { await task(); return; }
    catch (err) {
      if (i >= 29) throw err;
      if (i % 5 === 0) console.log(name,'尚未就绪',(err as NodeJS.ErrnoException).code ?? (err as Error).name);
      await delay(2000);
    }
  }
}

const db = poolFromEnv(), objects = new Objects();
await untilReady('MySQL',()=>migrate(db));
await untilReady('MinIO',()=>objects.init());
const secret = await workerToken();
const sockets = new WebSocketServer({noServer:true,maxPayload:4096});
const notify = () => {
  for (const client of sockets.clients) {
    if (client.readyState === WebSocket.OPEN && client.bufferedAmount < 65536) client.send('refresh');
  }
};
const runtime = await startBroker(db,secret,async (edgeId,kind,input,send)=>{
  if (kind === 'status' || kind === 'heartbeat') {
    await updateStatus(db,edgeId,input);
    if (kind === 'status') {
      await sendConfig(db,send,edgeId);
      await resendCommands(db,send,edgeId);
    }
  } else if (kind === 'inspection') {
    if (!await recordInspection(db,edgeId,input,send)) return;
  } else if (kind === 'alert') {
    await recordAlert(db,edgeId,input);
    const notice = input as {event_id:string};
    await send('yolo-flow/edge/'+edgeId+'/receipt',{status:'RECEIVED',event_id:notice.event_id});
  } else if (kind === 'ack') {
    await applyAck(db,send,edgeId,input);
  }
  notify();
});
const {send} = runtime;

const app = express();
app.disable('x-powered-by');
app.use((req,res,next)=>{
  res.set({'X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','Referrer-Policy':'same-origin'});
  if (req.path.startsWith('/api/')) res.set('Cache-Control','no-store');
  next();
});
app.use(express.json({limit:'2mb'}));
app.get('/healthz',async (_req,res)=>{
  await db.query('SELECT 1');
  res.json({ok:true});
});
app.use('/api',authRoutes(db));
app.use('/api',inspectionRoutes(db,objects,send,notify));
app.use('/api',trainingRoutes(db,objects,send,secret,notify));
app.use('/api',deploymentRoutes(db,objects,send));
app.get('/api/edges',permit(db),async (_req,res)=>{res.json(await listedEdges(db));});
app.get('/api/edges/:edge/config',permit(db,'operator','publisher'),async(req,res)=>{
  res.json(await targetConfig(db,id.parse(req.params.edge)));
});
app.put('/api/edges/:edge/device',permit(db,'operator'),async(req,res)=>{
  const edge = id.parse(req.params.edge);
  await updateDevice(db,edge,req.body?.device,actorName(res));
  await sendConfig(db,send,edge);
  notify();
  res.json({ok:true});
});
app.put('/api/edges/:edge/stations/:station',permit(db,'operator'),async(req,res)=>{
  const edge = id.parse(req.params.edge);
  const version = await updateStation(db,edge,id.parse(req.params.station),req.body,actorName(res));
  await sendConfig(db,send,edge);
  notify();
  res.json({version});
});
app.get('/api/audit',permit(db,'operator','publisher'),async(_req,res)=>{
  res.json(await sql(db,'SELECT * FROM audit_log ORDER BY id DESC LIMIT 100'));
});
app.use('/api',(_req,res)=>{res.status(404).json({message:'接口不存在'});});
app.use(express.static(process.env.UI_DIR ?? resolve('dist','console')));
const errors:ErrorRequestHandler = (err,_req,res,_next)=>{
  if (res.headersSent) {res.end();return;}
  if (err instanceof ZodError) {
    res.status(422).json({message:err.issues.map((i)=>i.path.join('.')+' '+i.message).join(' / ')});
  } else if (err instanceof HttpError) res.status(err.status).json({message:err.message});
  else if (err instanceof SyntaxError) res.status(400).json({message:'请求数据格式错误'});
  else if (err.code === 'ER_DUP_ENTRY') res.status(409).json({message:'记录已存在'});
  else if (err.status === 413) res.status(413).json({message:'文件超过大小限制'});
  else {
    console.error('Centre',err.message);
    res.status(500).json({message:'Centre 暂时无法处理请求'});
  }
};
app.use(errors);

const server = createServer(app);
server.on('upgrade',(request,socket,head)=>{
  if (request.url !== '/live') {socket.destroy();return;}
  const host = request.headers.host;
  const origin = request.headers.origin;
  try {
    if (origin && new URL(origin).host !== host) {socket.destroy();return;}
  } catch {
    socket.destroy();return;
  }
  void actorOf(db,request).then((user)=>{
    if (!user) {socket.destroy();return;}
    sockets.handleUpgrade(request,socket,head,(s)=>sockets.emit('connection',s,request));
  }).catch(()=>socket.destroy());
});
server.listen(Number(process.env.PORT ?? 8080),'0.0.0.0',()=>console.log('YOLO flow Centre ready'));
let scheduling = false;
const timer = setInterval(()=>{
  if (scheduling) return;
  scheduling = true;
  void trimDeployments(db).then(()=>autoTraining(db,objects,send)).catch(console.error).finally(()=>{scheduling=false;});
},30000);
function shutdown() {
  clearInterval(timer);
  for (const socket of sockets.clients) socket.terminate();
  sockets.close();
  server.close();
  runtime.close();
  void db.end();
}
process.on('SIGTERM',shutdown);
process.on('SIGINT',shutdown);
