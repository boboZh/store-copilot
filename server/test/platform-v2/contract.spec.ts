import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  internalV2 as iam,
  meV2 as me,
  wireError,
  node,
  switchHeaders,
} from '../../src/infra/base-platform/platform-v2';
import { parseWire } from '../../src/infra/base-platform/wire';

function fixture(file: string) {
  return JSON.parse(readFileSync(join(__dirname, 'consumer', file + '.json'), 'utf8'));
}
const samples = fixture('fixtures');
it.each([
  ['internal', iam],
  ['me', me],
] as const)('covers all %s operations', (file, contracts) => {
  const paths: Record<string, Record<string, { operationId: string }>> = fixture(file).paths;
  expect(Object.keys(contracts).sort()).toEqual(
    Object.values(paths)
      .flatMap((p) => Object.values(p).map((v) => v.operationId))
      .sort(),
  );
});
it.each([
  ['CandidateQuery', iam.listCandidates.request],
  ['CandidateBatch', iam.checkEligibility.request],
  ['searchNodes', iam.searchNodes.request],
  ['getNodes', me.getNodes.request],
] as const)('enforces required fields and closed objects for %s', (key, schema) => {
  for (const row of Object.values(samples[key].valid)) expect(schema.parse(row)).toEqual(row);
  for (const row of Object.values(samples[key].invalid))
    expect(schema.safeParse(row).success).toBe(false);
});
it.each([iam.listCandidates, iam.checkEligibility])(
  'rejects invalid candidate requests',
  ({ request }) => {
    const sample = samples.CandidateBatch.valid.operator;
    for (const candidate_scope of [false, null, '', 'UNKNOWN', undefined]) {
      expect(request.safeParse({ ...sample, candidate_scope }).success).toBe(false);
    }
    for (const key of ['required_operations', 'store_ids', 'membership_ids']) {
      expect(
        request.safeParse({ ...sample, [key]: [sample[key][0], sample[key][0]] }).success,
      ).toBe(false);
    }
  },
);
it('matches producer examples and rejects inconsistent results', () => {
  const cases = {
    Node: node,
    Profile: me.getProfile.response,
    Check: iam.checkAccess.request,
    Decision: iam.checkAccess.response,
    ScopeDescriptor: iam.resolveScope.response,
    AuthStateSnapshot: iam.readAuthState.response,
  };
  for (const [key, schema] of Object.entries(cases))
    expect(schema.parse(samples[key])).toEqual(samples[key]);
  for (const { body } of Object.values<{ body: unknown }>(fixture('errors')))
    expect(wireError.parse(body)).toEqual(body);
  expect(() => parseWire('{"purpose":"NEW","purpo\\u0073e":"OPEN"}')).toThrow();
  expect(node.safeParse({ ...samples.Node, planned_opening_date: '2027-02-29' }).success).toBe(
    false,
  );
  expect(me.getProfile.response.safeParse({ ...samples.Profile, store_ids: [] }).success).toBe(
    false,
  );
  expect(
    iam.resolveScope.response.safeParse({ ...samples.ScopeDescriptor, mode: 'ALL_TENANT' }).success,
  ).toBe(false);
  expect(
    iam.checkAccess.response.safeParse({
      ...samples.Decision,
      operation_results: [
        ...samples.Decision.operation_results,
        samples.Decision.operation_results[0],
      ],
    }).success,
  ).toBe(false);
  expect(
    switchHeaders.safeParse({ 'x-session-ref': 'a'.repeat(64), 'x-context-version': '1' }).success,
  ).toBe(false);
});

import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import * as transport from '../../src/infra/base-platform/base-platform.client';
import { RuntimeV2 } from '../../src/infra/base-platform/runtime-v2';

it.each(['listCandidates', 'checkEligibility'] as const)(
  'sends an oversized %s once, preserves IAM refusal and never accepts a success',
  async (key) => {
    const runtime = new RuntimeV2(new ConfigService());
    const tenant = randomUUID();
    const body = {
      ...samples.CandidateBatch.valid.operator,
      store_ids: Array.from({ length: 201 }, () => randomUUID()),
    };
    const send = jest.spyOn(transport, 'internalRequest');
    try {
      send.mockResolvedValueOnce({
        status: 400,
        data: { code: 'INVALID_REQUEST', message: 'invalid', request_id: 'iam-test' },
      });
      await expect(runtime.call(tenant, key, body)).rejects.toMatchObject({
        reason: 'INVALID_REQUEST',
        upstreamId: 'iam-test',
      });
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][2]).toEqual(body);
      send.mockResolvedValueOnce({ status: 200, data: { items: [], org_authz_version: 1 } });
      await expect(runtime.call(tenant, key, body)).rejects.toMatchObject({ status: 503 });
      await expect(
        runtime.call(tenant, key, { ...body, store_ids: [...body.store_ids, body.store_ids[0]] }),
      ).rejects.toMatchObject({ status: 503 });
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      send.mockRestore();
    }
  },
);
