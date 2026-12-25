import { randomUUID } from 'node:crypto';
import { raw, Router, type Request } from 'express';
import { z } from 'zod';
import type { Pool, ResultSetHeader } from 'mysql2/promise';
import { defaultTraining, id, trainSettings } from '../contracts/index.js';
import { actorName, equal, permit } from './auth.js';
import { audit, HttpError, sql, transact, type Queryable, type Row } from './db.js';
import type { Send } from './edges.js';
import { imageType, Objects, sha256 } from './storage.js';

type Sample = Row & {id:string; image_path:string; label_path:string; image_hash:string;kind:string;priority?:number;sample_weight?:number};
type Snapshot = {
  train:Sample[]; golden:Sample[]; golden_digest:string;
  class_names:string[]; critical_classes:number[]; new_count:number; historical_count:number;
};
type Job = Row & {
  id:string; status:string; lease:string; profile:string; base_version:string; attempts:number;
  snapshot:Snapshot; training_settings:typeof defaultTraining; artifact_sha256:string|null;
};
type Model = Row & {
  version_id:string; profile:string; weights_url:string; sha256:string; class_names:string[];
  metrics:{map50:number;recall:number}|null; golden_digest:string|null; state:string;
};

export const metrics = z.object({
  map50:z.number().min(0).max(1),recall:z.number().min(0).max(1),
  images:z.int().positive(), critical_classes:z.array(z.int().nonnegative()),
});
const modelMetadata = z.object({
  profile:id,version_id:id,class_names:z.array(z.string().min(1).max(100)).min(1).max(512),
});
const requestShape = z.object({profile:id,base_version:id,critical_classes:z.array(z.int().nonnegative()).max(512).optional()});
const maxImageBytes = 25 * 1024 * 1024;

export function parseLabelText(source: string) {
  const lines = source.trim() ? source.trim().split(/\r?\n/) : [];
  if (lines.length > 2000) throw new HttpError(422,'标注超过 2000 行');
  return lines.map((line)=>{
    const fields = line.trim().split(/\s+/);
    if (fields.length !== 5 || !/^\d+$/.test(fields[0])) throw new HttpError(422,'标签必须符合 YOLO 格式');
    const [cls,x,y,w,h] = fields.map(Number);
    if (cls > 4095 || ![x,y,w,h].every(Number.isFinite) || x<0 || y<0 || w<=0 || h<=0
      || x-w/2 < -1e-7 || x+w/2 > 1.0000001 || y-h/2 < -1e-7 || y+h/2 > 1.0000001) {
      throw new HttpError(422,'YOLO 标签坐标超出原图');
    }
    return [cls,x,y,w,h].join(' ');
  }).join('\n');
}

async function form(req:Request) {
  const contentType = req.headers['content-type'] ?? '';
  if (!Buffer.isBuffer(req.body) || !contentType.startsWith('multipart/form-data')) throw new HttpError(415,'请上传表单文件');
  try {
    return await new Request('http://localhost/upload',{method:'POST',headers:{'Content-Type':contentType},body:new Uint8Array(req.body)}).formData();
  } catch {
    throw new HttpError(422,'无法读取上传表单');
  }
}

async function setting(db: Queryable) {
  const [row] = await sql(db,"SELECT value FROM system_setting WHERE name='training'");
  return row?.value ? trainSettings.parse(row.value) : defaultTraining;
}

export function planSamples(reviewed: Sample[], historical: Sample[], golden: Sample[], historyRatio: number) {
  const forbidden = new Set(golden.map((s)=>s.image_hash));
  const fresh = reviewed.filter((s)=>!forbidden.has(s.image_hash));
  const seen = new Set(fresh.map((s)=>s.image_hash));
  const replay = historical.filter((s)=>{
    if (seen.has(s.image_hash) || forbidden.has(s.image_hash)) return false;
    seen.add(s.image_hash);
    return true;
  });
  return { fresh, replay: fresh.length ? replay.slice(0,Math.ceil(fresh.length*historyRatio)) : replay };
}

async function createJob(db:Pool, objects:Objects, input:z.infer<typeof requestShape>, actor:string) {
  return transact(db,async(tx)=>{
    const group = sha256(input.profile).slice(0,32);
    const goldenKey = 'golden:'+group;
    await tx.execute('INSERT INTO system_setting (name,value) VALUES (?,\'true\') ON DUPLICATE KEY UPDATE name=name',['job-lock:'+group]);
    const [active] = await sql(tx,"SELECT id FROM training_job WHERE profile=? AND status IN ('QUEUED','RUNNING') LIMIT 1",[input.profile]);
    if (active) throw new HttpError(409,'该方案已有训练任务');
    const [base] = await sql<Model>(tx,'SELECT version_id,profile,class_names FROM model_version_registry WHERE version_id=?',
      [input.base_version]);
    if (!base || base.profile !== input.profile) throw new HttpError(422,'请选择同一方案下的基础模型');
    const options = await setting(tx);
    const [previous] = await sql(tx,"SELECT MAX(created_at) last_job FROM training_job WHERE profile=? AND status='SUCCEEDED'",[input.profile]);
    const items = await sql<Sample>(tx,
      'SELECT s.*,(p.sample_id IS NOT NULL) AS priority FROM sample s LEFT JOIN priority_sample p ON p.sample_id=s.id WHERE profile=? ORDER BY s.kind=\'GOLDEN\' DESC,created_at DESC,id LIMIT 20000',[input.profile]);
    const last = previous.last_job instanceof Date ? previous.last_job : new Date(0);
    const newBatch = items.filter((r)=>r.kind === 'REVIEWED' && r.created_at instanceof Date && r.created_at > last);
    const history = items.filter((r)=>r.kind === 'HISTORY' || r.kind === 'REVIEWED' && !newBatch.includes(r));
    const golden = items.filter((r)=>r.kind === 'GOLDEN').sort((a,b)=>a.id.localeCompare(b.id));
    const {fresh,replay} = planSamples(newBatch,history,golden,options.new_to_history);
    if (!golden.length || !(fresh.length+replay.length)) throw new HttpError(422,'需导入训练样本及独立的黄金评测样本');
    const sealed = JSON.stringify(golden.map((g)=>g.id));
    const [saved] = await sql(tx,'SELECT value FROM system_setting WHERE name=?',[goldenKey]);
    if (saved && JSON.stringify(saved.value)!==sealed) throw new HttpError(409,'黄金评测集与已封存清单不一致');
    if (!saved) await tx.execute('INSERT INTO system_setting (name,value) VALUES (?,?)',[goldenKey,sealed]);
    const critical = [...new Set(input.critical_classes?.length ? input.critical_classes : base.class_names.map((_,i)=>i))].sort((a,b)=>a-b);
    if (critical.some((i)=>i>=base.class_names.length)) throw new HttpError(422,'核心类别超出基础模型类别范围');
    const digest = sha256(JSON.stringify([golden.map((g)=>[g.image_hash,g.label_path]),base.class_names,critical]));
    const snapshot: Snapshot = {
      train:[...fresh,...replay].map((item)=>({...item,sample_weight:item.priority?options.p0_weight:1})),
      golden,golden_digest:digest,class_names:base.class_names,critical_classes:critical,
      new_count:fresh.length,historical_count:replay.length,
    };
    const jobId = randomUUID();
    await objects.put('snapshots/'+jobId+'.json',JSON.stringify(snapshot),'application/json');
    await tx.execute("INSERT INTO training_job (id,profile,base_version,training_settings,snapshot,status) VALUES (?,?,?,?,?,'QUEUED')",
      [jobId,input.profile,input.base_version,JSON.stringify(options),JSON.stringify(snapshot)]);
    await audit(tx,actor,'train_create',jobId,{profile:input.profile,device:options.device,new_count:fresh.length,historical_count:replay.length});
    return jobId;
  });
}

export async function autoTraining(db:Pool,objects:Objects,send:Send) {
  const options = await setting(db);
  if (!options.auto_samples && !options.auto_p0_samples) return;
  const eligible = await sql(db,`SELECT s.profile FROM sample s LEFT JOIN priority_sample p ON p.sample_id=s.id WHERE s.kind='REVIEWED'
    AND s.created_at > COALESCE((SELECT MAX(j.created_at) FROM training_job j WHERE j.profile=s.profile),'1970-01-01 00:00:00')
    GROUP BY s.profile HAVING (? > 0 AND COUNT(*) >= ?) OR (? > 0 AND COUNT(p.sample_id) >= ?)`,
    [options.auto_samples,options.auto_samples,options.auto_p0_samples,options.auto_p0_samples]);
  for (const p of eligible) {
    const [base] = await sql(db,"SELECT version_id FROM model_version_registry WHERE profile=? AND state IN ('IMPORTED','APPROVED') ORDER BY state='APPROVED' DESC,created_at DESC LIMIT 1",[p.profile]);
    if (!base) continue;
    try {
      const [last]=await sql(db,"SELECT snapshot FROM training_job WHERE profile=? AND status='SUCCEEDED' ORDER BY created_at DESC LIMIT 1",[p.profile]);
      const jobId = await createJob(db,objects,requestShape.parse({
        profile:p.profile,base_version:base.version_id,critical_classes:(last?.snapshot as Snapshot|undefined)?.critical_classes,
      }),'system');
      await send('yolo-flow/training/jobs',{job_id:jobId});
    } catch (err) {
      if (!(err instanceof HttpError) || err.status >= 500) throw err;
    }
  }
}

export function trainingRoutes(db:Pool,objects:Objects,send:Send,workerSecret:string,notify:()=>void) {
  const router = Router();
  const importImage = raw({type:'multipart/form-data',limit:'26mb'});
  const importModel = raw({type:'multipart/form-data',limit:'250mb'});
  const weightBody = raw({type:'application/octet-stream',limit:'250mb'});

  router.get('/training/settings',permit(db),async (_req,res)=>{ res.json(await setting(db)); });
  router.put('/training/settings',permit(db,'trainer'),async (req,res)=>{
    const config = trainSettings.parse(req.body);
    await transact(db,async(tx)=>{
      const before = await setting(tx);
      await tx.execute("INSERT INTO system_setting (name,value) VALUES ('training',?) ON DUPLICATE KEY UPDATE value=?",
        [JSON.stringify(config),JSON.stringify(config)]);
      await audit(tx,actorName(res),'train_settings','centre',{before,after:config});
    });
    res.json(config);
  });
  router.get('/models',permit(db),async (_req,res)=>{
    res.json(await sql(db,'SELECT version_id,profile,base_version,class_names,metrics,golden_digest,state,created_at FROM model_version_registry ORDER BY created_at DESC LIMIT 100'));
  });
  router.post('/models',permit(db,'publisher'),importModel,async (req,res)=>{
    const input = await form(req);
    const data = modelMetadata.parse(JSON.parse(String(input.get('metadata'))));
    const file = input.get('weights');
    if (!(file instanceof Blob) || !(file as File).name?.endsWith('.pt') || !file.size) throw new HttpError(422,'请选择 PyTorch .pt 权重');
    const bytes = Buffer.from(await file.arrayBuffer());
    const checksum = sha256(bytes);
    const path = 'models/'+data.version_id+'/'+checksum+'.pt';
    await transact(db,async(tx)=>{
      await tx.execute("INSERT INTO model_version_registry (version_id,profile,weights_url,sha256,class_names,state) VALUES (?,?,?,?,?,'IMPORTED')",
        [data.version_id,data.profile,path,checksum,JSON.stringify(data.class_names)]);
      await objects.put(path,bytes,'application/octet-stream');
      await audit(tx,actorName(res),'model_import',data.version_id,{profile:data.profile,sha256:checksum});
    });
    notify();
    res.status(201).json(data);
  });
  router.get('/training/samples',permit(db),async (_req,res)=>{
    res.json(await sql(db,'SELECT profile,kind,COUNT(*) AS count,COUNT(p.sample_id) AS priority_count FROM sample s LEFT JOIN priority_sample p ON p.sample_id=s.id GROUP BY profile,kind ORDER BY profile,kind'));
  });
  router.post('/training/samples',permit(db,'trainer'),importImage,async (req,res)=>{
    const input = await form(req);
    const profile = id.parse(input.get('profile'));
    const kind = z.enum(['HISTORY','GOLDEN']).parse(input.get('kind'));
    const file = input.get('image');
    const labelFile = input.get('label');
    if (!(file instanceof Blob) || file.size>maxImageBytes || !(labelFile instanceof Blob) || labelFile.size>300000) {
      throw new HttpError(422,'请提供图片和 YOLO 标签文件');
    }
    const bytes = Buffer.from(await file.arrayBuffer()), mime = imageType(bytes);
    const label = parseLabelText(await labelFile.text());
    const imageHash = sha256(bytes), sampleId = sha256(profile+'/'+imageHash);
    const key = 'samples/'+profile+'/'+imageHash;
    const imagePath = key+(mime==='image/jpeg'?'.jpg':'.png'),labelPath = key+'/'+sha256(label)+'.txt';
    await transact(db,async(tx)=>{
      const group = sha256(profile).slice(0,32);
      await tx.execute('INSERT INTO system_setting (name,value) VALUES (?,\'true\') ON DUPLICATE KEY UPDATE name=name',['job-lock:'+group]);
      const [existing] = await sql(tx,'SELECT kind,label_path FROM sample WHERE id=? FOR UPDATE',[sampleId]);
      if (existing) {
        if (existing.kind !== kind || existing.label_path !== labelPath) throw new HttpError(409,'同一图片已存在或已属于其他数据集');
        return;
      }
      if (kind==='GOLDEN' && (await sql(tx,'SELECT value FROM system_setting WHERE name=?',['golden:'+group])).length) {
        throw new HttpError(409,'该方案的黄金评测集已封存');
      }
      await tx.execute('INSERT INTO sample (id,profile,kind,image_hash,image_path,label_path) VALUES (?,?,?,?,?,?)',
        [sampleId,profile,kind,imageHash,imagePath,labelPath]);
      await objects.put(imagePath,bytes,mime);
      await objects.put(labelPath,label?label+'\n':'','text/plain');
      await audit(tx,actorName(res),'sample_import',sampleId,{profile,kind});
    });
    res.status(201).json({id:sampleId,kind});
  });
  router.get('/training/jobs',permit(db),async (_req,res)=>{
    res.json(await sql(db,'SELECT id,profile,base_version,training_settings,status,worker_id,attempts,failure,model_version,metrics,created_at,finished_at FROM training_job ORDER BY created_at DESC LIMIT 100'));
  });
  router.post('/training/jobs',permit(db,'trainer'),async (req,res)=>{
    const jobId = await createJob(db,objects,requestShape.parse(req.body),actorName(res));
    await send('yolo-flow/training/jobs',{job_id:jobId}).catch(console.error);
    notify();
    res.status(202).json({id:jobId});
  });

  router.use('/worker',(req,_res,next)=>{
    if (!equal(req.headers.authorization ?? '', 'Bearer '+workerSecret)) throw new HttpError(401,'Worker 身份无效');
    next();
  });
  router.put('/worker/status/:worker',async (req,res)=>{
    const worker = id.parse(req.params.worker);
    const status = z.object({gpu:z.boolean(), device:z.enum(['CPU','GPU']).optional(), job_id:id.nullable()}).parse(req.body);
    const value = JSON.stringify({...status,worker,last_seen:new Date().toISOString()});
    await db.execute("INSERT INTO system_setting (name,value) VALUES ('worker_status',?) ON DUPLICATE KEY UPDATE value=?",[value,value]);
    res.json({ok:true});
  });
  router.get('/training/worker',permit(db),async (_req,res)=>{
    const [row] = await sql(db,"SELECT value FROM system_setting WHERE name='worker_status'");
    res.json(row?.value ?? null);
  });
  router.post('/worker/claim',async (req,res)=>{
    const worker = id.parse(req.body?.worker_id);
    const job = await transact(db,async(tx)=>{
      await tx.execute("UPDATE training_job SET status='FAILED',failure='Worker lease expired',finished_at=UTC_TIMESTAMP(3) WHERE status='RUNNING' AND lease_until<UTC_TIMESTAMP(3) AND attempts>=3");
      const [row] = await sql<Job>(tx,
        "SELECT * FROM training_job WHERE status='QUEUED' OR (status='RUNNING' AND lease_until<UTC_TIMESTAMP(3) AND attempts<3) ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED");
      if (!row) return null;
      const lease = randomUUID();
      await tx.execute("UPDATE training_job SET status='RUNNING',worker_id=?,lease=?,lease_until=UTC_TIMESTAMP(3)+INTERVAL 75 SECOND,attempts=attempts+1,artifact_sha256=NULL WHERE id=?",
        [worker,lease,row.id]);
      return {id:row.id,lease,base_version:row.base_version,profile:row.profile,snapshot:row.snapshot,settings:row.training_settings};
    });
    res.json(job);
  });
  const getLease = async (req:Request,tx:Queryable=db, lock=false) => {
    const jobId = id.parse(req.params.job), lease = z.uuid().parse(req.headers['x-job-lease']);
    const [job] = await sql<Job>(tx,
      'SELECT * FROM training_job WHERE id=? AND lease=? AND status=\'RUNNING\' AND lease_until>=UTC_TIMESTAMP(3)'+(lock?' FOR UPDATE':''),
      [jobId,lease]);
    if (!job) throw new HttpError(409,'训练任务租约失效');
    return job;
  };
  router.put('/worker/jobs/:job/heartbeat',async (req,res)=>{
    const jobId = id.parse(req.params.job), lease=z.uuid().parse(req.headers['x-job-lease']);
    const [r] = await db.execute<ResultSetHeader>(
      "UPDATE training_job SET lease_until=UTC_TIMESTAMP(3)+INTERVAL 75 SECOND WHERE id=? AND lease=? AND status='RUNNING' AND lease_until>=UTC_TIMESTAMP(3)",[jobId,lease]);
    if (!r.affectedRows) throw new HttpError(409,'训练任务租约失效');
    res.json({ok:true});
  });
  router.get('/worker/jobs/:job/base',async (req,res)=>{
    const job = await getLease(req);
    const [base] = await sql<Model>(db,'SELECT weights_url FROM model_version_registry WHERE version_id=?',[job.base_version]);
    await objects.send(base.weights_url,res,'application/octet-stream');
  });
  router.get('/worker/jobs/:job/samples/:sample/:kind',async (req,res)=>{
    const job = await getLease(req);
    const sample = [...job.snapshot.train,...job.snapshot.golden].find((s)=>s.id===req.params.sample);
    if (!sample) throw new HttpError(404,'样本不在训练快照中');
    const kind = z.enum(['image','label']).parse(req.params.kind);
    await objects.send(kind==='image'?sample.image_path:sample.label_path,res,kind==='image'?
      (sample.image_path.endsWith('.png')?'image/png':'image/jpeg'):'text/plain');
  });
  router.put('/worker/jobs/:job/weights',weightBody,async (req,res)=>{
    const job = await getLease(req);
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(422,'权重文件为空');
    const checksum = sha256(req.body);
    await objects.put('training/'+job.id+'/'+job.lease+'/'+checksum+'.pt',req.body,'application/octet-stream');
    await db.execute("UPDATE training_job SET artifact_sha256=? WHERE id=? AND lease=? AND status='RUNNING'",[checksum,job.id,job.lease]);
    res.json({sha256:checksum});
  });
  router.post('/worker/jobs/:job/complete',async (req,res)=>{
    const result = z.discriminatedUnion('success',[
      z.object({success:z.literal(true),metrics,baseline:metrics}),
      z.object({success:z.literal(false),failure:z.string().max(1600)}),
    ]).parse(req.body);
    const modelVersion = await transact(db,async(tx)=>{
      const [existing] = await sql(tx,'SELECT status,model_version FROM training_job WHERE id=? AND lease=?',
        [id.parse(req.params.job),z.uuid().parse(req.headers['x-job-lease'])]);
      if (existing?.status==='SUCCEEDED' && result.success) return existing.model_version;
      if (existing?.status==='FAILED' && !result.success) return null;
      const job = await getLease(req,tx,true);
      if (!result.success) {
        await tx.execute("UPDATE training_job SET status='FAILED',finished_at=UTC_TIMESTAMP(3),failure=? WHERE id=?",[result.failure,job.id]);
        return null;
      }
      if (!job.artifact_sha256) throw new HttpError(409,'模型文件尚未归档');
      const digest = job.snapshot.golden_digest;
      if ([result.metrics,result.baseline].some((m)=>JSON.stringify(m.critical_classes)!==JSON.stringify(job.snapshot.critical_classes) ||
        m.images!==job.snapshot.golden.length)) throw new HttpError(422,'评测数据与任务快照不符');
      const version = 'train-'+job.id;
      const path = 'training/'+job.id+'/'+job.lease+'/'+job.artifact_sha256+'.pt';
      await tx.execute("INSERT INTO model_version_registry (version_id,profile,base_version,weights_url,sha256,class_names,metrics,golden_digest,state) VALUES (?,?,?,?,?,?,?,?,'CANDIDATE')",
        [version,job.profile,job.base_version,path,job.artifact_sha256,JSON.stringify(job.snapshot.class_names),JSON.stringify(result.metrics),digest]);
      await tx.execute('UPDATE model_version_registry SET metrics=?,golden_digest=? WHERE version_id=? AND (golden_digest IS NULL OR golden_digest<>?)',
        [JSON.stringify(result.baseline),digest,job.base_version,digest]);
      await tx.execute("UPDATE training_job SET status='SUCCEEDED',model_version=?,metrics=?,finished_at=UTC_TIMESTAMP(3) WHERE id=?",
        [version,JSON.stringify(result.metrics),job.id]);
      await audit(tx,job.worker_id as string,'train_complete',job.id,{version,metrics:result.metrics,baseline:result.baseline,digest});
      return version;
    });
    notify();
    res.json({ok:true,model_version:modelVersion});
  });
  return router;
}
