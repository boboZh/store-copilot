package com.iam.token;

import java.nio.file.Path;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.iam.auth.InvitationScenario;
import com.iam.rbac.catalog.CatalogPublisher;
import com.iam.rbac.catalog.CatalogManifest;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.context.ApplicationContext;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;

import static com.iam.support.Memberships.current;
import static org.assertj.core.api.Assertions.assertThat;

// 在临时 IAM 测试源码副本中复用两仓的真实运行代码及 Testcontainers 隔离基座。
class StoreCutoverIT extends SessionFixture {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final Path dir = Path.of(System.getenv("JOINT_TMP"));
    private static final Path server = Path.of(System.getenv("STORE_SERVER"));
    @LocalServerPort int port;
    @Autowired ApplicationContext ctx;
    private UUID product;

    @DynamicPropertySource
    static void configure(DynamicPropertyRegistry r) {
        r.add("server.ssl.enabled", () -> true);
        r.add("server.ssl.certificate", () -> dir.resolve("server.crt").toUri().toString());
        r.add("server.ssl.certificate-private-key", () -> dir.resolve("server.key").toUri().toString());
        r.add("server.ssl.trust-certificate", () -> dir.resolve("ca.crt").toUri().toString());
        r.add("server.ssl.client-auth", () -> "want");
        r.add("iam.issuer", () -> "https://iam.test");
        for (String service : List.of("api","worker","directory")) {
            String kind = service.equals("directory") ? "directories[0]" :
                    service.equals("worker") ? "services[1]" : "services[0]";
            String prefix = "iam.internal."+kind+".";
            r.add(prefix+"service-id", () -> "store-"+service);
            r.add(prefix+"product-code", () -> "FORM");
            r.add(prefix+"sources[0]", () -> "127.0.0.1");
            r.add(prefix+"certificate-sha256", () -> System.getenv("FP_"+service));
        }
        r.add("iam.internal.runtime.store-api.operations", () ->
                "auth-state,roles,nodes,context,check,scope,filter,stores/batch,candidates,eligibility");
        r.add("iam.internal.runtime.store-worker.operations", () -> "candidates,eligibility,jobs/check");
        r.add("iam.internal.runtime.store-worker.job-purposes", () -> "AI,NOTIFY");
        r.add("iam.internal.verify.per-minute.store-api", () -> 300);
        r.add("iam.internal.verify.per-minute.store-worker", () -> 300);
    }

    private UUID node(UUID parent, String kind, String name) {
        UUID id = jdbc.queryForObject("""
                INSERT INTO iam_org_node(tenant_id,parent_id,kind,name) VALUES (?,?,?,?) RETURNING id
                """,UUID.class,tenant,parent,kind,name);
        if (kind.equals("STORE"))
            jdbc.update("INSERT INTO iam_store(tenant_id,store_id,store_code,lifecycle_stage) VALUES (?,?,?,'REGULAR')",tenant,id,name);
        return id;
    }

    private ObjectNode grant(UUID person, String scope, String... codes) {
        UUID role = jdbc.queryForObject("INSERT INTO iam_access_role(tenant_id,name,kind) VALUES (?,?,'CUSTOM') RETURNING id",
                UUID.class,tenant,UUID.randomUUID().toString());
        jdbc.update("INSERT INTO iam_role_domain(tenant_id,role_id,product_id,scope_type) VALUES (?,?,?,?::iam_range_kind)",
                tenant,role,product,scope);
        for (String code : codes) jdbc.update("INSERT INTO iam_role_permission VALUES (?,?,?,?)",tenant,role,product,code);
        UUID id = jdbc.queryForObject("""
                INSERT INTO iam_member_grant(tenant_id,membership_id,role_id,product_id) VALUES (?,?,?,?) RETURNING id
                """,UUID.class,tenant,person,role,product);
        return JSON.createObjectNode().put("role_id",role.toString()).put("grant_id",id.toString());
    }

    private void run(ObjectNode input) throws Exception {
        var child = new ProcessBuilder("node", "test/platform-v2/joint/consumer.cjs")
            .directory(server.toFile()).redirectErrorStream(true)
            .redirectOutput(dir.resolve("consumer.log").toFile()).start();
        try {
            try (var out = child.getOutputStream()) { JSON.writeValue(out,input); }
            assertThat(child.waitFor(120, TimeUnit.SECONDS)).isTrue();
            var lines = java.nio.file.Files.readAllLines(dir.resolve("consumer.log"));
            lines.stream().filter(s -> s.startsWith("JOINT ")).forEach(System.out::println);
            assertThat(lines.contains("JOINT completed "+input.path("stage").asText())).isTrue();
            assertThat(child.exitValue()).isZero();
        } finally { if (child.isAlive()) child.destroyForcibly(); }
    }

    @Test
    void inviteGrantAndUse() throws Exception {
        jdbc.update("INSERT INTO iam_org_state(tenant_id) VALUES (?)",tenant);
        product = jdbc.queryForObject("SELECT id FROM iam_product WHERE product_code='FORM'",UUID.class);
        var hq = node(null,"HQ","总部");
        var east = node(hq,"REGION","东区");
        var west = node(hq,"REGION","西区");
        var a = node(east,"STORE","A");
        var b = node(west,"STORE","B");
        var c = node(west,"STORE","C");
        jdbc.update("UPDATE iam_org_node SET name='同名店' WHERE id IN (?,?)",a,c);
        jdbc.update("UPDATE iam_store SET lifecycle_stage='PREPARING' WHERE store_id=?",a);
        jdbc.update("UPDATE iam_store SET lifecycle_stage='RAMP_UP' WHERE store_id=?",c);
        var second = UUID.randomUUID();
        jdbc.update("INSERT INTO iam_tenant(tenant_id,tenant_code,tenant_name) VALUES (?,'tenantb','乙')",second);
        jdbc.update("INSERT INTO iam_account_tenant(account_id,tenant_id) VALUES (?,?)",account,second);
        jdbc.update("INSERT INTO iam_org_state(tenant_id) VALUES (?)",second);
        jdbc.update("INSERT INTO iam_org_node(tenant_id,kind,name) VALUES (?,'HQ','乙总部')",second);
        var otherProduct = jdbc.queryForObject("INSERT INTO iam_product(product_code,product_name) VALUES ('SECOND','隔离') RETURNING id",UUID.class);
        jdbc.update("INSERT INTO iam_tenant_subscription(tenant_id,product_id,starts_at) VALUES (?,?,now()-interval '1 hour'),(?,?,now()-interval '1 hour')",second,product,tenant,otherProduct);

        String phone = Long.toString(phones.incrementAndGet());
        UUID person = jdbc.queryForObject("""
                INSERT INTO iam_account(phone,password_hash,display_name,account_type)
                VALUES (?,'test','接班人','PERSONAL') RETURNING account_id
                """,UUID.class,phone);
        var member = InvitationScenario.join(ctx,tenantOperator,tenant,product,phone,person);
        var manager = current(jdbc,account,tenant).id();
        jdbc.update("INSERT INTO iam_member_node VALUES (?,?,?,'BELONG')",tenant,member,a);
        try (var file = java.nio.file.Files.newInputStream(server.resolve("prisma/platform-v2-catalog.json"))) {
            ctx.getBean(CatalogPublisher.class).publish("store-test","FORM",product,UUID.randomUUID(),
                UUID.randomUUID(),CatalogManifest.parse(file));
        }
        assertThat(jdbc.queryForObject("SELECT count(*) FROM iam_role_permission WHERE tenant_id=? AND product_id=?",
                Integer.class, tenant, product)).isEqualTo(140);
        jdbc.update("INSERT INTO iam_member_node VALUES (?,?,?,'BELONG'),(?,?,?,'MANAGE')",tenant,member,b,tenant,manager,west);
        var target = grant(member,"SELF","memo.create","memo.own.read","memo.handover.read","memo.handover.ack","notification.read",
                "action.read","action.rectify.execute","handover.assignee.receive");
        var binding = grant(manager,"ORG_SUBTREE","memo.create","memo.own.read","memo.handover.assign","memo.handover.read");
        jdbc.update("INSERT INTO iam_member_node VALUES (?,?,?,'BELONG')",tenant,manager,a);
        var local = grant(manager,"OWN_STORES","memo.create","memo.own.read","handover.preview","handover.submit");
        var webToken = store.create(input("WEB",UUID.randomUUID()),jwt -> {}).accessToken();
        var otherToken = store.create(new RefreshTokenStore.NewSession(UUID.randomUUID(),account,2,second,
            current(jdbc,account,second),"FORM",mini,"WECHAT_MINI",mini.getScopes(),"Test"),jwt -> {}).accessToken();
        var token = create("WECHAT_MINI").accessToken();
        var invited = store.create(new RefreshTokenStore.NewSession(UUID.randomUUID(), person, 1, tenant,
            current(jdbc,person,tenant),"FORM",mini,"WECHAT_MINI",mini.getScopes(),"Test"),jwt -> {}).accessToken();
        var input = JSON.createObjectNode().put("tenant",tenant.toString()).put("product",product.toString())
            .put("port",port).put("web",web.getClientId()).put("mini",mini.getClientId())
            .put("member",member.toString()).put("manager",manager.toString()).put("west",west.toString())
            .put("a",a.toString()).put("b",b.toString()).put("c",c.toString())
            .put("jwt",token.getTokenValue()).put("invited",invited.getTokenValue());
        input.set("target",target);
        input.set("local",local);
        input.put("webToken",webToken.getTokenValue());
        input.put("other",otherToken.getTokenValue()).put("otherTenant",second.toString());
        input.set("binding",binding);
        var redisFactory = (org.springframework.data.redis.connection.lettuce.LettuceConnectionFactory)redis.getConnectionFactory();
        input.put("redisPort",redisFactory.getPort());
        for (int size : List.of(10,10000)) {
            int version = size == 10 ? 1 : 2;
            jdbc.update("""
                WITH inserted AS (
                  INSERT INTO iam_org_node(tenant_id,parent_id,kind,name,directory_version)
                  SELECT ?,?,'STORE','门店'||i,? FROM generate_series(?,?) i RETURNING tenant_id,id,name)
                INSERT INTO iam_store(tenant_id,store_id,store_code,lifecycle_stage)
                SELECT tenant_id,id,name,'REGULAR' FROM inserted
                """,tenant,west,version,size==10 ? 3 : 11,size);
            jdbc.update("UPDATE iam_org_state SET org_directory_version=?,org_authz_version=? WHERE tenant_id=?",
                    version,version,tenant);
            run(input.put("stage",String.valueOf(size)));
        }
        jdbc.update("UPDATE iam_store SET address='新地址',planned_opening_date='2027-01-01' WHERE store_id=?",b);
        jdbc.update("UPDATE iam_org_node SET name='二店',directory_version=3 WHERE id=?",b);
        jdbc.update("UPDATE iam_org_state SET org_directory_version=3 WHERE tenant_id=?",tenant);
        run(input.put("stage","rename"));
        jdbc.update("UPDATE iam_store SET address=NULL,planned_opening_date=NULL WHERE store_id=?",b);
        jdbc.update("UPDATE iam_org_node SET parent_id=?,directory_version=4 WHERE id=?",east,b);
        jdbc.update("UPDATE iam_org_state SET org_directory_version=4,org_authz_version=3 WHERE tenant_id=?",tenant);
        run(input.put("stage","move"));
        jdbc.update("UPDATE iam_org_node SET status='DISABLED',directory_version=5 WHERE id=?",a);
        jdbc.update("UPDATE iam_org_state SET org_directory_version=5,org_authz_version=4 WHERE tenant_id=?",tenant);
        run(input.put("stage","open"));
        jdbc.update("UPDATE iam_member_grant SET revoked_at=now() WHERE id=?",UUID.fromString(target.path("grant_id").asText()));
        run(input.put("stage","revoked"));
    }
}
