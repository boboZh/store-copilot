package com.iam.auth;

import java.net.URI;
import java.util.List;
import java.util.UUID;

import com.iam.tenant.InvitationService;
import com.iam.tenant.MemberService;
import org.springframework.context.ApplicationContext;
import org.springframework.mock.web.MockHttpServletRequest;

// 已有个人账号使用本人登录的邀请入口。测试号码不调用短信网关。
public final class InvitationScenario {
    public static UUID join(ApplicationContext ctx, UUID admin, UUID tenant, UUID product,
                            String phone, UUID person) {
        var invitations = ctx.getBean(InvitationService.class);
        var actor = new MemberService.Actor(admin, tenant, UUID.randomUUID());
        var link = invitations.create(actor, tenant, phone, "接班人", List.of(product));
        var token = URI.create(link.invitation_url()).getFragment().substring("invitation_token=".length());
        var portal = ctx.getBean(PortalSession.class);
        var cookie = portal.create(person, 1).cookie();
        var request = new MockHttpServletRequest();
        request.setCookies(new jakarta.servlet.http.Cookie(PortalSession.COOKIE, cookie));
        request.addHeader("Origin", "https://iam.test");
        request.addHeader("X-CSRF-Token", PortalSession.csrf(cookie));
        var flow = ctx.getBean(InvitationFlow.class);
        var verified = flow.verify(flow.visitor(request), flow.lookup(token, true), null);
        var joined = ctx.getBean(InvitationAcceptance.class).accept(verified);
        if (!joined.account().equals(person)) throw new AssertionError("邀请任职不符");
        return joined.membership();
    }
}
