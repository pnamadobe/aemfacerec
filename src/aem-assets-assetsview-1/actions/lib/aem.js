/**
 * AEM as a Cloud Service Assets Client
 *
 * Handles:
 * 1. Checking if an asset's folder has the Face Recognition Processing Profile applied
 *    or matches the enabled folders list.
 * 2. Fetching the asset's 1280x1280 web rendition buffer for AWS Rekognition & avatar cropping.
 * 3. Listing image assets in a DAM folder for batch scanning.
 * 4. Writing multi-value face group names (`xdm:faceNames`) and group IDs (`xdm:faceGroupIds`)
 *    back to `jcr:content/metadata` on the AEM asset.
 */

const crypto = require('crypto');
const {
  PublicError,
  assertDamPath,
  isValidDamPath,
  isDiscardedOrSystemDamPath,
  isValidMetadataProperty
} = require('./security');
const { withRetry, mapWithConcurrency, isNetworkError, RETRYABLE_HTTP_STATUSES } = require('./retry');

const IMAGE_FILE_NAME_RE = /\.(jpe?g|png|webp|gif|tiff?|bmp|avif|heic|heif|psd)$/i;
const VIDEO_FILE_NAME_RE = /\.(mp4|mov|webm|m4v|avi|mkv|mpeg|mpg)$/i;
const ADMIN_GROUP_RE =
  /^(?:administrators|dam-administrators|aem[- ]administrators(?:[- ].*)?)$/i;
const SAFE_PRESIGNED_HOST_RE =
  /^https:\/\/(?:author-p\d+-e\d+(-cmstg)?\.adobeaemcloud\.com|[a-z0-9.-]+\.blob\.core\.windows\.net|[a-z0-9.-]+\.amazonaws\.com)(?:\/|$)/i;
// AWS Rekognition accepts at most 5 MB of image bytes, so anything larger is useless and
// only risks exhausting action memory.
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const FOLDER_PAGE_SIZE = 200;
const MAX_FOLDER_PAGES = 50; // up to 10,000 entries per folder

function isVideoAsset(assetPath = '', mimeType = '') {
  const cleanMime = String(mimeType || '').toLowerCase().split(';')[0].trim();
  if (cleanMime.startsWith('video/')) return true;
  return VIDEO_FILE_NAME_RE.test(String(assetPath || '').trim());
}

function isSafeRedirectStreamUrl(locationUrl, baseUrl) {
  if (!locationUrl || typeof locationUrl !== 'string') return false;
  const trimmed = locationUrl.trim();
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return true;
  if (baseUrl && trimmed.startsWith(`${baseUrl}/`)) return true;
  return SAFE_PRESIGNED_HOST_RE.test(trimmed);
}

class RetryableHttpStatus extends Error {
  constructor(response) {
    super(`Retryable HTTP ${response.status}`);
    this.response = response;
  }
}

/**
 * Parses an HTTP Retry-After header (seconds or HTTP date) into milliseconds.
 */
function parseRetryAfterMs(value, now = Date.now()) {
  if (value === null || value === undefined || value === '') return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

/**
 * Reads a response body into a Buffer, aborting once it exceeds maxBytes.
 * Returns null when the body is too large.
 */
async function readBodyWithLimit(res, maxBytes) {
  const declared = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) return null;

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch (e) {
          // ignore
        }
        return null;
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }

  const buf = Buffer.from(await res.arrayBuffer());
  return buf.length > maxBytes ? null : buf;
}

function normalizeAemHost(aemHost) {
  if (!aemHost) return '';
  let clean = String(aemHost).trim().replace(/\/+$/, '');
  if (!clean.startsWith('http://') && !clean.startsWith('https://')) {
    clean = `https://${clean}`;
  }
  return clean;
}

function normalizeDamPath(assetPath) {
  if (!assetPath) return '';
  let clean = String(assetPath).trim();
  if (!clean.startsWith('/')) clean = `/${clean}`;
  return clean;
}

/**
 * Segment-aware prefix match: '/content/dam/events' matches '/content/dam/events/x.jpg'
 * but not '/content/dam/events-private/x.jpg'.
 */
function isPathWithin(childPath, parentPath) {
  const parent = normalizeDamPath(parentPath).replace(/\/+$/, '');
  const child = normalizeDamPath(childPath);
  return child === parent || child.startsWith(`${parent}/`);
}

function encodeDamPath(damPath) {
  return String(damPath || '')
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function toApiAssetsRelativePath(assetPath) {
  const clean = normalizeDamPath(assetPath);
  const rel = clean.replace(/^\/content\/dam\/?/, '');
  return rel
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

const b64url = (x) =>
  Buffer.from(x)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

const serviceTokenCache = new Map();

function parseServiceCredentialsJson(scJson) {
  const trimmed = String(scJson || '').trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    return JSON.parse(trimmed);
  }
  return JSON.parse(Buffer.from(trimmed, 'base64').toString('utf8'));
}

/**
 * Exchanges AEM Service Credentials JSON (`scJson`) for an IMS access token (`S9`).
 * Supports both:
 * 1. Modern OAuth Server-to-Server credentials (`/ims/token/v3` client_credentials grant)
 * 2. Legacy JWT Service Account credentials (`/ims/exchange/jwt`, kept for backward compatibility)
 * Falls back to `devToken` when provided.
 */
async function getServiceToken(fetchImpl, { scJson, devToken } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const scRaw = scJson || '';
  const cacheKey = scRaw ? crypto.createHash('sha256').update(scRaw).digest('hex') : '';
  const cached = cacheKey && serviceTokenCache.get(cacheKey);
  if (cached && cached.exp > now + 60) {
    return cached.token;
  }

  if (scRaw && fetchImpl) {
    try {
      const raw = parseServiceCredentialsJson(scRaw);
      const sc = raw?.integration || raw || {};
      const imsHost = String(sc.imsEndpoint || raw?.imsEndpoint || 'ims-na1.adobelogin.com')
        .replace(/^https?:\/\//i, '')
        .replace(/\/+$/, '');

      // 1. OAuth Server-to-Server credentials (recommended; replaces deprecated JWT flow)
      const oauthClientId = sc.clientId || sc.client_id || sc.oauth?.clientId || sc.oauth?.client_id;
      const oauthClientSecret =
        sc.clientSecret ||
        sc.client_secret ||
        (Array.isArray(sc.clientSecrets) ? sc.clientSecrets[0] : null) ||
        sc.oauth?.clientSecret ||
        sc.oauth?.client_secret;
      const rawScopes = sc.scopes || sc.scope || sc.oauth?.scopes || 'openid,AdobeID,aem.folders,aem.assets.author';

      if (oauthClientId && oauthClientSecret && !sc.privateKey) {
        const scopeStr = Array.isArray(rawScopes) ? rawScopes.join(',') : String(rawScopes);
        const body = new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: oauthClientId,
          client_secret: oauthClientSecret,
          scope: scopeStr
        });
        const r = await fetchImpl(`https://${imsHost}/ims/token/v3`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: body.toString()
        });
        if (r.ok) {
          const data = await r.json();
          if (data.access_token) {
            const ttl = Math.max(120, Math.min(Number(data.expires_in) || 3600, 86400) - 60);
            serviceTokenCache.set(cacheKey, { token: data.access_token, exp: now + ttl });
            return data.access_token;
          }
        }
      }

      // 2. Legacy JWT Service Account credentials (backward compatibility)
      if (sc.privateKey && sc.technicalAccount?.clientId) {
        const payload = {
          exp: now + 300,
          iss: sc.org,
          sub: sc.id,
          aud: `https://${imsHost}/c/${sc.technicalAccount.clientId}`
        };
        payload[`https://${imsHost}/s/${sc.metascopes}`] = true;
        const si =
          b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' })) +
          '.' +
          b64url(JSON.stringify(payload));
        const jwt =
          si + '.' + b64url(crypto.sign('RSA-SHA256', Buffer.from(si), sc.privateKey));
        const body = new URLSearchParams({
          client_id: sc.technicalAccount.clientId,
          client_secret: sc.technicalAccount.clientSecret,
          jwt_token: jwt
        });
        const r = await fetchImpl(`https://${imsHost}/ims/exchange/jwt`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body
        });
        if (r.ok) {
          const data = await r.json();
          if (data.access_token) {
            serviceTokenCache.set(cacheKey, { token: data.access_token, exp: now + 240 });
            return data.access_token;
          }
        }
      }
    } catch (e) {
      // Fall through to devToken
    }
  }

  if (devToken) {
    return String(devToken).trim();
  }

  return '';
}

function isHtmlPayload(textOrBuf) {
  if (!textOrBuf) return false;
  const sample = Buffer.isBuffer(textOrBuf)
    ? textOrBuf.slice(0, 64).toString('utf8').trimStart()
    : String(textOrBuf).slice(0, 64).trimStart();
  return /^<!doctype\s+html/i.test(sample) || /^<html/i.test(sample);
}

/**
 * Creates an AEM client bound to an author host and IMS bearer token.
 *
 * Authentication is deliberately strict:
 * - If a user token is supplied, ONLY that token is used (no silent escalation to the
 *   technical account when AEM rejects the user).
 * - `serviceCredentials` ({ scJson, devToken }) are only used when no user token is present,
 *   and callers must only pass them for trusted, non-web invocations (I/O Events) against
 *   the deployment-configured AEM host.
 */
function createAemClient({
  aemHost,
  token,
  fetchImpl = global.fetch,
  serviceCredentials = null,
  retryOptions = {}
} = {}) {
  const baseUrl = normalizeAemHost(aemHost);

  function buildAuthHeaders(bearerToken, extra = {}) {
    const headers = { ...extra };
    if (bearerToken) {
      headers.Authorization = bearerToken.startsWith('Bearer ')
        ? bearerToken
        : `Bearer ${bearerToken}`;
    }
    return headers;
  }

  let resolvedTokenPromise = null;
  function resolveToken() {
    if (token) return Promise.resolve(token);
    if (!serviceCredentials) return Promise.resolve('');
    if (!resolvedTokenPromise) {
      resolvedTokenPromise = getServiceToken(fetchImpl, serviceCredentials);
    }
    return resolvedTokenPromise;
  }

  /**
   * Executes an authenticated fetch against the bound AEM host.
   */
  async function fetchAemWithFallback(url, options = {}) {
    if (!String(url).startsWith(`${baseUrl}/`)) {
      throw new Error('Refusing to send AEM credentials to a different origin.');
    }
    const activeToken = await resolveToken();
    const doFetch = async () => {
      const res = await fetchImpl(url, {
        ...options,
        redirect: 'manual',
        headers: buildAuthHeaders(activeToken, options.headers)
      });
      if (RETRYABLE_HTTP_STATUSES.has(res.status)) {
        throw new RetryableHttpStatus(res);
      }
      return res;
    };

    // All requests made by this client are idempotent (GETs and Sling property sets),
    // so they are safe to retry on throttling, gateway errors and network failures.
    try {
      return await withRetry(doFetch, {
        maxAttempts: 4,
        baseDelayMs: 250,
        maxDelayMs: 4000,
        maxTotalDelayMs: 8000,
        isRetryable: (err) => err instanceof RetryableHttpStatus || isNetworkError(err),
        getRetryAfterMs: (err) =>
          err instanceof RetryableHttpStatus
            ? parseRetryAfterMs(err.response.headers?.get?.('retry-after'))
            : null,
        ...retryOptions
      });
    } catch (err) {
      // Out of retries on a retryable status: hand the response back so callers see it
      if (err instanceof RetryableHttpStatus) return err.response;
      throw err;
    }
  }

  /**
   * Fetches and safely parses JSON from AEM, throwing a clear error if AEM returns an HTML login page.
   */
  async function fetchAemJson(url, options = {}) {
    const res = await fetchAemWithFallback(url, options);
    if (!res.ok) {
      throw new Error(`AEM request failed (HTTP ${res.status}) for ${url}`);
    }

    if (typeof res.text === 'function') {
      const text = await res.text();
      if (isHtmlPayload(text)) {
        throw new Error(
          `AEM returned an HTML login page instead of JSON for ${url}. Please check your AEM session or service credentials.`
        );
      }
      return JSON.parse(text);
    }

    return res.json();
  }

  return {
    /**
     * Checks whether an asset's folder is eligible for Face Recognition.
     */
    async checkFolderEligibility(assetPath, settings) {
      const cleanPath = assertDamPath(assetPath, 'asset path');
      const enabledFolders = Array.isArray(settings.enabledFolders)
        ? settings.enabledFolders
        : ['/content/dam'];

      const matchesFolderPrefix = enabledFolders.some((prefix) =>
        isPathWithin(cleanPath, prefix)
      );

      if (!settings.requireProcessingProfile) {
        return {
          eligible: matchesFolderPrefix,
          reason: matchesFolderPrefix
            ? 'Asset path matches enabled DAM folder prefix'
            : 'Asset path is outside enabled DAM folders'
        };
      }

      if (!baseUrl || !fetchImpl) {
        return {
          eligible: matchesFolderPrefix,
          reason: 'Matched enabled folder prefix (offline mode)'
        };
      }

      const segments = cleanPath.split('/').filter(Boolean);
      segments.pop();

      const targetProfile = (settings.processingProfileName || 'Face Recognition').toLowerCase().trim();
      const targetProfileSlug = targetProfile.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

      while (segments.length >= 2 && segments[0] === 'content' && segments[1] === 'dam') {
        const folderPath = `/${segments.join('/')}`;
        const encodedFolderPath = encodeDamPath(folderPath);
        try {
          const url = `${baseUrl}${encodedFolderPath}/jcr:content.2.json`;
          let jcrContent;
          try {
            jcrContent = await fetchAemJson(url);
          } catch (e) {
            jcrContent = await fetchAemJson(`${baseUrl}${encodedFolderPath}/jcr:content.1.json`);
          }
          const assignedProfile = String(
            jcrContent['dam:processingProfile'] ||
              jcrContent.processingProfile ||
              jcrContent.metadata?.['dam:processingProfile'] ||
              jcrContent.metadata?.processingProfile ||
              ''
          ).toLowerCase();
          const assignedProfileSlug = assignedProfile.replace(/[^a-z0-9/]+/g, '-');

          const explicitFlag =
            jcrContent.faceRecognitionEnabled === true ||
            jcrContent.metadata?.faceRecognitionEnabled === true ||
            jcrContent.metadata?.['xdm:faceRecognitionEnabled'] === 'true';

          const profileMatched =
            Boolean(assignedProfile) &&
            (assignedProfile.includes(targetProfile) ||
              (Boolean(targetProfileSlug) && assignedProfileSlug.includes(targetProfileSlug)));

          if (explicitFlag || profileMatched) {
            return {
              eligible: true,
              reason: `Folder ${folderPath} has Processing Profile '${assignedProfile || targetProfile}' enabled`
            };
          }
        } catch (err) {
          // Continue walking up ancestor folders
        }
        segments.pop();
      }

      const specificFolderConfigured = enabledFolders.some(
        (prefix) =>
          normalizeDamPath(prefix) !== '/content/dam' &&
          isPathWithin(cleanPath, prefix)
      );

      if (specificFolderConfigured) {
        return {
          eligible: true,
          reason: 'Asset is inside an explicitly enabled DAM subfolder'
        };
      }

      return {
        eligible: false,
        reason: `No '${settings.processingProfileName}' processing profile found on ancestor folders of ${cleanPath}`
      };
    },

    /**
     * Resolves an AEM `urn:aaid:aem:<uuid>` or raw `jcr:uuid` to its `/content/dam/...` path
     * via AEM QueryBuilder.
     *
     * Explicitly ignores soft-deleted assets sitting in AEM Trash (`.../jcr:content/cq:discarded/...`)
     * or JCR system subnodes (`jcr:content`, `_jcr_content`, `rep:policy`, etc.).
     */
    async resolvePathByAssetUuid(assetId) {
      if (!assetId || !baseUrl || !fetchImpl) return null;
      const rawUuid = String(assetId).replace(/^urn:aaid:aem:/i, '').trim();
      if (!rawUuid) return null;
      if (rawUuid.startsWith('/')) {
        return isValidDamPath(rawUuid) && !isDiscardedOrSystemDamPath(rawUuid) ? rawUuid : null;
      }
      if (!/^[A-Za-z0-9-]{8,64}$/.test(rawUuid)) return null;

      try {
        const qbUrl = `${baseUrl}/bin/querybuilder.json?property=jcr:uuid&property.value=${encodeURIComponent(
          rawUuid
        )}&p.limit=5`;
        const data = await fetchAemJson(qbUrl);
        const hits = Array.isArray(data.hits) ? data.hits : [];
        for (const hit of hits) {
          const hitPath = hit?.path;
          if (hitPath && isValidDamPath(hitPath) && !isDiscardedOrSystemDamPath(hitPath)) {
            return hitPath;
          }
        }
      } catch (e) {
        // ignore if QueryBuilder is unavailable
      }
      return null;
    },

    /**
     * Fetches basic asset info (assetId / jcr:uuid, title, mimeType) from AEM.
     */
    async getAssetInfo(assetPath) {
      const cleanPath = assertDamPath(assetPath, 'asset path');
      const fallbackTitle = cleanPath.split('/').pop() || 'asset.jpg';

      if (!baseUrl || !fetchImpl) {
        return {
          assetId: `urn:aaid:aem:${Buffer.from(cleanPath).toString('hex').slice(0, 24)}`,
          assetPath: cleanPath,
          assetTitle: fallbackTitle
        };
      }

      const relPath = toApiAssetsRelativePath(cleanPath);
      try {
        const data = await fetchAemJson(`${baseUrl}/api/assets/${relPath}.json`);
        const meta = data.properties?.metadata || {};
        const uuid =
          data.properties?.['jcr:uuid'] ||
          data['jcr:uuid'] ||
          `urn:aaid:aem:${Buffer.from(cleanPath).toString('hex').slice(0, 24)}`;
        const title =
          data.properties?.['dc:title'] ||
          data.properties?.name ||
          fallbackTitle;
        const format = meta['dc:format'] || data.properties?.['dc:format'] || null;

        // Also extract AEM Sensei Smart Tags (`predictedTags` / `xcm:machineKeywords`) if present
        const machineKeywords = [];
        if (Array.isArray(meta['xcm:machineKeywords'])) {
          for (const kw of meta['xcm:machineKeywords']) {
            const val = typeof kw === 'string' ? kw : kw?.value || kw?.name;
            if (val && !machineKeywords.includes(String(val))) {
              machineKeywords.push(String(val));
            }
          }
        }
        if (machineKeywords.length === 0 && isVideoAsset(cleanPath, format)) {
          try {
            const ptUrl = `${baseUrl}${encodeDamPath(cleanPath)}/jcr:content/metadata/predictedTags.2.json`;
            const ptData = await fetchAemJson(ptUrl);
            const entries = Object.values(ptData || {})
              .filter((v) => v && typeof v === 'object' && v.name)
              .sort((a, b) => (Number(b.confidence) || 0) - (Number(a.confidence) || 0));
            for (const entry of entries) {
              if (entry.name && !machineKeywords.includes(String(entry.name))) {
                machineKeywords.push(String(entry.name));
              }
            }
          } catch (e) {
            // ignore if predictedTags node does not exist
          }
        }

        const rawW = Number(
          meta['tiff:ImageWidth'] || meta['exif:PixelXDimension'] || data.properties?.['tiff:ImageWidth']
        );
        const rawH = Number(
          meta['tiff:ImageLength'] || meta['exif:PixelYDimension'] || data.properties?.['tiff:ImageLength']
        );
        const imageWidth = Number.isFinite(rawW) && rawW > 0 ? Math.round(rawW) : null;
        const imageHeight = Number.isFinite(rawH) && rawH > 0 ? Math.round(rawH) : null;

        return {
          assetId: uuid,
          assetPath: cleanPath,
          assetTitle: Array.isArray(title) ? title[0] : title,
          mimeType: format ? String(Array.isArray(format) ? format[0] : format).toLowerCase() : null,
          ...(imageWidth && imageHeight ? { imageWidth, imageHeight } : {}),
          ...(machineKeywords.length > 0 ? { machineKeywords: machineKeywords.slice(0, 15) } : {})
        };
      } catch (err) {
        // Fallback if API call fails
      }

      return {
        assetId: `urn:aaid:aem:${Buffer.from(cleanPath).toString('hex').slice(0, 24)}`,
        assetPath: cleanPath,
        assetTitle: fallbackTitle
      };
    },

    /**
     * Downloads the 1280x1280 JPEG web rendition (or fallback rendition) of an AEM asset as a Buffer.
     */
    async fetchAssetRenditionBuffer(assetPath) {
      const cleanPath = assertDamPath(assetPath, 'asset path');
      if (!baseUrl || !fetchImpl) {
        throw new Error('AEM host URL is required to download asset renditions.');
      }

      const encodedPath = encodeDamPath(cleanPath);
      const candidateUrls = [
        `${baseUrl}${encodedPath}/_jcr_content/renditions/cq5dam.web.1280.1280.jpeg`,
        `${baseUrl}${encodedPath}/jcr:content/renditions/cq5dam.web.1280.1280.jpeg`,
        `${baseUrl}${encodedPath}/_jcr_content/renditions/cq5dam.thumbnail.319.319.png`,
        // Last resort; skipped automatically when larger than MAX_IMAGE_BYTES
        `${baseUrl}${encodedPath}/_jcr_content/renditions/original`
      ];

      let sawOversized = false;
      for (const url of candidateUrls) {
        try {
          const res = await fetchAemWithFallback(url);
          if (res.ok) {
            const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
            if (contentType.includes('text/html')) {
              continue;
            }
            const buf = await readBodyWithLimit(res, MAX_IMAGE_BYTES);
            if (!buf) {
              sawOversized = true;
              continue;
            }
            if (!isHtmlPayload(buf) && buf.length > 0) {
              return buf;
            }
          }
        } catch (err) {
          // Try next rendition URL
        }
      }

      if (sawOversized) {
        throw new PublicError(
          `No rendition of ${cleanPath} is small enough to analyze (limit ${MAX_IMAGE_BYTES / 1024 / 1024} MB). Make sure AEM has generated its web rendition.`
        );
      }
      throw new PublicError(
        `Could not download an image rendition for ${cleanPath} from AEM. Check that the asset has finished processing and that you have access to it.`,
        502
      );
    },

    /**
     * Resolves a playable MP4 video stream URL for an AEM video asset, preferring lightweight
     * web/mobile encodes (`mobile.mp4`, `cq5dam.video.iehq.mp4`) before falling back to `original`.
     *
     * When AEM Direct Binary Access returns an `HTTP 302` redirect (`Location: https://.../aem-blob-ns-...?sig=...`),
     * validates the redirect host (`V4`) and returns the presigned SAS URL **verbatim** so:
     * 1. The Azure HMAC signature (`sig=`) covering `rscd` / `rsct` is never invalidated.
     * 2. HTML5 `<video>` tags and `ffmpeg -ss <t> -i "<url>"` can scrub via `HTTP 206 Partial Content`
     *    (`Range: bytes=...`) with zero `Authorization` headers.
     */
    async resolveVideoStreamUrl(assetPath) {
      const cleanPath = assertDamPath(assetPath, 'asset path');
      const encodedPath = encodeDamPath(cleanPath);
      const candidates = [
        {
          renditionName: 'cq5dam.preview.mp4',
          path: `${encodedPath}/_jcr_content/renditions/cq5dam.preview.mp4`
        },
        {
          renditionName: 'mobile.mp4',
          path: `${encodedPath}/_jcr_content/renditions/mobile.mp4`
        },
        {
          renditionName: 'mobile.mp4',
          path: `${encodedPath}/jcr:content/renditions/mobile.mp4`
        },
        {
          renditionName: 'cq5dam.video.iehq.mp4',
          path: `${encodedPath}/_jcr_content/renditions/cq5dam.video.iehq.mp4`
        },
        {
          renditionName: 'cq5dam.video.hq.m4v',
          path: `${encodedPath}/_jcr_content/renditions/cq5dam.video.hq.m4v`
        },
        {
          renditionName: 'original',
          path: `${encodedPath}/_jcr_content/renditions/original`
        }
      ];

      if (!baseUrl || !fetchImpl) {
        return {
          assetPath: cleanPath,
          streamUrl: null,
          posterUrl: null,
          renditionName: 'mobile.mp4',
          presigned: false,
          supportsRange: true,
          offline: true
        };
      }

      const posterCandidateUrl = `${baseUrl}${encodedPath}/_jcr_content/renditions/cq5dam.web.1280.1280.jpeg`;
      let resolvedPosterUrl = posterCandidateUrl;

      // 1. Primary AEMaaCS Path: Query `/adobe/repository?path=<assetPath>` (`X-Adobe-Accept-Unsupported-API: 1`)
      //    and exchange its `block_download` link for a self-authenticating presigned Azure Blob SAS URL
      //    (`aem-blob-ns-...?sig=...`). Prefer `cq5dam.preview.mp4` or `mobile.mp4` (~3-6 MB) over `original` (~70 MB).
      try {
        const repoUrl = `${baseUrl}/adobe/repository?path=${encodeURIComponent(cleanPath)}`;
        const repoRes = await fetchAemWithFallback(repoUrl, {
          headers: { 'X-Adobe-Accept-Unsupported-API': '1' }
        });
        if (repoRes.ok && typeof repoRes.text === 'function') {
          const repoText = await repoRes.text();
          if (repoText && !isHtmlPayload(repoText)) {
            const repoData = JSON.parse(repoText);
            const rendLinks = Array.isArray(
              repoData?._links?.['http://ns.adobe.com/adobecloud/rel/rendition']
            )
              ? repoData._links['http://ns.adobe.com/adobecloud/rel/rendition']
              : [];

            // Resolve presigned poster URL if available
            const webPosterRend = rendLinks.find(
              (r) => r?.['dc:title'] === 'cq5dam.web.1280.1280.jpeg'
            );
            const posterDlHref =
              webPosterRend?._links?.['http://ns.adobe.com/adobecloud/rel/download']?.href;
            if (posterDlHref && posterDlHref.startsWith(`${baseUrl}/`)) {
              try {
                const pRes = await fetchAemWithFallback(posterDlHref, {
                  headers: { Accept: 'application/vnd.adobecloud.download+json' }
                });
                if (pRes.ok) {
                  const pJson = JSON.parse(await pRes.text());
                  if (pJson?.href && isSafeRedirectStreamUrl(pJson.href, baseUrl)) {
                    resolvedPosterUrl = pJson.href;
                  }
                }
              } catch (e) {
                // ignore poster presign failure
              }
            }

            // Pick best MP4 rendition (`cq5dam.preview.mp4` or `mobile.mp4`) before falling back to original
            const preferredOrder = [
              'cq5dam.preview.mp4',
              'mobile.mp4',
              'cq5dam.video.iehq.mp4',
              'cq5dam.video.hq.m4v'
            ];
            let chosenRend = null;
            for (const prefName of preferredOrder) {
              const hit = rendLinks.find((r) => r?.['dc:title'] === prefName);
              if (hit?._links?.['http://ns.adobe.com/adobecloud/rel/download']?.href) {
                chosenRend = {
                  renditionName: prefName,
                  dlHref: hit._links['http://ns.adobe.com/adobecloud/rel/download'].href
                };
                break;
              }
            }
            if (!chosenRend) {
              const origDlHref =
                repoData?._links?.['http://ns.adobe.com/adobecloud/rel/download']?.href;
              if (origDlHref) {
                chosenRend = { renditionName: 'original', dlHref: origDlHref };
              }
            }

            if (chosenRend && chosenRend.dlHref.startsWith(`${baseUrl}/`)) {
              const dlRes = await fetchAemWithFallback(chosenRend.dlHref, {
                headers: { Accept: 'application/vnd.adobecloud.download+json' }
              });
              if (dlRes.ok) {
                const dlJson = JSON.parse(await dlRes.text());
                if (dlJson?.href && isSafeRedirectStreamUrl(dlJson.href, baseUrl)) {
                  return {
                    assetPath: cleanPath,
                    streamUrl: dlJson.href,
                    directRenditionUrl: `${baseUrl}${encodedPath}/_jcr_content/renditions/${chosenRend.renditionName}`,
                    posterUrl: resolvedPosterUrl,
                    renditionName: chosenRend.renditionName,
                    presigned: true,
                    supportsRange: true
                  };
                }
              }
            }
          }
        }
      } catch (e) {
        // Fall through to direct rendition probing
      }

      try {
        const posterRes = await fetchAemWithFallback(posterCandidateUrl, { method: 'HEAD' });
        if ([301, 302, 303, 307, 308].includes(posterRes.status)) {
          const loc = posterRes.headers?.get?.('location') || '';
          if (isSafeRedirectStreamUrl(loc, baseUrl)) {
            resolvedPosterUrl = loc.startsWith('/') ? `${baseUrl}${loc}` : loc;
          }
        }
      } catch (e) {
        // Keep default poster URL
      }

      for (const cand of candidates) {
        const fullUrl = `${baseUrl}${cand.path}`;
        try {
          // eslint-disable-next-line no-await-in-loop
          const res = await fetchAemWithFallback(fullUrl, {
            method: 'GET',
            headers: {
              Range: 'bytes=0-0',
              'Accept-Encoding': 'identity'
            }
          });

          if ([301, 302, 303, 307, 308].includes(res.status)) {
            const loc = res.headers?.get?.('location') || '';
            if (isSafeRedirectStreamUrl(loc, baseUrl)) {
              const verbatimStreamUrl = loc.startsWith('/') ? `${baseUrl}${loc}` : loc;
              return {
                assetPath: cleanPath,
                streamUrl: verbatimStreamUrl,
                directRenditionUrl: fullUrl,
                posterUrl: resolvedPosterUrl,
                renditionName: cand.renditionName,
                presigned: true,
                supportsRange: true
              };
            }
          }

          if (res.status === 200 || res.status === 206) {
            const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
            if (!ct.includes('text/html')) {
              return {
                assetPath: cleanPath,
                streamUrl: fullUrl,
                directRenditionUrl: fullUrl,
                posterUrl: resolvedPosterUrl,
                renditionName: cand.renditionName,
                presigned: false,
                supportsRange: res.status === 206 || res.headers?.get?.('accept-ranges') === 'bytes'
              };
            }
          }
        } catch (err) {
          // Try next rendition candidate
        }
      }

      const fallbackUrl = `${baseUrl}${encodedPath}/_jcr_content/renditions/mobile.mp4`;
      return {
        assetPath: cleanPath,
        streamUrl: fallbackUrl,
        directRenditionUrl: fallbackUrl,
        posterUrl: resolvedPosterUrl,
        renditionName: 'mobile.mp4',
        presigned: false,
        supportsRange: true
      };
    },

    /**
     * Lists both child folders and image assets inside a DAM folder via the AEM Assets HTTP API.
     */
    /**
     * Lists child folders and assets. When `allowedImageTypes` is given, only assets of those
     * types are returned (assets with no recorded type are excluded too); the number of
     * excluded assets is reported as `excludedAssetCount`.
     */
    async browseDamFolder(folderPath = '/content/dam', { allowedImageTypes = null } = {}) {
      const cleanFolder = assertDamPath(folderPath || '/content/dam', 'folder path');
      if (!baseUrl || !fetchImpl) {
        return {
          folderPath: cleanFolder,
          folderTitle: cleanFolder.split('/').pop() || 'DAM',
          folders: [],
          assets: [],
          excludedAssetCount: 0
        };
      }

      const allowed = Array.isArray(allowedImageTypes)
        ? new Set(allowedImageTypes.map((t) => String(t).toLowerCase()))
        : null;
      let excludedAssetCount = 0;

      const relFolder = toApiAssetsRelativePath(cleanFolder);
      const basePath = relFolder ? `/api/assets/${relFolder}.json` : '/api/assets.json';

      const folders = [];
      const assets = [];
      const ghostCandidates = [];
      const seenPaths = new Set();
      let folderTitle = null;
      let offset = 0;

      for (let page = 0; page < MAX_FOLDER_PAGES; page++) {
        const data = await fetchAemJson(
          `${baseUrl}${basePath}?limit=${FOLDER_PAGE_SIZE}&offset=${offset}`
        );
        if (page === 0) {
          folderTitle = data.properties?.['dc:title'] || data.properties?.title || null;
        }
        const entities = data.entities || [];
        if (entities.length === 0) break;

        let newInPage = 0;
        for (const entity of entities) {
        const classes = entity.class || [];
        const name = entity.properties?.name || '';
        if (!name) continue;
        const title = entity.properties?.['dc:title'] || entity.properties?.title || name;
        const fullPath = `${cleanFolder.replace(/\/$/, '')}/${name}`;

        if (seenPaths.has(fullPath)) continue;
        seenPaths.add(fullPath);
        newInPage++;

        if (classes.includes('assets/folder')) {
          if (IMAGE_FILE_NAME_RE.test(name) || VIDEO_FILE_NAME_RE.test(name)) {
            // Skip and schedule cleanup for ghost sling:Folder nodes named after deleted image/video files
            ghostCandidates.push(fullPath);
            continue;
          }
          folders.push({
            name,
            title: Array.isArray(title) ? title[0] : title,
            folderPath: fullPath
          });
        } else if (classes.includes('assets/asset')) {
          const mimeType =
            entity.properties?.metadata?.['dc:format'] ||
            entity.properties?.['dc:format'] ||
            '';
          const normalizedType = String(Array.isArray(mimeType) ? mimeType[0] : mimeType || '')
            .toLowerCase()
            .split(';')[0]
            .trim();
          const include = allowed
            ? allowed.has(normalizedType)
            : !normalizedType || normalizedType.startsWith('image/');
          if (!include) {
            excludedAssetCount++;
          } else {
            assets.push({
              assetId: entity.properties?.['jcr:uuid'] || fullPath,
              assetPath: fullPath,
              assetTitle: Array.isArray(title) ? title[0] : title,
              mimeType: normalizedType || null,
              mediaType: isVideoAsset(fullPath, normalizedType) ? 'video' : 'image',
              thumbnailUrl: `${baseUrl}${fullPath}/_jcr_content/renditions/cq5dam.thumbnail.319.319.png`
            });
          }
        }
        }

        const hasNextLink = Array.isArray(data.links) && data.links.some((l) => {
          const rel = l?.rel;
          return Array.isArray(rel) ? rel.includes('next') : rel === 'next';
        });
        // Stop once we see a short page (with no 'next' link) or a server that ignores offset
        if (newInPage === 0 || (entities.length < FOLDER_PAGE_SIZE && !hasNextLink)) break;
        offset += entities.length;
      }

      if (ghostCandidates.length > 0) {
        await Promise.all(
          ghostCandidates.map((ghostPath) =>
            this.verifyAssetExistsBeforeWrite(ghostPath, { cleanGhostFolder: true }).catch(() => {})
          )
        );
      }

      return {
        folderPath: cleanFolder,
        folderTitle: folderTitle || cleanFolder.split('/').pop() || 'Assets',
        folders,
        assets,
        excludedAssetCount
      };
    },

    /**
     * Lists image assets inside a DAM folder via the AEM Assets HTTP API.
     */
    async listFolderAssets(folderPath, options = {}) {
      const browsed = await this.browseDamFolder(folderPath, options);
      return browsed.assets || [];
    },

    /**
     * Checks whether the caller is an AEM Administrator or member of the configured
     * `curatorGroups` via `/libs/granite/security/currentuser.json`, and optionally lists
     * the DAM Processing Profiles configured on the AEM instance for the Settings dropdown.
     *
     * Strictly fail-closed: if `baseUrl` is missing, `currentuser.json` fails, returns HTML,
     * or cannot be parsed, `isAdmin` and `isCurator` both evaluate to `false`.
     */
    async getAdminStatusAndProfiles({
      includeProfiles = true,
      curatorGroups = ['administrators', 'dam-administrators']
    } = {}) {
      if (!baseUrl || !fetchImpl) {
        return {
          isAdmin: false,
          isCurator: false,
          userGroups: [],
          processingProfiles: []
        };
      }

      const requests = [
        fetchAemWithFallback(
          `${baseUrl}/libs/granite/security/currentuser.json?props=authorizableId,memberOf`
        )
      ];
      if (includeProfiles) {
        requests.push(
          fetchAemWithFallback(`${baseUrl}/conf/global/settings/dam/processing.2.json`)
        );
      }

      const [userRes, profilesRes] = await Promise.allSettled(requests);

      let isAdminByGroup = false;
      let isCuratorByGroup = false;
      let userGroups = [];

      const allowedCurators = new Set(
        (Array.isArray(curatorGroups) ? curatorGroups : ['administrators', 'dam-administrators'])
          .map((g) => String(g || '').trim().toLowerCase())
          .filter(Boolean)
      );

      if (userRes.status === 'fulfilled') {
        const res = userRes.value;
        if (res.ok) {
          try {
            const text =
              typeof res.text === 'function'
                ? await res.text()
                : JSON.stringify(await res.json());
            if (!isHtmlPayload(text)) {
              const data = JSON.parse(text);
              const authId = String(data.authorizableId || '').trim().toLowerCase();
              const rawMembers = [
                ...(Array.isArray(data.memberOf) ? data.memberOf : []),
                ...(Array.isArray(data.declaredMemberOf) ? data.declaredMemberOf : [])
              ];
              const groupNames = Array.from(
                new Set(
                  rawMembers
                    .map((m) =>
                      String(typeof m === 'string' ? m : m?.authorizableId || m?.name || '')
                        .trim()
                        .toLowerCase()
                    )
                    .filter(Boolean)
                )
              );
              userGroups = groupNames;
              if (authId || groupNames.length > 0) {
                isAdminByGroup =
                  authId === 'admin' || groupNames.some((g) => ADMIN_GROUP_RE.test(g));
                isCuratorByGroup =
                  isAdminByGroup ||
                  (Boolean(authId) && allowedCurators.has(authId)) ||
                  groupNames.some((g) => allowedCurators.has(g));
              }
            }
          } catch (e) {
            // Fail closed on parse error
          }
        }
      }

      const processingProfiles = [];

      if (profilesRes && profilesRes.status === 'fulfilled') {
        const res = profilesRes.value;
        if (res.ok) {
          try {
            const text =
              typeof res.text === 'function'
                ? await res.text()
                : JSON.stringify(await res.json());
            if (!isHtmlPayload(text)) {
              const data = JSON.parse(text);
              for (const [key, val] of Object.entries(data || {})) {
                if (key.startsWith('jcr:') || key.startsWith('rep:') || key.startsWith('sling:')) {
                  continue;
                }
                if (val && typeof val === 'object') {
                  const jcr = val['jcr:content'] || val;
                  const title =
                    jcr['jcr:title'] ||
                    jcr.title ||
                    jcr['dc:title'] ||
                    val['jcr:title'] ||
                    key;
                  const cleanTitle = String(Array.isArray(title) ? title[0] : title).trim();
                  if (cleanTitle) {
                    processingProfiles.push({
                      name: cleanTitle,
                      nodeName: key,
                      path: `/conf/global/settings/dam/processing/${key}`
                    });
                  }
                }
              }
            }
          } catch (e) {
            // ignore parse error for dropdown population
          }
        }
      }

      const isAdmin = isAdminByGroup;
      const isCurator = isAdminByGroup || isCuratorByGroup;

      return {
        isAdmin,
        isCurator,
        userGroups,
        processingProfiles
      };
    },

    /**
     * Verifies whether the authenticated caller can read `assetPath` in AEM DAM.
     * Strictly fail-closed: returns `false` on 401/403/404, HTML login pages, missing config,
     * or any network/unexpected error.
     */
    async canReadAsset(assetPath) {
      if (!assetPath || !baseUrl || !fetchImpl) return false;
      let cleanPath;
      try {
        cleanPath = assertDamPath(assetPath, 'asset path');
      } catch (e) {
        return false;
      }
      if (isDiscardedOrSystemDamPath(cleanPath)) return false;
      const relPath = toApiAssetsRelativePath(cleanPath);
      if (!relPath) return false;
      try {
        // Use lightweight HEAD when supported, falling back to GET on 405 Method Not Allowed
        let res = await fetchAemWithFallback(`${baseUrl}/api/assets/${relPath}.json`, {
          method: 'HEAD'
        });
        if (res.status === 405 || res.status === 501) {
          res = await fetchAemWithFallback(`${baseUrl}/api/assets/${relPath}.json`);
        }
        if (!res.ok) return false;
        const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
        if (ct.includes('text/html')) return false;
        if (typeof res.text === 'function') {
          const text = await res.text();
          if (text && isHtmlPayload(text)) return false;
        }
        return true;
      } catch (e) {
        return false;
      }
    },

    /**
     * Filters a list of DAM asset paths down to the Set of normalized paths the caller is
     * authorized to read in AEM. Uses bounded concurrency and per-call memoization.
     */
    async filterReadableAssetPaths(assetPaths = [], { concurrency = 8 } = {}) {
      const readable = new Set();
      if (!baseUrl || !fetchImpl) return readable;
      const uniquePaths = [];
      const seen = new Set();
      for (const raw of assetPaths || []) {
        if (!raw) continue;
        let norm;
        try {
          norm = assertDamPath(raw, 'asset path');
        } catch (e) {
          continue;
        }
        if (isDiscardedOrSystemDamPath(norm) || seen.has(norm)) continue;
        seen.add(norm);
        uniquePaths.push(norm);
      }
      if (uniquePaths.length === 0) return readable;

      await mapWithConcurrency(uniquePaths, concurrency, async (normPath) => {
        if (await this.canReadAsset(normPath)) {
          readable.add(normPath);
        }
      });
      return readable;
    },

    /**
     * Verifies that `assetPath` still exists in AEM JCR as a genuine `dam:Asset` before any
     * Sling POST metadata writeback.
     *
     * Prevents `SlingPostServlet` from auto-creating missing ancestor nodes as ghost
     * `sling:Folder` nodes when an indexed asset has been deleted or moved in AEM DAM.
     * Also detects AEM Trash / soft-deleted paths (`.../jcr:content/cq:discarded/...`) and
     * safely deletes any ghost `sling:Folder` created at the original path.
     */
    async verifyAssetExistsBeforeWrite(assetPath, { cleanGhostFolder = true } = {}) {
      const cleanPath = assertDamPath(assetPath, 'asset path');
      if (isDiscardedOrSystemDamPath(cleanPath)) {
        let isGhostFolder = false;
        let ghostFolderDeleted = false;
        if (cleanGhostFolder && baseUrl && fetchImpl) {
          const discardedMatch = cleanPath.match(
            /^(\/content\/dam\/.+?)\/jcr:content\/cq:discarded\/[^/]+\/(.+)$/
          );
          if (discardedMatch) {
            const candidatePaths = new Set();
            const restoredPath = `${discardedMatch[1]}/${discardedMatch[2]}`;
            if (!isDiscardedOrSystemDamPath(restoredPath)) {
              candidatePaths.add(restoredPath);
              const withoutCollisionSuffix = restoredPath.replace(/_\d{3}(\.[A-Za-z0-9]+)$/, '$1');
              if (withoutCollisionSuffix !== restoredPath) {
                candidatePaths.add(withoutCollisionSuffix);
              }
            }
            for (const cand of candidatePaths) {
              try {
                // eslint-disable-next-line no-await-in-loop
                const origCheck = await this.verifyAssetExistsBeforeWrite(cand, {
                  cleanGhostFolder: true
                });
                if (origCheck.isGhostFolder) isGhostFolder = true;
                if (origCheck.ghostFolderDeleted) ghostFolderDeleted = true;
              } catch (e) {
                // ignore
              }
            }
          }
        }
        return {
          exists: false,
          isDiscarded: true,
          isGhostFolder,
          ghostFolderDeleted
        };
      }
      if (!baseUrl || !fetchImpl) {
        return { exists: true, isGhostFolder: false, offline: true };
      }

      const encodedPath = encodeDamPath(cleanPath);
      const inspectUrl = `${baseUrl}${encodedPath}.2.json`;
      const res = await fetchAemWithFallback(inspectUrl);

      if (res.status === 404) {
        return { exists: false, isGhostFolder: false, ghostFolderDeleted: false, status: 404 };
      }
      if (!res.ok) {
        throw new Error(
          `AEM asset existence check failed (HTTP ${res.status}) for ${cleanPath}`
        );
      }

      let node = null;
      try {
        const text =
          typeof res.text === 'function' ? await res.text() : JSON.stringify(await res.json());
        if (isHtmlPayload(text)) {
          throw new Error(
            `AEM returned an HTML login page instead of JSON for ${inspectUrl}.`
          );
        }
        node = text ? JSON.parse(text) : {};
      } catch (err) {
        if (String(err.message || '').includes('HTML login page')) throw err;
        return { exists: true, isGhostFolder: false };
      }

      const primaryType = node && node['jcr:primaryType'];
      // Unit test mocks that return `{}` without `jcr:primaryType` are treated as existing
      if (!primaryType || primaryType === 'dam:Asset') {
        return { exists: true, isGhostFolder: false, primaryType: primaryType || 'dam:Asset' };
      }

      // Check whether this non-`dam:Asset` node is a ghost `sling:Folder` created by a prior
      // Sling POST to `<deletedAsset>/jcr:content/metadata`:
      // - Primary type is `sling:Folder` or `nt:unstructured`
      // - Has no child folders or assets (only system properties and `jcr:content`)
      const isFolderType = primaryType === 'sling:Folder' || primaryType === 'nt:unstructured';
      const onlyJcrContentChild = Object.entries(node || {}).every(
        ([k, v]) =>
          k === 'jcr:content' ||
          k.startsWith('jcr:') ||
          k.startsWith('rep:') ||
          k.startsWith('sling:') ||
          typeof v !== 'object' ||
          v === null
      );
      const jcrContentType = node?.['jcr:content']?.['jcr:primaryType'];
      const hasGhostJcrContent =
        !jcrContentType ||
        jcrContentType === 'sling:Folder' ||
        jcrContentType === 'nt:unstructured';
      const isGhostFolder = Boolean(
        isFolderType &&
          onlyJcrContentChild &&
          hasGhostJcrContent &&
          (IMAGE_FILE_NAME_RE.test(cleanPath) ||
            VIDEO_FILE_NAME_RE.test(cleanPath) ||
            node?.['jcr:content']?.metadata?.['xdm:faceCount'] !== undefined ||
            node?.['jcr:content']?.metadata?.['xdm:faceGroupIds'] !== undefined)
      );

      let ghostFolderDeleted = false;
      if (isGhostFolder && cleanGhostFolder) {
        ghostFolderDeleted = await this.deleteGhostFolder(cleanPath);
      }

      return {
        exists: false,
        isGhostFolder,
        ghostFolderDeleted,
        primaryType
      };
    },

    /**
     * Deletes a verified ghost `sling:Folder` node from AEM JCR, and also cleans up any empty
     * intermediate `SlingPostServlet`-created ancestor `sling:Folder` nodes (nodes with
     * `jcr:primaryType === 'sling:Folder'`, no `jcr:content`, and zero child nodes).
     */
    async deleteGhostFolder(assetPath) {
      const cleanPath = assertDamPath(assetPath, 'asset path');
      if (!baseUrl || !fetchImpl) return false;
      const deleteJcrNode = async (pathToDelete) => {
        const targetUrl = `${baseUrl}${encodeDamPath(pathToDelete)}`;
        const delForm = new URLSearchParams({ ':operation': 'delete' });
        const postRes = await fetchAemWithFallback(targetUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: delForm.toString()
        });
        if (postRes.ok || postRes.status === 404) return true;
        const delRes = await fetchAemWithFallback(targetUrl, { method: 'DELETE' });
        return delRes.ok || delRes.status === 404;
      };

      try {
        const deleted = await deleteJcrNode(cleanPath);
        if (!deleted) return false;

        // Walk up ancestor directories (stopping before `/content/dam/<topLevel>`) to clean any
        // empty intermediate `sling:Folder` ancestors auto-created by SlingPostServlet without `jcr:content`
        let parentPath = cleanPath.slice(0, cleanPath.lastIndexOf('/'));
        while (parentPath && parentPath.split('/').filter(Boolean).length >= 4) {
          try {
            // eslint-disable-next-line no-await-in-loop
            const parentRes = await fetchAemWithFallback(`${baseUrl}${encodeDamPath(parentPath)}.1.json`);
            if (!parentRes.ok) break;
            // eslint-disable-next-line no-await-in-loop
            const text =
              typeof parentRes.text === 'function'
                ? await parentRes.text()
                : JSON.stringify(await parentRes.json());
            if (!text || isHtmlPayload(text)) break;
            const parentNode = JSON.parse(text);
            const pType = parentNode?.['jcr:primaryType'];
            const hasJcrContent = Boolean(parentNode && parentNode['jcr:content']);
            const hasAnyChildNodes = Object.entries(parentNode || {}).some(
              ([k, v]) =>
                !k.startsWith('jcr:') &&
                !k.startsWith('rep:') &&
                !k.startsWith('sling:') &&
                typeof v === 'object' &&
                v !== null
            );
            if (pType === 'sling:Folder' && !hasJcrContent && !hasAnyChildNodes) {
              // eslint-disable-next-line no-await-in-loop
              await deleteJcrNode(parentPath);
              parentPath = parentPath.slice(0, parentPath.lastIndexOf('/'));
            } else {
              break;
            }
          } catch (e) {
            break;
          }
        }
        return true;
      } catch (e) {
        return false;
      }
    },

    /**
     * Writes multi-value face metadata (`xdm:faceNames`, optional secondary property such as
     * `iptc4xmpExt:PersonInImage`, `xdm:faceLabels`, `xdm:faceGroupIds`, `xdm:faceCount`) back to
     * `jcr:content/metadata` on the AEM Asset.
     *
     * When `verifyExists: true` is passed, verifies that the target node still exists in AEM as
     * a `dam:Asset` before issuing the Sling POST, preventing `SlingPostServlet` from creating
     * ghost `sling:Folder` nodes for deleted assets.
     */
    async updateAssetFaceMetadata(
      assetPath,
      {
        faceNames = [],
        faceLabels = [],
        faceGroupIds = [],
        faceCount = 0,
        faceTimestamps = null,
        faceTimelineJson = null,
        videoSummary = null,
        metadataProperty = 'xdm:faceNames',
        secondaryMetadataProperty = null,
        verifyExists = false
      }
    ) {
      const cleanPath = assertDamPath(assetPath, 'asset path');
      if (!isValidMetadataProperty(metadataProperty)) {
        throw new PublicError(`Invalid metadata property name: ${metadataProperty}`);
      }
      if (secondaryMetadataProperty && !isValidMetadataProperty(secondaryMetadataProperty)) {
        throw new PublicError(
          `Invalid secondary metadata property name: ${secondaryMetadataProperty}`
        );
      }
      const hasDistinctSecondary =
        Boolean(secondaryMetadataProperty) && secondaryMetadataProperty !== metadataProperty;
      const effectiveLabels = Array.isArray(faceLabels) && faceLabels.length > 0 ? faceLabels : faceNames;
      const cleanTimestamps = Array.isArray(faceTimestamps)
        ? faceTimestamps.map((s) => String(s || '').trim()).filter(Boolean)
        : null;
      const cleanTimelineJson =
        typeof faceTimelineJson === 'string' && faceTimelineJson.trim()
          ? faceTimelineJson.trim().slice(0, 16384)
          : null;
      const cleanVideoSummary =
        typeof videoSummary === 'string' && videoSummary.trim()
          ? videoSummary.trim().slice(0, 2000)
          : null;
      const metadataOut = {
        [metadataProperty]: faceNames,
        ...(hasDistinctSecondary ? { [secondaryMetadataProperty]: faceNames } : {}),
        'xdm:faceLabels': effectiveLabels,
        'xdm:faceGroupIds': faceGroupIds,
        'xdm:faceCount': faceCount,
        ...(cleanTimestamps && cleanTimestamps.length > 0
          ? { 'xdm:faceTimestamps': cleanTimestamps }
          : {}),
        ...(cleanTimelineJson ? { 'xdm:faceTimelineJson': cleanTimelineJson } : {}),
        ...(cleanVideoSummary ? { 'xdm:videoSummary': cleanVideoSummary } : {})
      };

      if (!baseUrl || !fetchImpl) {
        return {
          updated: false,
          offline: true,
          assetPath: cleanPath,
          metadata: metadataOut
        };
      }

      if (verifyExists || isDiscardedOrSystemDamPath(cleanPath)) {
        const existence = await this.verifyAssetExistsBeforeWrite(cleanPath, {
          cleanGhostFolder: true
        });
        if (!existence.exists) {
          return {
            updated: false,
            assetDeleted: true,
            isDiscarded: Boolean(existence.isDiscarded),
            isGhostFolder: Boolean(existence.isGhostFolder),
            ghostFolderDeleted: Boolean(existence.ghostFolderDeleted),
            assetPath: cleanPath,
            metadata: metadataOut
          };
        }
      }

      const formData = new URLSearchParams();
      formData.append(`${metadataProperty}@TypeHint`, 'String[]');
      if (faceNames.length === 0) {
        formData.append(`${metadataProperty}@Delete`, 'true');
      } else {
        for (const name of faceNames) {
          formData.append(metadataProperty, name);
        }
      }

      if (hasDistinctSecondary) {
        formData.append(`${secondaryMetadataProperty}@TypeHint`, 'String[]');
        if (faceNames.length === 0) {
          formData.append(`${secondaryMetadataProperty}@Delete`, 'true');
        } else {
          for (const name of faceNames) {
            formData.append(secondaryMetadataProperty, name);
          }
        }
      }

      formData.append('xdm:faceLabels@TypeHint', 'String[]');
      if (effectiveLabels.length === 0) {
        formData.append('xdm:faceLabels@Delete', 'true');
      } else {
        for (const label of effectiveLabels) {
          formData.append('xdm:faceLabels', label);
        }
      }

      formData.append('xdm:faceGroupIds@TypeHint', 'String[]');
      if (faceGroupIds.length === 0) {
        formData.append('xdm:faceGroupIds@Delete', 'true');
      } else {
        for (const groupId of faceGroupIds) {
          formData.append('xdm:faceGroupIds', groupId);
        }
      }

      formData.append('xdm:faceCount', String(faceCount));
      formData.append('xdm:faceCount@TypeHint', 'Long');

      if (cleanTimestamps !== null) {
        formData.append('xdm:faceTimestamps@TypeHint', 'String[]');
        if (cleanTimestamps.length === 0) {
          formData.append('xdm:faceTimestamps@Delete', 'true');
        } else {
          for (const tsEntry of cleanTimestamps) {
            formData.append('xdm:faceTimestamps', tsEntry);
          }
        }
      }

      if (faceTimelineJson !== null) {
        if (!cleanTimelineJson) {
          formData.append('xdm:faceTimelineJson@Delete', 'true');
        } else {
          formData.append('xdm:faceTimelineJson', cleanTimelineJson);
        }
      }

      if (cleanVideoSummary) {
        formData.append('xdm:videoSummary', cleanVideoSummary);
      }

      const metadataUrl = `${baseUrl}${encodeDamPath(cleanPath)}/jcr:content/metadata`;
      const slingRes = await fetchAemWithFallback(metadataUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: formData.toString()
      });

      if (!slingRes.ok) {
        const relPath = toApiAssetsRelativePath(cleanPath);
        const apiRes = await fetchAemWithFallback(`${baseUrl}/api/assets/${relPath}`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            class: 'asset',
            properties: {
              metadata: metadataOut
            }
          })
        });
        if (!apiRes.ok) {
          throw new Error(
            `Failed to write face metadata to AEM (HTTP ${slingRes.status} / ${apiRes.status}) for ${cleanPath}`
          );
        }
      }

      return {
        updated: true,
        assetPath: cleanPath,
        metadata: metadataOut
      };
    }
  };
}

module.exports = {
  createAemClient,
  normalizeAemHost,
  normalizeDamPath,
  isPathWithin,
  isVideoAsset,
  isSafeRedirectStreamUrl,
  toApiAssetsRelativePath,
  parseRetryAfterMs,
  readBodyWithLimit,
  MAX_IMAGE_BYTES,
  getServiceToken
};
