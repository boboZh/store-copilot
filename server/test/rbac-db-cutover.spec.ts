import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { validateEnv, validateWorkerEnv } from '../src/config/env.schema';
import { managementApp, managementTenant } from './management-fixture';

const root = resolve(__dirname, '../..');
const retired = ['ORG_ADMIN_BINDINGS', 'WORK_ADMIN_BINDINGS', 'TAG_ADMIN_BINDINGS'];

it('keeps retired policies, role switches, models and cache keys out of the build', () => {
  expect(existsSync(join(root, 'pending-rbac'))).toBe(false);
  const paths = ['server/docker-compose.yml', 'server/worker.env.example'];
  if (existsSync(join(root, 'server/.env.example'))) paths.push('server/.env.example');
  for (const dir of ['server/src', 'server/prisma', 'admin-web/src', 'miniapp/src']) {
    for (const name of readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' })) {
      if (/\.(ts|js|vue|sql|prisma|json|mjs)$/.test(name)) paths.push(join(dir, name));
    }
  }
  const obsolete =
    /userStoreRole|supervisorScope|supervisor[_-]scopes|user[_-]store[_-]roles|isSupervisor|roleCode|one_active_manager|supervised_store_ids|['"`:]supervisor:|pending-rbac/i;
  const jobs = /\b(PART_TIME|STAFF|MANAGER|SUPERVISOR|DIRECTOR)\b/;
  const findings = paths.filter((path) => {
    const source = readFileSync(join(root, path), 'utf8');
    if (retired.some((key) => source.includes(key)) || obsolete.test(source)) return true;
    // Frozen seeds, their historical upgrades and generation use preset identifiers.
    if (path.startsWith('server/prisma/') || path === 'server/src/modules/permissions/catalog.ts')
      return false;
    return jobs.test(source);
  });
  expect(findings).toEqual([]);
});

it('ignores matching legacy lists for organization, handover and dictionary access', async () => {
  const { tenantId, admin, delegate } = await managementTenant([]);
  const bindings = Object.fromEntries(
    retired.map((key) => [key, tenantId + ':' + delegate.accountId]),
  );
  const original = process.env;
  process.env = { ...original, ...bindings };
  try {
    for (const config of [validateEnv(bindings), validateWorkerEnv(bindings)]) {
      for (const key of retired) expect(config).not.toHaveProperty(key);
    }
    const { app, call } = await managementApp();
    try {
      for (const path of ['/regions', '/work/members', '/tags']) {
        expect((await call(admin, 'GET', path)).statusCode).toBe(200);
        const result = await call(delegate, 'GET', path);
        expect(result.statusCode).toBe(403);
        expect(result.json().details.reason).toBe('PERMISSION_DENIED');
      }
    } finally {
      await app.close();
    }
  } finally {
    process.env = original;
  }
});
