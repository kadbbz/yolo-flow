import { Router, raw } from 'express';
import type { Pool, ResultSetHeader } from 'mysql2/promise';
import { z } from 'zod';
import { id, inspection, label, type Problem, type StationConfig } from '../contracts/index.js';
import { actorName, permit } from './auth.js';
import { audit, HttpError, sql, transact, type Row } from './db.js';
import { edgeAuth, type Send } from './edges.js';
import { imageType, Objects, sha256 } from './storage.js';

type ProblemRow = Row & {
  id: number; event: Problem; image_status: string; raw_image_path: string | null; image_hash: string | null;
  profile: string;
};
type EvidenceRow = Row & {
  frame_id:string; raw_image_path:string|null; image_hash:string|null;ordinal:number;labels:unknown;
};

function uploadList(event:Problem,images:EvidenceRow[]) {
  return images.filter((image)=>!image.raw_image_path).map((image)=>({
    frame_id:image.frame_id,
    path:['/api/edge/images',event.inspection_id,image.frame_id].join('/'),
  }));
}

export function sampleRoute(confidence: number, settings: StationConfig | undefined, key: string) {
  const low = settings?.gray_low ?? .25, high = settings?.gray_high ?? .65;
  if (confidence >= low && confidence <= high) return 'MODULE_B_GRAY';
  const bucket = Number.parseInt(sha256(key).slice(0,8),16) / 2**32;
  return confidence > high && bucket < (settings?.high_sample_ratio ?? .15) ? 'MODULE_B_HIGH' : null;
}

const alertPayload = z.object({
  event_id:id, station_id:id, inspection_id:id.optional(), reason:z.string().max(200), timestamp:z.iso.datetime({offset:true}),
  work_mode:z.enum(['CONTINUOUS','DISCRETE']).optional(), workpiece_id:id.optional(), batch_id:id.optional(),
  segment_start:z.number().optional(),segment_end:z.number().optional(),slice_index:z.int().optional(),
  defect_id:id.optional(), replayed:z.boolean().optional(),
});

export async function recordAlert(db: Pool,edgeId: string, body:unknown) {
  const detail = alertPayload.parse(body);
  return transact(db,async(tx)=>{
    const [result] = await tx.execute<ResultSetHeader>(
      'INSERT IGNORE INTO inspection_delivery (edge_id,inspection_id,event_id,payload_hash) VALUES (?,?,?,?)',
      [edgeId,'alert-'+sha256(detail.event_id).slice(0,32),detail.event_id,sha256(JSON.stringify(detail))]);
    if (!result.affectedRows) return;
    await audit(tx,edgeId,'edge_alert',detail.station_id,detail);
  });
}

export async function recordInspection(db: Pool,edgeId: string,input:unknown,send:Send) {
  const parsed = inspection.parse(input);
  if (parsed.edge_id !== edgeId) throw new HttpError(403,'判定与连接身份不匹配');
  const {replayed: _replayed,...event} = parsed;
  const payloadHash = sha256(JSON.stringify(event));
  const receipt = await transact(db,async (tx)=>{
    const params = [edgeId,event.inspection_id,event.event_id,payloadHash];
    const [r] = await tx.execute<ResultSetHeader>(
      'INSERT IGNORE INTO inspection_delivery (edge_id,inspection_id,event_id,payload_hash) VALUES (?,?,?,?)',params);
    if (!r.affectedRows) {
      const [row] = await sql(tx,'SELECT event_id,payload_hash FROM inspection_delivery WHERE edge_id=? AND inspection_id=?',
        [edgeId,event.inspection_id]);
      if (row?.payload_hash !== payloadHash || row.event_id !== event.event_id) throw new HttpError(409,'检测标识冲突');
    }
    if (r.affectedRows) {
      if (event.work_mode==='CONTINUOUS') {
        const unit=sha256(JSON.stringify([edgeId,event.station_id,event.batch_id,event.slice_index]));
        const [claim]=await tx.execute<ResultSetHeader>(
          'INSERT IGNORE INTO continuous_delivery (unit_hash,inspection_id) VALUES (?,?)',[unit,event.inspection_id]);
        if (!claim.affectedRows) throw new HttpError(409,'该批次的切片已结算');
      }
      const normal = event.has_defect ? 0 : 1;
      await tx.execute(
        'INSERT INTO station_count (edge_id,station_id,normal_count,problem_count) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE normal_count=normal_count+?,problem_count=problem_count+?',
        [edgeId,event.station_id,normal,1-normal,normal,1-normal]);
      if (event.has_defect) {
        const [profile] = await sql(tx,'SELECT config FROM station_revision WHERE edge_id=? AND station_id=? AND version=?',
          [edgeId,event.station_id,event.config_version]);
        const config = profile?.config as StationConfig | undefined;
        const peak = Math.max(0,...[event,...event.additional_frames??[]]
          .flatMap((frame)=>frame.detections.filter((d)=>d.role!=='PART').map((d)=>d.confidence)),
          ...(event.defects ?? []).map((d)=>d.confidence));
        const [problem] = await tx.execute<ResultSetHeader>(
          'INSERT INTO vision_inspection_record (edge_id,inspection_id,station_id,profile,event,max_conf,capture_time,judged_at) VALUES (?,?,?,?,?,?,?,?)',
          [edgeId,event.inspection_id,event.station_id,config?.profile ?? 'default',JSON.stringify(event),peak,
            new Date(event.capture_time),new Date(event.timestamp)]);
        for (const [ordinal,frame] of [event,...event.additional_frames??[]].entries()) {
          await tx.execute('INSERT INTO inspection_evidence (record_id,frame_id,ordinal) VALUES (?,?,?)',
            [problem.insertId,frame.frame_id,ordinal]);
        }
        const route = sampleRoute(peak,config,edgeId+event.inspection_id);
        if (route) await tx.execute('INSERT INTO annotation_task (id,source_type) VALUES (?,?)',[problem.insertId,route]);
      }
    }
    const [stored] = event.has_defect ? await sql<ProblemRow>(tx,
      'SELECT id,image_status FROM vision_inspection_record WHERE edge_id=? AND inspection_id=?',[edgeId,event.inspection_id]) : [];
    const uploads = event.has_defect && stored && stored.image_status!=='READY'
      ? uploadList(event,await sql<EvidenceRow>(tx,
        'SELECT frame_id,raw_image_path FROM inspection_evidence WHERE record_id=? ORDER BY ordinal',[stored.id])) : [];
    return {
      event_id:event.event_id, inspection_id:event.inspection_id,
      status:stored?.image_status === 'READY' ? 'ARCHIVED':'RECEIVED',
      upload_path:uploads[0]?.path,
      uploads:uploads.length?uploads:undefined,
      duplicate:!r.affectedRows,
    };
  });
  await send('yolo-flow/edge/'+edgeId+'/receipt',receipt);
  return !receipt.duplicate;
}

export function yoloLabels(input: unknown, width: number, height: number) {
  const labels = z.array(label).max(2000).parse(input);
  const text = labels.map((entry)=>{
    const [x0,y0,x1,y1] = entry.bbox_xyxy;
    if (x1>width || y1>height) throw new HttpError(422,'标注框超出原图');
    const coords = [(x0+x1)/2/width,(y0+y1)/2/height,(x1-x0)/width,(y1-y0)/height];
    return entry.class_id+' '+coords.map((n)=>n.toFixed(8)).join(' ');
  }).join('\n');
  return { labels, text: text ? text+'\n' : '' };
}

export function inspectionRoutes(db: Pool,objects: Objects,send:Send,notify:()=>void) {
  const router = Router();
  const authenticateEdge = edgeAuth(db);
  router.put('/edge/images/:inspection/:frame',raw({type:'application/octet-stream',limit:'25mb'}),async (req,res)=>{
    const edgeId = await authenticateEdge(req);
    const inspectionId = id.parse(req.params.inspection), frame = id.parse(req.params.frame);
    const data = req.body;
    if (!Buffer.isBuffer(data)) throw new HttpError(415,'请发送图像二进制内容');
    const contentType = imageType(data);
    const imageHash = sha256(data);
    const receipt = await transact(db,async (tx)=>{
      const [problem] = await sql<ProblemRow>(tx,
        'SELECT id,event,image_status,image_hash FROM vision_inspection_record WHERE edge_id=? AND inspection_id=? FOR UPDATE',
        [edgeId,inspectionId]);
      if (!problem) throw new HttpError(404,'没有可上传的问题件图像');
      const [evidence] = await sql<EvidenceRow>(tx,
        'SELECT * FROM inspection_evidence WHERE record_id=? AND frame_id=?',[problem.id,frame]);
      if (!evidence) throw new HttpError(404,'没有可上传的证据帧');
      if (evidence.raw_image_path && evidence.image_hash!==imageHash) throw new HttpError(409,'已归档的图像不能替换');
      if (!evidence.raw_image_path) {
        const path = ['inspections',edgeId,inspectionId,frame].join('/')+(contentType==='image/jpeg'?'.jpg':'.png');
        await objects.put(path,data,contentType);
        await tx.execute('UPDATE inspection_evidence SET raw_image_path=?,image_hash=? WHERE record_id=? AND frame_id=?',
          [path,imageHash,problem.id,frame]);
        if (frame===problem.event.frame_id) await tx.execute('UPDATE vision_inspection_record SET raw_image_path=?,image_hash=? WHERE id=?',[path,imageHash,problem.id]);
      }
      const uploads = uploadList(problem.event,await sql<EvidenceRow>(tx,
        'SELECT frame_id,raw_image_path FROM inspection_evidence WHERE record_id=? ORDER BY ordinal',[problem.id]));
      if (!uploads.length) await tx.execute("UPDATE vision_inspection_record SET image_status='READY' WHERE id=?",[problem.id]);
      return {status:uploads.length?'RECEIVED':'ARCHIVED',event_id:problem.event.event_id,inspection_id:inspectionId,
        upload_path:uploads[0]?.path,uploads:uploads.length?uploads:undefined};
    });
    await send('yolo-flow/edge/'+edgeId+'/receipt',receipt);
    notify();
    res.json(receipt);
  });
  router.get('/overview',permit(db),async (_req,res)=>{
    const [count] = await sql(db, 'SELECT COALESCE(SUM(normal_count),0) normal,COALESCE(SUM(problem_count),0) problems FROM station_count');
    const [waiting] = await sql(db, "SELECT COUNT(*) count FROM annotation_task WHERE status='OPEN'");
    const [online] = await sql(db,'SELECT COUNT(*) count FROM edge_node WHERE connected=TRUE AND TIMESTAMPDIFF(SECOND,last_seen,UTC_TIMESTAMP(3))<30');
    res.json({
      normal:Number(count.normal),problems:Number(count.problems),open_reviews:Number(waiting.count),online:Number(online.count),
      stations:await sql(db,'SELECT edge_id,station_id,normal_count,problem_count FROM station_count ORDER BY edge_id,station_id LIMIT 1000'),
      alerts:await sql(db,"SELECT actor,target,detail,created_at FROM audit_log WHERE action='edge_alert' ORDER BY id DESC LIMIT 12"),
    });
  });
  router.get('/inspections',permit(db),async (req,res)=>{
    const after = z.coerce.number().int().nonnegative().parse(req.query.before ?? Number.MAX_SAFE_INTEGER);
    const reviewOnly = req.query.review === 'true';
    res.json(await sql(db,`SELECT p.id,p.profile,p.event,p.max_conf,p.image_status,p.judged_at,t.status AS review_status,t.source_type,t.labels FROM vision_inspection_record p LEFT JOIN annotation_task t ON t.id=p.id WHERE p.id<? ${reviewOnly ? "AND t.status='OPEN'" : ''} ORDER BY p.id DESC LIMIT 100`,[after]));
  });
  router.get('/inspections/:id/image',permit(db),async (req,res)=>{
    const record=z.coerce.number().int().positive().parse(req.params.id);
    const [row] = req.query.frame
      ? await sql<EvidenceRow>(db,'SELECT raw_image_path FROM inspection_evidence WHERE record_id=? AND frame_id=?',
        [record,id.parse(req.query.frame)])
      : await sql<ProblemRow>(db,'SELECT raw_image_path FROM vision_inspection_record WHERE id=?',[record]);
    if (!row?.raw_image_path) throw new HttpError(404,'原图尚未归档');
    await objects.send(row.raw_image_path,res,row.raw_image_path.endsWith('.jpg')?'image/jpeg':'image/png');
  });
  router.get('/inspections/:id/evidence',permit(db),async (req,res)=>{
    const rows = await sql<EvidenceRow>(db,
      'SELECT frame_id,ordinal,labels,(raw_image_path IS NOT NULL) AS ready FROM inspection_evidence WHERE record_id=? ORDER BY ordinal',
      [z.coerce.number().int().positive().parse(req.params.id)]);
    res.json(rows);
  });
  router.put('/inspections/:id/review',permit(db,'reviewer'),async (req,res)=>{
    const target = z.coerce.number().int().positive().parse(req.params.id);
    const data = z.object({
      labels:z.array(label).max(2000),frame_id:id.optional(),confirm_empty:z.boolean().optional(),priority:z.boolean().default(false),
    }).parse(req.body);
    if (!data.labels.length && !data.confirm_empty) throw new HttpError(422,'保存空标签之前，请确认画面中没有任何标注目标');
    await transact(db,async (tx)=>{
      const [row] = await sql<ProblemRow>(tx,'SELECT id,event,profile,image_status,raw_image_path,image_hash FROM vision_inspection_record WHERE id=? FOR UPDATE',[target]);
      if (!row) throw new HttpError(404,'问题件不存在');
      if (!row.raw_image_path || row.image_status!=='READY' || !row.image_hash) throw new HttpError(409,'原图尚未归档');
      const frame = [row.event,...row.event.additional_frames??[]].find((f)=>f.frame_id===(data.frame_id??row.event.frame_id));
      if (!frame) throw new HttpError(404,'证据帧不存在');
      const [image] = await sql<EvidenceRow>(tx,'SELECT frame_id,labels,image_hash,raw_image_path FROM inspection_evidence WHERE record_id=? AND frame_id=?',[target,frame.frame_id]);
      if (!image?.raw_image_path || !image.image_hash) throw new HttpError(409,'证据帧尚未归档');
      const actor = actorName(res);
      const {labels,text} = yoloLabels(data.labels,frame.image_width,frame.image_height);
      const [model] = await sql(tx,'SELECT JSON_LENGTH(class_names) AS classes FROM model_version_registry WHERE version_id=?',[row.event.model_version]);
      if (model && labels.some((l)=>l.class_id>=Number(model.classes))) throw new HttpError(422,'标注类别超出模型的类别范围');
      if (image.labels!==null) {
        if (JSON.stringify(image.labels)!==JSON.stringify(labels)) throw new HttpError(409,'证据帧已通过审核');
        return;
      }
      const labelPath = 'samples/'+row.profile+'/'+image.image_hash+'/'+sha256(text)+'.txt';
      await objects.put(labelPath,text,'text/plain; charset=utf-8');
      await tx.execute('UPDATE inspection_evidence SET labels=?,yolo_path=?,reviewer=? WHERE record_id=? AND frame_id=?',
        [JSON.stringify(labels),labelPath,actor,target,frame.frame_id]);
      await tx.execute("INSERT IGNORE INTO annotation_task (id,source_type,status) VALUES (?,'MANUAL','OPEN')",[target]);
      if (frame.frame_id===row.event.frame_id) await tx.execute('UPDATE annotation_task SET labels=?,yolo_path=? WHERE id=?',
        [JSON.stringify(labels),labelPath,target]);
      const [remaining] = await sql(tx,'SELECT COUNT(*) AS n FROM inspection_evidence WHERE record_id=? AND labels IS NULL',[target]);
      if (Number(remaining.n)===0) await tx.execute(
        "UPDATE annotation_task SET status='APPROVED',reviewer=?,reviewed_at=UTC_TIMESTAMP(3) WHERE id=?",[actor,target]);
      const sampleId=sha256(row.profile+'/'+image.image_hash);
      await tx.execute("INSERT IGNORE INTO sample (id,profile,kind,image_hash,image_path,label_path) VALUES (?,?,'REVIEWED',?,?,?)",
        [sampleId,row.profile,image.image_hash,image.raw_image_path,labelPath]);
      if (data.priority) await tx.execute(
        "INSERT IGNORE INTO priority_sample (sample_id) SELECT id FROM sample WHERE id=? AND kind='REVIEWED'",[sampleId]);
      await audit(tx,actor,'annotation_approve',String(target),{frame_id:frame.frame_id,labels:labels.length,priority:data.priority});
    });
    notify();
    res.json({ok:true});
  });
  return router;
}
