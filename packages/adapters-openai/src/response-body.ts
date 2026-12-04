// Includes the entire decoded HTTP envelope, including provider-only fields.
export const responseBodyLimit = 512 * 1024;

export class InvalidResponseBody extends Error {
  constructor(readonly reason: "invalid-body" | "transport" = "invalid-body") { super("Invalid OpenAI response body"); }
}

export async function readResponseBody(response: Response, signal: AbortSignal, checkActive: () => void) {
  const reader = response.body?.getReader();
  const cancel = () => { void reader?.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    checkActive();
    const declared = response.headers.get("content-length");
    if (declared && /^\d+$/.test(declared) && Number(declared) > responseBodyLimit) throw new InvalidResponseBody();
    if (!reader) return "";

    let buffer = new Uint8Array(0);
    let used = 0;
    for (;;) {
      const { done, value } = await reader.read().catch(() => { throw new InvalidResponseBody("transport"); });
      checkActive(); // cancel() can resolve a pending read as EOF.
      if (done) break;
      const next = used + value.byteLength;
      if (next > responseBodyLimit) throw new InvalidResponseBody();
      if (next > buffer.length) {
        const capacity = Math.min(responseBodyLimit, Math.max(next, 4096, buffer.length * 2));
        const grown = new Uint8Array(capacity);
        grown.set(buffer.subarray(0, used));
        buffer = grown;
      }
      buffer.set(value, used);
      used = next;
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, used));
  } catch (error) {
    cancel();
    checkActive();
    throw error instanceof InvalidResponseBody ? error : new InvalidResponseBody();
  } finally {
    signal.removeEventListener("abort", cancel);
    reader?.releaseLock();
  }
}
