import type { TransportResponse } from "./index";

export const sessionCookieName = "agentcontext_session";
export const csrfCookieName = "agentcontext_csrf";

export function readSessionCookie(header: string | undefined): string | null {
  if (!header) return null;
  const matches = header.split(";").map((part) => part.trim())
    .filter((part) => part.startsWith(`${sessionCookieName}=`));
  if (matches.length !== 1) return null;
  const value = matches[0]?.slice(sessionCookieName.length + 1);
  return value && /^[A-Za-z0-9_-]{1,512}$/.test(value) ? value : null;
}

export function responseCookies(cookies: TransportResponse["cookies"], secure: boolean, httpOnly: boolean): string[] {
  if (!cookies) return [];
  const attributes = `Path=/; SameSite=Strict${secure ? "; Secure" : ""}`;
  if ("clear" in cookies) {
    return [
      `${sessionCookieName}=; ${attributes}; Max-Age=0${httpOnly ? "; HttpOnly" : ""}`,
      `${csrfCookieName}=; ${attributes}; Max-Age=0`
    ];
  }
  if (!/^[A-Za-z0-9_-]{1,512}$/.test(cookies.sessionToken) ||
      !/^[A-Za-z0-9_-]{1,512}$/.test(cookies.csrfToken)) throw new Error("Invalid issued cookie");
  return [
    `${sessionCookieName}=${cookies.sessionToken}; ${attributes}; Max-Age=28800${httpOnly ? "; HttpOnly" : ""}`,
    `${csrfCookieName}=${cookies.csrfToken}; ${attributes}; Max-Age=28800`
  ];
}
