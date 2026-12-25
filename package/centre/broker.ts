import { createServer as createTcpServer, type Socket } from 'node:net';
import { createServer as createTlsServer } from 'node:tls';
import { readFile } from 'node:fs/promises';
import { Aedes, type AuthenticateError, type Client, type AedesPublishPacket } from 'aedes';
import type { Pool } from 'mysql2/promise';
import { equal } from './auth.js';
import { audit } from './db.js';
import { register, sendConfig, type Send } from './edges.js';

const UP = new Set(['status','heartbeat','inspection','alert','ack']);
const DOWN = new Set(['config','command','receipt']);
const PREFIX = 'yolo-flow/edge/';

export function edgeTopic(subject: string, topic: string, direction: 'publish'|'subscribe') {
  if (!topic.startsWith(PREFIX+subject+'/')) return false;
  const leaf = topic.slice(PREFIX.length + subject.length + 1);
  return (direction === 'publish' ? UP : DOWN).has(leaf);
}

export async function startBroker(
  db: Pool, workerSecret: string,
  receive: (edgeId: string, kind: string, body: unknown, send: Send) => Promise<void>,
) {
  const broker = await Aedes.createBroker({
    connectTimeout:5000,keepaliveLimit:90,queueLimit:24,maxSubscriptions:8,
    maxClientsIdLength:100,maxTopicLevels:8,maximumPacketSize:1_100_000,
  });
  const next = new Map<string,Client>();
  const roles = new WeakMap<Client,string>();
  broker.preConnect = (_cl,packet,done) => {
    const clientId = packet.clientId;
    const valid = typeof clientId === 'string' && clientId.length > 0 && clientId.length <= 100 && (!packet.will ||
      packet.will.topic === PREFIX+clientId+'/status' && packet.will.payload.length < 1024);
    done(null,valid);
  };
  broker.authenticate = (cl,user,pass,done) => {
    const unlock = (allowed: boolean) => {
      if (allowed && user) roles.set(cl,user);
      done(allowed ? null : Object.assign(new Error('Authentication failed'), {returnCode:4}) as AuthenticateError,allowed);
    };
    const password = pass?.toString() ?? '';
    if (user === 'worker') return unlock(cl.id.startsWith('worker-') && equal(password,workerSecret));
    if (!user || cl.id !== user) return unlock(false);
    register(db,user,password,(cl.conn as Socket).remoteAddress ?? 'unknown').then(unlock,(err:unknown)=>{
      console.error('MQTT registration failed',err instanceof Error ? err.message : String(err));
      unlock(false);
    });
  };
  broker.authorizePublish = (cl,packet,done) => {
    const topic = packet.topic.toString();
    if (cl === null || (roles.get(cl) && roles.get(cl) !== 'worker' && packet.payload.length <= 1_048_576
      && edgeTopic(cl.id,topic,'publish') && (!packet.retain || topic.endsWith('/status')))) return done(null);
    return done(new Error('Topic denied'));
  };
  broker.authorizeSubscribe = (cl,sub,done) => {
    const role = roles.get(cl);
    const allowed = role && (role === 'worker' ? sub.topic === 'yolo-flow/training/jobs' : edgeTopic(cl.id,sub.topic,'subscribe'));
    done(null,allowed ? sub : null);
  };
  broker.authorizeForward = (cl,packet) => {
    const role = roles.get(cl);
    if (role === 'worker') return packet.topic === 'yolo-flow/training/jobs' ? packet : null;
    return role && edgeTopic(cl.id,packet.topic,'subscribe') ? packet : null;
  };
  const send: Send = (topic,body,retain=false) => new Promise((resolve,reject) => {
    broker.publish({cmd:'publish',topic,qos:1,dup:false,retain,payload:Buffer.from(JSON.stringify(body))},(err)=> {
      if (err) reject(err);
      else resolve();
    });
  });
  broker.on('clientReady', (cl) => {
    if (roles.get(cl) === 'worker') return;
    next.set(cl.id,cl);
    void sendConfig(db,send,cl.id).catch(logError);
  });
  broker.on('clientDisconnect', (cl) => {
    if (next.get(cl.id) !== cl) return;
    next.delete(cl.id);
    void db.execute('UPDATE edge_node SET connected=FALSE WHERE edge_id=?',[cl.id]).then(
      ()=>audit(db,cl.id,'edge_disconnect',cl.id),
    ).catch(logError);
  });
  broker.on('clientError', () => {});
  broker.on('connectionError', () => {});
  const handler = (packet:AedesPublishPacket,done:()=>void) => {
    const [, ,edgeId,kind] = packet.topic.split('/');
    if (!edgeId || !kind || !UP.has(kind)) return done();
    Promise.resolve().then(()=>receive(edgeId,kind,JSON.parse(packet.payload.toString()),send)).catch(logError).finally(done);
  };
  await new Promise<void>((resolve)=>broker.subscribe(PREFIX+'+/+',handler,resolve));
  const key = process.env.MQTT_TLS_KEY, cert = process.env.MQTT_TLS_CERT;
  if (Boolean(key) !== Boolean(cert)) throw new Error('MQTT TLS 需要证书和私钥');
  const server = key && cert
    ? createTlsServer({key:await readFile(key),cert:await readFile(cert),minVersion:'TLSv1.2'},broker.handle)
    : createTcpServer(broker.handle);
  await new Promise<void>((resolve,reject)=>{
    server.once('error',reject);
    server.listen(Number(process.env.MQTT_PORT ?? 1883),'0.0.0.0',()=>resolve());
  });
  return {send,close:()=>{server.close();broker.close();}};
}

function logError(e: unknown) {
  console.error('MQTT application message failed',e instanceof Error ? e.message : String(e));
}
