import { z } from "zod";

export const credentialSessionProof = z.object({
  sessionToken: z.string().regex(/^[\w-]{43}$/u),csrfToken: z.string().regex(/^[\w-]{43}$/u)
}).strict();
