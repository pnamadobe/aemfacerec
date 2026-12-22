const { createFaceService } = require('../lib/face-service');
const { createStorage } = require('../lib/storage');
const { createAemClient } = require('../lib/aem');
const { corsHeaders: buildCors, buildActionContext } = require('../lib/action-context');
const { PublicError, errorResponse } = require('../lib/security');
const { createRekognitionService } = require('../lib/rekognition');
const { createLicenseClient } = require('../lib/licenses');
const { createLicenseSuggestionService } = require('../lib/license-suggestions');

const MAINTENANCE_OPERATIONS = new Set([
  'seedDemoData',
  'clearAllData',
  'recropAllAvatars',
  'exportSnapshot',
  'importSnapshot'
]);

const LICENSE_OPERATIONS = new Set(['suggestLicenses', 'applyLicense', 'getLicenseDocumentUrl', 'getLicenseDocumentChunk']);

const CURATOR_MUTATION_OPERATIONS = new Set([
  'renameGroup',
  'splitFaces',
  'moveFaces',
  'mergeGroups',
  'deleteGroup',
  'resyncAllAssets'
]);

async function resolveCallerPermissions(aemClient, settings) {
  const { isAdmin, isCurator } = await aemClient.getAdminStatusAndProfiles({
    includeProfiles: false,
    curatorGroups: settings.curatorGroups
  });
  return {
    isAdmin: Boolean(isAdmin),
    isCurator: Boolean(isCurator),
    canManageGroups: settings.restrictCuratorActionsToAdmins ? Boolean(isCurator) : true
  };
}

async function main(params = {}) {
  const corsHeaders = buildCors('GET, POST, OPTIONS');

  if (params.__ow_method === 'options') {
    return { statusCode: 200, headers: corsHeaders, body: {} };
  }

  try {
    const ctx = buildActionContext(params);
    const operation = params.operation || 'listGroups';

    if (MAINTENANCE_OPERATIONS.has(operation) && !ctx.maintenanceOpsEnabled) {
      throw new PublicError(`Operation '${operation}' is disabled in this deployment.`, 403);
    }

    const storage = await createStorage({
      encryptionSecret: ctx.encryptionSecret,
      tenantId: ctx.tenantId
    });
    const aemClient = createAemClient({
      aemHost: ctx.aemHost,
      token: ctx.token,
      serviceCredentials: ctx.serviceCredentials
    });
    const faceService = await createFaceService({
      aemHost: ctx.aemHost,
      token: ctx.token,
      serviceCredentials: ctx.serviceCredentials,
      storage,
      aemClient
    });

    if (CURATOR_MUTATION_OPERATIONS.has(operation)) {
      const settings = await storage.getSettings({ includeDecryptedSecret: false });
      const { canManageGroups } = await resolveCallerPermissions(aemClient, settings);
      if (!canManageGroups) {
        throw new PublicError(
          `Only AEM Administrators or members of the configured Curator Groups (${(
            settings.curatorGroups || []
          ).join(', ')}) are permitted to name, merge, split, or delete face groups.`,
          403
        );
      }
    }

    if (LICENSE_OPERATIONS.has(operation)) {
      // The pre-GA license API only accepts a signed-in user's token, never service credentials
      if (!ctx.token) {
        throw new PublicError('License suggestions require a signed-in Assets View user.', 403);
      }
      const licenseService = createLicenseSuggestionService({
        storage,
        faceService,
        licenseClient: createLicenseClient({
          aemHost: ctx.aemHost,
          token: ctx.token,
          orgId: ctx.imsOrgId || ''
        }),
        getRekognition: async () => {
          const settings = await storage.getSettings({ includeDecryptedSecret: true });
          return { settings, rekognition: createRekognitionService(settings) };
        }
      });
      let result;
      if (operation === 'suggestLicenses') {
        result = await licenseService.suggestForAsset({
          assetId: params.assetId,
          assetPath: params.assetPath,
          assetName: params.assetName
        });
      } else if (operation === 'getLicenseDocumentChunk') {
        result = await licenseService.getDocumentChunk({
          licenseId: params.licenseId,
          offset: params.offset,
          length: params.length
        });
      } else if (operation === 'getLicenseDocumentUrl') {
        result = await licenseService.getDocumentUrl({ licenseId: params.licenseId });
      } else {
        result = await licenseService.applyLicense({
          assetPath: params.assetPath,
          licenseId: params.licenseId
        });
      }
      return { statusCode: 200, headers: corsHeaders, body: result };
    }

    switch (operation) {
      case 'checkInstance': {
        const normalizeHost = (h) =>
          String(h || '')
            .trim()
            .toLowerCase()
            .replace(/^https?:\/\//i, '')
            .replace(/\/+$/, '');
        const boundHost = normalizeHost(ctx.aemHost);
        const targetHost = normalizeHost(params.targetAemHost || params.aemHost || '');
        const hostMatches = !targetHost || !boundHost || targetHost === boundHost;
        const settings = await storage.getSettings({ includeDecryptedSecret: false });
        const { isAdmin } = await resolveCallerPermissions(aemClient, settings);
        const listSummary = await faceService.listGroups({
          limit: 1,
          settingsPromise: Promise.resolve(settings),
          skipPermissionCheck: isAdmin
        });
        return {
          statusCode: 200,
          headers: corsHeaders,
          body: {
            extensionActiveOnInstance: Boolean(hostMatches && settings.hasAwsSecretKey),
            hostMatches,
            targetAemHost: targetHost ? `https://${targetHost}` : ctx.aemHost || null,
            boundAemHost: ctx.aemHost || null,
            awsConfigured: Boolean(settings.hasAwsSecretKey && settings.awsAccessKeyId),
            awsRegion: settings.awsRegion,
            collectionId: settings.collectionId,
            metadataProperty: settings.metadataProperty,
            secondaryMetadataProperty: settings.enableSecondaryMetadataProperty
              ? settings.secondaryMetadataProperty
              : null,
            processingProfileName: settings.processingProfileName,
            requireProcessingProfile: settings.requireProcessingProfile,
            enabledFolders: settings.enabledFolders,
            indexedStats: {
              totalGroups: listSummary.totalGroups || 0,
              namedGroups: listSummary.namedCount || 0,
              unnamedGroups: listSummary.unnamedCount || 0,
              totalFaces: listSummary.totalFaces || 0,
              totalAssets: listSummary.totalAssets || 0
            },
            ...(hostMatches
              ? {}
              : {
                  reason: `Target AEM host https://${targetHost} does not match the AEM instance bound to this Face Recognition extension (${ctx.aemHost}).`
                })
          }
        };
      }

      case 'listGroups': {
        const settings = await storage.getSettings({ includeDecryptedSecret: false });
        const { isAdmin, canManageGroups } = await resolveCallerPermissions(aemClient, settings);
        const result = await faceService.listGroups({
          offset: params.offset,
          limit: params.limit,
          filter: params.filter,
          query: params.query,
          settingsPromise: Promise.resolve(settings),
          skipPermissionCheck: isAdmin
        });
        return {
          statusCode: 200,
          headers: corsHeaders,
          body: { ...result, canManageGroups }
        };
      }

      case 'listGroupOptions': {
        const settings = await storage.getSettings({ includeDecryptedSecret: false });
        const { isAdmin } = await resolveCallerPermissions(aemClient, settings);
        const result = await faceService.listGroupOptions({
          query: params.query,
          limit: params.limit,
          skipPermissionCheck: isAdmin
        });
        return { statusCode: 200, headers: corsHeaders, body: result };
      }

      case 'getGroup': {
        if (!params.groupId) {
          throw new PublicError('groupId is required.');
        }
        const settings = await storage.getSettings({ includeDecryptedSecret: false });
        const { isAdmin } = await resolveCallerPermissions(aemClient, settings);
        const result = await faceService.getGroup({
          groupId: params.groupId,
          faceOffset: params.faceOffset,
          faceLimit: params.faceLimit,
          skipPermissionCheck: isAdmin
        });
        return { statusCode: 200, headers: corsHeaders, body: result };
      }

      case 'getAssetFaces': {
        const settings = await storage.getSettings({ includeDecryptedSecret: false });
        const { isAdmin, canManageGroups } = await resolveCallerPermissions(aemClient, settings);
        const result = await faceService.getAssetFaces({
          assetId: params.assetId,
          assetPath: params.assetPath,
          assetName: params.assetName,
          settingsPromise: Promise.resolve(settings),
          skipPermissionCheck: isAdmin
        });
        return {
          statusCode: 200,
          headers: corsHeaders,
          body: {
            ...result,
            canManageGroups,
            awsGovernanceAcknowledged: Boolean(settings.awsGovernanceAcknowledged),
            licenseSuggestionsEnabled: Boolean(settings.enableLicenseSuggestions)
          }
        };
      }

      case 'getVideoStreamUrl': {
        const result = await faceService.getVideoStreamUrl({
          assetId: params.assetId,
          assetPath: params.assetPath
        });
        return {
          statusCode: 200,
          headers: corsHeaders,
          body: result
        };
      }

      case 'findRelatedAssets': {
        const settings = await storage.getSettings({ includeDecryptedSecret: false });
        const { isAdmin } = await resolveCallerPermissions(aemClient, settings);
        const result = await faceService.findRelatedAssets({
          assetId: params.assetId,
          assetPath: params.assetPath,
          assetName: params.assetName,
          groupIds: params.groupIds,
          personNames: params.personNames,
          matchMode: params.matchMode,
          limit: params.limit,
          skipPermissionCheck: isAdmin
        });
        return { statusCode: 200, headers: corsHeaders, body: result };
      }

      case 'getFolderFaces': {
        const settings = await storage.getSettings({ includeDecryptedSecret: false });
        const { isAdmin } = await resolveCallerPermissions(aemClient, settings);
        const result = await faceService.getFolderFaces({
          folderPath: params.folderPath || '/content/dam',
          includeSubfolders:
            params.includeSubfolders === true || String(params.includeSubfolders) === 'true',
          skipPermissionCheck: isAdmin
        });
        return { statusCode: 200, headers: corsHeaders, body: result };
      }

      case 'renameGroup': {
        if (!params.groupId) {
          return {
            statusCode: 400,
            headers: corsHeaders,
            body: { error: 'groupId is required to rename a group.' }
          };
        }
        const result = await faceService.renameGroup({
          groupId: params.groupId,
          name: params.name
        });
        return { statusCode: 200, headers: corsHeaders, body: result };
      }

      case 'splitFaces': {
        const result = await faceService.splitFacesToNewGroup({
          faceIds: params.faceIds,
          newGroupName: params.newGroupName
        });
        return { statusCode: 200, headers: corsHeaders, body: result };
      }

      case 'moveFaces': {
        const result = await faceService.moveFacesToGroup({
          faceIds: params.faceIds,
          targetGroupId: params.targetGroupId
        });
        return { statusCode: 200, headers: corsHeaders, body: result };
      }

      case 'mergeGroups': {
        const result = await faceService.mergeGroups({
          sourceGroupIds: params.sourceGroupIds || [params.sourceGroupId],
          targetGroupId: params.targetGroupId
        });
        return { statusCode: 200, headers: corsHeaders, body: result };
      }

      case 'deleteGroup': {
        if (!params.groupId) {
          throw new PublicError('groupId is required to delete a group.');
        }
        const result = await faceService.deleteGroup({
          groupId: params.groupId,
          timeBudgetMs: params.timeBudgetMs
        });
        return { statusCode: 200, headers: corsHeaders, body: result };
      }

      case 'resyncAllAssets': {
        const onlyIfChanged =
          params.onlyIfChanged === undefined
            ? true
            : params.onlyIfChanged !== false && String(params.onlyIfChanged) !== 'false';
        const result = await faceService.resyncAllAssetsMetadata({
          offset: params.offset,
          limit: params.limit,
          timeBudgetMs: params.timeBudgetMs,
          onlyIfChanged
        });
        return { statusCode: 200, headers: corsHeaders, body: result };
      }

      case 'seedDemoData': {
        const result = await faceService.seedDemoData();
        return { statusCode: 200, headers: corsHeaders, body: result };
      }

      case 'clearAllData': {
        const result = await faceService.clearAllData();
        return { statusCode: 200, headers: corsHeaders, body: result };
      }

      case 'recropAllAvatars': {
        const result = await faceService.recropAllAvatars();
        return { statusCode: 200, headers: corsHeaders, body: result };
      }

      case 'exportSnapshot': {
        const snapshot = await storage.exportRawSnapshot();
        return { statusCode: 200, headers: corsHeaders, body: snapshot };
      }

      case 'importSnapshot': {
        await storage.importRawSnapshot(params.snapshot || {});
        const result = await faceService.listGroups();
        return { statusCode: 200, headers: corsHeaders, body: result };
      }

      default:
        return {
          statusCode: 400,
          headers: corsHeaders,
          body: { error: `Unsupported operation: ${operation}` }
        };
    }
  } catch (err) {
    return errorResponse(err, corsHeaders, 'Error processing face groups operation.');
  }
}

exports.main = main;
