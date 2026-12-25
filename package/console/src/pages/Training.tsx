import { useState } from 'react';
import { Alert, App, Button, Card, Form, Input, InputNumber, Modal, Select, Space, Table, Tabs, Tag } from 'antd';
import { CloudUploadOutlined, PlayCircleOutlined, ReloadOutlined } from '@ant-design/icons';
import { defaultTraining } from '../../../contracts/index.js';
import { get,json,localTime,messageOf,percent,useResource,type Account,type Edge,type Model } from '../api.js';

type Job={id:string;profile:string;status:string;training_settings:{device:string};failure:string|null;
  model_version:string|null;created_at:string;metrics:null|{map50:number;recall:number}};
type Sample={profile:string;kind:string;count:number;priority_count:number};
type Worker={gpu:boolean;device?:string;job_id?:string;last_seen:string}|null;
type Deployment={id:string;edge_id:string;station_id:string;model_version:string;action:string;state:string;created_at:string};
type ModalKind='weights'|'samples'|'run'|'release';
const jobLabel:Record<string,string>={QUEUED:'排队中',RUNNING:'运行中',SUCCEEDED:'完成',FAILED:'失败'};
const modelLabel:Record<string,string>={IMPORTED:'初始模型',CANDIDATE:'候选模型',APPROVED:'已发布'};
const deploymentLabel:Record<string,string>={SHADOW:'影子验证',ACTIVATE:'切换主模型',ROLLBACK:'回滚'};
const kindLabel:Record<string,string>={REVIEWED:'已核查',HISTORY:'历史样本',GOLDEN:'黄金评测集'};

export function Training({actor}:{actor:Account}){
  const canTrain=['admin','trainer'].includes(actor.role);
  const canPublish=['admin','publisher'].includes(actor.role);
  const models=useResource<Model[]>('/models',[],7000), jobs=useResource<Job[]>('/training/jobs',[],4000);
  const worker=useResource<Worker>('/training/worker',null,3500);
  const settings=useResource('/training/settings',defaultTraining);
  const samples=useResource<Sample[]>('/training/samples',[],7000);
  const deploy=useResource<Deployment[]>('/deployments',[],5000);
  const edges=useResource<Edge[]>('/edges',[],6000);
  const [modal,setModal]=useState<ModalKind|null>(null);
  const [files,setFiles]=useState<Record<string,File>>({});
  const [busy,setBusy]=useState(false);
  const [modelChoice,setModelChoice]=useState<Model|null>(null);
  const [targetEdge,setTargetEdge]=useState<string>();
  const [command,setCommand]=useState('SHADOW');
  const {message}=App.useApp();
  function open(kind:ModalKind){setModal(kind);setFiles({});setModelChoice(null);setTargetEdge(undefined);setCommand('SHADOW');}
  async function submit(values:Record<string,unknown>){
    setBusy(true);
    try{
      if(modal==='weights'){
        const form=new FormData();
        if (!files.weights) throw new Error('请选择 .pt 权重文件');
        form.append('weights',files.weights);
        form.append('metadata',JSON.stringify({...values,class_names:String(values.class_names).split(/[,，\n]+/).map(s=>s.trim()).filter(Boolean)}));
        await get('/models',{method:'POST',body:form});
      }else if(modal==='samples'){
        if(!files.image||!files.label)throw new Error('请同时选择图片和 YOLO 标签文件');
        const form=new FormData();
        form.append('profile',String(values.profile));form.append('kind',String(values.kind));
        form.append('image',files.image);form.append('label',files.label);
        await get('/training/samples',{method:'POST',body:form});
      }else if(modal==='run'){
        if(!modelChoice)throw new Error('请选择基础模型');
        const critical=String(values.critical_classes??'').split(/[,，\s]+/).filter(Boolean).map(Number);
        await get('/training/jobs',json('POST',{profile:modelChoice.profile,base_version:modelChoice.version_id,critical_classes:critical}));
      }else if(modal==='release'){
        await get('/deployments',json('POST',values));
      }
      setModal(null);void models.refresh();void jobs.refresh();void deploy.refresh();void samples.refresh();
      void message.success('已提交');
    }catch(e){void message.error(messageOf(e));}
    finally{setBusy(false);}
  }
  const file=(key:string,label:string,accept:string)=><Form.Item label={label}>
    <input type="file" accept={accept} onChange={e=>{const value=e.target.files?.[0];if(value)setFiles(old=>({...old,[key]:value}));}}/>
  </Form.Item>;
  const modelsTab=<Card extra={canPublish&&<Space wrap>
    <Button icon={<CloudUploadOutlined/>} onClick={()=>open('weights')}>导入模型</Button>
    <Button type="primary" onClick={()=>open('release')}>发布操作</Button>
  </Space>} title="模型版本">
    <Table rowKey="version_id" dataSource={models.data} loading={models.loading} scroll={{x:730}} columns={[
      {title:'版本',dataIndex:'version_id',render:v=><span className="mono">{v}</span>},
      {title:'方案',dataIndex:'profile'},{title:'状态',dataIndex:'state',render:v=><Tag color={v==='APPROVED'?'green':'blue'}>{modelLabel[v]??v}</Tag>},
      {title:'mAP@50',render:(_,r)=>r.metrics?percent(r.metrics.map50):'—'},
      {title:'核心召回率',render:(_,r)=>r.metrics?percent(r.metrics.recall):'—'},
      {title:'创建时间',dataIndex:'created_at',render:localTime},
    ]}/>
  </Card>;
  const jobTab=<>
    <Card title="训练任务" className="section-card" extra={canTrain&&<Button type="primary" icon={<PlayCircleOutlined/>} onClick={()=>open('run')}>新建训练</Button>}>
      <Table rowKey="id" dataSource={jobs.data} loading={jobs.loading} scroll={{x:660}} columns={[
        {title:'创建时间',dataIndex:'created_at',render:localTime},{title:'方案',dataIndex:'profile'},
        {title:'计算模式',render:(_,r)=><Tag>{r.training_settings.device}</Tag>},
        {title:'状态',dataIndex:'status',render:v=><Tag color={v==='FAILED'?'red':v==='SUCCEEDED'?'green':v==='RUNNING'?'cyan':'default'}>{jobLabel[v]??v}</Tag>},
        {title:'结果',render:(_,r)=>r.failure??r.model_version??'—'},
      ]}/>
    </Card>
    <Card title="训练设置" extra={worker.data&&<Tag color={worker.data.gpu?'cyan':'default'}>Worker · {worker.data.gpu?'支持 GPU':'CPU'}{worker.data.device?' · '+worker.data.device:''}</Tag>}>
      {!settings.loading&&<Form layout="vertical" key={JSON.stringify(settings.data)} initialValues={settings.data} disabled={!canTrain}
        onFinish={async body=>{
          try{await get('/training/settings',json('PUT',body));void settings.refresh();void message.success('已保存训练设置');}
          catch(e){void message.error(messageOf(e));}
        }}>
        <div className="field-grid">
          <Form.Item name="device" label="训练设备"><Select options={['CPU','GPU'].map(v=>({value:v,label:v}))}/></Form.Item>
          <Form.Item name="epochs" label="训练轮次"><InputNumber min={1} max={500}/></Form.Item>
          <Form.Item name="imgsz" label="训练尺寸（px）"><InputNumber step={32} min={64} max={2048}/></Form.Item>
          <Form.Item name="freeze" label="冻结层数"><InputNumber min={0} max={100}/></Form.Item>
          <Form.Item name="batch_size" label="批大小"><InputNumber min={1} max={128}/></Form.Item>
          <Form.Item name="new_to_history" label="每份新样本混入的历史样本份数"><InputNumber min={.1} max={100}/></Form.Item>
          <Form.Item name="auto_samples" label="自动训练新增样本数（0 为停用）"><InputNumber min={0} max={100000}/></Form.Item>
          <Form.Item name="auto_p0_samples" label="自动训练新增 P0 样本数（0 为停用）"><InputNumber min={0} max={100000}/></Form.Item>
          <Form.Item name="p0_weight" label="P0 样本权重"><Select options={[{value:2,label:'2 倍'},{value:3,label:'3 倍'}]}/></Form.Item>
        </div>
        <Button type="primary" htmlType="submit">保存训练设置</Button>
      </Form>}
    </Card>
  </>;
  return <>
    <div className="page-heading"><div><h1>模型与训练</h1><p>管理样本、训练任务、评测结果和工位发布</p></div>
      <Button icon={<ReloadOutlined/>} onClick={()=>{void models.refresh();void jobs.refresh();void samples.refresh();void deploy.refresh();}}>刷新</Button></div>
    {(models.error||jobs.error||samples.error)&&<Alert className="feedback" type="error" message={models.error||jobs.error||samples.error}/>}
    <Tabs items={[
      {key:'jobs',label:'训练任务',children:jobTab},{key:'models',label:'模型版本',children:modelsTab},
      {key:'samples',label:'数据集',children:<Card title="样本库" extra={canTrain&&<Button icon={<CloudUploadOutlined/>} onClick={()=>open('samples')}>导入样本</Button>}>
        <Table rowKey={r=>r.profile+'/'+r.kind} dataSource={samples.data} pagination={false} columns={[
          {title:'方案',dataIndex:'profile'},{title:'类型',dataIndex:'kind',render:v=>kindLabel[v]??v},{title:'图片数',dataIndex:'count'},
          {title:'P0 样本',dataIndex:'priority_count'},
        ]}/></Card>},
      {key:'deploy',label:'发布记录',children:<Card title="工位发布"><Table rowKey="id" dataSource={deploy.data} scroll={{x:650}} columns={[
        {title:'时间',dataIndex:'created_at',render:localTime},{title:'工位',dataIndex:'station_id'},
        {title:'模型',dataIndex:'model_version'},{title:'操作',dataIndex:'action',render:v=>deploymentLabel[v]??v},
        {title:'状态',dataIndex:'state',render:v=><Tag color={v==='PASSED'||v==='SUCCEEDED'?'green':v==='FAILED'?'red':'default'}>{jobLabel[v]??(v==='PASSED'?'验证通过':v)}</Tag>},
      ]}/></Card>},
    ]}/>
    <Modal open={modal!==null} title={modal==='weights'?'导入基础模型':modal==='samples'?'导入样本':modal==='run'?'创建训练任务':'发送发布指令'}
      onCancel={()=>setModal(null)} footer={null} destroyOnHidden>
      <Form key={modal} layout="vertical" onFinish={submit} initialValues={{profile:'default',kind:'HISTORY',action:'SHADOW'}}>
        {(modal==='weights'||modal==='samples')&&<Form.Item label="检测方案 ID" name="profile" rules={[{required:true}]}><Input/></Form.Item>}
        {modal==='weights'&&<>
          <Form.Item label="模型版本" name="version_id" rules={[{required:true}]}><Input/></Form.Item>
          <Form.Item label="类别名称（按 ID 顺序，用逗号分隔）" name="class_names" rules={[{required:true}]}><Input placeholder="part, scratch"/></Form.Item>
          {file('weights','权重文件','.pt')}
        </>}
        {modal==='samples'&&<>
          <Form.Item label="数据集" name="kind" rules={[{required:true}]}><Select options={['HISTORY','GOLDEN'].map(v=>({value:v,label:kindLabel[v]}))}/></Form.Item>
          {file('image','图片','image/jpeg,image/png')}{file('label','同名 YOLO 标签','.txt')}
        </>}
        {modal==='run'&&<>
          <Form.Item label="基础模型" name="base_version" rules={[{required:true}]}>
            <Select onChange={v=>setModelChoice(models.data.find(m=>m.version_id===v)??null)}
              options={models.data.map(m=>({value:m.version_id,label:m.profile+' / '+m.version_id}))}/>
          </Form.Item>
          <Form.Item label="核心类别 ID（留空时使用全部类别）" name="critical_classes"><Input placeholder="1, 2"/></Form.Item>
        </>}
        {modal==='release'&&<>
          <Form.Item name="action" label="操作" rules={[{required:true}]}><Select onChange={setCommand} options={
            Object.entries(deploymentLabel).map(([value,label])=>({value,label}))}/></Form.Item>
          <Form.Item name="edge_id" label="Edge" rules={[{required:true}]}><Select onChange={setTargetEdge}
            options={edges.data.map(e=>({value:e.edge_id,label:e.edge_id+(e.online?'':' · 离线')}))}/></Form.Item>
          <Form.Item name="station_id" label="工位" rules={[{required:true}]}><Select
            options={(edges.data.find(e=>e.edge_id===targetEdge)?.status?.stations??[]).map(s=>({value:s.station_id,label:s.station_id}))}/></Form.Item>
          {command!=='ROLLBACK'&&<Form.Item name="model_version" label="目标模型" rules={[{required:true}]}>
            <Select options={models.data.filter(m=>m.metrics).map(m=>({value:m.version_id,label:m.version_id}))}/>
          </Form.Item>}
        </>}
        <Button type="primary" htmlType="submit" loading={busy}>提交</Button>
      </Form>
    </Modal>
  </>;
}
