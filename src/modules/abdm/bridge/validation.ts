import { z } from 'zod';
export const bridgeUrlSchema = z.object({ url: z.string().url() });

export type bridgeUrlType=z.infer<typeof bridgeUrlSchema>;