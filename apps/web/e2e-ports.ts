function port(value: string | undefined, fallback: number) {
  const number = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(number) || number < 1 || number > 65535) throw new Error("Invalid E2E port");
  return number;
}
export const webPort = port(process.env.AGENTCONTEXT_E2E_WEB_PORT, 5173);
export const webOrigin = `http://127.0.0.1:${webPort}`;
export const apiOrigin = `http://127.0.0.1:${port(process.env.AGENTCONTEXT_E2E_API_PORT, 3001)}`;
