const { createFaceService } = require('../lib/face-service');
const { createStorage } = require('../lib/storage');
const { corsHeaders: buildCors, buildActionContext } = require('../lib/action-context');
const { PublicError, assertDamPath, isRuntimeEnvironment, errorResponse } = require('../lib/security');

const CHALLENGE_PATTERN = /^[A-Za-z0-9_.\-+~=/]{1,512}$/;

/**
 * Extracts assetPath and assetId from an Adobe I/O Events payload
 * (`aem.assets.asset.processing_completed` or `aem.assets.asset.created`).
 */
function extractAssetFromIoEvent(params) {
  const event = params.event || params.data || params;
  const obj = event['activitystreams:object'] || event.object || {};
  const repoMeta = event.repositoryMetadata || obj.repositoryMetadata || {};

  const assetPath =
    params.assetPath ||
    obj['xdmAsset:path'] ||
    repoMeta['repo:path'] ||
    event.path ||
    null;

  const assetId =
    params.assetId ||
    obj['xdmAsset:asset_id'] ||
    repoMeta['repo:id'] ||
    event.assetId ||
    null;

  const format =
    params.mimeType ||
    obj['xdmAsset:format'] ||
    obj['dc:format'] ||
    repoMeta['dc:format'] ||
    event.format ||
    null;

  const eventId =
    params.event_id ||
    event.id ||
    event['@id'] ||
    event.event_id ||
    obj['repo:etag'] ||
    repoMeta['repo:etag'] ||
    null;

  const eventType = String(
    params.type || event.type || event['@type'] || obj['@type'] || ''
  ).toLowerCase();
  const isDeleteEvent =
    eventType.includes('deleted') ||
    eventType.includes('delete') ||
    String(params.operation || '').toLowerCase() === 'pruneasset';

  return {
    assetPath,
    assetId,
    mimeType: format ? String(format) : null,
    eventId: eventId ? String(eventId) : null,
    isDeleteEvent
  };
}

/**
 * Parses an optional boolean parameter that may arrive as a boolean or a string.
 */
function parseFlag(value, defaultValue) {
  if (value === undefined || value === null || value === '') return defaultValue;
  if (typeof value === 'boolean') return value;
  return /^(1|true|yes|on)$/i.test(String(value).trim());
}

async function main(params = {}) {
  const corsHeaders = buildCors('GET, POST, OPTIONS');

  if (params.__ow_method === 'options') {
    return { statusCode: 200, headers: corsHeaders, body: {} };
  }

  // Adobe I/O Events challenge verification is only honored for non-web Runtime invocations
  // (`ingest-event`); public web requests on `ingest` require Adobe IMS auth at the gateway.
  if (
    !params.__ow_method &&
    !params.__ow_headers &&
    params.challenge &&
    CHALLENGE_PATTERN.test(String(params.challenge))
  ) {
    return {
      statusCode: 200,
      headers: corsHeaders,
      body: { challenge: params.challenge }
    };
  }

  try {
    const ctx = buildActionContext(params);
    const storage = await createStorage({
      encryptionSecret: ctx.encryptionSecret,
      tenantId: ctx.tenantId
    });
    const faceService = await createFaceService({
      aemHost: ctx.aemHost,
      token: ctx.token,
      serviceCredentials: ctx.serviceCredentials,
      storage
    });

    const operation = params.operation || 'ingestAsset';

    if (
      operation === 'browseFolder' ||
      operation === 'scanFolder' ||
      operation === 'getVideoStreamUrl' ||
      operation === 'ingestVideoFrames'
    ) {
      if (ctx.isWeb && isRuntimeEnvironment() && !ctx.token) {
        throw new PublicError('Authentication required.', 401);
      }
    }

    if (operation === 'getVideoStreamUrl') {
      const result = await faceService.getVideoStreamUrl({
        assetPath: params.assetPath,
        assetId: params.assetId
      });
      return { statusCode: 200, headers: corsHeaders, body: result };
    }

    if (operation === 'ingestVideoFrames') {
      const settings = await storage.getSettings({ includeDecryptedSecret: false });
      if (!settings.awsGovernanceAcknowledged) {
        throw new PublicError(
          'Facial recognition is disabled until an AEM Administrator confirms the Third-Party Processing, Biometric Data & Demo-Use Notice in Settings.',
          403
        );
      }
      if (!params.assetPath && !params.assetId) {
        return {
          statusCode: 400,
          headers: corsHeaders,
          body: { error: 'assetPath or assetId is required for ingestVideoFrames.' }
        };
      }
      const result = await faceService.ingestVideoFrames({
        assetPath: params.assetPath,
        assetId: params.assetId,
        assetTitle: params.assetTitle,
        mimeType: params.mimeType || 'video/mp4',
        frames: Array.isArray(params.frames) ? params.frames : [],
        durationSec: params.durationSec,
        extractionMode: params.extractionMode || 'browser-scene',
        resetExisting: parseFlag(params.resetExisting, true),
        syncMetadata: parseFlag(params.syncMetadata, true),
        force: parseFlag(params.force, true)
      });
      return { statusCode: 200, headers: corsHeaders, body: result };
    }

    if (operation === 'browseFolder') {
      const result = await faceService.browseFolder({
        folderPath: params.folderPath || '/content/dam'
      });
      return { statusCode: 200, headers: corsHeaders, body: result };
    }

    if (operation === 'scanFolder') {
      if (!params.folderPath) {
        return {
          statusCode: 400,
          headers: corsHeaders,
          body: { error: 'folderPath is required for scanFolder operation.' }
        };
      }
      assertDamPath(params.folderPath, 'folder path');
      const settings = await storage.getSettings({ includeDecryptedSecret: false });
      if (!settings.awsGovernanceAcknowledged) {
        throw new PublicError(
          'Facial recognition is disabled until an AEM Administrator confirms the Third-Party Processing, Biometric Data & Demo-Use Notice in Settings.',
          403
        );
      }
      const result = await faceService.scanFolder({
        folderPath: params.folderPath,
        assets: Array.isArray(params.assets) ? params.assets : null,
        offset: params.offset,
        limit: params.limit,
        timeBudgetMs: Math.min(Math.max(Number(params.timeBudgetMs) || 20000, 1000), 25000),
        force: parseFlag(params.force, true),
        // Folder scans skip already-scanned images unless explicitly asked to re-scan
        rescan: parseFlag(params.rescan, false)
      });
      return { statusCode: 200, headers: corsHeaders, body: result };
    }

    const { assetPath, assetId, mimeType, eventId, isDeleteEvent } = extractAssetFromIoEvent(params);
    if (isDeleteEvent && (assetPath || assetId)) {
      const pruned = await faceService.pruneDeletedAsset({ assetPath, assetId });
      return {
        statusCode: 200,
        headers: corsHeaders,
        body: pruned
      };
    }
    if (!assetPath) {
      if (ctx.isIoEvent) {
        return {
          statusCode: 200,
          headers: corsHeaders,
          body: {
            skipped: true,
            assetPath: null,
            reasonCode: 'missing-asset-path',
            reason: 'Event payload did not include an assetPath and was ignored.'
          }
        };
      }
      return {
        statusCode: 400,
        headers: corsHeaders,
        body: { error: 'assetPath is required to ingest an asset.' }
      };
    }

    // If invoked directly from the UI ("Scan / Re-scan Asset") with a user token, force=true
    // bypasses the folder check. Background I/O Event deliveries (`ingest-event`, `web: 'no'`)
    // default to force=false so they strictly require the Face Recognition Processing Profile.
    const isManualTrigger = Boolean(ctx.token || !ctx.isWeb) && parseFlag(params.force, false);

    // R10: I/O Event idempotency — skip duplicate/retry deliveries of the same event
    if (!isManualTrigger && eventId) {
      const idempotencyKey = `${eventId}:${assetId || assetPath}`;
      const claimed = await storage.claimEventIdempotencyKey(idempotencyKey);
      if (!claimed) {
        return {
          statusCode: 200,
          headers: corsHeaders,
          body: {
            skipped: true,
            assetPath,
            reasonCode: 'duplicate-event',
            reason: `Duplicate event '${eventId}' already processed.`
          }
        };
      }
    }

    const settingsForIngest = await storage.getSettings({ includeDecryptedSecret: false });
    if (!settingsForIngest.awsGovernanceAcknowledged) {
      if (ctx.isIoEvent) {
        return {
          statusCode: 200,
          headers: corsHeaders,
          body: {
            skipped: true,
            assetPath,
            reasonCode: 'governance-not-acknowledged',
            reason:
              'Facial recognition is disabled until an AEM Administrator confirms the Third-Party Processing, Biometric Data & Demo-Use Notice in Settings.'
          }
        };
      }
      throw new PublicError(
        'Facial recognition is disabled until an AEM Administrator confirms the Third-Party Processing, Biometric Data & Demo-Use Notice in Settings.',
        403
      );
    }

    let result;
    try {
      result = await faceService.ingestAsset({
        assetPath,
        assetId,
        assetTitle: params.assetTitle,
        mimeType,
        force: isManualTrigger,
        // Uploads (events) and the side panel's Re-scan always analyze; bulk actions pass rescan=false
        rescan: parseFlag(params.rescan, true)
      });
    } catch (ingestErr) {
      // Adobe I/O Events marks a webhook registration UNSTABLE if deliveries return non-2XX.
      // When an automatic I/O Event references a deleted/moved asset, non-DAM path, or
      // un-renderable file (PublicError 4xx/502), acknowledge with 200 + skipped:true.
      if (ctx.isIoEvent && !isManualTrigger && ingestErr && ingestErr.expose) {
        return {
          statusCode: 200,
          headers: corsHeaders,
          body: {
            skipped: true,
            assetPath,
            reasonCode: 'event-asset-skipped',
            reason: ingestErr.message
          }
        };
      }
      throw ingestErr;
    }

    return {
      statusCode: 200,
      headers: corsHeaders,
      body: result
    };
  } catch (err) {
    return errorResponse(err, corsHeaders, 'Failed to ingest asset for facial recognition.');
  }
}

exports.main = main;
