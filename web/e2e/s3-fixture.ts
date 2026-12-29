import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

type S3Entry = { data: Buffer; modTime: Date; etag: string; mutation?: string };

function xmlEscape(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export class FakeS3Fixture {
  private server: Server;
  private objects = new Map<string, S3Entry>();
  public endpoint = '';
  public readonly accessKey = 'AKIAOUTPOSTSMOKE';
  public readonly secretKey = 'outpost-smoke-s3-secret';
  public readonly region = 'us-east-1';
  public readonly bucket = 'smoke-bucket';

  constructor() {
    this.server = createServer((req, res) => {
      void this.handle(req, res).catch(() => {
        res.writeHead(500).end();
      });
    });
  }

  async start() {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', () => resolve()));
    const addr = this.server.address() as AddressInfo;
    this.endpoint = `http://127.0.0.1:${addr.port}`;
  }

  async close() {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  put(key: string, content: string | Buffer, modTime = new Date()) {
    const data = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
    const etag = createHash('md5').update(data).digest('hex');
    this.objects.set(key, { data, modTime, etag });
  }

  get(key: string) {
    return this.objects.get(key)?.data;
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const auth = req.headers.authorization ?? '';
    if (!auth.startsWith(`AWS4-HMAC-SHA256 Credential=${this.accessKey}/`)) {
      res.writeHead(403, { 'Content-Type': 'application/xml' });
      res.end(
        '<Error><Code>InvalidAccessKeyId</Code><Message>Invalid access key</Message></Error>',
      );
      return;
    }

    const url = new URL(req.url ?? '/', this.endpoint);
    const trimmed = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
    const slash = trimmed.indexOf('/');
    const bucket = slash < 0 ? trimmed : trimmed.slice(0, slash);
    const key = slash < 0 ? '' : trimmed.slice(slash + 1);

    if (bucket !== this.bucket) {
      res.writeHead(404, { 'Content-Type': 'application/xml' });
      res.end('<Error><Code>NoSuchBucket</Code><Message>No such bucket</Message></Error>');
      return;
    }

    if (req.method === 'GET' && key === '' && url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') ?? '';
      const keys = Array.from(this.objects.keys())
        .filter((k) => k.startsWith(prefix))
        .sort();
      const delimiter = url.searchParams.get('delimiter');
      const folders = new Set<string>();
      const contents = keys
        .map((k) => {
          const split = delimiter ? k.indexOf(delimiter, prefix.length) : -1;
          if (split >= 0) {
            folders.add(k.slice(0, split + 1));
            return '';
          }
          const entry = this.objects.get(k)!;
          return `<Contents><Key>${xmlEscape(k)}</Key><LastModified>${entry.modTime.toISOString()}</LastModified><ETag>&quot;${entry.etag}&quot;</ETag><Size>${entry.data.length}</Size></Contents>`;
        })
        .join('');
      const common = [...folders]
        .map((folder) => `<CommonPrefixes><Prefix>${xmlEscape(folder)}</Prefix></CommonPrefixes>`)
        .join('');
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(
        `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${contents}${common}</ListBucketResult>`,
      );
      return;
    }

    const entry = this.objects.get(key);
    if (req.method === 'PUT' || req.method === 'DELETE') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const data = Buffer.concat(chunks);
      const match = req.headers['if-match'];
      if (
        (match && match !== `"${entry?.etag}"`) ||
        (entry && req.headers['if-none-match'] === '*')
      ) {
        res.writeHead(412).end('<Error><Code>PreconditionFailed</Code></Error>');
        return;
      }
      if (req.method === 'DELETE') {
        this.objects.delete(key);
        res.writeHead(204).end();
        return;
      }
      if (req.headers['x-amz-content-sha256'] !== createHash('sha256').update(data).digest('hex')) {
        res.writeHead(400).end();
        return;
      }
      const etag = createHash('md5').update(data).digest('hex');
      const mutation = req.headers['x-amz-meta-outpost-mutation'];
      this.objects.set(key, {
        data,
        etag,
        modTime: new Date(),
        mutation: typeof mutation === 'string' ? mutation : undefined,
      });
      res.writeHead(200, { ETag: `"${etag}"` }).end();
      return;
    }
    if (!entry) {
      res.writeHead(404, { 'Content-Type': 'application/xml' });
      res.end('<Error><Code>NoSuchKey</Code><Message>No such key</Message></Error>');
      return;
    }

    const etag = `"${entry.etag}"`;
    if (req.headers['if-match'] && req.headers['if-match'] !== etag) {
      res.writeHead(412, { 'Content-Type': 'application/xml' });
      res.end('<Error><Code>PreconditionFailed</Code><Message>ETag mismatch</Message></Error>');
      return;
    }

    const common = {
      ETag: etag,
      'Last-Modified': entry.modTime.toUTCString(),
      'Accept-Ranges': 'bytes',
      ...(entry.mutation ? { 'X-Amz-Meta-Outpost-Mutation': entry.mutation } : {}),
    };
    if (req.method === 'HEAD') {
      res.writeHead(200, { ...common, 'Content-Length': String(entry.data.length) });
      res.end();
      return;
    }

    const range = req.headers.range;
    if (typeof range === 'string' && range.startsWith('bytes=')) {
      const [startStr, endStr] = range.slice(6).split('-');
      const start = Number(startStr);
      const end = endStr ? Math.min(Number(endStr), entry.data.length - 1) : entry.data.length - 1;
      const slice = entry.data.subarray(start, end + 1);
      res.writeHead(206, {
        ...common,
        'Content-Range': `bytes ${start}-${end}/${entry.data.length}`,
        'Content-Length': String(slice.length),
      });
      res.end(slice);
      return;
    }

    res.writeHead(200, { ...common, 'Content-Length': String(entry.data.length) });
    res.end(entry.data);
  }
}
