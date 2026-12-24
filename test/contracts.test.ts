import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaults, stationConfig, inspection } from '../package/contracts/index.js';

test('保留合法的逐件判定且拒绝正常件图像', () => {
  const result = {
    edge_id: 'edge-1', station_id: 's1', work_mode: 'DISCRETE', workpiece_id: 'part1',
    inspection_id: 'i1', event_id: 'e1', model_version: 'v1', config_version: 1,
    timestamp: '2026-12-24T00:02:00.000Z', capture_time: '2026-12-24T00:01:00.000Z',
    has_defect: false,
  };
  assert.equal(inspection.parse(result).has_defect, false);
  assert.equal(inspection.safeParse({ ...result, frame_id: 'frame' }).success, false);
  assert.equal(inspection.safeParse({ ...result, work_mode: 'CONTINUOUS' }).success, false);
  assert.equal(inspection.safeParse({ ...result, timestamp: result.capture_time.slice(0,-1) }).success, false);
});

test('拒绝断点覆盖不完整或坐标单位不符的切片', () => {
  const result = {
    edge_id: 'edge-1', station_id: 's1', work_mode: 'CONTINUOUS', batch_id: 'roll-1',
    slice_index: 5, position_source: 'ENCODER', position_unit: 'mm', segment_start: 2500,
    segment_end: 3000, view_start: 2500, view_end: 3100, inspection_id: 'i1',
    event_id: 'e1', model_version: 'v1', config_version: 1,
    timestamp: '2026-12-24T00:02:00.000Z', capture_time: '2026-12-24T00:01:00.000Z',
    has_defect: false,
  };
  assert.equal(inspection.safeParse(result).success, true);
  assert.equal(inspection.safeParse({ ...result, view_end: 2999 }).success, false);
  assert.equal(inspection.safeParse({ ...result, position_unit: 'px' }).success, false);
  assert.equal(inspection.safeParse({ ...result, product_sn: 'fake' }).success, false);
});

test('校验配置中的阈值、分段步长与离开线', () => {
  const cfg = defaults('s1');
  assert.equal(stationConfig.safeParse(cfg).success, true);
  assert.equal(stationConfig.safeParse({ ...cfg, infer_threshold: .6 }).success, false);
  assert.equal(stationConfig.safeParse({ ...cfg, roi: [0,0,.3,.3] }).success, false);
  const strip = { ...cfg, work_mode: 'CONTINUOUS', step: 200, band: [.1,.3,.9,.7], fov: 200 };
  assert.equal(stationConfig.safeParse(strip).success, false);
  assert.equal(stationConfig.safeParse({ ...strip, step: 160 }).success, true);
});
