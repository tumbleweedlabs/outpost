import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

type S3Entry = { data: Buffer; modTime: Date; etag: string };

function xmlEscape(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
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
    this.server = createServer((req, res) => this.handle(req, res));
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

  private handle(req: IncomingMessage, res: ServerResponse) {
    const auth = req.headers.authorization ?? '';
    if (!auth.startsWith(`AWS4-HMAC-SHA256 Credential=${this.accessKey}/`)) {
      res.writeHead(403, { 'Content-Type': 'application/xml' });
      res.end('<Error><Code>InvalidAccessKeyId</Code><Message>Invalid access key</Message></Error>');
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
      const keys = Array.from(this.objects.keys()).filter((k) => k.startsWith(prefix)).sort();
      const contents = keys.map((k) => {
        const entry = this.objects.get(k)!;
        return `<Contents><Key>${xmlEscape(k)}</Key><LastModified>${entry.modTime.toISOString()}</LastModified><ETag>&quot;${entry.etag}&quot;</ETag><Size>${entry.data.length}</Size></Contents>`;
      }).join('');
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`);
      return;
    }

    const entry = this.objects.get(key);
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
