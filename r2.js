import crypto from 'node:crypto';

/**
 * Minimal S3-compatible client for Cloudflare R2 (AWS Signature Version 4), no dependencies.
 * Only what the hub needs: PUT and GET of single objects.
 */

const sha256hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();

/** RFC 3986 encoding as S3 expects (keeps '/' in paths when asked). */
export function uriEncode(str, keepSlash = false) {
  return encodeURIComponent(str)
    .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(keepSlash ? /%2F/g : /$^/, '/');
}

/**
 * Returns the Authorization header for a request.
 * headers: plain object of headers to sign (host and x-amz-* must be included; names lower-case).
 */
export function signV4({ method, path, query = '', headers, payloadHash, accessKeyId, secretAccessKey, region = 'auto', service = 's3', amzDate }) {
  const date = amzDate.slice(0, 8);
  const names = Object.keys(headers).map((h) => h.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim().replace(/\s+/g, ' ')]));
  const canonicalHeaders = names.map((n) => `${n}:${lower[n]}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalRequest = [method, path, query, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${date}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonicalRequest)].join('\n');
  const kDate = hmac(`AWS4${secretAccessKey}`, date);
  const kSigning = hmac(hmac(hmac(kDate, region), service), 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  return `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope},SignedHeaders=${signedHeaders},Signature=${signature}`;
}

export class R2Client {
  constructor({ accountId, accessKeyId, secretAccessKey, bucket, endpoint }) {
    this.accessKeyId = accessKeyId;
    this.secretAccessKey = secretAccessKey;
    this.bucket = bucket;
    this.endpoint = (endpoint || `https://${accountId}.r2.cloudflarestorage.com`).replace(/\/+$/, '');
    this.host = new URL(this.endpoint).host;
  }

  async request(method, key, { body = null, contentType, cacheControl, timeoutMs = 300000, extra = {} } = {}) {
    const path = `/${uriEncode(this.bucket)}/${uriEncode(key, true)}`;
    const payload = body ?? Buffer.alloc(0);
    const payloadHash = sha256hex(payload);
    const amzDate = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const headers = { host: this.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
    if (contentType) headers['content-type'] = contentType;
    if (cacheControl) headers['cache-control'] = cacheControl;
    // (0.3.0) conditional reads (if-none-match / if-modified-since) are signed like the rest
    for (const [k, v] of Object.entries(extra)) if (v != null && v !== '') headers[k.toLowerCase()] = String(v);
    const authorization = signV4({ method, path, headers, payloadHash, accessKeyId: this.accessKeyId, secretAccessKey: this.secretAccessKey, amzDate });
    const { host, ...sendHeaders } = headers;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${this.endpoint}${path}`, {
        method, signal: ctrl.signal,
        headers: { ...sendHeaders, Authorization: authorization, ...(body ? { 'Content-Length': String(payload.length) } : {}) },
        body: body ?? undefined,
      });
      if (!res.ok && !((method === 'GET' || method === 'HEAD') && (res.status === 404 || res.status === 304)) && !(method === 'DELETE' && res.status === 404)) {
        const text = await res.text().catch(() => '');
        throw new Error(`R2 ${method} ${key}: HTTP ${res.status} ${text.slice(0, 300)}`);
      }
      return res;
    } finally {
      clearTimeout(timer);
    }
  }

  async put(key, body, { contentType = 'application/octet-stream', cacheControl = 'public, max-age=300' } = {}) {
    await this.request('PUT', key, { body: Buffer.isBuffer(body) ? body : Buffer.from(body), contentType, cacheControl });
  }

  async get(key) {
    const res = await this.request('GET', key);
    if (res.status === 404) return null;
    return Buffer.from(await res.arrayBuffer());
  }

  // (0.3.0, hosted editor) delete one object; a missing one is fine
  async del(key) {
    await this.request('DELETE', key, { timeoutMs: 60000 });
  }

  // (0.3.0) a read that may answer "not changed" (304): { notModified } or { buf, etag, lastModified }; null when there is no such object
  async getConditional(key, { etag, lastModified, timeoutMs, maxBytes = Infinity } = {}) {
    const res = await this.request('GET', key, { timeoutMs, extra: { 'if-none-match': etag, 'if-modified-since': lastModified } });
    if (res.status === 304) return { notModified: true };
    if (res.status === 404) return null;
    // (0.3.0, Review 2 S3) a size limit: stop reading as soon as the object is larger
    const len = Number(res.headers.get('content-length'));
    if (len > maxBytes) { res.body?.cancel().catch(() => {}); throw new Error(`The file is too large (over ${Math.round(maxBytes / 1e6)} MB)`); }
    const parts = []; let n = 0;
    if (res.body) for await (const chunk of res.body) { n += chunk.length; if (n > maxBytes) throw new Error(`The file is too large (over ${Math.round(maxBytes / 1e6)} MB)`); parts.push(chunk); }
    return { buf: Buffer.concat(parts, n), etag: res.headers.get('etag'), lastModified: res.headers.get('last-modified') };
  }
}
