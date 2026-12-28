"""Run with uv run --with openapi-spec-validator python docs/contracts/test_contracts.py."""
import json
import re
import unittest
from pathlib import Path

import yaml
from openapi_schema_validator import OAS30Validator

ROOT = Path(__file__).resolve().parent
IAM = yaml.safe_load((ROOT / "base-platform.yaml").read_text())
API = yaml.safe_load((ROOT / "openapi.yaml").read_text())
SCHEMAS = API["components"]["schemas"]


def body(operation):
    return operation["requestBody"]["content"]["application/json"]["schema"]


class ContractTests(unittest.TestCase):
    def test_subscription_receipts(self):
        uid = '00000000-0000-4000-8000-000000000001'
        for step in ['prepare', 'result']:
            op = API['paths']['/api/v1/me/wechat-subscriptions/' + step]['post']
            self.assertEqual(op['security'], [{'Bearer': []}])
            self.assertEqual({p['$ref'].split('/')[-1] for p in op['parameters']}, {'SessionRef','ContextVersion'})
            for header in ['X-Session-Ref','X-Context-Version']:
                self.assertTrue(op['responses']['200']['headers'][header]['required'])
            self.assertIn('409', op['responses'])
        prepare = OAS30Validator(SCHEMAS['SubscriptionPrepare'])
        prepare.validate({})
        for field in ['store_id','resource_id','entry','confirmation_id','template_id','scene']:
            self.assertFalse(prepare.is_valid({field:uid}))
        result = OAS30Validator(SCHEMAS['SubscriptionResult'])
        item = dict(template_id='example',result='accept')
        receipt = dict(request_id=uid,items=[item])
        for status in ['accept','reject','ban','unknown']:
            result.validate(dict(receipt,items=[dict(item,result=status)]))
        for items in [[],[item,item],[dict(item,result='success')],[dict(item,openid='other')]]:
            self.assertFalse(result.is_valid(dict(receipt,items=items)))
        for key in ['tenant_id','client_id','app_id','membership_id','openid','binding_id']:
            self.assertFalse(prepare.is_valid({key: uid}))
            self.assertFalse(result.is_valid(dict(receipt, **{key: uid})))
        data = dict(request_id=uid,expires_at='2030-01-01T00:00:00Z',items=[])
        reply = OAS30Validator(SCHEMAS['SubscriptionPrepareData'])
        reply.validate(data)
        templates = [dict(scene=scene, template_id='example-' + str(i)) for i, scene in enumerate(
            ['FOOD_SAFETY_DISPATCH', 'VERIFY_PENDING', 'OVERDUE_ALERT'])]
        reply.validate(dict(data, items=templates[:1]))
        reply.validate(dict(data, items=templates))
        result.validate(dict(receipt, items=[dict(template_id=t['template_id'], result=status)
                                             for t, status in zip(templates, ['accept','reject','unknown'])]))
        self.assertFalse(reply.is_valid(dict(data, items=templates, resource_id=uid)))
        self.assertFalse(reply.is_valid(dict(data,items=[dict(scene='DUE_SOON',template_id='example')])))
        recorded = OAS30Validator(SCHEMAS['SubscriptionResultData'])
        recorded.validate(dict(recorded=True))
        self.assertFalse(recorded.is_valid(dict(recorded=False)))

    def test_notification_session_headers(self):
        for path, method in [('/api/v1/notifications', 'get'),
                             ('/api/v1/notifications/{id}/read', 'post')]:
            operation = API['paths'][path][method]
            refs = {p.get('$ref') for p in operation['parameters']}
            headers = operation['responses']['200']['headers']
            for key, name in [('SessionRef', 'X-Session-Ref'), ('ContextVersion', 'X-Context-Version')]:
                self.assertIn('#/components/parameters/' + key, refs)
                self.assertTrue(API['components']['parameters'][key]['required'])
                self.assertTrue(headers[name]['required'])

    def test_only_prepare_selects_subscription_templates(self):
        preview = SCHEMAS['TaskPreview']['properties']['summary']
        for entry in [SCHEMAS['SessionStore'], preview, SCHEMAS['Action']]:
            self.assertNotIn('subscription_scenes', entry['required'])
            self.assertNotIn('subscription_scenes', entry['properties'])
        items = SCHEMAS['SubscriptionPrepareData']['properties']['items']
        self.assertEqual(items['maxItems'], 3)
        self.assertEqual(set(items['items']['properties']['scene']['enum']),
                         {'FOOD_SAFETY_DISPATCH','VERIFY_PENDING','OVERDUE_ALERT'})

    def test_private_files_and_voice(self):
        uid = '00000000-0000-4000-8000-000000000001'
        issue = API['paths']['/api/v1/files/presign']['post']
        download = API['paths']['/api/v1/files/{ref}']['get']
        for op in [issue, download]:
            self.assertEqual(set(op['responses']['200']['headers']), {'X-Session-Ref', 'X-Context-Version'})
            for header in op['responses']['200']['headers'].values():
                self.assertTrue(header['required'])
                self.assertEqual(header['schema']['type'], 'string')
            self.assertTrue({'SessionRef','ContextVersion'} <= {p.get('$ref','').split('/')[-1] for p in op['parameters']})
        schema = OAS30Validator(body(issue))
        sample = dict(store_id=uid, resource_id=None, operation='inspection.create',biz_type='INSPECTION',
                      content_type='image/jpeg',size_bytes=5242880)
        schema.validate(sample)
        schema.validate(dict(sample,biz_type='ACTION',operation='memo.convert',resource_id=uid))
        for patch in [dict(resource_id=uid),dict(biz_type='MEMO'),dict(size_bytes=5242881),
                      dict(biz_type='ACTION',operation='action.plan.review'),dict(operation='action.read')]:
            self.assertFalse(schema.is_valid(dict(sample,**patch)))
        for entry in download['responses']['200']['content'].values():
            self.assertEqual(entry['schema']['format'], 'binary')
        self.assertIn('X-Operation',API['x-voice-stream']['headers'])

    def test_confirmation_envelopes(self):
        op = API['paths']['/api/v1/confirmations']['post']
        validate = OAS30Validator(API).evolve(schema=body(op))
        uid = '00000000-0000-4000-8000-000000000001'
        pair = dict(assignee_membership_id=uid,reviewer_membership_id=uid)
        when = '2033-01-03T15:59:00Z'
        for operation, source_id, payload in [
            ('memo.convert',uid,dict(**pair, deadline_at=when,evidence_image_urls=[])),
            ('inspection.confirm',uid,dict(decisions=[dict(**pair,card_id=uid)])),
            ('action.plan.create',None,dict(**pair, client_msg_id=uid,store_id=uid,category_id=uid,
                action_type='ACTION_PLAN',title='新计划',description='巡店',risk_level='NEUTRAL',
                tag_item_ids=[],free_keywords=[],deadline_at=when,evidence_image_urls=[])),
            ('sop.promote',None,dict(title='改进',description='汇总',tag_item_id=uid,version='a'*64))]:
            data = dict(operation=operation, source_id=source_id, payload=payload)
            validate.validate(data)
            for extra in [dict(confirmation_id=uid),dict(assignee_user_id=uid)]:
                self.assertFalse(validate.is_valid({**data,'payload':{**payload,**extra}}))
        p = dict(membership_id=uid,name='林禾')
        item = dict(assignee=p,reviewer=p,action_type='ACTION_PLAN',title='计划',description='巡店',
                    source_ids=[],deadline_at=when)
        preview = OAS30Validator(API).evolve(schema=SCHEMAS['TaskPreview'])
        response = dict(confirmation_id=uid, expires_at=1900000000, summary=dict(items=[item]))
        preview.validate(response)
        self.assertFalse(preview.is_valid(dict(response, summary=dict(items=[item], subscription_scenes=[]))))

    def test_default_people(self):
        uid = '00000000-0000-4000-8000-000000000001'
        validate = lambda name: OAS30Validator(API).evolve(schema=SCHEMAS[name])
        p = dict(membership_id=uid, name='林禾')
        pair = dict(assignee_membership_id=uid, reviewer_membership_id=None)
        validate('DefaultSelection').validate(pair)
        validate('DefaultSelection').validate(dict(**{**pair, 'reviewer_membership_id':uid}))
        for bad in [dict(assignee_membership_id=uid), dict(**pair, assignee_user_id=uid), dict(**pair, revision='0')]:
            self.assertFalse(validate('DefaultSelection').is_valid(bad))
        validate('StoreDefaults').validate(dict(assignee=p,reviewer=None,revision='9007199254740993',
                                                assignee_reason='UNKNOWN',reviewer_reason='UNSET'))
        choices = dict(assignees=[p], reviewers=[])
        validate('TaskCandidates').validate(choices)
        self.assertFalse(validate('TaskCandidates').is_valid(dict(**choices, revision='1')))
        validate('DefaultCandidates').validate(dict(**choices, default_assignee_membership_id=None,
            default_reviewer_membership_id=None, assignee_reason='TYPE_MISMATCH', reviewer_reason='INVALID'))
        for tail, verb in [('defaults','get'), ('defaults','put'), ('candidates','get')]:
            op = API['paths']['/api/v1/stores/{id}/'+tail][verb]
            headers = {x.get('$ref','').split('/')[-1] for x in op['parameters']}
            self.assertTrue({'SessionRef', 'ContextVersion', 'ManagedId'} <= headers)
            self.assertEqual('ManagementRevision' in headers, verb == 'put')

    def test_role_management(self):
        uid = '00000000-0000-4000-8000-000000000001'
        for tail, verbs in [('permissions', ['get']), ('roles', ['get', 'post']),
                            ('roles/{id}', ['get', 'patch', 'delete']),
                            ('roles/{id}/copy', ['post']), ('roles/{id}/permissions', ['put']),
                            ('roles/{id}/delegation', ['put'])]:
            entry = API['paths']['/api/v1/' + tail]
            self.assertEqual(set(entry), set(verbs))
            for verb in verbs:
                refs = {p.get('$ref', '').split('/')[-1] for p in entry[verb]['parameters']}
                self.assertTrue({'SessionRef', 'ContextVersion'} <= refs)
                self.assertEqual('ManagementKey' in refs, verb == 'post')
                self.assertEqual('ManagementRevision' in refs, verb != 'get' and '{id}' in tail)
        validate = lambda name: OAS30Validator(API).evolve(schema=SCHEMAS[name])
        new = dict(name='巡查副本', permissions=['inspection.create'])
        validate('CreateRole').validate(new)
        for extra in (dict(permissions=['a','a']), dict(kind='ADMIN'), dict(delegation={}), dict(name=' ')):
            self.assertFalse(validate('CreateRole').is_valid({**new, **extra}))
        validate('UpdateRole').validate(dict(status='DISABLED'))
        self.assertFalse(validate('UpdateRole').is_valid({}))
        role = dict(**new, id=uid, revision='9007199254740993', kind='CUSTOM', status='ACTIVE')
        grant = dict(assignable_role_ids=[uid], manageable_role_ids=[], grantable_permissions=[])
        for delegation in (None, grant):
            validate('RoleDetail').validate(dict(**role, delegation=delegation, allowed_operations=[]))
        self.assertFalse(validate('Delegation').is_valid(dict(**grant, assign_scopes=[])))
        self.assertFalse(validate('Delegation').is_valid({**grant, 'assignable_role_ids':[uid, uid]}))

    def test_s3_read_projections(self):
        uid = '00000000-0000-4000-8000-000000000001'
        validate = lambda name: OAS30Validator(API).evolve(schema=SCHEMAS[name])
        role = dict(id=uid, name='只读', kind='PRESET', status='ACTIVE', revision='1')
        grant = dict(id=uid, role_id=uid, membership_id=uid, name='成员', revision='2',
                     use_scopes=[dict(kind='TENANT')], assign_scopes=[])
        page = dict(items=[dict(**grant, allowed_operations=[])], next_cursor=None,
                    assignable_role_ids=[uid], assign_scopes=[dict(kind='TENANT')])
        validate('GrantPage').validate(page)
        validate('PermissionCatalog').validate(dict(items=[], grantable_permissions=['role.read']))
        validate('RoleView').validate(dict(**role, allowed_operations=['role.copy']))
        for schema, data in [('RoleView', role), ('GrantView', grant)]:
            self.assertFalse(validate(schema).is_valid(data))
            self.assertFalse(validate(schema).is_valid(dict(**data, allowed_operations=['grant.create'])))
        for schema, data in [('ManagedRole', role), ('Grant', grant),
                             ('UpdateGrant', dict(use_scopes=grant['use_scopes'])),
                             ('UpdateRole', dict(name='角色'))]:
            self.assertFalse(validate(schema).is_valid(dict(**data, allowed_operations=[])))
        self.assertFalse(validate('GrantPage').is_valid(dict(**page, hidden_scopes=[])))

    def test_contract_version(self):
        self.assertEqual(API["info"]["version"], "0.2.0")

    def test_sop_promotion_modes(self):
        post = API["paths"]["/api/v1/sop/promote"]["post"]
        validate = OAS30Validator(body(post))
        uid = "00000000-0000-4000-8000-000000000001"
        common = dict(title="效期", description="优化标签", confirmation_id=uid)
        single = dict(common, biz_type="MEMO_CARD", biz_id=uid)
        group = dict(common, tag_item_id=uid, version="a"*64)
        for sample in (single, group):
            validate.validate(sample)
            preview = {k:v for k,v in sample.items() if k != "confirmation_id"}
            OAS30Validator(SCHEMAS["SopPromotion"]).validate(preview)
            self.assertFalse(validate.is_valid(preview))
        for value in [common, dict(group, biz_id=uid), dict(single, version="a"*64),
                      dict(group, version=""), dict(group, sources=[])]:
            self.assertFalse(validate.is_valid(value))
        self.assertIn("409", post["responses"])
        self.assertNotIn("sop_snapshot", SCHEMAS["Action"]["properties"])

    def test_sop_context_and_receipts(self):
        for path, operations in API["paths"].items():
            if not path.startswith("/api/v1/sop/"):
                continue
            for operation in operations.values():
                params = {p.get("$ref") for p in operation["parameters"]}
                for name in ("SessionRef", "ContextVersion"):
                    self.assertIn("#/components/parameters/"+name, params)
                success = operation["responses"]["200"]
                self.assertEqual(set(success["headers"]), {"X-Session-Ref", "X-Context-Version"})
        for schema in (SCHEMAS["postSopPromoteResponse"], API["paths"]["/api/v1/sop/{id}/review"]["post"]["responses"]["200"]["content"]["application/json"]["schema"]):
            data = schema["allOf"][1]["properties"]["data"]
            OAS30Validator(API).evolve(schema=data).validate(dict(receipt_only=True, committed=True, ids=["00000000-0000-4000-8000-000000000001"]))

    def test_sop_review(self):
        post = API["paths"]["/api/v1/sop/{id}/review"]["post"]
        validator = OAS30Validator(body(post))
        for status in ("DONE", "CLOSED"):
            validator.validate(dict(status=status, content_text="评审意见"))
            self.assertFalse(validator.is_valid(dict(status=status, content_text=" ")))
        self.assertFalse(validator.is_valid(dict(status="TODO", content_text="重新打开")))
        self.assertIn("can_review", SCHEMAS["SopSuggestion"]["required"])
        self.assertIn("get", API["paths"]["/api/v1/sop/suggestions"])

    def test_action_plan_store_options(self):
        get = API["paths"]["/api/v1/stores/{id}/action-plan-options"]["get"]
        self.assertEqual([(p["in"], p["name"]) for p in get["parameters"] if "in" in p], [("path", "id")])
        self.assertIn("403", get["responses"])
        response = get["responses"]["200"]["content"]["application/json"]["schema"]
        self.assertEqual(response["allOf"][1]["properties"]["data"]["$ref"],
                         "#/components/schemas/ActionPlanOptions")
        schema = SCHEMAS["ActionPlanOptions"]
        self.assertFalse(schema["additionalProperties"])
        self.assertCountEqual(schema["required"], ["assignees"])
        self.assertEqual(schema["properties"]["assignees"]["$ref"], "#/components/schemas/ReportPeople")
        self.assertEqual(set(schema["properties"]), {"assignees"})

    def test_independent_action_plan_creation(self):
        post = API["paths"]["/api/v1/actions"]["post"]
        self.assertTrue({"403", "409"} <= post["responses"].keys())
        schema = SCHEMAS["ActionInput"]
        props = {**schema["properties"], "risk_level": SCHEMAS["RiskLevel"]}
        validator = OAS30Validator({**schema, "properties": props},
                                   format_checker=OAS30Validator.FORMAT_CHECKER)
        uid = "00000000-0000-4000-8000-000000000001"
        data = dict(confirmation_id=uid,client_msg_id="00000000-0000-4000-8000-000000000002",
                    store_id=uid, category_id=uid, tag_item_ids=[], free_keywords=[],
                    risk_level="NEUTRAL", title="套餐推广", description="复查动销",
                    action_type="ACTION_PLAN", assignee_membership_id=uid, reviewer_membership_id=uid,
                    deadline_at="2027-01-02T10:00:00+08:00", evidence_image_urls=[])
        self.assertCountEqual(schema["required"], data)
        self.assertCountEqual(props, data)
        validator.validate(data)
        validator.validate(dict(data, client_msg_id="00000000-0000-4000-8000-000000000003"))
        for field in ("confirmation_id","client_msg_id", "deadline_at", "reviewer_membership_id"):
            self.assertFalse(validator.is_valid({k: v for k, v in data.items() if k != field}))
        for change in (dict(client_msg_id="bad"), dict(deadline_at=None), dict(source_id=uid),
                       dict(original_action_id=uid), dict(parent_id=uid), dict(action_type="NEW_STORE_PREP")):
            self.assertFalse(validator.is_valid({**data, **change}), change)
        for field in ("client_msg_id", "create_payload_hash"):
            self.assertNotIn(field, SCHEMAS["Action"]["properties"])

    def test_task_visibility(self):
        action = SCHEMAS['Action']
        for key in ('allowed_operations','assignee_membership_id','reviewer_membership_id'):
            self.assertIn(key,action['required'])
        for key in ('assignee_user_id','reviewer_user_id','assignee_account_id','sop_snapshot'):
            self.assertNotIn(key,action['properties'])
        for suffix in ('','/{id}','/{id}/logs'):
            op=API['paths']['/api/v1/actions'+suffix]['get']
            self.assertIn('X-Context-Version',op['responses']['200']['headers'])

    def test_action_creation_key_scope(self):
        model = (ROOT / "schema.prisma").read_text().split("model ActionItem {")[1].split("}")[0]
        self.assertIn("@@unique([tenantId, creatorMembershipId, clientMsgId]", model)
        self.assertNotRegex(model, r"@@unique[^\n]*createPayloadHash")
        self.assertNotRegex(model, r"createPayloadHash[^\n]*@unique")

    def test_prep_submission_does_not_relax_fix_evidence(self):
        paths = API["paths"]
        prep = paths["/api/v1/actions/{id}/submit-prep"]["post"]
        fix = paths["/api/v1/actions/{id}/submit-verify"]["post"]
        self.assertEqual(body(prep)["required"], ["content_text"])
        validator = OAS30Validator(body(prep))
        for images in ({}, dict(image_urls=[]), dict(image_urls=["prep.jpg"])):
            validator.validate(dict(content_text="培训已完成", **images))
        for images in ({}, dict(image_urls=[])):
            self.assertFalse(OAS30Validator(body(fix)).is_valid(dict(content_text="已处理", **images)))
        for change in (dict(image_urls=[""]), dict(image_urls=None), dict(status="DONE")):
            self.assertFalse(validator.is_valid(dict(content_text="培训已完成", **change)))

    def test_action_review_requests(self):
        for name in ("progress", "submit-prep", "approve", "reject", "complete", "close"):
            with self.subTest(name=name):
                post = API["paths"][f"/api/v1/actions/{{id}}/{name}"]["post"]
                self.assertTrue({"403", "409"} <= post["responses"].keys())
                response = post["responses"]["200"]["content"]["application/json"]["schema"]
                ref = SCHEMAS[response["$ref"].split("/")[-1]]
                data=ref["allOf"][1]["properties"]["data"]
                self.assertEqual(data["oneOf"][1]["$ref"],"#/components/schemas/CommittedReceipt")
                data=data["oneOf"][0]
                self.assertEqual(data["$ref"],"#/components/schemas/Action")
                validator = OAS30Validator(body(post))
                payload = {"image_urls": []} if name == "complete" else {}
                validator.validate(dict(payload, content_text="已核实"))
                self.assertFalse(validator.is_valid(payload))
                self.assertFalse(validator.is_valid(dict(payload, content_text="  ")))
                self.assertFalse(validator.is_valid(dict(payload, content_text="已核实", role="SUPERVISOR")))

    def test_action_transfer_preview(self):
        paths = API["paths"]
        preview = paths["/api/v1/actions/{id}/transfer-options"]["get"]
        self.assertTrue({"403", "409"} <= preview["responses"].keys())
        data = preview["responses"]["200"]["content"]["application/json"]["schema"]
        self.assertEqual(data["allOf"][1]["properties"]["data"]["$ref"],
                         "#/components/schemas/ActionTransferOptions")
        options = SCHEMAS["ActionTransferOptions"]
        self.assertCountEqual(options["required"], ["version", "current_assignee", "assignees"])
        self.assertEqual(options["properties"]["assignees"]["$ref"], "#/components/schemas/ReportPeople")
        self.assertCountEqual(options["properties"]["current_assignee"]["required"], ["membership_id", "name"])
        self.assertFalse(options["additionalProperties"])

    def test_action_transfer_commit(self):
        post = API["paths"]["/api/v1/actions/{id}/transfer"]["post"]
        self.assertTrue({"403", "409"} <= post["responses"].keys())
        schema = body(post)
        preview = SCHEMAS["ActionTransferOptions"]["properties"]["version"]
        self.assertEqual(schema["properties"]["version"]["pattern"], preview["pattern"])
        validator = OAS30Validator(schema)
        request = dict(assignee_membership_id="00000000-0000-4000-8000-000000000001",
                       version="9007199254740993", content_text="调整分工")
        self.assertCountEqual(schema["required"], request)
        validator.validate(request)
        validator.validate(dict(request, version="0"))
        for value in (1, "01", "-1", "", "1.5", None):
            self.assertFalse(validator.is_valid(dict(request, version=value)))
        for key in request:
            self.assertFalse(validator.is_valid({k: v for k, v in request.items() if k != key}))
        self.assertFalse(validator.is_valid(dict(request, content_text=" ")))
        self.assertFalse(validator.is_valid(dict(request, reviewer_membership_id=request["assignee_membership_id"])))

    def test_action_defer(self):
        post = API["paths"]["/api/v1/actions/{id}/defer"]["post"]
        self.assertTrue({"403", "409"} <= post["responses"].keys())
        schema = body(post)
        self.assertEqual(schema["required"], ["deadline_at"])
        self.assertEqual(schema["properties"]["deadline_at"]["format"], "date-time")
        validator = OAS30Validator(schema)
        request = dict(deadline_at="2026-12-31T13:00:00+08:00")
        validator.validate(request)
        validator.validate(dict(request, reason="等待更换设备"))
        self.assertFalse(validator.is_valid(dict(request, reason=" ")))
        for key in ("original_deadline_at", "defer_count", "canDefer", "status"):
            self.assertFalse(validator.is_valid({**request, key: "1"}))

    def test_review_defer(self):
        post = API["paths"]["/api/v1/actions/{id}/defer"]["post"]
        validator = OAS30Validator(body(post))
        data = dict(deadline_at="2026-12-31T13:00:00+08:00", review_conclusion="仍未达标", reason="补测")
        validator.validate(data)
        for field in ("review_conclusion", "reason"):
            self.assertFalse(validator.is_valid({**data, field: "  "}))
        self.assertFalse(validator.is_valid({k: v for k, v in data.items() if k != "reason"}))
        self.assertIn("当前复核人", SCHEMAS["Action"]["properties"]["canDefer"]["description"])

    def test_fix_requests(self):
        for operation in ("submit-verify", "approve", "reject"):
            with self.subTest(operation=operation):
                post = API["paths"][f"/api/v1/actions/{{id}}/{operation}"]["post"]
                self.assertTrue({"403", "409"} <= post["responses"].keys())
                self.assertTrue(post["requestBody"]["required"])
                schema = body(post)
                validator = OAS30Validator(schema)
                payload = {"content_text": "核对说明"}
                if operation == "submit-verify":
                    for images in ([], [""]):
                        self.assertFalse(validator.is_valid(dict(payload, image_urls=images)))
                    payload["image_urls"] = ["after.jpg"]
                self.assertEqual(set(schema["properties"]), set(payload))
                self.assertEqual(set(schema["required"]), set(payload))
                validator.validate(payload)
                self.assertFalse(validator.is_valid(dict(payload, content_text="")))
                for key in ("submission_id", "current_submission_id", "is_rejected"):
                    self.assertFalse(validator.is_valid({**payload, key: True}))

    def test_rejection_flag_is_derived_and_read_only(self):
        action = SCHEMAS["Action"]
        self.assertIn("is_rejected", action["required"])
        flag = action["properties"]["is_rejected"]
        self.assertTrue(flag["readOnly"])
        self.assertEqual(flag["type"], "boolean")
        self.assertFalse(OAS30Validator(flag).is_valid(None))
        for name in ("ActionInput", "MemoActionInput"):
            self.assertNotIn("is_rejected", SCHEMAS[name]["properties"])
        for name in ("getActionsResponse", "getActionsIdResponse", "postMemoCardsIdActionsResponse",
                     "postActionsIdSubmitVerifyResponse", "postActionsIdApproveResponse",
                     "postActionsIdRejectResponse", "postActionsIdTransferResponse", "postActionsIdDeferResponse"):
            data = SCHEMAS[name]["allOf"][1]["properties"]["data"]
            if name == "getActionsResponse":
                data = data["properties"]["items"]["items"]
            if name.startswith('post'):
                self.assertEqual(data["oneOf"][1]["$ref"], "#/components/schemas/CommittedReceipt")
                data = data["oneOf"][0]
            self.assertEqual(data["$ref"], "#/components/schemas/Action", name)
        states = ["TODO", "IN_PROGRESS_OR_VERIFY", "DONE", "CLOSED"]
        self.assertCountEqual(SCHEMAS["ActionItemStatus"]["enum"], states)
        prisma = (ROOT / "schema.prisma").read_text()
        self.assertNotRegex(prisma, r"\b(is_rejected|isRejected)\b")
        enum = re.search(r"enum ActionItemStatus\s*\{([^}]+)\}", prisma)
        self.assertCountEqual(enum.group(1).split(), states)

    def test_ai_batch_contract(self):
        for name, pending in [("MemoStatus", "PENDING"), ("InspectionStatus", "PROCESSING")]:
            for part in (pending, "60 秒", "120 秒", "180 秒"):
                self.assertIn(part, SCHEMAS[name]["description"])
            self.assertIn("FAILED", SCHEMAS[name]["enum"])
        schema = (ROOT / "schema.prisma").read_text()
        for field in ("ai_batch_started_at", "ai_execution_started_at", "ai_attempt_count"):
            self.assertEqual(schema.count(f'@map("{field}")'), 2)

    def test_historical_report_fields(self):
        uid = "00000000-0000-4000-8000-000000000001"
        for name in ("Memo", "Inspection"):
            self.assertIn("ai_batch_started_at", SCHEMAS[name]["required"])
            field = SCHEMAS[name]["properties"]["ai_batch_started_at"]
            self.assertTrue(field["readOnly"])
            self.assertEqual(field["format"], "date-time")
        for name, key, identity in (("MemoCard", "tag_items", "id"), ("Card", "tag_items", "id"),
                                    ("Action", "tag_items", "id"), ("Card", "target_people", "membership_id")):
            field = SCHEMAS[name]["properties"][key]
            self.assertIn(key, SCHEMAS[name]["required"])
            self.assertTrue(field["readOnly"])
            validator = OAS30Validator(field)
            validator.validate([{identity: uid, "name": "初始名称"}])
            self.assertFalse(validator.is_valid([{identity: uid}]))
            self.assertFalse(validator.is_valid([{identity: uid, "name": "名称", "status": "DISABLED"}]))
        for schema in (SCHEMAS["CardInput"], SCHEMAS["ActionInput"],
                       body(API["paths"]["/api/v1/inspections/{id}/cards/{cardId}"]["patch"]),
                       body(API["paths"]["/api/v1/memos/{id}/cards"]["post"])):
            self.assertFalse(schema["additionalProperties"])
            self.assertTrue({"tag_items", "target_people"}.isdisjoint(schema["properties"]))

    def test_offline_submission_outcomes(self):
        for route, status, code in (("memos", "400", 30003), ("inspections", "409", 30004)):
            result = API["paths"]["/api/v1/" + route]["post"]["responses"][status]
            self.assertIn(str(code), result["description"])
            self.assertEqual(result["content"]["application/json"]["schema"]["$ref"],
                             "#/components/schemas/Error")
            self.assertIn(code, SCHEMAS["Error"]["properties"]["code"]["enum"])

    def test_miniapp_inspection_card_post(self):
        route = '/api/v1/inspections/{id}/cards'
        edit = API['paths'][route + '/{cardId}']
        self.assertNotEqual(edit['post']['operationId'], edit['patch']['operationId'])
        for field in ('parameters', 'requestBody', 'responses'):
            self.assertEqual(edit['post'][field], edit['patch'][field])
        self.assertEqual(body(API['paths'][route]['post'])['$ref'], '#/components/schemas/CardInput')
        self.assertEqual(body(edit['post'])['minProperties'], 1)
        self.assertFalse(body(edit['post'])['additionalProperties'])

    def test_report_options(self):
        paths = API['paths']
        query = paths['/api/v1/report/tags']['get']['parameters']
        self.assertEqual([q['name'] for q in query if 'name' in q], ['workstream'])
        self.assertEqual(query[0]['schema']['enum'], ['A', 'B'])
        for route in ['stores/{id}/handover-options', 'inspections/{id}/people']:
            self.assertEqual(paths['/api/v1/' + route]['get']['parameters'][0]['in'], 'path')
        self.assertEqual(set(SCHEMAS['ReportPeople']['items']['properties']), {'membership_id', 'name'})
        self.assertNotIn('prompt_hint', str(SCHEMAS['ReportTags']))
        self.assertIn('不区分生命周期', paths['/api/v1/inspections/{id}/confirm']['post']['description'])

    def test_memo_ack_permission(self):
        card = SCHEMAS["MemoCard"]
        self.assertIn("canAck", card["required"])
        field = card["properties"]["canAck"]
        self.assertTrue(field["readOnly"])
        validator = OAS30Validator(field)
        for value in (True, False):
            validator.validate(value)
        for invalid in (1, "true", None):
            self.assertFalse(validator.is_valid(invalid))
        for path in ("memos", "memos/{id}/cards"):
            schema = body(API["paths"]["/api/v1/" + path]["post"])
            self.assertFalse(schema["additionalProperties"])
            self.assertNotIn("canAck", schema["properties"])
        self.assertNotIn("requestBody", API["paths"]["/api/v1/memo-cards/{id}/ack"]["post"])

    def test_memo_conversion(self):
        paths = API["paths"]
        route = "/api/v1/memo-cards/{id}/"
        self.assertIn("get", paths[route + "action-options"])
        create = paths[route + "actions"]["post"]
        self.assertTrue({"200", "403", "409"} <= create["responses"].keys())
        self.assertEqual(body(create)["$ref"], "#/components/schemas/MemoActionInput")
        validator = OAS30Validator(SCHEMAS["MemoActionInput"])
        uid = "00000000-0000-4000-8000-000000000001"
        data = {"assignee_membership_id": uid, "reviewer_membership_id": uid, "confirmation_id": uid,
                "deadline_at": "2026-12-25T23:59:00+08:00", "evidence_image_urls": []}
        validator.validate(data)
        validator.validate({**data, "title": "维修", "description": "检查设备",
                            "evidence_image_urls": ["key"]})
        for field in data:
            self.assertFalse(validator.is_valid({k: v for k, v in data.items() if k != field}))
        for field in ("store_id", "risk_level", "reviewer_user_id", "source_id", "category_id"):
            self.assertFalse(validator.is_valid({**data, field: "override"}))
        self.assertFalse(validator.is_valid({**data, "evidence_image_urls": ["x", "x"]}))
        self.assertEqual(body(paths["/api/v1/actions"]["post"])["$ref"],
                         "#/components/schemas/ActionInput")

    def test_memo_image_selection_by_permission(self):
        images = SCHEMAS["MemoActionInput"]["properties"]["evidence_image_urls"]
        self.assertIn("不按卡片数量判断", images["description"])
        self.assertIn("非作者不得引用", images["description"])
        self.assertNotIn("default_select_original_images", SCHEMAS["MemoActionOptions"]["properties"])
        OAS30Validator(images).validate([])

    def test_memo_options_and_flags(self):
        uid = "00000000-0000-4000-8000-000000000001"
        person = dict(membership_id=uid, name='甲')
        options = dict(assignees=[person], reviewers=[person], default_assignee_membership_id=uid,
                       default_reviewer_membership_id=None, assignee_reason='OK',reviewer_reason='UNSET',
                       default_deadline_at='2026-12-25T23:59:00+08:00')
        validator = OAS30Validator(API).evolve(schema=SCHEMAS["MemoActionOptions"])
        validator.validate(options)
        validator.validate({**options, 'reviewers': []})
        self.assertFalse(validator.is_valid({**options,'assignees':[dict(user_id=uid,name='甲')]}))
        self.assertIn('allowed_operations',SCHEMAS['MemoCard']['required'])
        self.assertIn('handover_target_membership_id',body(API['paths']['/api/v1/memos']['post'])['properties'])
        self.assertFalse(validator.is_valid({**options, "images": []}))
        for name, field in (("MemoCard", "canConvertToAction"), ("MemoCard", "is_pinned"),
                            ("Store", "loss_frequency_alert")):
            prop = SCHEMAS[name]["properties"][field]
            self.assertEqual(prop["type"], "boolean")
            self.assertTrue(prop["readOnly"])
            if name == "MemoCard":
                self.assertIn(field, SCHEMAS[name]["required"])

    def test_loss_configuration(self):
        self.assertIn("counts_as_loss", SCHEMAS["Tag"]["required"])
        for path, verb in [("tag-items", "post"), ("tag-items/{id}", "patch")]:
            schema = body(API["paths"]["/api/v1/" + path][verb])
            flag = OAS30Validator(schema["properties"]["counts_as_loss"])
            flag.validate(True)
            flag.validate(False)
            self.assertFalse(flag.is_valid("true"))
            self.assertNotIn("counts_as_loss", schema.get("required", []))

    def test_profile_region_ids(self):
        schema = SCHEMAS["getMeResponse"]["allOf"][1]["properties"]["data"]
        self.assertIn("region_ids", schema["required"])
        ids = schema["properties"]["region_ids"]
        self.assertEqual(ids["items"]["format"], "uuid")
        validate = OAS30Validator(ids)
        uid = "00000000-0000-4000-8000-000000000001"
        validate.validate([])
        validate.validate([uid])
        for invalid in (None, uid, [uid, uid], [1], [""]):
            self.assertFalse(validate.is_valid(invalid))

    def test_session_context(self):
        schema = SCHEMAS["getMeResponse"]["allOf"][1]["properties"]["data"]
        validate = OAS30Validator(API).evolve(schema=schema)
        sample = json.loads(re.search(r"```json\n(.*?)\n```", (ROOT.parent / "iam-store-rbac/07-api-design.md").read_text(), re.S).group(1))
        validate.validate(sample)
        for change in [dict(user_id=sample["account_id"]), dict(context_version=8), dict(supervised_store_ids=[])]:
            self.assertFalse(validate.is_valid(dict(sample, **change)))
        for field in schema["properties"]:
            self.assertFalse(validate.is_valid({k:v for k,v in sample.items() if k != field}))
        select = API["paths"]["/api/v1/me/role"]["put"]
        close = API["paths"]["/api/v1/me/close-context"]["post"]
        self.assertEqual(len(select["parameters"]), 2)
        self.assertEqual(close["parameters"], select["parameters"])
        self.assertNotIn("requestBody", close)
        role = OAS30Validator(body(select))
        role.validate(dict(role_id=sample["current_role_id"]))
        self.assertFalse(role.is_valid(dict(role_id=sample["current_role_id"], tenant_id=sample["tenant_id"])))

    def test_profile_and_actions(self):
        def validator(path):
            schema = body(API["paths"]["/api/v1/" + path]["patch"])
            return OAS30Validator(API).evolve(schema=schema)

        store = validator("stores/{id}")
        region = validator("regions/{id}")
        uid = "00000000-0000-4000-8000-000000000001"
        store.validate({"name": "店", "id": uid, "status": "ACTIVE", "region_id": uid})
        region.validate({"name": "区", "status": "DISABLED"})
        self.assertFalse(store.is_valid({"region_id": uid, "status": "ACTIVE"}))
        self.assertFalse(region.is_valid({"status": "ACTIVE"}))
        for path, payload in (("stores/{id}/status", {"status": "ACTIVE"}),
                              ("regions/{id}/status", {"status": "DISABLED"}),
                              ("stores/{id}/region", {"region_id": uid})):
            action = validator(path)
            action.validate(payload)
            self.assertFalse(action.is_valid({**payload, "name": "门店"}))

    def test_scope_identity_is_fixed(self):
        paths = API["paths"]
        for old in ['supervisor-scopes', 'user-store-roles']:
            self.assertFalse(any(k.startswith('/api/v1/' + old) for k in paths))
        for legacy in ['RoleBinding', 'SupervisorScope', 'Role']:
            self.assertNotIn(legacy, SCHEMAS)
        self.assertEqual(set(paths['/api/v1/grants/{id}']), {'put', 'delete'})
        uid = '00000000-0000-4000-8000-000000000001'
        directory = OAS30Validator(API).evolve(schema=SCHEMAS['MemberPage'])
        member = dict(membership_id=uid, name='测试甲')
        directory.validate(dict(items=[member], next_cursor=None))
        for field in ['account_id', 'user_id', 'phone_masked']:
            self.assertFalse(directory.is_valid(dict(items=[{**member, field: uid}], next_cursor=None)))

    def test_binding_status_only(self):
        uid = '00000000-0000-4000-8000-000000000001'
        scopes = [dict(kind='TENANT'), dict(kind='REGION', region_id=uid), dict(kind='STORE', store_id=uid)]
        create = OAS30Validator(API).evolve(schema=body(API['paths']['/api/v1/grants']['post']))
        update = OAS30Validator(API).evolve(schema=body(API['paths']['/api/v1/grants/{id}']['put']))
        create.validate(dict(role_id=uid, membership_id=uid, use_scopes=scopes))
        update.validate(dict(use_scopes=scopes, assign_scopes=[]))
        for field in ['status', 'user_id', 'membership_id', 'role_id', 'role_code', 'name']:
            self.assertFalse(update.is_valid({'use_scopes': scopes, field: uid}))
        for invalid in [[], scopes * 2, [dict(kind='STORE')], [dict(kind='REGION', store_id=uid)]]:
            self.assertFalse(update.is_valid(dict(use_scopes=invalid)))

    def test_organization_context(self):
        uid = '00000000-0000-4000-8000-000000000001'
        for path, entry in API['paths'].items():
            if not re.fullmatch(r'/api/v1/(stores|regions)(/\{id\}(/(region|status))?)?', path):
                continue
            for method, op in entry.items():
                self.assertEqual(op['security'], [{'Bearer': []}, {'SessionCookie': []}])
                self.assertEqual(set(op['responses']['200']['headers']), {'X-Session-Ref','X-Context-Version'})
                refs = {p.get('$ref', '').split('/')[-1] for p in op['parameters']}
                self.assertTrue({'SessionRef', 'ContextVersion'} <= refs)
                if method in ['post', 'patch']:
                    response = op['responses']['200']['content']['application/json']['schema']
                    validator = OAS30Validator(API).evolve(schema=response)
                    example = dict(code=0, message='OK', requestId='r', timestamp='2026-12-27T08:00:00Z',
                                   data=dict(receipt_only=True, ids=[uid], committed=True))
                    validator.validate(example)
                    example['data']['name'] = '不可读'
                    self.assertFalse(validator.is_valid(example))

    def test_region_hierarchy_is_fixed_after_creation(self):
        paths = API["paths"]
        create = body(paths["/api/v1/regions"]["post"])
        self.assertIn("parent_id", create["required"])
        parent = OAS30Validator(create["properties"]["parent_id"])
        parent.validate(None)
        parent.validate("00000000-0000-4000-8000-000000000001")
        self.assertNotIn("path", create["properties"])
        self.assertTrue({"parent_id", "path"} <= set(SCHEMAS["Region"]["required"]))

        patch = paths["/api/v1/regions/{id}"]["patch"]
        schema = body(patch)
        self.assertEqual(set(schema["properties"]), {"name", "sort_order", "status"})
        self.assertIn("400", patch["responses"])
        validator = OAS30Validator(schema)
        validator.validate({"name": "华东", "sort_order": 1})
        self.assertFalse(validator.is_valid({}))
        for change in ({"parent_id": None},
                       {"parent_id": "00000000-0000-4000-8000-000000000002"},
                       {"path": "/other/"}):
            self.assertFalse(validator.is_valid({"name": "华东", **change}))

    def test_refresh_round_trip(self):
        refresh = body(IAM["paths"]["/api/auth/refresh"]["post"])
        self.assertCountEqual(refresh["required"], ["client_id", "refresh_token"])
        token = OAS30Validator(refresh["properties"]["refresh_token"])
        example = (ROOT.parent / "微信小程序登录请求响应契约.md").read_text()
        login = json.loads(re.search(r"```json\n(.*?)\n```", example, re.S).group(1))
        self.assertIn("membership_id", login)
        self.assertGreater(login["membership_version"], 0)
        token.validate(login["refresh_token"])
        token.validate("opaque")
        self.assertFalse(token.is_valid(""))

    def test_nullable_enums(self):
        paths = API["paths"]
        create = body(paths["/api/v1/inspections"]["post"])
        self.assertIn("inspect_mode", create["required"])
        patch = body(paths["/api/v1/inspections/{id}/cards/{cardId}"]["patch"])
        for schema, field, valid in [
            (create, "inspect_mode", "REMOTE"),
            (SCHEMAS["Inspection"], "inspect_mode", "ONSITE"),
            (patch, "suggested_action_type", "ACTION_PLAN"),
            (SCHEMAS["CardInput"], "suggested_action_type", "COMPLIANCE_FIX"),
            (SCHEMAS["Card"], "suggested_action_type", "NEW_STORE_PREP"),
        ]:
            validator = OAS30Validator(schema["properties"][field])
            validator.validate(None)
            validator.validate(valid)
            self.assertFalse(validator.is_valid("UNKNOWN"))

    def test_tag_and_rule_context_and_receipts(self):
        receipt = dict(receipt_only=True, committed=True, ids=['00000000-0000-4000-8000-000000000001'])
        for path in ['tags', 'tag-items', 'tag-items/{id}', 'free-keywords',
                     'free-keywords/{id}/promote', 'rules']:
            for verb, op in API['paths']['/api/v1/'+path].items():
                refs = {p.get('$ref', '').split('/')[-1] for p in op['parameters']}
                self.assertTrue({'SessionRef', 'ContextVersion'} <= refs)
                self.assertEqual(set(op['responses']['200']['headers']), {'X-Session-Ref', 'X-Context-Version'})
                response = SCHEMAS[op['operationId']+'Response']['allOf'][1]['properties']['data']
                validator = OAS30Validator(API).evolve(schema=response)
                self.assertEqual(validator.is_valid(receipt), verb != 'get')
                self.assertFalse(validator.is_valid(dict(**receipt, name='隐藏标签')))

    def test_departures(self):
        uid = '00000000-0000-4000-8000-000000000001'
        start = API['paths']['/api/v1/departures']['post']
        complete = API['paths']['/api/v1/departures/{id}/complete']['post']
        self.assertIn('ManagementRevision', [p.get('$ref', '').split('/')[-1] for p in complete['parameters']])
        self.assertNotIn('requestBody', complete)
        request = OAS30Validator(API).evolve(schema=body(start))
        request.validate(dict(membership_id=uid))
        for extra in [dict(mode='NORMAL'), dict(user_id=uid), dict(status='DONE')]:
            self.assertFalse(request.is_valid(dict(membership_id=uid, **extra)))
        store = dict(store_id=uid,assignee_count=1,reviewer_count=1,pending_inspection_count=0,
                     default_assignee=True,default_reviewer=False,blockers=['执行任务尚未交接'])
        data = dict(membership_id=uid,name='林禾',departure_id=None,status='NONE',
                    revision='0',grants=[],stores=[store])
        preview = OAS30Validator(API).evolve(schema=SCHEMAS['DeparturePreview'])
        preview.validate(data)
        for extra in [dict(revision=1), dict(stores=[dict(store, assignee_count=-1)]),
                      dict(stores=[dict(store, title='正文')])]:
            self.assertFalse(preview.is_valid({**data, **extra}))
        receipt = OAS30Validator(API).evolve(schema=SCHEMAS['DepartureReceipt'])
        receipt.validate(dict(id=uid,mode='NORMAL',status='DONE',revision='2'))
        receipt.validate(dict(id=uid,mode='EMERGENCY',status='OPEN',revision='1'))

    def test_departure_history(self):
        search = API['paths']['/api/v1/departures']['get']
        self.assertEqual({p['name'] for p in search['parameters'] if p.get('in') == 'query'},
                         {'keyword', 'cursor', 'limit', 'membership_id'})
        schema = search['responses']['200']['content']['application/json']['schema']
        validator = OAS30Validator(API).evolve(schema=schema['allOf'][1]['properties']['data'])
        row = dict(membership_id='00000000-0000-4000-8000-000000000001',
                   name='林禾',access_status='DISABLED',removed_at='2026-01-01T00:00:00Z')
        validator.validate(dict(items=[row, dict(row,removed_at=None)],next_cursor=None))
        for patch in [dict(account_id=row['membership_id']),dict(access_status='REMOVED')]:
            self.assertFalse(validator.is_valid(dict(items=[{**row, **patch}],next_cursor=None)))

    def test_work_handover(self):
        uid = '00000000-0000-4000-8000-000000000001'
        for path in ['transfers', 'work/members', 'work/handover']:
            for op in API['paths']['/api/v1/'+path].values():
                refs = {p.get('$ref', '').split('/')[-1] for p in op['parameters']}
                self.assertTrue({'SessionRef', 'ContextVersion'} <= refs)
        generic = dict(ids=[uid], kind='ASSIGNEE', version='a'*43, target_membership_id=uid)
        page = dict(storeId=uid, sourceMembershipId=uid, targetMembershipId=uid,
                    kind='REVIEWER', version='b'*43)
        for path, sample in [('transfers', generic), ('work/handover', page)]:
            validator = OAS30Validator(API).evolve(schema=body(API['paths']['/api/v1/'+path]['post']))
            validator.validate(sample)
            for extra in [dict(version='a'*42), dict(target_user_id=uid), dict(source=uid), dict(ids=[uid, uid])]:
                self.assertFalse(validator.is_valid({**sample, **extra}))
        options = OAS30Validator(API).evolve(schema=SCHEMAS['HandoverPreview'])
        person = dict(membershipId=uid, name='林禾')
        options.validate(dict(count=2, version='b'*43, options=[person]))
        self.assertFalse(options.is_valid(dict(count=2, version='b'*43, options=[dict(**person, accountId=uid)])))

    def test_transfer_and_rules(self):
        transfers = API["paths"]["/api/v1/transfers"]
        preview = transfers["get"]["responses"]["200"]["content"]["application/json"]["schema"]
        self.assertIn("version", preview["allOf"][1]["properties"]["data"]["required"])
        self.assertIn("version", body(transfers["post"])["required"])
        self.assertIn("409", transfers["post"]["responses"])
        self.assertIn("canDefer", SCHEMAS["Action"]["required"])
        limit = OAS30Validator(SCHEMAS["Rule"]["properties"]["tag_limit"])
        limit.validate(20)
        self.assertFalse(limit.is_valid(21))

    def test_confirmation_conflict_recovery(self):
        paths = API["paths"]
        confirm = paths["/api/v1/inspections/{id}/confirm"]["post"]
        self.assertTrue({"403", "409"} <= confirm["responses"].keys())
        patch = paths["/api/v1/inspections/{id}/cards/{cardId}"]["patch"]
        body_schema = body(patch)
        OAS30Validator(body_schema).validate(
            {"assignee_membership_id": "00000000-0000-4000-8000-000000000001"}
        )

        for schema in [body_schema, SCHEMAS['CardInput'], SCHEMAS['Card']]:
            self.assertNotIn('assignee_origin',schema['properties'])
            self.assertNotIn('assignee_user_id',schema['properties'])
            self.assertIn('target_membership_ids',schema['properties'])
        self.assertNotIn('assignee_membership_id',SCHEMAS['CardInput']['required'])
        self.assertEqual(len(body(confirm)['oneOf']),2)
        self.assertIn('confirmation_id',SCHEMAS['ConfirmedInspection']['required'])
        self.assertEqual(SCHEMAS['ConfirmedInspection']['properties']['decisions'],SCHEMAS['InspectionDispatch']['properties']['decisions'])
        self.assertEqual(set(SCHEMAS['InspectionPeople']['required']),{'targets','assignees','reviewers'})

    def test_inspection_assignment_snapshot(self):
        model = (ROOT / "schema.prisma").read_text().split("model InspectionCard {", 1)[1].split("}", 1)[0]
        self.assertNotIn("assignee_origin", model)
        self.assertNotIn("assigneeOrigin", model)
        constraints = (ROOT / "constraints.sql").read_text()
        self.assertNotIn("assignee_origin", constraints)
        self.assertIn("num_nonnulls(assignee_membership_id,assignee_account_id,assignee_name_snapshot) IN (0,3)", constraints)
        self.assertIn("assignee_name_snapshot", SCHEMAS["Card"]["required"])
        snapshot = SCHEMAS['Card']['properties']['extracted_entities']
        self.assertTrue(snapshot['readOnly'])
        validator = OAS30Validator(snapshot)
        validator.validate({})
        validator.validate({'assignee': None})
        validator.validate({'assigneeUnavailable': True, 'assignee': None})
        self.assertFalse(validator.is_valid({'assigneeUnavailable': 'true'}))
        self.assertNotIn('extracted_entities', SCHEMAS['CardInput']['properties'])

    def test_retry_and_notice(self):
        page = SCHEMAS["getNotificationsResponse"]["allOf"][1]["properties"]["data"]
        self.assertIn("unread_count", page["required"])
        self.assertEqual(page["properties"]["unread_count"]["minimum"], 0)
        self.assertIn("memo_id", SCHEMAS["Notice"]["required"])
        self.assertTrue(SCHEMAS["Notice"]["properties"]["memo_id"]["nullable"])
        self.assertEqual(SCHEMAS["Notice"]["properties"]["memo_id"]["format"], "uuid")
        retry = API["paths"]["/api/v1/inspections/{id}/retry"]["post"]
        self.assertEqual(retry.get("security", API["security"]), [{"Bearer": []}])
        self.assertTrue({"200", "409", "503"} <= retry["responses"].keys())
        for resource in ("memos", "inspections"):
            operation = API["paths"]["/api/v1/" + resource + "/{id}/retry"]["post"]
            self.assertNotIn("requestBody", operation)
            self.assertEqual([p["name"] for p in operation["parameters"] if "name" in p], ["id"])
            self.assertEqual(operation["parameters"][-1]["schema"]["format"], "uuid")
            self.assertEqual([p["$ref"].split("/")[-1] for p in operation["parameters"] if "$ref" in p],
                             ["SessionRef", "ContextVersion"])
            headers = operation["responses"]["200"].get("headers", {})
            for name in ("X-Session-Ref", "X-Context-Version"):
                self.assertIn(name, headers)
                self.assertTrue(headers[name]["required"])
                self.assertEqual(headers[name]["schema"]["type"], "string")
            self.assertIn("409", operation["responses"])
        OAS30Validator(SCHEMAS["Scene"]).validate("HANDOVER_ASSIGNED")
        for name in ("ActionInput", "Action"):
            self.assertIn("free_keywords", SCHEMAS[name]["required"])


if __name__ == "__main__":
    unittest.main()
