import { readFile } from 'node:fs/promises';
import { iamId, readJson } from '../infra/base-platform/wire';
import { z } from 'zod';
import { validateEnv, EnvConfig } from './env.schema';

// Deployment input consists only of public registration fields, never client secrets.
const registration = z.object({
  product: z.object({
    product_id: iamId,
    product_code: z.string(),
    status: z.literal('ACTIVE'),
  }),
  clients: z.array(
    z.object({
      product_id: iamId.nullable(),
      client_id: z.string(),
      client_type: z.string(),
      redirect_uris: z.array(z.string()),
    }),
  ),
  certificate_product: z.string(),
  redis_product: z.string(),
});

export function checkMiniEndpoint(issuer: string, base: string | undefined) {
  // The miniapp strips trailing slashes before appending /auth/... and /iam/me.
  if (!base || base.replace(/\/+$/, '') !== issuer + '/api')
    throw new Error('VITE_IAM_BASE_URL must match the IAM issuer with /api');
}

export async function checkIam(env: EnvConfig, raw: unknown, miniClient: string | undefined) {
  const { product, clients, certificate_product, redis_product } = registration.parse(raw);
  if (
    !env.IAM_PRODUCT_CODE ||
    [product.product_code, certificate_product, redis_product].some(
      (code) => code !== env.IAM_PRODUCT_CODE,
    )
  )
    throw new Error('IAM product, certificate or Redis ACL mismatch');
  const web = clients.find((c) => c.client_id === env.BFF_CLIENT_ID && c.client_type === 'WEB');
  const mini = clients.find(
    (c) => c.client_id === env.IAM_MINI_CLIENT_ID && c.client_type === 'WECHAT_MINI',
  );
  if (
    new Set(clients.map((c) => c.client_id)).size !== clients.length ||
    !web ||
    !mini ||
    miniClient !== mini.client_id ||
    [web, mini].some((c) => c.product_id !== product.product_id)
  )
    throw new Error('IAM client registration mismatch');
  const prefix = env.API_PREFIX.replace(/^\/+|\/+$/g, '');
  if (!web.redirect_uris.includes(env.BFF_ORIGIN + '/' + prefix + '/bff/callback'))
    throw new Error('IAM callback mismatch');
  const issuer = env.IAM_ISSUER;
  const response = await fetch(issuer + '/.well-known/openid-configuration', {
    redirect: 'error',
    signal: AbortSignal.timeout(env.IAM_TIMEOUT_MS),
  });
  const discovery = z.record(z.unknown()).parse(await readJson(response));
  if (
    !response.ok ||
    discovery.issuer !== issuer ||
    discovery.jwks_uri !== env.IAM_JWKS_URL ||
    discovery.authorization_endpoint !== issuer + '/oauth2/authorize' ||
    discovery.token_endpoint !== issuer + '/oauth2/token'
  )
    throw new Error('IAM discovery mismatch');
}

if (require.main === module) {
  const run = async () => {
    const env = validateEnv({ ...process.env, NODE_ENV: 'production' });
    if (!env.BFF_CLIENT_SECRET || env.BASE_PLATFORM_MODE !== 'http')
      throw new Error('Incomplete IAM deployment configuration');
    checkMiniEndpoint(env.IAM_ISSUER, process.env.VITE_IAM_BASE_URL);
    const data = await readFile(process.argv[2], 'utf8');
    await checkIam(env, JSON.parse(data), process.env.VITE_IAM_CLIENT_ID);
    console.log('IAM registration and discovery match');
  };
  run().catch((error) => {
    console.error(error instanceof SyntaxError ? 'Invalid registration file' : error.message);
    process.exitCode = 1;
  });
}
