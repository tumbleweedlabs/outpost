import { createSign, generateKeyPairSync, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:https';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

export type OIDCIdentity = {
  sub: string;
  email?: string;
  email_verified?: boolean;
  groups?: string[];
};

export type FakeOIDCProvider = {
  /** The HTTPS issuer URL to save in Admin. */
  issuer: string;
  clientID: string;
  clientSecret: string;
  /** The certificate Outpost trusts for the issuer, through SSL_CERT_FILE. */
  certPath: string;
  /**
   * Signs `identity` in at the provider for the authorization URL Outpost
   * chose, and returns the callback address the provider would send the
   * browser to. The browser never visits the provider.
   */
  authorize: (authorizationURL: string, origin: string, identity: OIDCIdentity) => string;
  close: () => Promise<void>;
};

const b64 = (value: string | Buffer) => Buffer.from(value).toString('base64url');

/**
 * A minimal OpenID provider on 127.0.0.1 for Outpost to call server to server:
 * discovery, signing keys and the token endpoint. Its self-signed certificate
 * lives in `dir`.
 */
export async function startFakeOIDC(dir: string): Promise<FakeOIDCProvider> {
  const keyPath = join(dir, 'oidc.key');
  const certPath = join(dir, 'oidc.crt');
  await promisify(execFile)('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-subj',
    '/CN=127.0.0.1',
    '-addext',
    'subjectAltName=IP:127.0.0.1',
    '-days',
    '1',
    '-keyout',
    keyPath,
    '-out',
    certPath,
  ]);
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = {
    ...publicKey.export({ format: 'jwk' }),
    kid: 'fake-oidc',
    alg: 'RS256',
    use: 'sig',
  };
  const clientID = 'outpost';
  const clientSecret = 'fake-oidc-client-secret';
  const grants = new Map<string, Record<string, unknown>>();
  let issuer = '';

  const server = createServer(
    { key: await readFile(keyPath), cert: await readFile(certPath) },
    (request, response) => {
      const json = (status: number, body: unknown) => {
        response
          .writeHead(status, { 'content-type': 'application/json' })
          .end(JSON.stringify(body));
      };
      const path = new URL(request.url ?? '/', issuer).pathname;
      if (request.method === 'GET' && path === '/.well-known/openid-configuration') {
        return json(200, {
          issuer,
          authorization_endpoint: issuer + '/authorize',
          token_endpoint: issuer + '/token',
          jwks_uri: issuer + '/jwks',
          id_token_signing_alg_values_supported: ['RS256'],
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
        });
      }
      if (request.method === 'GET' && path === '/jwks') return json(200, { keys: [jwk] });
      if (request.method === 'POST' && path === '/token') {
        let body = '';
        request.on('data', (chunk) => {
          body += chunk;
        });
        request.on('end', () => {
          const form = new URLSearchParams(body);
          const basic = Buffer.from(
            (request.headers.authorization ?? '').replace(/^Basic /, ''),
            'base64',
          ).toString();
          const [id, secret] = basic.split(':').map(decodeURIComponent);
          const posted =
            form.get('client_id') === clientID && form.get('client_secret') === clientSecret;
          if (!posted && (id !== clientID || secret !== clientSecret))
            return json(401, { error: 'invalid_client' });
          const claims = grants.get(form.get('code') ?? '');
          grants.delete(form.get('code') ?? '');
          if (!claims) return json(400, { error: 'invalid_grant' });
          const unsigned =
            b64(JSON.stringify({ alg: 'RS256', kid: 'fake-oidc', typ: 'JWT' })) +
            '.' +
            b64(JSON.stringify(claims));
          const signature = createSign('RSA-SHA256').update(unsigned).sign(privateKey);
          json(200, {
            access_token: randomUUID(),
            token_type: 'Bearer',
            expires_in: 300,
            id_token: unsigned + '.' + b64(signature),
          });
        });
        return;
      }
      json(404, { error: 'not_found' });
    },
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Fake OIDC provider did not bind a TCP port');
  issuer = 'https://127.0.0.1:' + address.port;

  return {
    issuer,
    clientID,
    clientSecret,
    certPath,
    authorize(authorizationURL, origin, identity) {
      const asked = new URL(authorizationURL);
      if (asked.origin !== issuer)
        throw new Error('Outpost sent the browser to ' + asked.origin + ', not the provider');
      const now = Math.floor(Date.now() / 1000);
      const code = randomUUID();
      grants.set(code, {
        iss: issuer,
        aud: asked.searchParams.get('client_id'),
        nonce: asked.searchParams.get('nonce'),
        iat: now,
        exp: now + 300,
        auth_time: now,
        email_verified: true,
        ...identity,
      });
      const back = new URLSearchParams({ code, state: asked.searchParams.get('state') ?? '' });
      return origin + '/api/v1/auth/oidc/callback?' + back.toString();
    },
    async close() {
      server.close();
      server.closeAllConnections();
      await once(server, 'close');
    },
  };
}
