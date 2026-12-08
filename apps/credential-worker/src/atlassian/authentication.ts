import { atlassianInstant } from "@agentcontext/contracts/atlassian-verification";
import { z } from "zod";
import { AtlassianFailure } from "./transport";

export const atlassianBearer = z.string().min(1).max(16_384).regex(/^[A-Za-z0-9._~+/-]+=*$/u);
export const atlassianRefreshToken = z.string().min(1).max(16_384).regex(/^[\x21-\x7e]+$/u);
const response = z.object({
  access_token: atlassianBearer,
  refresh_token: atlassianRefreshToken.optional(),
  token_type: z.string().regex(/^bearer$/iu),
  expires_in: z.number().int().positive().safe()
});
const rejection = z.object({ error: z.enum(["invalid_grant", "invalid_client", "invalid_scope", "unauthorized_client"]) });

type Exchange = { kind: "authorization"; offline: boolean } | { kind: "refresh"; previousToken: string };

/** Interpret captured responses in the protected worker. This module performs no exchange. */
export function interpretAtlassianExchange(exchange: Exchange, result: { status: number; body: unknown } | undefined,
  receivedAt: number) {
  if (result && [400, 401, 403].includes(result.status)) {
    const error = rejection.safeParse(result.body);
    if (error.success) throw new AtlassianFailure(error.data.error === "invalid_scope" ? "insufficient-scope" : "invalid-credential");
  }
  const parsed = response.safeParse(result?.body);
  if (result?.status === 200 && parsed.success && atlassianInstant.safeParse(receivedAt).success) {
    const { access_token: accessToken, refresh_token: replacement, expires_in: expiresIn } = parsed.data;
    const expiresAt = receivedAt + expiresIn * 1000;
    const validRotation = exchange.kind === "refresh" ? replacement && replacement !== exchange.previousToken
      : !exchange.offline || replacement;
    if (atlassianInstant.safeParse(expiresAt).success && validRotation) {
      return { accessToken, refreshToken: replacement, expiresAt };
    }
  }
  throw new AtlassianFailure(exchange.kind === "refresh" ? "unknown-refresh-exchange" : "unknown-authorization-exchange");
}
