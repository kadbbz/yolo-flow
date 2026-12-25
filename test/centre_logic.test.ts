import assert from 'node:assert/strict';
import { test } from 'node:test';
import { edgeTopic } from '../package/centre/broker.js';
import { gate } from '../package/centre/deployments.js';
import { sampleRoute, yoloLabels } from '../package/centre/inspections.js';
import { parseLabelText, planSamples } from '../package/centre/training.js';

test('Edge 的 MQTT 主题授权限制方向与节点身份',()=>{
  assert(edgeTopic('edge-1','yolo-flow/edge/edge-1/inspection','publish'));
  assert(edgeTopic('edge-1','yolo-flow/edge/edge-1/config','subscribe'));
  assert(!edgeTopic('edge-1','yolo-flow/edge/edge-2/inspection','publish'));
  assert(!edgeTopic('edge-1','yolo-flow/edge/edge-1/command','publish'));
  assert(!edgeTopic('edge-1','yolo-flow/edge/edge-1/+','subscribe'));
  assert(!edgeTopic('edge-1','yolo-flow/results/edge-1/s1','publish'));
});

test('问题件灰区两端含边界，核查保留主体标签',()=>{
  assert.equal(sampleRoute(.25,undefined,'a'),'MODULE_B_GRAY');
  assert.equal(sampleRoute(.65,undefined,'a'),'MODULE_B_GRAY');
  assert.equal(yoloLabels([{class_id:0,bbox_xyxy:[10,20,50,60]}],100,100).text,
    '0 0.30000000 0.40000000 0.40000000 0.40000000\n');
  assert.equal(yoloLabels([],100,100).text,'');
  assert.throws(()=>yoloLabels([{class_id:0,bbox_xyxy:[10,20,101,60]}],100,100));
  assert.throws(()=>parseLabelText('0 1 1 1 1'));
  assert.equal(parseLabelText('1 0.5  0.5 0.2 0.3\r\n'),'1 0.5 0.5 0.2 0.3');
});

test('模型发布的 mAP 和核心召回率门槛独立',()=>{
  const baselines=[{map50:.9,recall:.9},{map50:.85,recall:.95}];
  assert.equal(gate({map50:.90,recall:.95},baselines),true);
  assert.equal(gate({map50:.93,recall:.94},baselines),false);
  assert.equal(gate({map50:.89,recall:.96},baselines),false);
  assert.equal(gate({map50:1,recall:1},[]),false);
});

test('黄金集不能被加入训练回放',()=>{
  const item=(id:string)=>({id,image_hash:id,image_path:id,label_path:id,kind:'HISTORY'}) as Parameters<typeof planSamples>[0][number];
  const set=planSamples([item('new'),item('gold')],[item('gold'),item('new'),item('history')],[item('gold')],3);
  assert.deepEqual(set.fresh.map(s=>s.id),['new']);
  assert.deepEqual(set.replay.map(s=>s.id),['history']);
});
