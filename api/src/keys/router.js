import { Router } from 'express';
import { requireApiKey } from '../middleware/auth.js';
import { parseWithSchema } from '../middleware/validate.js';
import { createApiKey, listApiKeys, listAuditLogs, revokeApiKey } from './repository.js';
import { apiKeyIdParamSchema, createApiKeyBodySchema } from './schemas.js';

/**
 * Create the `/api-keys` router.
 * @param {{ db: import('@flowforge/shared').DbPool, rateLimiter?: import('@flowforge/shared').TokenBucketRateLimiter }} deps
 * @returns {import('express').Router}
 */
export function createApiKeysRouter({ db, rateLimiter }) {
  const router = Router();

  router.post('/', requireApiKey(db, 'keys:manage', rateLimiter), async (req, res) => {
    const input = parseWithSchema(createApiKeyBodySchema, req.body, 'Invalid API key payload');
    const requestId = typeof req.id === 'string' ? req.id : undefined;

    const { apiKey, rawKey } = await createApiKey(db, {
      tenantId: req.auth.tenantId,
      actorApiKeyId: req.auth.apiKeyId,
      input,
      ipAddress: req.ip,
      requestId,
    });

    req.log.info(
      { audit: true, action: 'API_KEY_CREATED', tenant_id: req.auth.tenantId, target_id: apiKey.id },
      'audit: api key created',
    );

    res.status(201).json({ api_key: apiKey, raw_key: rawKey });
  });

  router.get('/', requireApiKey(db, 'keys:manage', rateLimiter), async (req, res) => {
    const apiKeys = await listApiKeys(db, req.auth.tenantId);
    res.json({ api_keys: apiKeys });
  });

  router.post('/:id/revoke', requireApiKey(db, 'keys:manage', rateLimiter), async (req, res) => {
    const { id } = parseWithSchema(apiKeyIdParamSchema, req.params, 'Invalid API key id');
    const requestId = typeof req.id === 'string' ? req.id : undefined;

    const apiKey = await revokeApiKey(db, {
      tenantId: req.auth.tenantId,
      actorApiKeyId: req.auth.apiKeyId,
      keyId: id,
      ipAddress: req.ip,
      requestId,
    });

    req.log.info(
      { audit: true, action: 'API_KEY_REVOKED', tenant_id: req.auth.tenantId, target_id: id },
      'audit: api key revoked',
    );

    res.json({ api_key: apiKey });
  });

  return router;
}

/**
 * Create the `/audit-logs` router.
 * @param {{ db: import('@flowforge/shared').DbPool, rateLimiter?: import('@flowforge/shared').TokenBucketRateLimiter }} deps
 * @returns {import('express').Router}
 */
export function createAuditLogsRouter({ db, rateLimiter }) {
  const router = Router();

  router.get('/', requireApiKey(db, 'keys:manage', rateLimiter), async (req, res) => {
    const auditLogs = await listAuditLogs(db, req.auth.tenantId);
    res.json({ audit_logs: auditLogs });
  });

  return router;
}
