import { z } from "zod";

export const TotpConfigSchema = z.object({
  secret: z.string().min(1),
  algorithm: z.enum(["SHA1", "SHA256", "SHA512"]).default("SHA1"),
  digits: z.union([z.literal(6), z.literal(7), z.literal(8)]).default(6),
  period: z.number().int().positive().default(30),
  issuer: z.string().optional(),
  label: z.string().optional(),
});

export type TotpConfig = z.infer<typeof TotpConfigSchema>;
