import { useCallback } from 'react';
import { Alert, Badge, Button, Card, Empty, Progress, Table, Tag } from 'antd';
import { ClusterOutlined, CheckCircleOutlined, WarningOutlined, TagsOutlined, ReloadOutlined } from '@ant-design/icons';
import { localTime, number, percent, useLive, useResource } from '../api.js';

type Line = {edge_id:string;station_id:string;normal_count:number;problem_count:number};
type Report = {normal:number;problems:number;open_reviews:number;online:number;stations:Line[];
  alerts:Array<{actor:string;target:string;created_at:string;detail:{event_id:string;reason:string;timestamp:string}}>};
const initial={normal:0,problems:0,open_reviews:0,online:0,stations:[],alerts:[]};
const reasons:Record<string,string>={defect_threshold:'超过缺陷报警阈值',track_lost:'工件轨迹丢失',
  camera_disconnected:'相机连接中断',inference_backlog:'检测队列积压',missing_slice:'缺失材料切片',
  visual_position_lost:'视觉里程失效',storage_low:'本地存储空间不足',inspection_deadline:'检测超时',
  incomplete_roi_coverage:'判定区有效帧不足'};
export function Overview(){
  const {data,error,loading,refresh} = useResource<Report>('/overview',initial,8000);
  const live=useLive(useCallback(()=>{void refresh();},[refresh]));
  const full=data.normal+data.problems;
  const stats=[
    {name:'在线 Edge',value:data.online,icon:<ClusterOutlined/>,tone:'teal',suffix:'个节点'},
    {name:'正常判定',value:data.normal,icon:<CheckCircleOutlined/>,tone:'green',suffix:full?percent(data.normal/full):'—'},
    {name:'问题判定',value:data.problems,icon:<WarningOutlined/>,tone:'orange',suffix:full?percent(data.problems/full):'—'},
    {name:'待核查',value:data.open_reviews,icon:<TagsOutlined/>,tone:'blue',suffix:'条任务'},
  ];
  return <>
    <div className="page-heading"><div><h1>运行总览</h1><p>工位判定、现场告警与核查进度</p></div>
      <div className="heading-actions"><Badge status={live?'success':'default'} text={live?'实时更新':'定期刷新'}/>
        <Button icon={<ReloadOutlined/>} onClick={()=>void refresh()}>刷新</Button></div></div>
    {error&&<Alert type="error" showIcon message={error} className="feedback"/>}
    <section className="metric-grid">
      {stats.map(s=><Card key={s.name} className="metric">
        <div className="metric-top"><span>{s.name}</span><span className={'metric-icon '+s.tone}>{s.icon}</span></div>
        <div className="metric-num">{number(s.value)}</div><span className="muted">{s.suffix}</span>
      </Card>)}
    </section>
    <div className="dashboard-grid">
      <Card title="工位判定" extra={<a href="#edges">管理工位</a>}>
        <Table size="middle" loading={loading} rowKey={r=>r.edge_id+'/'+r.station_id} dataSource={data.stations}
          pagination={{pageSize:8,showSizeChanger:false}} locale={{emptyText:<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="等待工位上报判定"/>}}
          columns={[
            {title:'工位',dataIndex:'station_id',render:(s,r)=><div><b>{s}</b><small className="block muted">{r.edge_id}</small></div>},
            {title:'正常',dataIndex:'normal_count',render:number},{title:'问题',dataIndex:'problem_count',render:number},
            {title:'问题比例',width:150,render:(_,r)=><Progress percent={Math.round(100*Number(r.problem_count)/Math.max(1,Number(r.normal_count)+Number(r.problem_count)))} size="small" strokeColor="#c28544"/>},
          ]}/>
      </Card>
      <Card title="现场告警" className="alert-panel">
        {data.alerts.length===0?<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无现场告警"/>:
          data.alerts.slice(0,7).map(a=><div className="alert-row" key={a.detail.event_id}>
            <WarningOutlined className="warn"/><div><b>{reasons[a.detail.reason]??a.detail.reason}</b>
              <small className="block muted">{a.target} · {localTime(a.detail.timestamp)}</small></div>
            <Tag bordered={false} color="orange">告警</Tag></div>)}
      </Card>
    </div>
  </>;
}
