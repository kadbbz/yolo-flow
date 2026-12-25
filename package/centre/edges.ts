import { z } from 'zod';
import { type Pool } from 'mysql2/promise';
import type { Request } from 'express';
import { device, id, stationConfig } from '../contracts/index.js';
import { audit, HttpError, sql, transact, type Row } from './db.js';
import { equal } from './auth.js';
import { sha256 } from './storage.js';

export type Send = (topic: string, body: unknown, retain?: boolean) => Promise<void>;
const enrolmentId = /^edge-[a-f0-9]{32}$/;
const secretPattern = /^[\w-]{43}$/;

export async function verifyEdge(db: Pool,id: string,secret: string) {
  if (!enrolmentId.test(id) || !secretPattern.test(secret)) return false;
  const [row] = await sql(db,'SELECT credential_hash FROM edge_node WHERE edge_id=?',[id]);
  return typeof row?.credential_hash === 'string' && equal(sha256(secret),row.credential_hash);
}

export function edgeAuth(db: Pool) {
  return async (req: Request) => {
    const [,edgeId='',secret=''] = /^Edge ([^:]+):(.+)$/.exec(req.headers.authorization ?? '') ?? [];
    if (!await verifyEdge(db,edgeId,secret)) throw new HttpError(401,'Edge 身份无效');
    return edgeId;
  };
}

export async function register(db: Pool,edgeId: string,secret: string,source: string) {
  if (!enrolmentId.test(edgeId) || !secretPattern.test(secret)) return false;
  return transact(db,async (tx) => {
    const [created] = await tx.execute('INSERT IGNORE INTO edge_node (edge_id,credential_hash,connection_source) VALUES (?,?,?)',[edgeId,sha256(secret),source]);
    const [row] = await sql(tx,'SELECT credential_hash FROM edge_node WHERE edge_id=? FOR UPDATE',[edgeId]);
    if (!equal(String(row?.credential_hash),sha256(secret))) {
      await audit(tx,edgeId,'edge_identity_conflict',edgeId,{source});
      return false;
    }
    const first = 'affectedRows' in created && created.affectedRows === 1;
    await tx.execute('UPDATE edge_node SET connected=TRUE,last_seen=UTC_TIMESTAMP(3),connection_source=? WHERE edge_id=?',[source,edgeId]);
    await audit(tx,edgeId,first?'edge_register':'edge_reconnect',edgeId,{source});
    return true;
  });
}

export async function targetConfig(db: Pool,edgeId: string) {
  const [target] = await sql(db,'SELECT device,version FROM edge_node WHERE edge_id=?',[edgeId]);
  if (!target) throw new HttpError(404,'Edge 不存在');
  const stations = await sql(db,
    'SELECT s.config,s.version,s.applied,m.sha256 AS model_sha256 FROM station s LEFT JOIN model_version_registry m ON m.version_id=JSON_UNQUOTE(JSON_EXTRACT(s.config,\'$.model_version\')) WHERE s.edge_id=? ORDER BY s.station_id',
    [edgeId]);
  return {
    ...target,public_url:process.env.CENTRE_PUBLIC_URL || null,http_port:Number(process.env.PUBLIC_HTTP_PORT ?? 8080),
    stations:stations.map((s)=>({
      ...s.config as object,config_version:s.version,applied:s.applied,model_sha256:s.model_sha256 ?? null,
    })),
  };
}

export async function sendConfig(db: Pool, send: Send, edgeId: string) {
  await send('yolo-flow/edge/'+edgeId+'/config',await targetConfig(db,edgeId),true);
}

export async function updateDevice(db: Pool,edgeId: string,input: unknown,actor: string) {
  const compute = device.parse(input);
  await transact(db,async (tx)=>{
    const [old] = await sql(tx,'SELECT device FROM edge_node WHERE edge_id=? FOR UPDATE',[edgeId]);
    if (!old) throw new HttpError(404,'Edge 不存在');
    await tx.execute('UPDATE edge_node SET device=?,version=version+1 WHERE edge_id=?',[compute,edgeId]);
    await audit(tx,actor,'device_config',edgeId,{before:old.device,after:compute});
  });
}

export async function updateStation(db: Pool,edgeId: string,stationId: string,input:unknown,actor:string) {
  const cfg = stationConfig.parse(input);
  if (id.parse(stationId) !== cfg.station_id) throw new HttpError(422,'工位标识不一致');
  return transact(db,async (tx)=>{
    const [edge] = await sql(tx,'SELECT version FROM edge_node WHERE edge_id=? FOR UPDATE',[edgeId]);
    if (!edge) throw new HttpError(404,'Edge 不存在');
    const [release] = await sql(tx,"SELECT id FROM deployment WHERE edge_id=? AND station_id=? AND state IN ('QUEUED','RUNNING') AND expires_at>UTC_TIMESTAMP(3) LIMIT 1",[edgeId,stationId]);
    if (release) throw new HttpError(409,'工位有执行中的模型发布指令');
    const [prior] = await sql(tx,'SELECT config FROM station WHERE edge_id=? AND station_id=?',[edgeId,stationId]);
    const old = prior?.config as typeof cfg | undefined;
    if (cfg.model_version) {
      const [model] = await sql(tx,'SELECT profile,state FROM model_version_registry WHERE version_id=?',[cfg.model_version]);
      if (model?.profile !== cfg.profile) throw new HttpError(422,'请选择当前检测方案的模型');
      if (old?.model_version && old.model_version !== cfg.model_version && old.enabled) {
        throw new HttpError(409,'已启用工位的模型变更请通过发布或回滚执行');
      }
      if (cfg.model_version !== old?.model_version && model.state === 'CANDIDATE') {
        throw new HttpError(409,'候选模型应通过评测及影子验证后发布');
      }
    }
    if (old?.model_version && old.enabled && !cfg.model_version) throw new HttpError(409,'请先停用工位');
    if (old?.enabled && old.work_mode === 'CONTINUOUS' && cfg.work_mode === 'CONTINUOUS'
      && old.batch_id === cfg.batch_id && (old.step !== cfg.step || old.fov !== cfg.fov || old.origin !== cfg.origin
        || old.position_source !== cfg.position_source || old.mm_per_px !== cfg.mm_per_px
        || (old.encoder_axis??'ALONG_MOTION') !== cfg.encoder_axis
        || JSON.stringify([old.direction,old.band,old.texture_roi]) !== JSON.stringify([cfg.direction,cfg.band,cfg.texture_roi]))) {
      throw new HttpError(422,'更换里程标定或步长时，请设置新的批次 ID');
    }
    const version = Number(edge.version) + 1;
    const configJson = JSON.stringify(cfg);
    await tx.execute('UPDATE edge_node SET version=? WHERE edge_id=?',[version,edgeId]);
    await tx.execute('INSERT INTO station (edge_id,station_id,version,config) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE version=?,config=?',
      [edgeId,stationId,version,configJson,version,configJson]);
    await tx.execute('INSERT INTO station_revision (edge_id,station_id,version,config) VALUES (?,?,?,?)',[edgeId,stationId,version,configJson]);
    const safeConfig = (value: typeof cfg | undefined) => value ? {...value,source_uri: value.source_uri ? '已设置' : ''} : null;
    await audit(tx,actor,'station_config',edgeId+'/'+stationId,{version,before:safeConfig(old),after:safeConfig(cfg)});
    return version;
  });
}

export const edgeStatus = z.object({
  software_version:z.string().max(30).optional(), online:z.boolean().optional(),
  gpu:z.boolean().optional(), device:device.optional(), pending:z.int().min(0).optional(),
  disk_percent:z.number().min(0).max(100).optional(), stations:z.array(z.object({
    station_id:id, config_version:z.int().min(0), state:z.string().max(30),
    model_version:id.nullable().optional(), device:device.optional(), message:z.string().max(600).optional(),
  })).max(200).optional(),
});

export async function updateStatus(db: Pool,edgeId: string,input: unknown) {
  const status = edgeStatus.parse(input);
  await db.execute('UPDATE edge_node SET last_seen=UTC_TIMESTAMP(3),status=? WHERE edge_id=?',[JSON.stringify(status),edgeId]);
  for (const info of status.stations ?? []) {
    await db.execute('UPDATE station SET applied=? WHERE edge_id=? AND station_id=?',
      [JSON.stringify(info),edgeId,info.station_id]);
  }
}

export async function listedEdges(db: Pool) {
  return sql<Row>(db, 'SELECT edge_id,device,version,status,last_seen,created_at,connected AND TIMESTAMPDIFF(SECOND,last_seen,UTC_TIMESTAMP(3))<30 AS online FROM edge_node ORDER BY created_at DESC');
}
