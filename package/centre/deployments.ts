import { randomUUID } from 'node:crypto';
import type { Pool } from 'mysql2/promise';
import { Router } from 'express';
import { z } from 'zod';
import { id, type StationConfig } from '../contracts/index.js';
import { actorName, permit } from './auth.js';
import { audit, HttpError, sql, transact, type Row } from './db.js';
import { edgeAuth, sendConfig, type Send } from './edges.js';
import { Objects } from './storage.js';

const action = z.enum(['SHADOW','ACTIVATE','ROLLBACK']);
type Metric = {map50:number;recall:number};
type Version = Row & {version_id:string;profile:string;sha256:string;weights_url:string;metrics:Metric|null;golden_digest:string|null;state:string};
type Deployment = Row & {
  id:string; edge_id:string; station_id:string; model_version:string; previous_version:string | null;
  action:z.infer<typeof action>; state:string; expected_config:number; expires_at:Date; details:unknown;
};

export function gate(candidate:Metric, reference:Metric[]) {
  return reference.length>0 && candidate.map50 >= Math.max(...reference.map((m)=>m.map50))
    && candidate.recall >= Math.max(...reference.map((m)=>m.recall));
}

async function issue(db:Pool, send:Send, edgeId:string, commandId:string) {
  const [record] = await sql<Deployment & {sha256:string}>(db,
    'SELECT d.*,m.sha256 FROM deployment d JOIN model_version_registry m ON m.version_id=d.model_version WHERE d.id=? AND d.edge_id=?',
    [commandId,edgeId]);
  if (!record || (record.state !== 'QUEUED' && !(record.state==='RUNNING' && record.action==='SHADOW'))
    || record.expires_at.getTime() <= Date.now()) return;
  await send('yolo-flow/edge/'+edgeId+'/command',{
    command_id:record.id,action:record.action,station_id:record.station_id,expected_config:record.expected_config,
    model_version:record.model_version, model_sha256:record.sha256, expires_at:record.expires_at.toISOString(),
  });
}

export async function resendCommands(db:Pool,send:Send,edgeId:string) {
  const pending = await sql<Deployment>(db,"SELECT id FROM deployment WHERE edge_id=? AND (state='QUEUED' OR (state='RUNNING' AND action='SHADOW')) AND expires_at>UTC_TIMESTAMP(3) ORDER BY created_at",[edgeId]);
  for (const command of pending) await issue(db,send,edgeId,command.id);
}

const commandAck = z.object({
  command_id:z.uuid(), state:z.enum(['RUNNING','PASSED','SUCCEEDED','FAILED']),
  model_version:id, station_id:id.optional(), details:z.object({
    elapsed_seconds:z.number().min(0).optional(), samples:z.int().min(0).optional(),
    p95_ms:z.number().min(0).optional(), max_memory_mb:z.number().min(0).optional(),max_vram_mb:z.number().min(0).optional(),
    reason:z.string().max(600).optional(),
  }).optional(),
});
export async function applyAck(db:Pool,send:Send,edgeId:string,input:unknown) {
  const ack = commandAck.parse(input);
  const changed = await transact(db,async(tx)=>{
    const [edge] = await sql(tx,'SELECT version FROM edge_node WHERE edge_id=? FOR UPDATE',[edgeId]);
    const [command] = await sql<Deployment>(tx,'SELECT * FROM deployment WHERE id=? AND edge_id=? FOR UPDATE',[ack.command_id,edgeId]);
    if (!command || !['QUEUED','RUNNING'].includes(command.state) || command.model_version!==ack.model_version) return false;
    if (command.expires_at.getTime()<Date.now()) return false;
    const [station] = await sql(tx,'SELECT * FROM station WHERE edge_id=? AND station_id=? FOR UPDATE',[edgeId,command.station_id]);
    const cfg = station?.config as StationConfig | undefined;
    if (!cfg || station.version!==command.expected_config) throw new HttpError(409,'工位配置已变更');
    const state = ack.state;
    if (command.action === 'SHADOW') {
      if (state === 'SUCCEEDED') throw new HttpError(422,'影子验证需要评测回执');
      if (state === 'PASSED' && ((ack.details?.elapsed_seconds ?? 0) < 86400 || !ack.details?.samples
        || (ack.details.p95_ms ?? Infinity)>cfg.latency_ms)) throw new HttpError(422,'影子验证未覆盖所需运行时间或延迟要求');
    } else if (!['SUCCEEDED','FAILED'].includes(state)) {
      return false;
    }
    await tx.execute('UPDATE deployment SET state=?,details=? WHERE id=?',[state,JSON.stringify(ack.details ?? {}),command.id]);
    await audit(tx,edgeId,'deployment_'+state.toLowerCase(),command.id,ack);
    if (state !== 'SUCCEEDED') return false;
    const version = Number(edge.version)+1;
    const target = JSON.stringify({...cfg,model_version:command.model_version});
    await tx.execute('UPDATE edge_node SET version=? WHERE edge_id=?',[version,edgeId]);
    await tx.execute('UPDATE station SET version=?,config=? WHERE edge_id=? AND station_id=?',[version,target,edgeId,command.station_id]);
    await tx.execute('INSERT INTO station_revision (edge_id,station_id,version,config) VALUES (?,?,?,?)',[edgeId,command.station_id,version,target]);
    if (command.action === 'ACTIVATE') await tx.execute("UPDATE model_version_registry SET state='APPROVED' WHERE version_id=?",[command.model_version]);
    return true;
  });
  if (changed) await sendConfig(db,send,edgeId);
  await send('yolo-flow/edge/'+edgeId+'/receipt',{
    status:'ACK_RECORDED',command_id:ack.command_id,state:ack.state,
  });
}

export function deploymentRoutes(db:Pool,objects:Objects,send:Send) {
  const router = Router();
  const authEdge = edgeAuth(db);
  router.get('/deployments',permit(db),async(_req,res)=>{
    res.json(await sql(db,'SELECT * FROM deployment ORDER BY created_at DESC LIMIT 100'));
  });
  router.post('/deployments',permit(db,'publisher'),async(req,res)=>{
    const body = z.object({edge_id:id,station_id:id,model_version:id.optional(),action}).parse(req.body);
    const commandId = randomUUID();
    await transact(db,async(tx)=>{
      const [station] = await sql(tx,'SELECT config,version,applied FROM station WHERE edge_id=? AND station_id=? FOR UPDATE',[body.edge_id,body.station_id]);
      if (!station) throw new HttpError(404,'工位不存在');
      const cfg = station.config as StationConfig;
      if (!cfg.enabled || !cfg.model_version) throw new HttpError(409,'工位须先启用基准模型');
      if ((station.applied as {config_version?:number}|null)?.config_version !== station.version) throw new HttpError(409,'请等待目标 Edge 确认配置');
      let version = body.model_version;
      if (body.action === 'ROLLBACK') {
        const [last] = await sql<Deployment>(tx,"SELECT previous_version FROM deployment WHERE edge_id=? AND station_id=? AND model_version=? AND action='ACTIVATE' AND state='SUCCEEDED' ORDER BY created_at DESC LIMIT 1",[body.edge_id,body.station_id,cfg.model_version]);
        version = last?.previous_version ?? undefined;
      }
      if (!version || version === cfg.model_version) throw new HttpError(409,'没有可用的目标版本');
      const [model] = await sql<Version>(tx,'SELECT * FROM model_version_registry WHERE version_id=? AND profile=?',[version,cfg.profile]);
      if (!model) throw new HttpError(422,'模型与工位检测方案不匹配');
      if (body.action !== 'ROLLBACK') {
        const baselines = await sql<Version>(tx,"SELECT version_id,metrics FROM model_version_registry WHERE profile=? AND golden_digest=? AND (version_id=? OR state='APPROVED') AND version_id<>? AND metrics IS NOT NULL",
          [cfg.profile,model.golden_digest,cfg.model_version,model.version_id]);
        if (!model.metrics || !baselines.some((row)=>row.version_id===cfg.model_version)
          || !gate(model.metrics,baselines.flatMap((row)=>row.metrics?[row.metrics]:[]))) {
          throw new HttpError(409,'候选模型未达到黄金集发布门槛');
        }
        if (body.action === 'ACTIVATE') {
          const [shadow] = await sql(tx,"SELECT id FROM deployment WHERE edge_id=? AND station_id=? AND model_version=? AND expected_config=? AND action='SHADOW' AND state='PASSED' ORDER BY created_at DESC LIMIT 1",
            [body.edge_id,body.station_id,version,station.version]);
          if (!shadow) throw new HttpError(409,'目标工位尚未完成影子验证');
        }
      }
      const [running] = await sql(tx,"SELECT id FROM deployment WHERE edge_id=? AND station_id=? AND state IN ('QUEUED','RUNNING') AND expires_at>UTC_TIMESTAMP(3)",[body.edge_id,body.station_id]);
      if (running) throw new HttpError(409,'工位已有执行中的发布指令');
      const expires = new Date(Date.now()+(body.action==='SHADOW'?26*3600:15*60)*1000);
      await tx.execute("INSERT INTO deployment (id,edge_id,station_id,model_version,action,state,expected_config,previous_version,approved_by,expires_at) VALUES (?,?,?,?,?,'QUEUED',?,?,?,?)",
        [commandId,body.edge_id,body.station_id,version,body.action,station.version,cfg.model_version,actorName(res),expires]);
      await audit(tx,actorName(res),'deployment_'+body.action.toLowerCase(),commandId,{...body,model_version:version});
    });
    await issue(db,send,body.edge_id,commandId);
    res.status(202).json({id:commandId});
  });
  router.get('/edge/models/:version',async (req,res)=>{
    const edge = await authEdge(req), version = id.parse(req.params.version);
    const [model] = await sql<Version>(db,
      `SELECT weights_url,sha256 FROM model_version_registry m WHERE m.version_id=?
       AND (EXISTS (SELECT 1 FROM station s WHERE s.edge_id=? AND JSON_UNQUOTE(JSON_EXTRACT(s.config,'$.model_version'))=m.version_id)
       OR EXISTS (SELECT 1 FROM deployment d WHERE d.edge_id=? AND d.model_version=m.version_id AND (d.expires_at>UTC_TIMESTAMP(3) OR d.state='SUCCEEDED')))`,[version,edge,edge]);
    if (!model) throw new HttpError(404,'该 Edge 无可下载的模型');
    res.set('X-Model-Sha256',model.sha256);
    await objects.send(model.weights_url,res,'application/octet-stream');
  });
  return router;
}

export async function trimDeployments(db:Pool) {
  await db.execute("UPDATE deployment SET state='FAILED',details=JSON_OBJECT('reason','指令已过期') WHERE state IN ('QUEUED','RUNNING') AND expires_at<=UTC_TIMESTAMP(3)");
}
