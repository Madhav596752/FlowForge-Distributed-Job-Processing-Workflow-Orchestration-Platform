import { z } from 'zod';

export const ALLOWED_API_SCOPES = ['jobs:read', 'jobs:write', 'keys:manage'];

export const createApiKeyBodySchema = z.object({
  name: z.string().trim().min(1).max(128),
  scopes: z.array(z.enum(ALLOWED_API_SCOPES)).min(1).default(['jobs:read', 'jobs:write']),
  expires_at: z.iso.datetime({ offset: true }).optional(),
});

export const apiKeyIdParamSchema = z.object({
  id: z.uuid('invalid api key id'),
});
