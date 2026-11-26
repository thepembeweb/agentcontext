import { apiContract } from "@agentcontext/contracts";
import type { AuthenticationService } from "@agentcontext/application";
import type { Handler } from "../index";
import { invalid, parseBody, requireOrigin } from "../validation";

export function authenticationOperations(authentication: () => Promise<AuthenticationService>) {
  return {
    login: async (request) => {
      requireOrigin(request);
      const body = apiContract.login.body.safeParse(parseBody(request.body));
      if (!body.success) return invalid();
      const service = await authentication();
      const result = await service.login(body.data.email, body.data.password, request.clientKey, request.requestId,
        request.sessionToken ?? undefined);
      return {
        status: 200, body: { data: { user: result.user, csrfToken: result.csrfToken, expiresAt: result.expiresAt } },
        cookies: { sessionToken: result.token, csrfToken: result.csrfToken }
      };
    },
    logout: async (request) => {
      requireOrigin(request);
      if (!apiContract.logout.body.safeParse(parseBody(request.body)).success) return invalid();
      await (await authentication()).logout(request.sessionToken ?? "", request.csrfToken ?? "", request.requestId);
      return { status: 204, body: null, cookies: { clear: true } };
    },
    currentUser: async (request) => ({
      status: 200, body: { data: await (await authentication()).authenticate(request.sessionToken ?? "") }
    }),
    changePassword: async (request) => {
      requireOrigin(request);
      const body = apiContract.changePassword.body.safeParse(parseBody(request.body));
      if (!body.success) return invalid();
      const result = await (await authentication()).changePassword(
        request.sessionToken ?? "", request.csrfToken ?? "", body.data.currentPassword, body.data.newPassword, request.requestId
      );
      return {
        status: 200, body: { data: { user: result.user, csrfToken: result.csrfToken, expiresAt: result.expiresAt } },
        cookies: { sessionToken: result.token, csrfToken: result.csrfToken }
      };
    }
  } satisfies Record<"login" | "logout" | "currentUser" | "changePassword", Handler>;
}
