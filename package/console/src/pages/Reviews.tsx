import { useRef, useState, type PointerEvent } from 'react';
import { Alert, App, Button, Card, Checkbox, Drawer, Empty, InputNumber, Segmented, Space, Table, Tag } from 'antd';
import { DeleteOutlined, PlusOutlined, ReloadOutlined, SaveOutlined } from '@ant-design/icons';
import type { Problem } from '../../../contracts/index.js';
import { get,json,localTime,messageOf,percent,useResource,type Account,type Model } from '../api.js';

type Rect=[number,number,number,number];
type Label={class_id:number;bbox_xyxy:Rect};
type Review={id:number;profile:string;event:Problem;max_conf:number;image_status:string;judged_at:string;review_status:string|null;source_type:string|null;labels:Label[]|null};
type Evidence={frame_id:string;ordinal:number;ready:number;labels:Label[]|null};
type Frame=Pick<Problem,'frame_id'|'image_width'|'image_height'|'detections'>;
const clamp=(v:number,min:number,max:number)=>Math.min(max,Math.max(min,v));
function Workbench({row,frame,audit,canEdit,done,models}:{row:Review;frame:Frame;audit:Evidence|undefined;canEdit:boolean;done:()=>void;models:Model[]}){
  const {message}=App.useApp();
  const [labels,setLabels]=useState<Label[]>(audit?.labels??frame.detections.map(d=>({class_id:d.class_id,bbox_xyxy:d.bbox_xyxy})));
  const [selected,setSelected]=useState(0);
  const [empty,setEmpty]=useState(false);
  const [priority,setPriority]=useState(false);
  const [busy,setBusy]=useState(false);
  const [drawing,setDrawing]=useState(false);
  const [failed,setFailed]=useState(false);
  const imageRef=useRef<HTMLDivElement>(null);
  const drag=useRef<{index:number;mode:'move'|'resize'|'add';x:number;y:number;original:Rect}|null>(null);
  const w=frame.image_width,h=frame.image_height;
  const ready=row.image_status==='READY';
  const editable=canEdit&&row.review_status!=='APPROVED'&&audit?.labels==null&&ready&&!failed;
  const classNames=models.find(m=>m.version_id===row.event.model_version)?.class_names??[];
  const labelName=(i:number)=>classNames[i]??frame.detections.find(d=>d.class_id===i)?.class_name??('类别 '+i);
  const xy=(e:PointerEvent)=>{
    const rect=imageRef.current!.getBoundingClientRect();
    return [clamp((e.clientX-rect.left)/rect.width*w,0,w),clamp((e.clientY-rect.top)/rect.height*h,0,h)] as const;
  };
  function start(e:PointerEvent,index:number,mode:'move'|'resize'|'add'){
    e.stopPropagation();
    setSelected(index);
    if (!editable) return;
    const [x,y]=xy(e);
    if(mode==='add'){
      if (!drawing) return;
      const rect:Rect=[x,y,Math.min(x+1,w),Math.min(y+1,h)];
      setLabels(old=>[...old,{class_id:frame.detections.find(d=>d.role!=='PART')?.class_id??0,bbox_xyxy:rect}]);
      drag.current={index,mode,x,y,original:rect};
    } else drag.current={index,mode,x,y,original:labels[index].bbox_xyxy};
    imageRef.current?.setPointerCapture(e.pointerId);
  }
  function move(e:PointerEvent){
    if(!drag.current)return;
    const d=drag.current;
    const [x,y]=xy(e);
    const [a,b,c,f]=d.original;
    const width=c-a,height=f-b;
    const left=clamp(a+x-d.x,0,w-width),top=clamp(b+y-d.y,0,h-height);
    const rect:Rect=d.mode==='move'?[left,top,left+width,top+height]:
      d.mode==='resize'?[a,b,clamp(x,a+1,w),clamp(y,b+1,h)]:
      [Math.min(d.x,x),Math.min(d.y,y),Math.max(d.x,x),Math.max(d.y,y)];
    if (rect[2]-rect[0] < 1 || rect[3]-rect[1] < 1) return;
    setLabels(old=>old.map((item,i)=>i===d.index?{...item,bbox_xyxy:rect}:item));
  }
  async function save(){
    setBusy(true);
    try{await get('/inspections/'+row.id+'/review',json('PUT',{frame_id:frame.frame_id,labels,confirm_empty:empty,priority}));void message.success('已归档证据帧标注');done();}
    catch(e){void message.error(messageOf(e));}
    finally{setBusy(false);}
  }
  return <>
    <Space wrap className="feedback">
      <Tag color={row.event.work_mode==='DISCRETE'?'cyan':'blue'}>{row.event.work_mode==='DISCRETE'?'离散工件':'连续工件'}</Tag>
      <span>{row.event.station_id}</span><span>{localTime(row.event.timestamp)}</span>
      {row.event.work_mode==='DISCRETE'?<span className="mono">{row.event.product_sn??row.event.workpiece_id}</span>:
        <span className="mono">{row.event.batch_id} · {row.event.segment_start}–{row.event.segment_end} {row.event.position_unit}</span>}
    </Space>
    {!ready&&<Alert type="info" showIcon message="等待 Edge 上传问题件原图"/>}
    {failed&&<Alert type="warning" showIcon message="无法读取问题件原图"/>}
    {ready&&<>
      {editable&&<div className="feedback"><Button icon={<PlusOutlined/>} type={drawing?'primary':'default'}
        onClick={()=>setDrawing(!drawing)}>绘制框</Button>　<span className="muted">拖动框可调整位置，拖动右下角可改变大小</span></div>}
      <div className="preview-editor" ref={imageRef} style={{aspectRatio:w+'/'+h,cursor:drawing?'crosshair':undefined}}
        onPointerDown={e=>{if(drawing)start(e,labels.length,'add');}} onPointerMove={move}
        onPointerUp={()=>{if(drag.current?.mode==='add')setDrawing(false);drag.current=null;}}
        onPointerCancel={()=>{drag.current=null;}}>
        <img src={'/api/inspections/'+row.id+'/image?frame='+frame.frame_id} alt="问题件原图" draggable={false} onError={()=>setFailed(true)}/>
        {!failed&&labels.map((item,i)=>{
          const [x0,y0,x1,y1]=item.bbox_xyxy;
          return <div key={i} className={'label-box '+(selected===i?'active':'')} style={{left:percent(x0/w),top:percent(y0/h),width:percent((x1-x0)/w),height:percent((y1-y0)/h)}}
            onPointerDown={e=>start(e,i,'move')}><span>{labelName(item.class_id)}</span>
            {editable&&selected===i&&<i className="corner" onPointerDown={e=>start(e,i,'resize')}/>}</div>;
        })}
      </div>
      <Table size="small" pagination={false} rowKey={r=>String(r.index)} dataSource={labels.map((l,index)=>({...l,index}))}
        locale={{emptyText:'标注列表为空'}}
        columns={[
          {title:'序号',render:(_,l)=><Button type="text" onClick={()=>setSelected(l.index)}>{l.index+1}</Button>},
          {title:'类别',render:(_,l)=><Space><InputNumber size="small" value={l.class_id} min={0} max={4095} disabled={!editable}
            onChange={v=>{if(v!==null)setLabels(a=>a.map((x,i)=>i===l.index?{...x,class_id:v}:x));}}/>{labelName(l.class_id)}</Space>},
          {title:'坐标（px）',render:(_,l)=>l.bbox_xyxy.map(Math.round).join('，')},
          {title:'',render:(_,l)=>editable&&<Button type="text" danger aria-label="删除标注" icon={<DeleteOutlined/>}
            onClick={()=>setLabels(a=>a.filter((_,i)=>i!==l.index))}/>},
        ]}/>
      {editable&&<Space wrap style={{marginTop:18}}>
        {!labels.length&&<Checkbox checked={empty} onChange={e=>setEmpty(e.target.checked)}>确认画面中没有任何标注目标</Checkbox>}
        <Checkbox checked={priority} onChange={e=>setPriority(e.target.checked)}>标为 P0 复盘样本</Checkbox>
        <Button type="primary" icon={<SaveOutlined/>} loading={busy} disabled={!labels.length&&!empty} onClick={()=>void save()}>审核通过</Button>
      </Space>}
    </>}
  </>;
}
function EvidenceWorkbench({row,editable,models,refresh}:{row:Review;editable:boolean;models:Model[];refresh:()=>void}){
  const [index,setIndex]=useState(0);
  const audit=useResource<Evidence[]>('/inspections/'+row.id+'/evidence',[],5000);
  const frames=[row.event,...row.event.additional_frames??[]];
  const frame=frames[index];
  const item=audit.data.find(a=>a.frame_id===frame.frame_id);
  return <>
    {frames.length>1&&<Segmented<number> className="feedback" value={index} onChange={setIndex}
      options={frames.map((f,i)=>({value:i,label:(i===0?'主证据':'证据 '+(i+1))+
        (audit.data.some(a=>a.frame_id===f.frame_id&&a.labels!==null)?' ✓':'')}))}/>}
    <Workbench key={frame.frame_id+'/'+(item?.labels==null?'open':'done')} row={row} frame={frame} audit={item}
      canEdit={editable} models={models} done={()=>{void audit.refresh();refresh();}}/>
  </>;
}
export function Reviews({actor}:{actor:Account}){
  const editable=['admin','reviewer'].includes(actor.role);
  const [only,setOnly]=useState(false);
  const list=useResource<Review[]>('/inspections?review='+only,[],4500);
  const models=useResource<Model[]>('/models',[]);
  const [selection,setSelection]=useState<number|null>(null);
  const selected=list.data.find(r=>r.id===selection);
  return <>
    <div className="page-heading"><div><h1>问题件核查</h1><p>查看问题件证据，修正检测框并归档样本</p></div>
      <div className="heading-actions"><Checkbox checked={only} onChange={e=>setOnly(e.target.checked)}>仅待核查</Checkbox>
        <Button icon={<ReloadOutlined/>} onClick={()=>void list.refresh()}>刷新</Button></div></div>
    {list.error&&<Alert type="error" message={list.error} className="feedback"/>}
    <Card>
      <Table rowKey="id" dataSource={list.data} loading={list.loading} scroll={{x:770}} pagination={{pageSize:12}}
        locale={{emptyText:<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无问题件记录"/>}}
        columns={[
          {title:'判定时间',dataIndex:'judged_at',render:localTime},
          {title:'工位',render:(_,r)=>r.event.station_id},
          {title:'检测单元',render:(_,r)=>r.event.work_mode==='DISCRETE'?
            (r.event.product_sn||r.event.workpiece_id):r.event.batch_id+' / '+r.event.slice_index},
          {title:'置信度',dataIndex:'max_conf',render:percent},
          {title:'原图',render:(_,r)=><Tag color={r.image_status==='READY'?'cyan':'default'}>{r.image_status==='READY'?'已归档':'待上传'}</Tag>},
          {title:'核查',render:(_,r)=><Tag color={r.review_status==='APPROVED'?'green':r.review_status==='OPEN'?'orange':'default'}>
            {r.review_status==='APPROVED'?'已通过':r.review_status==='OPEN'?'待核查':'未入队'}</Tag>},
          {title:'',render:(_,r)=><Button type="link" onClick={()=>setSelection(r.id)}>打开</Button>},
        ]}/>
    </Card>
    <Drawer width="min(930px,100vw)" open={Boolean(selected)} onClose={()=>setSelection(null)} title="问题件证据">
      {selected&&<EvidenceWorkbench key={selected.id} row={selected} editable={editable} models={models.data}
        refresh={()=>{void list.refresh();}}/>}
    </Drawer>
  </>;
}
