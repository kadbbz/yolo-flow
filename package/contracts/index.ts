import { z } from 'zod';

export const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/);
export const timestamp = z.iso.datetime({ offset: true });
export const mode = z.enum(['DISCRETE', 'CONTINUOUS']);
export const device = z.enum(['CPU', 'GPU']);
const probability = z.number().min(0).max(1);
const point = z.tuple([probability, probability]);
const rect = z.tuple([probability, probability, probability, probability]).refine(
  ([x0,y0,x1,y1]) => x1 > x0 && y1 > y0, '区间必须有正面积',
);
const thresholds = z.object({ defect: probability, alarm: probability });
const baseSettings = z.object({
  station_id: id,
  name: z.string().trim().min(1).max(100),
  profile: id,
  enabled: z.boolean(),
  work_mode: mode,
  source: z.enum(['DEMO', 'RTSP', 'TRIGGER_DIRECTORY']),
  source_uri: z.string().max(2048),
  model_version: id.nullable(),
  infer_threshold: probability,
  defect_threshold: probability,
  alarm_threshold: probability,
  thresholds: z.record(z.string().regex(/^\d+$/), thresholds),
  gray_low: probability,
  gray_high: probability,
  high_sample_ratio: probability,
  blind_sample_ratio: probability,
  retention_days: z.int().min(1).max(3650),
  archive_every: z.int().min(1).max(10000),
  disk_warn_percent: z.number().min(1).max(99),
  max_fps: z.number().min(0.1).max(240),
  buffer_ms: z.int().min(20).max(30000),
  buffer_frames: z.int().min(2).max(300),
  buffer_mb: z.int().min(4).max(2048),
  latency_ms: z.int().min(50).max(60000),
  part_classes: z.array(z.int().min(0).max(4095)).min(1).max(64),
  defect_classes: z.array(z.int().min(0).max(4095)).min(1).max(512),
  tracker: z.enum(['bytetrack.yaml', 'botsort.yaml']),
  roi: rect,
  exit_line: z.tuple([point, point]),
  direction: z.tuple([z.number().min(-1).max(1), z.number().min(-1).max(1)]),
  line_deadband: probability,
  reset_distance: probability,
  lost_frames: z.int().min(1).max(600),
  min_roi_frames: z.int().min(1).max(600),
  alarm_frames: z.int().min(1).max(600),
  representative: z.enum(['BEST', 'EXIT']),
  batch_id: id,
  position_source: z.enum(['ENCODER', 'VISION']),
  encoder_axis: z.enum(['ALONG_MOTION','AGAINST_MOTION']).default('ALONG_MOTION'),
  band: rect,
  texture_roi: rect.default([.12,.25,.45,.75]),
  fov: z.number().positive(),
  step: z.number().positive(),
  origin: z.number().min(0),
  x_tolerance: probability,
  position_tolerance: z.number().positive(),
  still_pixels: z.number().min(0),
  mm_per_px: z.number().positive().nullable(),
  settle_timeout_s: z.number().positive().max(3600),
});
export const stationConfig = baseSettings.superRefine((cfg, ctx) => {
  const fail = (path: keyof typeof cfg, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
  if (cfg.enabled && cfg.source === 'RTSP' && !/^(rtsp|rtsps):\/\//i.test(cfg.source_uri)) {
    fail('source_uri', '请输入 RTSP 地址');
  }
  if (cfg.enabled && cfg.source !== 'DEMO' && !cfg.model_version) fail('model_version', '请选择检测模型');
  if (cfg.source === 'TRIGGER_DIRECTORY' && (cfg.work_mode !== 'CONTINUOUS' || cfg.position_source !== 'ENCODER')) {
    fail('source', '触发目录用于连续工件编码器采集');
  }
  if (cfg.source === 'RTSP' && cfg.work_mode === 'CONTINUOUS' && cfg.position_source === 'ENCODER') {
    fail('source', '编码器需要触发采集输入');
  }
  if (cfg.infer_threshold > Math.min(cfg.defect_threshold, cfg.gray_low)) fail('infer_threshold', '推理阈值不能高于灰区下限或判定阈值');
  if (cfg.alarm_threshold < cfg.defect_threshold) fail('alarm_threshold', '报警阈值不能低于判定阈值');
  if (cfg.gray_high < cfg.gray_low) fail('gray_high', '灰区上限不能低于下限');
  for (const [classId, rules] of Object.entries(cfg.thresholds)) {
    if (!cfg.defect_classes.includes(Number(classId)) || rules.defect < cfg.infer_threshold || rules.alarm < rules.defect) {
      fail('thresholds', '逐类阈值须指定缺陷类别，且推理阈值 ≤ 判定阈值 ≤ 报警阈值');
    }
  }
  if (Math.hypot(...cfg.direction) < 0.001) fail('direction', '请指定输送方向');
  if (cfg.work_mode === 'DISCRETE') {
    if (cfg.part_classes.some((c) => cfg.defect_classes.includes(c))) fail('part_classes', '主体与缺陷类别不可重复');
    const [a,b] = cfg.exit_line;
    const [x0,y0,x1,y1] = cfg.roi;
    const dx = b[0] - a[0], dy = b[1] - a[1];
    if (Math.hypot(dx,dy) < .001 || [a,b].some(([x,y]) => x<x0 || x>x1 || y<y0 || y>y1)
      || Math.abs(dx * cfg.direction[1] - dy * cfg.direction[0]) < .001) {
      fail('exit_line', '离开线需要位于判定区内且横跨输送方向');
    }
    if (cfg.line_deadband >= cfg.reset_distance) fail('reset_distance', '复位距离应大于过线防抖带');
  }
  if (cfg.work_mode === 'CONTINUOUS') {
    if (cfg.step >= cfg.fov) fail('step', '步长应小于视野长度');
    if (cfg.position_tolerance >= cfg.step / 2) fail('position_tolerance', '位置容差应小于半个步长');
    if (cfg.position_source === 'VISION' && cfg.position_tolerance > cfg.fov - cfg.step) {
      fail('position_tolerance', '视觉采样容差不可大于重叠长度');
    }
  }
});
export type StationConfig = z.infer<typeof stationConfig>;

export function defaults(stationId = 'station-1'): StationConfig {
  return {
    station_id: stationId, name: '工位 1', profile: 'default', enabled: false,
    work_mode: 'DISCRETE', source: 'DEMO', source_uri: '', model_version: null,
    infer_threshold: .2, defect_threshold: .4, alarm_threshold: .65, thresholds: {},
    gray_low: .25, gray_high: .65, high_sample_ratio: .15, blind_sample_ratio: .02,
    retention_days: 7, archive_every: 1, disk_warn_percent: 85, max_fps: 15,
    buffer_ms: 500, buffer_frames: 12, buffer_mb: 128, latency_ms: 2000,
    part_classes: [0], defect_classes: [1], tracker: 'bytetrack.yaml',
    roi: [.1,.15,.9,.9], exit_line: [[.1,.8],[.9,.8]], direction: [0,1], line_deadband: .02,
    reset_distance: .25, lost_frames: 12, min_roi_frames: 2, alarm_frames: 2, representative: 'BEST',
    batch_id: 'roll-1', position_source: 'ENCODER',encoder_axis:'ALONG_MOTION',
    band: [.05,.25,.95,.75],texture_roi:[.12,.25,.45,.75],
    fov: 600, step: 500, origin: 0, x_tolerance: .04, position_tolerance: 16,
    still_pixels: 2, mm_per_px: null, settle_timeout_s: 15,
  };
}

const bbox = z.tuple([z.number(),z.number(),z.number(),z.number()]).refine(
  ([x0,y0,x1,y1]) => x0 >= 0 && y0 >= 0 && x1 > x0 && y1 > y0,
  '检测框必须有正面积且位于画面内',
);
export const detection = z.object({
  class_id: z.int().min(0).max(4095),
  class_name: z.string().min(1).max(100),
  confidence: probability,
  bbox_xyxy: bbox,
  role: z.enum(['PART','DEFECT']).optional(),
});
export const label = z.object({ class_id: z.int().min(0).max(4095), bbox_xyxy: bbox });

const inspectionFields = {
  edge_id: id, station_id: id, inspection_id: id, event_id: id,
  timestamp, capture_time: timestamp, model_version: id,
  config_version: z.int().nonnegative(), replayed: z.boolean().optional(),
};
const evidenceFrame = z.object({
  frame_id: id, image_width: z.int().positive().max(30000), image_height: z.int().positive().max(30000),
  detections: z.array(detection).min(1).max(1000),
});
const problemFields = {
  ...evidenceFrame.shape,
  raw_image_url: z.null().optional(), image_status: z.literal('PENDING').optional(),
  additional_frames: z.array(evidenceFrame.extend({capture_time:timestamp})).max(64).optional(),
  defects: z.array(z.object({
    defect_id: id, class_id: z.int().nonnegative(), position: z.number(),
    confidence: probability, source_slice_index: z.int().nonnegative(),
  })).max(1000).optional(),
};
const discrete = {
  work_mode: z.literal('DISCRETE'), workpiece_id: id,
  product_sn: z.string().min(1).max(160).nullish(),
};
const continuous = {
  work_mode: z.literal('CONTINUOUS'), batch_id: id, slice_index: z.int().nonnegative(),
  position_source: z.enum(['ENCODER','VISION']), position_unit: z.enum(['mm','px']),
  segment_start: z.number().nonnegative(), segment_end: z.number().positive(),
  view_start: z.number().nonnegative(), view_end: z.number().positive(),
};
export const inspection = z.union([
  z.strictObject({ ...inspectionFields,...discrete,has_defect:z.literal(false) }),
  z.strictObject({ ...inspectionFields,...continuous,has_defect:z.literal(false) }),
  z.strictObject({ ...inspectionFields,...discrete,...problemFields,has_defect:z.literal(true) }),
  z.strictObject({ ...inspectionFields,...continuous,...problemFields,has_defect:z.literal(true) }),
]).superRefine((row, ctx) => {
  if (Date.parse(row.capture_time) > Date.parse(row.timestamp)) {
    ctx.addIssue({ code:'custom', path:['timestamp'], message:'判定时间早于抓拍时间' });
  }
  if (row.work_mode === 'CONTINUOUS' && (
    !(row.view_start <= row.segment_start && row.segment_start < row.segment_end && row.segment_end <= row.view_end)
    || (row.position_source === 'ENCODER' && row.position_unit !== 'mm')
  )) {
    ctx.addIssue({ code:'custom', path:['segment_start'], message:'里程或单位不合法' });
  }
  if (row.has_defect) {
    const frames = [row,...row.additional_frames??[]];
    if (new Set(frames.map((f)=>f.frame_id)).size!==frames.length) {
      ctx.addIssue({code:'custom',path:['additional_frames'],message:'证据帧标识重复'});
    }
    if (frames.some((f)=>Date.parse(f.capture_time)>Date.parse(row.timestamp) || f.detections.some(
      (d)=>d.bbox_xyxy[2]>f.image_width || d.bbox_xyxy[3]>f.image_height,
    ))) ctx.addIssue({code:'custom',path:['detections'],message:'检测框超出原图或抓拍时间无效'});
  }
});
export type Inspection = z.infer<typeof inspection>;
export type Problem = Extract<Inspection,{has_defect:true}>;

export const trainSettings = z.object({
  device, epochs: z.int().min(1).max(500), imgsz: z.int().min(64).max(2048).multipleOf(32),
  freeze: z.int().min(0).max(100), batch_size: z.int().min(1).max(128),
  new_to_history: z.number().positive().max(100), auto_samples: z.int().min(0).max(100000),
  auto_p0_samples: z.int().min(0).max(100000).default(0),
  p0_weight: z.union([z.literal(2),z.literal(3)]).default(3),
});
export const defaultTraining: z.infer<typeof trainSettings> = {
  device:'CPU',epochs:20,imgsz:640,freeze:10,batch_size:4,new_to_history:3,
  auto_samples:0,auto_p0_samples:0,p0_weight:3,
};
