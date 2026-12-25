import { z } from "zod";
export const photoLimit = 10 * 1024 * 1024;
export const documentLimit = 50 * 1024 * 1024;
export const fileInfo = z.object({
  name: z
    .string()
    .max(200)
    .regex(/^[^/\\\p{C}\p{Zl}\p{Zp}]+$/u),
  mime_type: z.string().max(120),
});
export type ResultFile = z.infer<typeof fileInfo> & { bytes: Buffer };
