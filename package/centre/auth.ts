import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { Router, type Request, type RequestHandler, type Response } from 'express';
import type { Pool } from 'mysql2/promise';
import { z } from 'zod';
import { audit, HttpError, sql, transact, type Row } from './db.js';
import { sha256 } from './storage.js';

const derive = promisify(scrypt);
const roles = z.enum(['admin','operator','reviewer','trainer','publisher','viewer']);
export type Actor = { username: string; role: z.infer<typeof roles> };
const account = z.object({ username:z.string().regex(/^[\w.-]{2,60}$/),password:z.string().min(10).max(200) });

export function equal(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x,y);
}

async function hash(password: string, salt = randomBytes(16).toString('hex')) {
  return salt + '/' + (await derive(password, salt, 64) as Buffer).toString('hex');
}

export async function actorOf(db: Pool, req: Pick<Request,'headers'>): Promise<Actor | null> {
  const token = req.headers.cookie?.split(';').map((p) => p.trim()).find((p) => p.startsWith('yolo_session='))?.slice(13);
  if (!token || !/^[\w-]{43}$/.test(token)) return null;
  const [row] = await sql<Row & Actor>(db,
    'SELECT a.username,a.role FROM web_session s JOIN account a ON a.username=s.username WHERE s.token_hash=? AND s.expires_at>UTC_TIMESTAMP(3)',
    [sha256(token)]);
  return row ? { username:row.username,role:row.role } : null;
}

export function permit(db: Pool, ...allowed: Actor['role'][]): RequestHandler {
  return async (req,res,next) => {
    const actor = await actorOf(db,req);
    if (!actor) throw new HttpError(401,'请登录');
    if (allowed.length && actor.role !== 'admin' && !allowed.includes(actor.role)) throw new HttpError(403,'权限不足');
    res.locals.actor = actor;
    next();
  };
}

export function actorName(res: Response): string {
  return (res.locals.actor as Actor).username;
}

export function authRoutes(db: Pool) {
  const router = Router();
  async function session(res: Response, username: string, role: Actor['role']) {
    const token = randomBytes(32).toString('base64url');
    await db.execute('DELETE FROM web_session WHERE expires_at <= UTC_TIMESTAMP(3)');
    await db.execute('INSERT INTO web_session (token_hash,username,expires_at) VALUES (?,?,UTC_TIMESTAMP(3)+INTERVAL 12 HOUR)',[sha256(token),username]);
    res.cookie('yolo_session',token,{ httpOnly:true, sameSite:'strict', path:'/', secure:process.env.COOKIE_SECURE === 'true',maxAge:43200000 });
    res.json({username,role});
  }
  router.get('/session', async (req,res) => {
    const [row] = await sql(db,'SELECT EXISTS(SELECT 1 FROM account) initialized');
    res.json({ initialized:Boolean(row.initialized), actor:await actorOf(db,req) });
  });
  router.post('/setup', async (req,res) => {
    const data = account.parse(req.body);
    const passwordHash = await hash(data.password);
    await transact(db,async (tx) => {
      await tx.execute("INSERT INTO system_setting (name,value) VALUES ('initialized','true') ON DUPLICATE KEY UPDATE name=name");
      if ((await sql(tx,'SELECT username FROM account LIMIT 1')).length) throw new HttpError(409,'管理员已初始化');
      await tx.execute("INSERT INTO account (username,password_hash,role) VALUES (?,?,'admin')",[data.username,passwordHash]);
      await audit(tx,data.username,'setup','centre');
    });
    await session(res,data.username,'admin');
  });
  router.post('/login', async (req,res) => {
    const data = account.parse(req.body);
    const [r] = await sql<Row & {username:string;role:Actor['role'];password_hash:string}>(db,
      'SELECT username,role,password_hash FROM account WHERE username=?',[data.username]);
    const actual = await hash(data.password,r?.password_hash.split('/')[0] ?? '0000000000000000');
    if (!r || !equal(actual,r.password_hash)) throw new HttpError(401,'账号或密码有误');
    await session(res,r.username,r.role);
  });
  router.post('/logout', permit(db), async (req,res) => {
    const token = req.headers.cookie?.split(';').map((p)=>p.trim()).find((p)=>p.startsWith('yolo_session='))?.slice(13);
    if (token) await db.execute('DELETE FROM web_session WHERE token_hash=?',[sha256(token)]);
    res.clearCookie('yolo_session',{ path:'/' }).json({ok:true});
  });
  router.get('/accounts', permit(db,'admin'), async (_req,res) => {
    res.json(await sql(db,'SELECT username,role,created_at FROM account ORDER BY username'));
  });
  router.post('/accounts', permit(db,'admin'), async (req,res) => {
    const data = account.extend({role:roles}).parse(req.body);
    const passwordHash = await hash(data.password);
    await transact(db,async (tx) => {
      await tx.execute('INSERT INTO account (username,password_hash,role) VALUES (?,?,?)',[data.username,passwordHash,data.role]);
      await audit(tx,actorName(res),'account_create',data.username,{role:data.role});
    });
    res.status(201).json({username:data.username,role:data.role});
  });
  return router;
}
