import { useState } from 'react';
import { Alert, App, Button, Card, Form, Input, Modal, Select, Table, Tag } from 'antd';
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import { get,json,localTime,messageOf,useResource,type Account } from '../api.js';

type Log={id:number;actor:string;action:string;target:string;detail:unknown;created_at:string};
const labels:Record<string,string>={edge_register:'Edge 注册',edge_reconnect:'Edge 重连',edge_disconnect:'Edge 断开',
  edge_identity_conflict:'Edge 身份冲突',station_config:'工位配置',device_config:'推理模式更新',setup:'初始化',
  annotation_approve:'样本核查',train_create:'创建训练任务',train_complete:'训练完成',
  train_settings:'训练参数更新',edge_alert:'现场告警',model_import:'模型导入',sample_import:'样本导入',account_create:'新增账号'};
export function Audit({actor}:{actor:Account}){
  const log=useResource<Log[]>('/audit',[],6000);
  const accounts=useResource<Account[]>(actor.role==='admin'?'/accounts':null,[]);
  const [detail,setDetail]=useState<Log|null>(null);
  const [newAccount,setNewAccount]=useState(false);
  const {message}=App.useApp();
  return <>
    <div className="page-heading"><div><h1>操作审计</h1><p>追溯节点连接、配置、核查和模型发布</p></div>
      <Button icon={<ReloadOutlined/>} onClick={()=>void log.refresh()}>刷新</Button></div>
    {log.error&&<Alert type="error" className="feedback" message={log.error}/>}
    <Card className="section-card">
      <Table rowKey="id" dataSource={log.data} loading={log.loading} scroll={{x:670}} columns={[
        {title:'时间',dataIndex:'created_at',render:localTime},{title:'事件',dataIndex:'action',render:v=><Tag>{labels[v]??v}</Tag>},
        {title:'来源',dataIndex:'actor',render:v=><span className="mono">{v}</span>},{title:'目标',dataIndex:'target'},
        {title:'',render:(_,r)=><Button type="link" onClick={()=>setDetail(r)}>详情</Button>},
      ]}/>
    </Card>
    {actor.role==='admin'&&<Card title="账号" extra={<Button icon={<PlusOutlined/>} onClick={()=>setNewAccount(true)}>添加账号</Button>}>
      <Table rowKey="username" dataSource={accounts.data} pagination={false} columns={[{title:'账号',dataIndex:'username'},{title:'角色',dataIndex:'role'}]}/>
    </Card>}
    <Modal open={Boolean(detail)} title={detail?labels[detail.action]??detail.action:''} onCancel={()=>setDetail(null)} footer={null}>
      <pre style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{JSON.stringify(detail?.detail,null,2)}</pre>
    </Modal>
    <Modal open={newAccount} title="添加账号" onCancel={()=>setNewAccount(false)} footer={null} destroyOnHidden>
      <Form layout="vertical" onFinish={async(body)=>{
        try{await get('/accounts',json('POST',body));setNewAccount(false);await accounts.refresh();void log.refresh();}
        catch(e){void message.error(messageOf(e));}
      }}>
        <Form.Item name="username" label="账号" rules={[{required:true}]}><Input/></Form.Item>
        <Form.Item name="password" label="密码" rules={[{required:true,min:10}]}><Input.Password autoComplete="new-password"/></Form.Item>
        <Form.Item name="role" label="角色" rules={[{required:true}]}><Select options={[
          {value:'viewer',label:'查看'},{value:'operator',label:'工位配置'},{value:'reviewer',label:'样本审核'},
          {value:'trainer',label:'训练'},{value:'publisher',label:'模型发布'},{value:'admin',label:'管理员'},
        ]}/></Form.Item>
        <Button type="primary" htmlType="submit">创建账号</Button>
      </Form>
    </Modal>
  </>;
}
