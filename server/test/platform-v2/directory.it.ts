import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { syncDirectory } from '../../src/infra/prisma/directory-sync';

function connection(url: string | undefined, role: string) {
  if (
    !url ||
    !url.startsWith('postgresql://' + role + ':') ||
    !/@127\.0\.0\.1:\d+\/store_v2_test$/.test(url)
  )
    throw new Error('仅允许 run-db.sh 新建的独立库');
  return new PrismaClient({ datasourceUrl: url });
}
const app = connection(process.env.DATABASE_URL, 'rbac_runtime');
const db = connection(process.env.DIRECTORY_TEST_URL, 'store_directory_sync');
afterAll(async () => {
  await Promise.all([app.$disconnect(), db.$disconnect()]);
});
const root = {
  id: randomUUID(),
  name: '总部',
  kind: 'HQ',
  status: 'ACTIVE',
  effective_status: 'ACTIVE',
  revision: 1,
  directory_version: 1,
};
const branch = { ...root, id: randomUUID(), name: '西区', kind: 'REGION', parent_id: root.id };
const store = {
  ...branch,
  id: randomUUID(),
  name: '同名店',
  kind: 'STORE',
  parent_id: branch.id,
  store_code: 'A',
  lifecycle_stage: 'PREPARING',
  address: null,
  planned_opening_date: null,
  actual_opening_date: null,
};
function page(items: unknown[], org_directory_version = 1, org_authz_version = 1) {
  return { items, org_authz_version, org_directory_version };
}
async function initial() {
  const tenant = randomUUID();
  await syncDirectory(db, tenant, async () => page([root, branch, store]));
  return tenant;
}
async function snapshot(t: string) {
  return app.$queryRaw`SELECT name,effective_status,store_code,address,lifecycle_stage::text,
 planned_opening_date::text,actual_opening_date::text,org_authz_version,org_directory_version
 FROM org_nodes n JOIN stores s ON n.tenant_id=s.tenant_id AND n.id=s.store_id
 JOIN org_replica_versions v ON v.tenant_id=n.tenant_id WHERE n.tenant_id=${t}`;
}
it('publishes a coherent 10,000-store snapshot across pages, with parents arriving last', async () => {
  const tenant = randomUUID();
  const rows = [
    ...Array.from({ length: 10000 }, (_, i) => ({
      ...store,
      id: randomUUID(),
      store_code: String(i),
    })),
    branch,
    root,
  ];
  let calls = 0;
  const result = await syncDirectory(db, tenant, async (t, body) => {
    expect(t).toBe(tenant);
    const start = 500 * calls++;
    expect(body).toEqual(
      start ? { limit: 500, cursor: String(start), org_directory_version: 1 } : { limit: 500 },
    );
    const end = start + 500;
    return {
      ...page(rows.slice(start, end)),
      ...(end < rows.length ? { next_cursor: String(end) } : {}),
    };
  });
  expect(result.rows).toBe(10002);
  expect(calls).toBe(21);
  expect(
    await app.$queryRaw`SELECT count(*) AS total FROM stores WHERE tenant_id=${tenant}`,
  ).toEqual([{ total: 10000n }]);
}, 30000);
it('updates only changed rows, preserves business defaults, clears both dates, separates tenants', async () => {
  const t = await initial();
  const other = await initial();
  const original = await snapshot(other);
  await app.$executeRaw`INSERT INTO tenant_authz(tenant_id) VALUES (${t})`;
  const member = randomUUID();
  await app.$executeRaw`INSERT INTO business_profiles (tenant_id,membership_id,account_id,name_snapshot,access_status)
    VALUES (${t},${member}::uuid,gen_random_uuid(),'甲','ACTIVE')`;
  await app.$executeRaw`INSERT INTO store_defaults(tenant_id,store_id,revision,assignee_membership_id,assignee_name_snapshot)
    VALUES (${t},${store.id}::uuid,9,${member}::uuid,'甲')`;
  const update = {
    ...store,
    name: '新店',
    lifecycle_stage: 'RAMP_UP',
    address: '一号路',
    planned_opening_date: '2027-01-03',
    actual_opening_date: '2027-01-01',
    directory_version: 2,
  };
  const fetch = jest.fn(async () => page([update], 2));
  expect((await syncDirectory(db, t, fetch)).rows).toBe(1);
  expect(fetch).toHaveBeenCalledWith(t, { since_directory_version: 1, limit: 500 });
  expect(await snapshot(t)).toMatchObject([
    {
      name: '新店',
      address: '一号路',
      planned_opening_date: '2027-01-03',
      actual_opening_date: '2027-01-01',
      org_authz_version: 1n,
    },
  ]);
  await syncDirectory(db, t, async () =>
    page([{ ...store, lifecycle_stage: 'REGULAR', directory_version: 3 }], 3),
  );
  expect(await snapshot(t)).toMatchObject([
    {
      lifecycle_stage: 'REGULAR',
      address: null,
      planned_opening_date: null,
      actual_opening_date: null,
      org_directory_version: 3n,
    },
  ]);
  expect(
    await app.$queryRaw`SELECT revision,assignee_membership_id FROM store_defaults WHERE tenant_id=${t}`,
  ).toEqual([{ revision: 9n, assignee_membership_id: member }]);
  expect(await snapshot(other)).toEqual(original);
  expect((await syncDirectory(db, t, async () => page([], 3))).rows).toBe(0);
});
it('propagates ancestor status and permits moving the same store to an active branch', async () => {
  const t = await initial();
  await syncDirectory(db, t, async () =>
    page(
      [{ ...branch, directory_version: 2, status: 'DISABLED', effective_status: 'DISABLED' }],
      2,
      2,
    ),
  );
  expect(await snapshot(t)).toMatchObject([{ effective_status: 'DISABLED' }]);
  await syncDirectory(db, t, async () =>
    page([{ ...store, directory_version: 3, parent_id: root.id }], 3, 3),
  );
  expect(await snapshot(t)).toMatchObject([{ effective_status: 'ACTIVE', org_authz_version: 3n }]);
});
it('rejects malformed trees, mixed snapshots, repeated rows and codes without advancing versions', async () => {
  const t = await initial();
  const original = await snapshot(t);
  const change = { ...store, directory_version: 2, name: '待同步' };
  for (const items of [
    [{ ...change, parent_id: randomUUID() }],
    [{ ...branch, directory_version: 2, parent_id: store.id }],
    [change, { ...change, id: randomUUID(), store_code: ' a ' }],
    [change, change],
    [{ ...change, effective_status: 'DISABLED' }],
  ]) {
    await expect(syncDirectory(db, t, async () => page(items, 2, 2))).rejects.toThrow();
  }
  for (const second of [page([], 3, 2), page([change], 2, 2), null]) {
    await expect(
      syncDirectory(db, t, async (_, body) =>
        body.cursor ? second : { ...page([change], 2, 2), next_cursor: 'next' },
      ),
    ).rejects.toThrow();
  }
  expect(await snapshot(t)).toEqual(original);
});
it('rejects delayed concurrent sync', async () => {
  const t = await initial();
  await expect(
    syncDirectory(db, t, async () => {
      await syncDirectory(db, t, async () =>
        page([{ ...store, directory_version: 3, name: '最新' }], 3),
      );
      return page([{ ...store, directory_version: 2 }], 2);
    }),
  ).rejects.toThrow('基线');
  expect(await snapshot(t)).toMatchObject([{ name: '最新', org_directory_version: 3n }]);
});
it('keeps the replica read-only to the application and the job isolated from business data', async () => {
  const t = await initial();
  await expect(
    app.$executeRaw`UPDATE stores SET address=NULL WHERE tenant_id=${t}`,
  ).rejects.toThrow('permission denied');
  await expect(app.$executeRaw`DELETE FROM org_nodes WHERE tenant_id=${t}`).rejects.toThrow(
    'permission denied',
  );
  await expect(db.$queryRaw`SELECT * FROM role_sessions`).rejects.toThrow('permission denied');
});
it('uses remote role and grant ids and enforces coherent session state and idempotency pairs', async () => {
  const t = await initial();
  const member = randomUUID(),
    ref = 'a'.repeat(64);
  await app.$executeRaw`INSERT INTO tenant_authz(tenant_id) VALUES (${t})`;
  await app.$executeRaw`INSERT INTO business_profiles (tenant_id,membership_id,account_id,name_snapshot,access_status)
   VALUES (${t},${member}::uuid,gen_random_uuid(),'甲','ACTIVE')`;
  await app.$executeRaw`INSERT INTO role_sessions(tenant_id,client_id,session_ref,membership_id,role_id,grant_id,authz_version,
 org_authz_version,view_kind,node_id,expires_at,last_idempotency_key,last_idempotency_digest)
 VALUES (${t},'web',${ref},${member}::uuid,gen_random_uuid(),gen_random_uuid(),4,1,'STORE',${store.id}::uuid,now()+interval '1 hour',gen_random_uuid(),${ref})`;
  await syncDirectory(db, t, async () =>
    page([{ ...store, directory_version: 2, name: '更名' }], 2),
  );
  expect(
    await app.$queryRaw`SELECT context_version,org_authz_version,authz_version,closed_at FROM role_sessions WHERE tenant_id=${t}`,
  ).toEqual([{ context_version: 1n, org_authz_version: 1n, authz_version: 4n, closed_at: null }]);
  await expect(
    app.$executeRaw`UPDATE role_sessions SET last_idempotency_key=NULL WHERE tenant_id=${t}`,
  ).rejects.toThrow();
  await expect(
    app.$executeRaw`UPDATE role_sessions SET view_kind='TENANT' WHERE tenant_id=${t}`,
  ).rejects.toThrow();
  await expect(
    app.$executeRaw`UPDATE role_sessions SET grant_id=NULL WHERE tenant_id=${t}`,
  ).rejects.toThrow();
});

it('rejects structural changes disguised as display edits', async () => {
  const t = await initial();
  const original = await snapshot(t);
  for (const change of [
    { ...store, id: randomUUID(), store_code: 'new' },
    { ...branch, parent_id: store.id },
    { ...store, status: 'DISABLED', effective_status: 'DISABLED' },
  ]) {
    await expect(
      syncDirectory(db, t, async () => page([{ ...change, directory_version: 2 }], 2)),
    ).rejects.toThrow();
  }
  expect(await snapshot(t)).toEqual(original);
});
it('handles swapped codes across pages after skipping intermediate versions', async () => {
  const t = await initial();
  const other = { ...store, id: randomUUID(), store_code: 'B', directory_version: 2 };
  await syncDirectory(db, t, async () => page([other], 2, 2));
  const result = await syncDirectory(db, t, async (_, body) =>
    body.cursor
      ? page([{ ...other, store_code: 'A', directory_version: 5 }], 5, 2)
      : {
          ...page([{ ...store, store_code: 'B', directory_version: 4 }], 5, 2),
          next_cursor: 'two',
        },
  );
  expect(result.rows).toBe(2);
  expect(
    await app.$queryRaw`SELECT store_code FROM stores WHERE tenant_id=${t} AND store_id=${other.id}::uuid`,
  ).toEqual([{ store_code: 'A' }]);
});

it('does not commit an interrupted first page or a stale incremental cursor', async () => {
  const t = randomUUID();
  const partial = async () =>
    syncDirectory(db, t, async (_, query) => {
      if (query.cursor) throw new Error('CURSOR_STALE');
      return { ...page([{ ...root, directory_version: 2 }], 2), next_cursor: 'next' };
    });
  await expect(partial()).rejects.toThrow('CURSOR_STALE');
  expect(
    await app.$queryRaw`SELECT tenant_id FROM org_replica_versions WHERE tenant_id=${t}`,
  ).toEqual([]);
  await syncDirectory(db, t, async () => page([root, branch, store]));
  await expect(partial()).rejects.toThrow('CURSOR_STALE');
  expect(await snapshot(t)).toMatchObject([{ org_directory_version: 1n }]);
});
