// From server, run the frozen matrix check before generating the separate IAM release.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { builtins, catalog } from '../src/modules/permissions/catalog.ts';

execFileSync(process.execPath, ['prisma/generate-catalog.mjs', '--check'], { stdio: 'inherit' });
const removed = new Set([
  'region.read',
  'region.create',
  'region.update',
  'region.status',
  'region.delete',
  'store.read',
  'store.create',
  'store.update',
  'store.status',
  'store.move',
  'member.read',
  'grant.read',
  'grant.create',
  'grant.update',
  'grant.revoke',
  'role.read',
  'role.create',
  'role.copy',
  'role.update',
  'role.disable',
  'role.delete',
  'role.permissions.update',
  'delegation.update',
]);
assert.equal(catalog.length, 83);
assert.equal(
  catalog.reduce((sum, row) => sum + row.roles.length, 0),
  163,
);
const business = catalog.filter((row) => !removed.has(row.code));
assert.equal(business.length, 60);
const permissions = business.map(
  ({ code, name, module, clients, scopeKind, qualification, configurable }) => {
    assert.notEqual(scopeKind, 'DELEGATED');
    return {
      permission_code: code,
      name,
      module,
      clients,
      scope_kind: scopeKind,
      qualification,
      configurable,
    };
  },
);

function template(source, scope, count) {
  const codes = business.filter((row) => row.roles.includes(source)).map((row) => row.code);
  assert.equal(codes.length, count);
  assert.equal(codes.includes('inspection.create'), source === 'SUPERVISOR');
  return {
    template_code: source === 'PRODUCT_ADMIN' ? 'HQ_OPERATIONS' : source,
    name: source === 'PRODUCT_ADMIN' ? '总部运营' : builtins[source],
    scope_type: scope,
    permission_codes: codes,
  };
}

const templates = [
  template('PART_TIME', 'OWN_STORES', 17),
  template('STAFF', 'OWN_STORES', 17),
  template('MANAGER', 'OWN_STORES', 24),
  template('SUPERVISOR', 'ORG_SUBTREE', 41),
  template('DIRECTOR', 'ORG_SUBTREE', 26),
  template('PRODUCT_ADMIN', 'TENANT', 15),
];
assert.equal(templates.flatMap((row) => row.permission_codes).length, 140);
const file = 'prisma/platform-v2-catalog.json';
const content = JSON.stringify({ version: 1, permissions, templates }, null, 2) + '\n';
if (process.argv.includes('--check'))
  assert.equal(readFileSync(file, 'utf8'), content, file + ' drift');
else writeFileSync(file, content);
