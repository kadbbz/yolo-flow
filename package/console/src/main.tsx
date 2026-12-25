import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Alert, App, Button, ConfigProvider, Form, Input, Layout, Menu, Spin, Tag } from 'antd';
import localeModule from 'antd/locale/zh_CN.js';
import { AppstoreOutlined, AuditOutlined, ClusterOutlined, ExperimentOutlined,
  LogoutOutlined, ScanOutlined, TagsOutlined, UserOutlined } from '@ant-design/icons';
import { get, json, messageOf, type Account } from './api.js';
import { Overview } from './pages/Overview.js';
import { Edges } from './pages/Edges.js';
import { Reviews } from './pages/Reviews.js';
import { Training } from './pages/Training.js';
import { Audit } from './pages/Audit.js';
import 'antd/dist/reset.css';
import './styles.css';

type Session = {initialized:boolean;actor:Account|null};
const pages = [
  {key:'overview',label:'运行总览',icon:<AppstoreOutlined/>},
  {key:'edges',label:'边缘节点',icon:<ClusterOutlined/>},
  {key:'reviews',label:'问题件核查',icon:<TagsOutlined/>},
  {key:'training',label:'模型与训练',icon:<ExperimentOutlined/>},
  {key:'audit',label:'操作审计',icon:<AuditOutlined/>},
];
const zhCN = localeModule.default ?? localeModule;
function Brand(){return <div className="brand"><span><ScanOutlined/></span><div><b>YOLO flow</b><small>工业视觉质检</small></div></div>;}
function Console(){
  const [session,setSession]=useState<Session|undefined>();
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [page,setPage]=useState(()=>location.hash.slice(1)||'overview');
  const {message}=App.useApp();
  async function refresh(){try{setSession(await get<Session>('/session'));setError('');}catch(e){setError(messageOf(e));}}
  useEffect(()=>{void refresh();const change=()=>setPage(location.hash.slice(1)||'overview');window.addEventListener('hashchange',change);return()=>window.removeEventListener('hashchange',change);},[]);
  if (!session) return <div className="splash">{error?<Alert type="error" message={error} action={<Button onClick={()=>void refresh()}>重试</Button>}/>:<Spin size="large"/>}</div>;
  if (!session.actor) return <main className="login">
    <section className="login-card">
      <Brand/>
      <h1>{session.initialized?'登录控制台':'创建管理员'}</h1>
      {error&&<Alert type="error" showIcon message={error} className="feedback"/>}
      <Form layout="vertical" onFinish={async (body)=>{
        setBusy(true);setError('');
        try{const actor=await get<Account>(session.initialized?'/login':'/setup',json('POST',body));setSession({initialized:true,actor});}
        catch(e){setError(messageOf(e));}finally{setBusy(false);}
      }}>
        <Form.Item label="账号" name="username" rules={[{required:true,message:'请输入账号'}]}>
          <Input autoComplete="username"/>
        </Form.Item>
        <Form.Item label="密码" name="password" rules={[{required:true,message:'请输入密码'},{min:10,message:'至少 10 个字符'}]}>
          <Input.Password autoComplete={session.initialized?'current-password':'new-password'}/>
        </Form.Item>
        <Button type="primary" htmlType="submit" loading={busy} block>{session.initialized?'登录':'创建并登录'}</Button>
      </Form>
    </section>
  </main>;
  const actor=session.actor;
  const showAudit=['admin','operator','publisher'].includes(actor.role);
  const menu=pages.filter((p)=>p.key!=='audit'||showAudit);
  const active=menu.some((p)=>p.key===page)?page:'overview';
  return <Layout className="console">
    <Layout.Sider theme="dark" width={222} breakpoint="lg" collapsedWidth={58} className="side">
      <Brand/>
      <Menu mode="inline" theme="dark" selectedKeys={[active]} items={menu}
        onClick={({key})=>{location.hash=key;setPage(key);}}/>
      <div className="side-footer"><span className="side-dot"/>Centre 控制台</div>
    </Layout.Sider>
    <Layout>
      <Layout.Header className="topbar">
        <span>{menu.find((p)=>p.key===active)?.label}</span>
        <div><Tag icon={<UserOutlined/>} bordered={false}>{actor.username}</Tag>
          <Button type="text" icon={<LogoutOutlined/>} onClick={async()=>{
            try{await get('/logout',json('POST',{}));setSession({initialized:true,actor:null});}
            catch(e){void message.error(messageOf(e));}
          }}>退出</Button></div>
      </Layout.Header>
      <Layout.Content className="main">
        {active==='overview'&&<Overview/>}
        {active==='edges'&&<Edges actor={actor}/>}
        {active==='reviews'&&<Reviews actor={actor}/>}
        {active==='training'&&<Training actor={actor}/>}
        {active==='audit'&&<Audit actor={actor}/>}
      </Layout.Content>
    </Layout>
  </Layout>;
}
createRoot(document.getElementById('root')!).render(<StrictMode>
  <ConfigProvider locale={zhCN} theme={{token:{colorPrimary:'#128379',borderRadius:10,colorBgContainer:'#fff',
    colorText:'#182b36',colorTextSecondary:'#536875',fontFamily:'Inter, "Microsoft YaHei UI", sans-serif'},
    components:{Layout:{siderBg:'#142330',headerBg:'#ffffff'},Menu:{darkItemBg:'#142330',darkItemSelectedBg:'#257068'},
      Table:{headerBg:'#f4f8f9'}}}}>
    <App><Console/></App>
  </ConfigProvider>
</StrictMode>);
