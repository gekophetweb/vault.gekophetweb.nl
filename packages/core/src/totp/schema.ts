import { z } from "zod";
import { normalizeBase32, TotpSecretError } from "./base32.js";

/** Unknown keys are preserved (passthrough) for forward compatibility. */
export const TotpConfigSchema = z
  .object({
    secret: z.string().min(1).transform((val, ctx) => {
      try {
        return normalizeBase32(val);
      } catch (e) {
        if (e instanceof TotpSecretError) {
          ctx.addIssue({ code: "custom", message: e.message });
          return z.NEVER;
        }
        throw e;
      }
    }),
    algorithm: z.enum(["SHA1", "SHA256", "SHA512"]).default("SHA1"),
    digits: z.union([z.literal(6), z.literal(7), z.literal(8)]).default(6),
    period: z.number().int().positive().max(86400).default(30),
    issuer: z.string().optional(),
    label: z.string().optional(),
  })
  .passthrough();

export type TotpConfig = z.infer<typeof TotpConfigSchema>;
