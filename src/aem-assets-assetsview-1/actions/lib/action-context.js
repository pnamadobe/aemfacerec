/**
 * Builds the per-invocation security context for Runtime actions.
 * Never mutates process.env (warm containers are shared between invocations).
 */

const {
  PublicError,
  resolveAemHost,
  extractBearerToken,
  resolveTenantOrg,
  isWebInvocation,
  isRuntimeEnvironment,
  isTruthyFlag
} = require('./security');

const BASE_CORS_HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-gw-ims-org-id',
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store'
};

function corsHeaders(methods) {
  return { ...BASE_CORS_HEADERS, 'Access-Control-Allow-Methods': methods };
}

/**
 * True when the payload is an Adobe I/O Events delivery (`aem.assets.asset.*`
 * CloudEvents / ActivityStreams envelope). Only honored on non-web Runtime Action
 * invocations (`ingest-event`, `web: 'no'`), never on public web requests.
 */
function isAdobeIoEventPayload(params = {}) {
  const evt = params.event || params.data || params;
  if (!evt || typeof evt !== 'object') return false;
  return Boolean(
    evt['activitystreams:object'] ||
      params.event_id ||
      evt['@id'] ||
      (typeof evt.type === 'string' && evt.type.startsWith('aem.assets.'))
  );
}

/**
 * @returns {{ aemHost: string, token: string, serviceCredentials: object|null,
 *             encryptionSecret: string, isWeb: boolean, isIoEvent: boolean, maintenanceOpsEnabled: boolean }}
 */
function buildActionContext(params = {}) {
  const isWeb = isWebInvocation(params);
  // I/O Event payloads are ONLY trusted when delivered via the non-web `ingest-event` Runtime action.
  const isIoEvent = !isWeb && isAdobeIoEventPayload(params);
  const token = isWeb ? extractBearerToken(params) : '';
  const encryptionSecret = params.ENCRYPTION_SECRET || process.env.ENCRYPTION_SECRET || '';

  // Defense in depth: every web request inside Runtime must carry a user IMS Bearer token
  // (in addition to `require-adobe-auth: true` enforced at the Runtime API gateway).
  if (isWeb && isRuntimeEnvironment() && !token) {
    throw new PublicError('Authentication required.', 401);
  }

  // Non-web I/O Events invocations can never override the deployment-configured AEM host.
  const { aemHost, isConfiguredHost } = isIoEvent
    ? resolveAemHost({ AEM_HOST: params.AEM_HOST, AEM_AUTHOR_URL: params.AEM_AUTHOR_URL })
    : resolveAemHost(params);

  // Technical-account credentials are STRICTLY reserved for non-web Runtime invocations
  // (`ingest-event`, `web: 'no'`) against the deployment-configured AEM host.
  // Public web actions NEVER receive service credentials.
  const serviceCredentials =
    !isWeb && isConfiguredHost && (params.AEM_SC_JSON || params.AEM_DEV_TOKEN)
      ? { scJson: params.AEM_SC_JSON || '', devToken: params.AEM_DEV_TOKEN || '' }
      : null;

  const { imsOrgId, tenantId } = resolveTenantOrg(params, token);

  return {
    aemHost,
    token,
    imsOrgId,
    tenantId,
    serviceCredentials,
    encryptionSecret,
    isWeb,
    isIoEvent,
    maintenanceOpsEnabled: isTruthyFlag(params.ENABLE_MAINTENANCE_OPS)
  };
}

module.exports = {
  corsHeaders,
  buildActionContext,
  isAdobeIoEventPayload
};
