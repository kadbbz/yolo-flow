import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { Alert, App, Badge, Button, Card, Drawer, Form, Input, InputNumber, Radio, Segmented, Select, Space, Switch, Table, Tag } from 'antd';
import { PlusOutlined, ReloadOutlined, SaveOutlined } from '@ant-design/icons';
import { defaults, stationConfig, type StationConfig } from '../../../contracts/index.js';
import { get,json,localTime,messageOf,useResource,type Account,type Edge,type Model } from '../api.js';

type Target = {device:'CPU'|'GPU';version:number;stations:Array<StationConfig & {config_version:number;applied?:{state:string;config_version:number;device:string;message?:string}}>};
type RegionTool = 'ROI'|'EXIT'|'BAND'|'TEXTURE';
const stateNames:Record<string,string>={RUNNING:'运行中',DISABLED:'已停用',WAITING:'等待配置',CONFIG_ERROR:'配置有误',ERROR:'异常'};
const sensorOptions = [{value:'ENCODER',label:'编码器定距触发'},{value:'VISION',label:'视觉位移'}];
const workOptions = [{value:'DISCRETE',label:'离散工件'},{value:'CONTINUOUS',label:'连续工件'}];
const num = (name:keyof StationConfig,title:string,min=0,max?:number,step?:number)=><Form.Item key={name} name={name} label={title}>
  <InputNumber min={min} max={max} step={step} style={{width:'100%'}}/>
</Form.Item>;
const text = (name:keyof StationConfig,title:string)=><Form.Item key={name} name={name} label={title}><Input/></Form.Item>;

function Geometry({config,change}:{config:StationConfig;change:(cfg:Partial<StationConfig>)=>void}){
  const ref=useRef<HTMLCanvasElement>(null);
  const [tool,setTool]=useState<RegionTool>(config.work_mode==='DISCRETE'?'ROI':'BAND');
  const [first,setFirst]=useState<[number,number]|null>(null);
  const [picture,setPicture]=useState<HTMLImageElement|null>(null);
  const paint=config.work_mode==='DISCRETE'?config.roi:tool==='TEXTURE'?config.texture_roi:config.band;
  useEffect(()=>{
    setTool(config.work_mode==='DISCRETE'?'ROI':'BAND');setFirst(null);
  },[config.work_mode]);
  useEffect(()=>{
    const canvas=ref.current,ctx=canvas?.getContext('2d');
    if (!canvas||!ctx) return;
    const {width:w,height:h}=canvas;
    ctx.fillStyle='#172c36';ctx.fillRect(0,0,w,h);
    if (picture) ctx.drawImage(picture,0,0,w,h);
    else {
      ctx.strokeStyle='#26414b';ctx.lineWidth=1;
      for(let x=0;x<w;x+=w/16){ctx.beginPath();ctx.moveTo(x,0);ctx.lineTo(x,h);ctx.stroke();}
      for(let y=0;y<h;y+=h/9){ctx.beginPath();ctx.moveTo(0,y);ctx.lineTo(w,y);ctx.stroke();}
    }
    const [x0,y0,x1,y1]=paint;
    ctx.strokeStyle='#8de2bf';ctx.fillStyle='#5dcbb32a';ctx.lineWidth=2;
    ctx.fillRect(x0*w,y0*h,(x1-x0)*w,(y1-y0)*h);ctx.strokeRect(x0*w,y0*h,(x1-x0)*w,(y1-y0)*h);
    if (config.work_mode==='DISCRETE'){
      const [[a,b],[c,d]]=config.exit_line;
      ctx.strokeStyle='#ffd17e';ctx.beginPath();ctx.moveTo(a*w,b*h);ctx.lineTo(c*w,d*h);ctx.stroke();
    }
    if(first){ctx.fillStyle='#fff';ctx.beginPath();ctx.arc(first[0]*w,first[1]*h,5,0,Math.PI*2);ctx.fill();}
  },[config.exit_line,config.work_mode,first,paint,picture]);
  function click(e:PointerEvent<HTMLCanvasElement>){
    const {left,top,width,height}=e.currentTarget.getBoundingClientRect();
    const bound=(v:number)=>Math.round(Math.min(1,Math.max(0,v))*1000)/1000;
    const p:[number,number]=[bound((e.clientX-left)/width),bound((e.clientY-top)/height)];
    if(!first){setFirst(p);return;}
    if(tool==='EXIT') change({exit_line:[first,p]});
    else {
      const rect:[number,number,number,number]=[Math.min(first[0],p[0]),Math.min(first[1],p[1]),Math.max(first[0],p[0]),Math.max(first[1],p[1])];
      if(rect[0]<rect[2]&&rect[1]<rect[3])change(tool==='ROI'?{roi:rect}:tool==='TEXTURE'?{texture_roi:rect}:{band:rect});
    }
    setFirst(null);
  }
  return <Card size="small" title="画面区域" className="section-card"
    extra={<label className="ant-btn ant-btn-default ant-btn-sm">打开本地标定图<input type="file" accept="image/*" hidden onChange={e=>{
      const file=e.target.files?.[0];if(!file)return;
      const url=URL.createObjectURL(file),image=new Image();
      image.onload=()=>{setPicture(image);URL.revokeObjectURL(url);};
      image.onerror=()=>URL.revokeObjectURL(url);image.src=url;
    }}/></label>}>
    <Space wrap className="feedback">
      <Segmented<RegionTool> options={config.work_mode==='DISCRETE'?[{value:'ROI',label:'判定区'},{value:'EXIT',label:'离开线'}]:
        config.position_source==='VISION'?[{value:'BAND',label:'检测带'},{value:'TEXTURE',label:'位移测量区'}]:[{value:'BAND',label:'检测带'}]}
        value={tool} onChange={v=>{setTool(v);setFirst(null);}}/>
      <span className="muted">{first?'点击第二个点':'点击两个点确定范围'}</span>
    </Space>
    <div className="geometry"><canvas ref={ref} width={640} height={360} onPointerDown={click}/></div>
  </Card>;
}

function StationEditor({station,edge,save,models}:{station:StationConfig;edge:string;save:()=>void;models:Model[]}){
  const [form]=Form.useForm();
  const [shape,setShape]=useState(station);
  const [thresholdText,setThresholdText]=useState(JSON.stringify(station.thresholds,null,2));
  const [parts,setParts]=useState(station.part_classes.join(','));
  const [defects,setDefects]=useState(station.defect_classes.join(','));
  const [busy,setBusy]=useState(false);
  const {message}=App.useApp();
  const work=Form.useWatch('work_mode',form)??station.work_mode;
  const source=Form.useWatch('source',form)??station.source;
  const position=Form.useWatch('position_source',form)??station.position_source;
  const profile=Form.useWatch('profile',form)??station.profile;
  const direction = Form.useWatch('direction',form)??station.direction;
  async function submit(values:Partial<StationConfig>){
    setBusy(true);
    try {
      const config=stationConfig.parse({
        ...station,...values,roi:shape.roi,exit_line:shape.exit_line,band:shape.band,texture_roi:shape.texture_roi,
        part_classes:parts.split(/[,，\s]+/).filter(Boolean).map(Number),
        defect_classes:defects.split(/[,，\s]+/).filter(Boolean).map(Number),
        thresholds:JSON.parse(thresholdText||'{}'),
      });
      await get('/edges/'+edge+'/stations/'+config.station_id,json('PUT',config));
      void message.success('工位配置已下发');
      save();
    } catch(e){void message.error(messageOf(e));}
    finally{setBusy(false);}
  }
  return <Form form={form} layout="vertical" initialValues={station} onFinish={submit} scrollToFirstError>
    <Card size="small" title="检测方案" className="section-card">
      <div className="field-grid">
        {text('station_id','工位 ID')}{text('name','工位名称')}{text('profile','检测方案 ID')}
        <Form.Item label="工作模式" name="work_mode"><Radio.Group optionType="button" options={workOptions}/></Form.Item>
        <Form.Item label="采集来源" name="source"><Select options={[
          {value:'DEMO',label:'演示画面'},{value:'RTSP',label:'RTSP 相机'},
          {value:'TRIGGER_DIRECTORY',label:'硬件触发目录',disabled:work!=='CONTINUOUS'||position!=='ENCODER'},
        ]}/></Form.Item>
        <Form.Item label="主模型" name="model_version"><Select allowClear
          onClear={()=>form.setFieldValue('model_version',null)}
          options={models.filter(m=>m.profile===profile&&m.state!=='CANDIDATE').map(m=>({value:m.version_id,label:m.version_id}))}/>
        </Form.Item>
        <Form.Item label="启用工位" name="enabled" valuePropName="checked"><Switch/></Form.Item>
        {source==='RTSP'&&<Form.Item label="相机 RTSP 地址" name="source_uri"><Input.Password autoComplete="off"/></Form.Item>}
      </div>
    </Card>
    <Geometry config={{...shape,work_mode:work,position_source:position,texture_roi:shape.texture_roi??defaults().texture_roi}} change={patch=>setShape(old=>({...old,...patch}))}/>
    <Card size="small" title={work==='DISCRETE'?'离散工件设置':'连续工件设置'} className="section-card">
      <div className="field-grid">
        <Form.Item label="输送方向">
          <Select value={direction.join(',')} options={[
            {value:'0,1',label:'从上向下'},{value:'0,-1',label:'从下向上'},{value:'1,0',label:'从左向右'},{value:'-1,0',label:'从右向左'},
          ]} onChange={v=>form.setFieldValue('direction',v.split(',').map(Number))}/>
        </Form.Item>
        <Form.Item name="direction" hidden><Input/></Form.Item>
        <Form.Item label="缺陷类别 ID"><Input value={defects} onChange={e=>setDefects(e.target.value)}/></Form.Item>
        {work==='DISCRETE'?<>
          <Form.Item label="主体或托盘类别 ID"><Input value={parts} onChange={e=>setParts(e.target.value)}/></Form.Item>
          <Form.Item label="主体跟踪器" name="tracker"><Select options={[{value:'bytetrack.yaml',label:'ByteTrack'},{value:'botsort.yaml',label:'BoT-SORT'}]}/></Form.Item>
          <Form.Item label="代表帧" name="representative"><Select options={[{value:'BEST',label:'缺陷最佳帧'},{value:'EXIT',label:'过线代表帧'}]}/></Form.Item>
          {num('alarm_frames','报警连续命中帧数',1,600)}
          {num('min_roi_frames','判定所需有效帧数',1,600)}{num('lost_frames','遮挡容忍帧数',1,600)}
          {num('line_deadband','过线防抖带',0,1,.005)}{num('reset_distance','上游复位距离',0,1,.01)}
        </>:<>
          <Form.Item label="里程来源" name="position_source"><Select options={sensorOptions}/></Form.Item>
          {text('batch_id','批次或卷料 ID')}{num('origin','起始里程')}
          {num('fov',position==='ENCODER'?'视野长度（mm）':'检测带标定高度（px）',1)}
          {num('step',position==='ENCODER'?'采样步长（mm）':'采样步长（px）',1)}
          {num('position_tolerance','纵向位置容差',.01)}
          {num('x_tolerance','横向位置容差',0,1,.01)}
          {position==='ENCODER'&&<Form.Item label="图像里程方向" name="encoder_axis"><Select options={[
            {value:'ALONG_MOTION',label:'沿输送方向递增'},{value:'AGAINST_MOTION',label:'逆输送方向递增'},
          ]}/></Form.Item>}
          {position==='VISION'&&<>{num('still_pixels','静止像素阈值',0)}{num('mm_per_px','物理标定 mm/px',.001)}</>}
        </>}
      </div>
    </Card>
    <Card size="small" title="判定、缓冲与留存" className="section-card">
      <div className="field-grid">
        {num('infer_threshold','推理置信度阈值',0,1,.01)}
        {num('defect_threshold','缺陷判定阈值',0,1,.01)}
        {num('alarm_threshold','现场报警阈值',0,1,.01)}
        {num('gray_low','灰区下限',0,1,.01)}{num('gray_high','灰区上限',0,1,.01)}
        {num('high_sample_ratio','高置信度问题件抽样比例',0,1,.01)}
        {num('blind_sample_ratio','正常件本地盲抽比例',0,1,.01)}
        {num('retention_days','正常件保留天数',1,3650)}
        {num('archive_every','每隔多少个正常件保存一张',1,10000)}
        {num('disk_warn_percent','磁盘告警占用百分比',1,99)}
        {num('max_fps','采样帧率上限',.1,240)}
        {num('buffer_frames','视频缓冲帧数上限',2,300)}
        {num('buffer_ms','缓存时长上限（ms）',20,30000)}
        {num('buffer_mb','缓存内存上限（MiB）',4,2048)}
        {num('latency_ms','检测时限（ms）',50,60000)}
        {num('settle_timeout_s','配置切换等待结算上限（秒）',.1,3600)}
      </div>
      <Form.Item label="逐类阈值 JSON">
        <Input.TextArea rows={2} placeholder={'{"1":{"defect":0.4,"alarm":0.65}}'} value={thresholdText}
          onChange={e=>setThresholdText(e.target.value)}/>
      </Form.Item>
    </Card>
    <Button htmlType="submit" type="primary" icon={<SaveOutlined/>} loading={busy}>保存并下发</Button>
  </Form>;
}

export function Edges({actor}:{actor:Account}){
  const nodes=useResource<Edge[]>('/edges',[],4000);
  const [edge,setEdge]=useState<string|null>(null);
  const [station,setStation]=useState<StationConfig|null>(null);
  const manageable=['admin','operator'].includes(actor.role);
  const config=useResource<Target>(edge&&manageable?'/edges/'+edge+'/config':null,{device:'CPU',version:0,stations:[]},5000);
  const models=useResource<Model[]>('/models',[]);
  const {message}=App.useApp();
  const active=nodes.data.find(n=>n.edge_id===edge);
  return <>
    <div className="page-heading"><div><h1>边缘节点</h1><p>查看关联 Edge，按工位配置工作模式与检测参数</p></div>
      <Button icon={<ReloadOutlined/>} onClick={()=>void nodes.refresh()}>刷新</Button></div>
    {nodes.error&&<Alert type="error" className="feedback" message={nodes.error}/>}
    <Card>
      <Table rowKey="edge_id" dataSource={nodes.data} loading={nodes.loading} scroll={{x:760}}
        locale={{emptyText:'尚无 Edge 接入。Edge 首次连接后会自动出现在这里。'}}
        columns={[
          {title:'Edge ID',dataIndex:'edge_id',render:(id)=><span className="mono">{id}</span>},
          {title:'连接状态',dataIndex:'online',render:(online)=><Badge status={online?'success':'default'} text={online?'在线':'离线'}/>},
          {title:'设备',render:(_,r)=><Space><Tag>{r.device}</Tag>{r.status?.gpu&&<Tag color="cyan">支持 GPU</Tag>}</Space>},
          {title:'工位',render:(_,r)=>r.status?.stations?.length??0},
          {title:'磁盘',render:(_,r)=>r.status?.disk_percent!=null?r.status.disk_percent+'%':'—'},
          {title:'最近心跳',dataIndex:'last_seen',render:localTime},
          {title:'',render:(_,r)=><Button type="link" onClick={()=>{setEdge(r.edge_id);setStation(null);}}>查看</Button>},
        ]}/>
    </Card>
    <Drawer open={Boolean(edge)} onClose={()=>{setEdge(null);setStation(null);}} width="min(880px,100vw)"
      title={station?'工位设置':'Edge 身份与工位'} extra={station&&<Button onClick={()=>setStation(null)}>返回工位</Button>}>
      {station&&edge?<StationEditor key={station.station_id} station={station} edge={edge} models={models.data}
        save={()=>{setStation(null);void config.refresh();}}/>:<>
        <p className="mono">{edge}</p>
        {active&&<p><Badge status={active.online?'success':'default'} text={active.online?'在线':'离线'}/>　最近心跳 {localTime(active.last_seen)}　待补传 {active.status?.pending??0}</p>}
        {config.error&&manageable&&<Alert type="error" message={config.error} className="feedback"/>}
        {edge&&manageable&&<Space wrap className="feedback">
          <span>推理计算模式</span><Segmented options={['CPU','GPU']} value={config.data.device} onChange={async device=>{
            try{await get('/edges/'+edge+'/device',json('PUT',{device}));void config.refresh();void message.success('计算模式已下发');}
            catch(e){void message.error(messageOf(e));}
          }}/>
          <Button type="primary" icon={<PlusOutlined/>} onClick={()=>setStation(defaults('station-'+(config.data.stations.length+1)))}>添加工位</Button>
        </Space>}
        {manageable?<Table rowKey="station_id" dataSource={config.data.stations} pagination={false} columns={[
          {title:'工位',dataIndex:'name'},{title:'工作模式',render:(_,r)=>r.work_mode==='DISCRETE'?'离散工件':'连续工件'},
          {title:'生效状态',render:(_,r)=><div><Tag color={r.applied?.state==='RUNNING'?'green':'default'}>{stateNames[r.applied?.state??'']??'待回执'}</Tag>
            {r.applied?.device&&<Tag>{r.applied.device}</Tag>}
            <small className="block muted">目标 {r.config_version} / 已生效 {r.applied?.config_version??'—'}</small>{r.applied?.message}</div>},
          {title:'',render:(_,r)=><Button type="link" onClick={()=>setStation(r)}>配置</Button>},
        ]}/>:<Table rowKey="station_id" pagination={false} dataSource={active?.status?.stations??[]} columns={[
          {title:'工位',dataIndex:'station_id'},{title:'状态',dataIndex:'state',render:v=>stateNames[v]??v},{title:'模型',dataIndex:'model_version'},
        ]}/>}
      </>}
    </Drawer>
  </>;
}
