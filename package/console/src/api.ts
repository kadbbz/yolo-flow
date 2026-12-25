import { useCallback, useEffect, useState } from 'react';

export type Account = {username:string;role:string};
export type Edge = {
  edge_id:string;device:'CPU'|'GPU';online:number;version:number;last_seen:string|null;
  status:null | {gpu?:boolean;disk_percent?:number;pending?:number;stations?:Array<{station_id:string;state:string;model_version?:string;device?:string;config_version:number;message?:string}>};
};
export type Model = {
  version_id:string;profile:string;base_version:string|null;class_names:string[];state:string;
  metrics:null|{map50:number;recall:number};created_at:string;
};

export async function get<T>(path:string, options:RequestInit={}):Promise<T> {
  const response = await fetch('/api'+path,options);
  const value = await response.json().catch(()=>({message:'请求未返回有效数据'}));
  if (!response.ok) throw new Error(value.message ?? '请求失败');
  return value as T;
}
export const json = (method:string, data:unknown):RequestInit => ({
  method, headers:{'Content-Type':'application/json'}, body:JSON.stringify(data),
});
export const percent = (n:number) => new Intl.NumberFormat('zh-CN',{style:'percent',maximumFractionDigits:1}).format(n);
export const number = (n:number|string) => Number(n).toLocaleString('zh-CN');
export const localTime = (time?:string|null) => time ? new Date(time).toLocaleString('zh-CN',{hour12:false}) : '—';
export const messageOf = (e:unknown) => e instanceof Error ? e.message : '操作失败';

export function useResource<T>(path:string|null, fallback:T, interval=0) {
  const [data,setData]=useState<T>(fallback);
  const [error,setError]=useState('');
  const [loading,setLoading]=useState(true);
  const refresh = useCallback(async (signal?:AbortSignal)=>{
    if (!path) return;
    try {
      const result = await get<T>(path,{signal});
      if (!signal?.aborted) { setData(result); setError(''); }
    } catch (e) {
      if (!signal?.aborted) setError(messageOf(e));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  },[path]);
  useEffect(()=>{
    if (!path) {setLoading(false);return;}
    const controller = new AbortController();
    setLoading(true);
    void refresh(controller.signal);
    let timer:number|undefined;
    if (interval>0) timer=window.setInterval(()=>{void refresh(controller.signal);},interval);
    return ()=>{controller.abort();if (timer) window.clearInterval(timer);};
  },[refresh,interval,path]);
  return {data,error,loading,refresh};
}

export function useLive(refresh:()=>void) {
  const [connected,setConnected]=useState(false);
  useEffect(()=>{
    let closed=false,timer=0, throttle=0;
    let socket:WebSocket;
    const connect=()=>{
      socket=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/live');
      socket.onopen=()=>setConnected(true);
      socket.onclose=()=>{setConnected(false);if (!closed) timer=window.setTimeout(connect,3000);};
      socket.onmessage=()=>{
        if (throttle) return;
        throttle=window.setTimeout(()=>{throttle=0;refresh();},500);
      };
    };
    connect();
    return ()=>{closed=true;window.clearTimeout(timer);window.clearTimeout(throttle);socket?.close();};
  },[refresh]);
  return connected;
}
