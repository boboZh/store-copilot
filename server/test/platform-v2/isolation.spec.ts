import { legacyEnv } from '../../src/config';

it('rejects V2 routes, databases and caches in the old application, including encoded names', () => {
  expect(legacyEnv({}).API_PREFIX).toEqual('api/v1');
  for (const env of [
    { API_PREFIX: 'api/v2' },
    { DATABASE_URL: 'postgresql://localhost/store_v2_test' },
    { DATABASE_URL: 'postgresql://localhost/store%5Fv2_test?schema=public' },
    { REDIS_KEY_PREFIX: 'store_v2:joint:' },
  ])
    expect(() => legacyEnv(env)).toThrow('旧应用不能连接 V2 隔离环境');
});
