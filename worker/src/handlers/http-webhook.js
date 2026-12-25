import { createHmac, timingSafeEqual } from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { z } from 'zod';
import { JobExecutionError } from './registry.js';

const MAX_RESPONSE_BYTES = 1024;
const RESERVED_HEADERS = new Set([
  'host',
  'content-type',
  'content-length',
  'idempotency-key',
  'x-flowforge-timestamp',
  'x-flowforge-signature',
]);

const webhookPayloadSchema = z.object({
  url: z.string().url(),
  body: z.unknown(),
  headers: z.record(z.string(), z.string()).optional(),
});

/**
 * Trim a response body string to at most 1 KB (UTF-8 bytes).
 * @param {string} text
 * @returns {string}
 */
function trimTo1Kb(text) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= MAX_RESPONSE_BYTES) return text;
  return buf.subarray(0, MAX_RESPONSE_BYTES).toString('utf8');
}

/**
 * Compute HMAC-SHA256 webhook signature over `${timestamp}.${rawBody}`.
 * @param {{ secret: string, timestamp: string, rawBody: string }} params
 * @returns {string}
 */
export function signWebhookPayload({ secret, timestamp, rawBody }) {
  const digest = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`, 'utf8').digest('hex');
  return `sha256=${digest}`;
}

/**
 * Timing-safe verification helper for receivers validating `X-FlowForge-Signature`.
 * @param {{ secret: string, timestamp: string, rawBody: string, signature: string }} params
 * @returns {boolean}
 */
export function verifyWebhookSignature({ secret, timestamp, rawBody, signature }) {
  if (!secret || !timestamp || !signature) return false;
  const expected = signWebhookPayload({ secret, timestamp, rawBody });
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signature, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Returns true if an IPv4 or IPv6 address belongs to a private, loopback, link-local, or unspecified range.
 * @param {string} ip
 * @returns {boolean}
 */
export function isPrivateIp(ip) {
  const cleaned = ip.replace(/^\[|\]$/g, '').toLowerCase();

  // Handle IPv4-mapped IPv6 addresses like ::ffff:127.0.0.1
  if (cleaned.startsWith('::ffff:')) {
    return isPrivateIp(cleaned.slice(7));
  }

  const version = net.isIP(cleaned);
  if (version === 4) {
    const [a, b] = cleaned.split('.').map(Number);
    return (
      a === 0 || // 0.0.0.0/8
      a === 10 || // 10.0.0.0/8 (RFC 1918)
      a === 127 || // 127.0.0.0/8 (loopback)
      (a === 169 && b === 254) || // 169.254.0.0/16 (link-local / cloud metadata)
      (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12 (RFC 1918)
      (a === 192 && b === 168) // 192.168.0.0/16 (RFC 1918)
    );
  }

  if (version === 6) {
    return (
      cleaned === '::' ||
      cleaned === '::1' ||
      cleaned.startsWith('fc') ||
      cleaned.startsWith('fd') || // fc00::/7 (ULA)
      cleaned.startsWith('fe80:') // fe80::/10 (link-local)
    );
  }

  return false;
}

/**
 * Validate target URL against protocol, host allowlist, and SSRF private-IP rules.
 * @param {string} rawUrl
 * @param {{ allowedHosts: string[], allowPrivateUrls: boolean, lookupFn?: typeof dns.lookup }} opts
 * @returns {Promise<URL>}
 */
async function validateTargetUrl(rawUrl, { allowedHosts, allowPrivateUrls, lookupFn = dns.lookup }) {
  /** @type {URL} */
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new JobExecutionError('WEBHOOK_INVALID_URL', `Invalid webhook URL: ${rawUrl}`, {
      retryable: false,
    });
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new JobExecutionError(
      'WEBHOOK_INVALID_PROTOCOL',
      `Unsupported protocol "${parsed.protocol}" (only http/https allowed)`,
      { retryable: false },
    );
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const normalizedAllowlist = allowedHosts.map((h) => h.trim().toLowerCase()).filter(Boolean);

  if (!normalizedAllowlist.includes(host)) {
    throw new JobExecutionError(
      'WEBHOOK_HOST_NOT_ALLOWED',
      `Webhook host "${host}" is not in ALLOWED_WEBHOOK_HOSTS`,
      { retryable: false },
    );
  }

  if (!allowPrivateUrls) {
    if (host === 'localhost' || host.endsWith('.localhost')) {
      throw new JobExecutionError(
        'WEBHOOK_PRIVATE_IP_BLOCKED',
        `Private/loopback host "${host}" is blocked`,
        { retryable: false },
      );
    }

    if (net.isIP(host)) {
      if (isPrivateIp(host)) {
        throw new JobExecutionError(
          'WEBHOOK_PRIVATE_IP_BLOCKED',
          `Private IP address "${host}" is blocked`,
          { retryable: false },
        );
      }
    } else {
      const addresses = await lookupFn(host, { all: true });
      for (const entry of addresses) {
        if (isPrivateIp(entry.address)) {
          throw new JobExecutionError(
            'WEBHOOK_PRIVATE_IP_BLOCKED',
            `Webhook host "${host}" resolves to blocked private IP "${entry.address}"`,
            { retryable: false },
          );
        }
      }
    }
  }

  return parsed;
}

/**
 * Create the generic `http_webhook` job handler.
 * @param {{
 *   secret?: string,
 *   allowedHosts?: string[],
 *   allowPrivateUrls?: boolean,
 *   timeoutMs?: number,
 *   fetchFn?: typeof fetch,
 *   lookupFn?: typeof dns.lookup,
 * }} [options]
 * @returns {import('./registry.js').JobHandler}
 */
export function createHttpWebhookHandler(options = {}) {
  const secret = options.secret ?? process.env.WEBHOOK_SECRET ?? '';
  const allowedHosts =
    options.allowedHosts ??
    (process.env.ALLOWED_WEBHOOK_HOSTS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  const allowPrivateUrls =
    options.allowPrivateUrls ??
    (process.env.NODE_ENV !== 'production' && process.env.DEV_ALLOW_PRIVATE_URLS === 'true');
  const defaultTimeoutMs = options.timeoutMs ?? Number(process.env.WEBHOOK_TIMEOUT_MS || 30_000);
  const fetchFn = options.fetchFn ?? fetch;
  const lookupFn = options.lookupFn ?? dns.lookup;

  return async (payload, ctx) => {
    const parsedInput = webhookPayloadSchema.safeParse(payload);
    if (!parsedInput.success) {
      throw new JobExecutionError(
        'WEBHOOK_INVALID_PAYLOAD',
        `Invalid http_webhook payload: ${parsedInput.error.issues.map((i) => i.message).join(', ')}`,
        { retryable: false },
      );
    }

    if (!secret) {
      throw new JobExecutionError(
        'WEBHOOK_SECRET_MISSING',
        'WEBHOOK_SECRET is not configured on this worker',
        { retryable: false },
      );
    }

    const { url, body, headers: extraHeaders = {} } = parsedInput.data;
    const targetUrl = await validateTargetUrl(url, { allowedHosts, allowPrivateUrls, lookupFn });

    const rawBody = JSON.stringify(body ?? {});
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = signWebhookPayload({ secret, timestamp, rawBody });

    /** @type {Record<string, string>} */
    const requestHeaders = {};
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (!RESERVED_HEADERS.has(k.toLowerCase())) {
        requestHeaders[k] = v;
      }
    }
    requestHeaders['Content-Type'] = 'application/json';
    requestHeaders['Idempotency-Key'] = ctx.jobId;
    requestHeaders['X-FlowForge-Timestamp'] = timestamp;
    requestHeaders['X-FlowForge-Signature'] = signature;

    const controller = new AbortController();
    const timeoutTimer = setTimeout(() => controller.abort(new Error('timeout')), defaultTimeoutMs);
    const onParentAbort = () => controller.abort(ctx.signal.reason);
    ctx.signal.addEventListener('abort', onParentAbort, { once: true });

    let res;
    try {
      res = await fetchFn(targetUrl.toString(), {
        method: 'POST',
        headers: requestHeaders,
        body: rawBody,
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch (err) {
      const isTimeout = controller.signal.aborted && !ctx.signal.aborted;
      throw new JobExecutionError(
        isTimeout ? 'WEBHOOK_TIMEOUT' : 'WEBHOOK_NETWORK_ERROR',
        isTimeout
          ? `Webhook request timed out after ${defaultTimeoutMs}ms`
          : `Webhook network error: ${err instanceof Error ? err.message : String(err)}`,
        { retryable: true, cause: err },
      );
    } finally {
      clearTimeout(timeoutTimer);
      ctx.signal.removeEventListener('abort', onParentAbort);
    }

    const responseText = await res.text();
    const trimmedResponse = { status: res.status, body: trimTo1Kb(responseText) };

    if (res.status >= 200 && res.status < 300) {
      return {
        status: res.status,
        body: trimmedResponse.body,
        response: trimmedResponse,
      };
    }

    const retryable = res.status === 429 || res.status >= 500;
    throw new JobExecutionError(
      retryable ? 'WEBHOOK_RETRYABLE_HTTP_ERROR' : 'WEBHOOK_CLIENT_ERROR',
      `Webhook returned HTTP ${res.status}`,
      { retryable, response: trimmedResponse },
    );
  };
}
