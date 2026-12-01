import {
  CreateBucketCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

/** Object storage for diffs and transcripts. S3 in production, SeaweedFS locally, memory in tests. */
export interface BlobStore {
  put(key: string, body: string | Buffer, contentType: string): Promise<void>;
  /** Creates an artifact once. Returns false when the key already exists. */
  putIfAbsent(key: string, body: Buffer, contentType: string): Promise<boolean>;
  exists(key: string): Promise<boolean>;
  /** Returns null when the key does not exist. */
  get(key: string): Promise<string | null>;
  /** A short-lived URL a browser can download from. */
  signedUrl(key: string, seconds: number): Promise<string>;
}

export type S3Config = {
  endpoint?: string | undefined;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Endpoint browsers use for signed URLs, when it differs from the internal one (Docker networks). */
  publicEndpoint?: string | undefined;
};

export class S3BlobStore implements BlobStore {
  private readonly client: S3Client;
  private readonly publicClient: S3Client;
  private readonly bucket: string;

  constructor(cfg: S3Config) {
    const make = (endpoint: string | undefined) =>
      new S3Client({
        region: cfg.region,
        ...(endpoint ? { endpoint } : {}),
        forcePathStyle: Boolean(endpoint), // S3-compatible servers use path-style URLs
        credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
      });
    this.client = make(cfg.endpoint);
    this.publicClient = cfg.publicEndpoint ? make(cfg.publicEndpoint) : this.client;
    this.bucket = cfg.bucket;
  }

  /** Idempotent: creating a bucket that exists is fine. */
  async ensureBucket(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch {
      await this.client
        .send(new CreateBucketCommand({ Bucket: this.bucket }))
        .catch((err: { name?: string }) => {
          if (err.name !== "BucketAlreadyOwnedByYou" && err.name !== "BucketAlreadyExists") throw err;
        });
    }
  }

  async put(key: string, body: string | Buffer, contentType: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }),
    );
  }

  async putIfAbsent(key: string, body: Buffer, contentType: string): Promise<boolean> {
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
          IfNoneMatch: "*",
        }),
      );
      return true;
    } catch (err) {
      if (err instanceof S3ServiceException && err.$metadata.httpStatusCode === 412) return false;
      throw err;
    }
  }

  async exists(key: string): Promise<boolean> {
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }), {
        abortSignal: AbortSignal.timeout(20_000),
      });
      return true;
    } catch (err) {
      if (err instanceof S3ServiceException && err.$metadata.httpStatusCode === 404) return false;
      throw err;
    }
  }

  async get(key: string): Promise<string | null> {
    try {
      const r = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }), {
        abortSignal: AbortSignal.timeout(20_000),
      });
      return (await r.Body?.transformToString("utf8")) ?? null;
    } catch (err) {
      if (err instanceof S3ServiceException && err.$metadata.httpStatusCode === 404) return null;
      throw err;
    }
  }

  signedUrl(key: string, seconds: number): Promise<string> {
    return getSignedUrl(this.publicClient, new GetObjectCommand({ Bucket: this.bucket, Key: key }), {
      expiresIn: seconds,
    });
  }
}

export class MemoryBlobStore implements BlobStore {
  readonly objects = new Map<string, string>();
  async put(key: string, body: string | Buffer): Promise<void> {
    this.objects.set(key, body.toString());
  }
  async putIfAbsent(key: string, body: Buffer, _contentType: string): Promise<boolean> {
    if (this.objects.has(key)) return false;
    this.objects.set(key, body.toString());
    return true;
  }

  async exists(key: string): Promise<boolean> {
    return this.objects.has(key);
  }

  async get(key: string): Promise<string | null> {
    return this.objects.get(key) ?? null;
  }
  async signedUrl(key: string): Promise<string> {
    return `memory://${key}`;
  }
}
