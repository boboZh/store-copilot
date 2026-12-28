"""Run standalone or next to iam-center for a direct comparison of consumed IAM 2.1.0 operations."""
from pathlib import Path
import unittest
import json
import yaml
from jsonschema import Draft202012Validator, FormatChecker

ROOT = Path(__file__).resolve().parent
DOC = yaml.safe_load((ROOT / 'base-platform.yaml').read_text())
PUBLIC = ROOT.parents[2] / 'iam-center/docs/openapi-v1.yaml'
JSON = 'application/json'
CLIENT = 'cli_00000000000040008000000000000001'
TENANT = '11111111-1111-4111-8111-111111111111'


def validator(schema):
    return Draft202012Validator({'components': DOC['components'], **schema},
                                format_checker=FormatChecker())


class IamContracts(unittest.TestCase):
    @unittest.skipUnless(PUBLIC.exists(), 'requires adjacent iam-center')
    def test_public_subset(self):
        public = yaml.safe_load(PUBLIC.read_text())
        self.assertEqual(DOC['info']['version'], '2.1.0')
        self.assertEqual(DOC['info']['version'], public['info']['version'])
        self.assertEqual(len(DOC['paths']), 17)
        for path, op in DOC['paths'].items():
            self.assertEqual(op, public['paths'][path], path)
        for group, rows in DOC['components'].items():
            for name, row in rows.items():
                self.assertEqual(row, public['components'][group][name], name)

    def test_wechat_examples(self):
        samples = json.loads((ROOT / 'wechat-c07.json').read_text())
        if PUBLIC.exists():
            self.assertEqual(samples, json.loads((PUBLIC.parent / 'tests/fixtures/wechat-c07.json').read_text()))
        for name in ['token', 'consent', 'delivery']:
            path = ('/internal/iam/wechat/access-token' if name == 'token' else
                    '/internal/iam/tenants/{tenant_id}/wechat/recipients/resolve')
            op = DOC['paths'][path]['post']
            self.assertEqual(op['security'], [{'Service': []}])
            request = validator(op['requestBody']['content'][JSON]['schema'])
            response = validator(op['responses']['200']['content'][JSON]['schema'])
            case = samples[name]
            request.validate(case['request'])
            self.assertFalse(request.is_valid(case['invalidRequest']))
            def matches(data):
                if not response.is_valid(data):
                    return False
                if name == 'token':
                    return True
                items = data['items']
                return (sorted(i['membership_id'] for i in items) == sorted(case['request']['membership_ids'])
                        and all(('openid' in i) == (name == 'delivery' and i['status'] == 'AVAILABLE')
                                for i in items))
            self.assertTrue(matches(case['response']))
            self.assertFalse(matches(case['invalidResponse']))

    def test_mini_and_switch(self):
        for endpoint, valid, old in [
                ('wechat/login', dict(client_id=CLIENT, code='code'), dict(code='code')),
                ('wechat/bind', dict(binding_ticket='b'*43, phone_code='phone'),
                 dict(code='code', phone_code='phone')),
                ('refresh', dict(client_id=CLIENT, refresh_token='opaque'), dict(refresh_token='opaque')),
                ('switch-tenant', dict(target_tenant_id=TENANT), dict(subject_token='AT', tenant_id=TENANT))]:
            op = DOC['paths']['/api/auth/' + endpoint]['post']
            request = validator(op['requestBody']['content'][JSON]['schema'])
            request.validate(valid)
            self.assertFalse(request.is_valid(old))
            response = validator(op['responses']['200']['content'][JSON]['schema'])
            pair = dict(tenant_id=TENANT, tenant_fallback=False, membership_id=TENANT, membership_version=1, access_token='AT',
                        refresh_token='opaque', token_type='Bearer', expires_in=1800)
            response.validate(pair)
            for field in ['membership_id', 'membership_version']:
                self.assertFalse(response.is_valid({k:v for k,v in pair.items() if k != field}))
            self.assertFalse(response.is_valid(dict(pair, status='SUCCESS')))
            if endpoint == 'wechat/login':
                validator(DOC['components']['responses']['Error409']['content'][JSON]['schema']).validate(
                    dict(code='UNBOUND_EXTERNAL_IDENTITY', message='请先绑定', request_id=TENANT,
                         expires_in=300, binding_ticket='b'*43))

    def test_recovery(self):
        op = DOC['paths']['/internal/iam/auth-state']['post']
        self.assertEqual(op['security'], [{'Service': []}])
        for part in (op['requestBody'], op['responses']['200']):
            value = part['content'][JSON]
            validator(value['schema']).validate(value['example'])
        row = value['example']
        state = validator(value['schema'])
        self.assertFalse(state.is_valid(dict(row, session=dict(status='BLOCKED', operationId=TENANT))))
        self.assertFalse(state.is_valid(dict(row, entitlement=dict(version=1, status='ACTIVE', expiresAt=None))))

    def test_verify(self):
        path = '/internal/iam/tenants/{tenant_id}/memberships/verify'
        op = DOC['paths'][path]['post']
        request = validator(op['requestBody']['content'][JSON]['schema'])
        request.validate({'membership_ids': [TENANT]})
        for ids in ([], [TENANT, TENANT], ['AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA']):
            self.assertFalse(request.is_valid({'membership_ids': ids}))
        response = validator(op['responses']['200']['content'][JSON]['schema'])
        unknown = dict(membership_id=TENANT, membership_status='UNKNOWN')
        response.validate({'items': [unknown]})
        for items in ([], [dict(unknown, display_name='张三')], [dict(unknown, membership_status='ACTIVE')]):
            self.assertFalse(response.is_valid({'items': items}))
        self.assertIn('503', op['responses'])

    @unittest.skipUnless(PUBLIC.exists(), 'requires adjacent iam-center')
    def test_issuer_samples(self):
        sample = json.loads((PUBLIC.parents[1] / 'deploy/clients/store-copilot/identity.example.json').read_text())
        for schema, keys in [('BusinessTokens', ['business']), ('AuthorizationCodeTokens', ['web','platform','tenantAdmin']),
                             ('AuthState', ['authStateResponse']), ('VerifyMembershipsRequest', ['verifyRequest']),
                             ('VerifyMembershipsResponse', ['verifyResponse','afterRevocation']),
                             ('MembershipInvitationGrant', ['invitationGrant','noInvitation'])]:
            for key in keys:
                validator(DOC['components']['schemas'][schema]).validate(sample[key])
        for key in ['platform','tenantAdmin']:
            self.assertFalse(validator(DOC['components']['schemas']['AuthorizationCodeTokens']).is_valid(
                dict(sample[key], membership_id=TENANT)))
        self.assertEqual(sample['business']['membership_id'], sample['authStateRequest']['membershipId'])

    def test_members(self):
        root = '/internal/iam/tenants/{tenant_id}/members'
        batch = DOC['paths'][root + '/batch']['post']
        request = validator(batch['requestBody']['content'][JSON]['schema'])
        request.validate({'account_ids': [TENANT]})
        self.assertFalse(request.is_valid({'account_ids': [TENANT, TENANT]}))
        grant = DOC['paths'][root + 'hips/{membership_id}/invitation-grant']['get']
        response = validator(grant['responses']['200']['content'][JSON]['schema'])
        for invitation in (None, TENANT):
            response.validate({'account_id': TENANT, 'membership_id': TENANT, 'invitation_id': invitation})
        self.assertFalse(response.is_valid({}))


if __name__ == '__main__':
    unittest.main()
