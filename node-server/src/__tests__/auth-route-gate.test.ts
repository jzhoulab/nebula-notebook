// @vitest-environment node
/**
 * The login gate must judge the route the ROUTER chose, not the spelling of
 * the URL. Fastify percent-decodes the path and strips an absolute-form
 * prefix before matching, so a gate that only looked at the raw URL let
 * "/%61pi/fs/read" and "GET http://host/api/fs/read" through with no
 * credential. Requests are written to a raw socket: HTTP clients (and
 * inject()) normalise exactly the spellings under test.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import * as net from 'net';

const state = vi.hoisted(() => ({ setupComplete: true, secret: null as string | null }));
vi.mock('../auth/auth-service', () => ({
  authService: {
    isAuthDisabled: () => false,
    isSetupComplete: () => state.setupComplete,
    validateToken: (t: string) => (t === 'good' ? { iat: 1, exp: 2, trusted: true } : null),
  },
}));
vi.mock('../cluster/cluster-secret', () => ({ readClusterSecret: () => state.secret }));
vi.mock('../auth/peer-identity', () => ({ classifyPeer: () => 'same-user' }));
vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  const isToken = (p: unknown) => String(p).endsWith('session-token');
  return {
    ...actual,
    existsSync: (p: unknown) => (isToken(p) ? false : actual.existsSync(p as string)),
    writeFileSync: ((p: unknown, ...rest: unknown[]) =>
      isToken(p) ? undefined : (actual.writeFileSync as any)(p, ...rest)) as typeof actual.writeFileSync,
  };
});

import { installAuthGate } from '../auth/auth-middleware';

let app: FastifyInstance;
let port: number;

beforeAll(async () => {
  app = Fastify();
  installAuthGate(app);
  await app.register(async (api) => {
    api.get('/fs/read', async () => 'SECRET');
    api.get('/items/:id', async () => 'SECRET');
    api.get('/servers', async () => 'SECRET');
    api.get('/auth/status', async () => 'PUBLIC');
    api.get('/auth/passkeys', async () => 'SECRET');
  }, { prefix: '/api' });
  app.get('/*', async () => 'UI');
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as net.AddressInfo).port;
});
afterAll(() => app.close());
beforeEach(() => {
  state.setupComplete = true;
  state.secret = null;
  delete process.env.NEBULA_CLIENT_MODE;
});

function raw(target: string, headers: string[] = []): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () =>
      sock.write([`GET ${target} HTTP/1.1`, 'Host: x', 'Connection: close', ...headers, '', ''].join('\r\n')));
    let data = '';
    sock.on('data', (d) => (data += d));
    sock.on('end', () => resolve({ status: Number(data.split(' ')[1]), body: data }));
    sock.on('error', reject);
  });
}

const SPELLINGS = [
  '/api/fs/read', '/%61pi/fs/read', '/ap%69/fs/read', '/%61%70%69/fs/read', '/api/%66s/read',
  '/%61pi/fs/read?path=/etc/passwd', '/%61pi/items/1', '/%61pi/auth/passkeys',
  'http://x/api/fs/read', 'https://x/api/fs/read', 'http://x/%61pi/fs/read', '/%61pi/servers',
];

describe('login gate judges the matched route', () => {
  it.each(SPELLINGS)('refuses %s without a credential', async (target) => {
    const res = await raw(target);
    expect(res.status).toBe(401);
    expect(res.body).not.toContain('SECRET');
  });

  it.each(SPELLINGS)('refuses %s before 2FA setup is complete', async (target) => {
    state.setupComplete = false;
    expect((await raw(target)).status).toBe(503);
  });

  it.each(SPELLINGS)('refuses %s in client mode without the cluster secret', async (target) => {
    process.env.NEBULA_CLIENT_MODE = 'true';
    state.secret = 's3cret';
    expect((await raw(target)).status).toBe(403);
    expect((await raw(target, ['x-nebula-cluster-secret: s3cret'])).status).toBe(200);
  });

  it('never serves a protected body for other odd spellings', async () => {
    for (const t of ['//api/fs/read', '/./api/fs/read', '/x/../api/fs/read', '/API/fs/read', '/%2561pi/fs/read',
      '/api%2ffs/read', '/api;x/fs/read', '/%61pi/fs/read/', '/%61pi%2ffs%2fread', '\\api/fs/read']) {
      expect((await raw(t)).body, t).not.toContain('SECRET');
    }
  });

  it('still lets a valid token, public routes and the UI through', async () => {
    expect((await raw('/api/fs/read', ['Authorization: Bearer good'])).body).toContain('SECRET');
    expect((await raw('/api/auth/status')).body).toContain('PUBLIC');
    expect((await raw('/')).body).toContain('UI');
    expect((await raw('/assets/x.js')).body).toContain('UI');
  });

  it('keeps unknown /api paths behind the gate', async () => {
    expect((await raw('/api/nope')).status).toBe(401);
  });

  it('accepts the cluster secret on cluster routes only', async () => {
    state.secret = 's3cret';
    const h = ['x-nebula-cluster-secret: s3cret'];
    expect((await raw('/api/servers', h)).status).toBe(200);
    expect((await raw('/api/fs/read', h)).status).toBe(401);
  });

  it('covers routes registered before the gate would be if it were installed late', async () => {
    // index.ts must install the gate before ANY route plugin: Fastify gives a
    // plugin only the hooks that exist when it is registered.
    const src = (await vi.importActual<typeof import('fs')>('fs'))
      .readFileSync(new URL('../index.ts', import.meta.url), 'utf-8');
    const gate = src.indexOf('installAuthGate(fastify)');
    expect(gate).toBeGreaterThan(0);
    expect(src.search(/register\(\s*\w+Routes/)).toBeGreaterThan(gate);
  });
});
