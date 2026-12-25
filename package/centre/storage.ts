import { createHash } from 'node:crypto';
import { CreateBucketCommand, GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Response } from 'express';
import { HttpError } from './db.js';

export const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

export class Objects {
  readonly bucket = 'yolo-flow';
  readonly client = new S3Client({
    endpoint: (process.env.MINIO_TLS==='true'?'https':'http')+'://'+
      (process.env.MINIO_HOST ?? '127.0.0.1')+':'+(process.env.MINIO_PORT ?? '9000'),
    region:'us-east-1',forcePathStyle:true,requestChecksumCalculation:'WHEN_REQUIRED',
    responseChecksumValidation:'WHEN_REQUIRED',
    credentials:{
      accessKeyId:process.env.MINIO_ROOT_USER ?? 'yolo_flow',
      secretAccessKey:process.env.MINIO_ROOT_PASSWORD ?? 'local-yolo-flow-storage',
    },
  });

  async init() {
    try {
      await this.client.send(new HeadBucketCommand({Bucket:this.bucket}));
    } catch (err) {
      if ((err as {$metadata?:{httpStatusCode?:number}}).$metadata?.httpStatusCode !== 404) throw err;
      await this.client.send(new CreateBucketCommand({Bucket:this.bucket}));
    }
  }

  async put(key: string, data: Buffer | string, contentType: string) {
    await this.client.send(new PutObjectCommand({Bucket:this.bucket,Key:key,Body:data,
      ContentLength:Buffer.byteLength(data),ContentType:contentType}));
  }

  async send(key: string, res: Response, contentType: string) {
    const object = await this.client.send(new GetObjectCommand({Bucket:this.bucket,Key:key}));
    if (!(object.Body instanceof Readable)) throw new Error('MinIO stream unavailable');
    if (object.ContentLength != null) res.set('Content-Length',String(object.ContentLength));
    res.type(contentType).set('X-Content-Type-Options','nosniff');
    await pipeline(object.Body,res);
  }
}

export function imageType(image: Buffer) {
  if (image.length >= 4 && image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff
    && image[image.length-2] === 0xff && image[image.length-1] === 0xd9) return 'image/jpeg';
  if (image.length >= 24 && image.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'image/png';
  throw new HttpError(422, '请上传 JPEG 或 PNG 图片');
}
