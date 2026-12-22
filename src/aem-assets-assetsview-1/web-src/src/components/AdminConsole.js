import React, { useEffect, useState, useCallback, useRef } from 'react';
import { unstable_batchedUpdates } from 'react-dom';
import { attach } from '@adobe/uix-guest';
import { useNavigate } from '../utils/hash-router';
import {
  View,
  Flex,
  Heading,
  Text,
  Button,
  ActionButton,
  TextField,
  Checkbox,
  Switch,
  Picker,
  Item,
  Tabs,
  TabList,
  TabPanels,
  Divider,
  Well,
  Badge,
  ProgressCircle,
  DialogTrigger,
  AlertDialog
} from '@adobe/react-spectrum';
import { api, resultBanner, describeScanSummary } from '../utils/api';
import { formatVideoTimestamp } from '../utils/video-frame-extractor';
import { extensionId, STORAGE_KEY_CTX } from './Constants';

const GROUP_PAGE_SIZE = 60;
const GROUP_FACES_PAGE_SIZE = 60;

/**
 * Builds a direct URL to open an AEM asset's detail view in AEM Assets View (`experience.adobe.com`).
 * Never uses `/ui#/aem/assetdetails.html...` because that opens the Touch / Admin UI instead of Assets View.
 * When `timestampSec` is provided (for video assets), appends `?t=<seconds>` so the `Recognized Faces`
 * side panel scrubs directly to that timestamp.
 */
function buildAssetDetailUrl(
  assetPath,
  hostContext = {},
  fallbackAemHost = '',
  { timestampSec = null } = {}
) {
  if (!assetPath) return null;
  const cleanPath = String(assetPath).startsWith('/') ? String(assetPath) : `/${assetPath}`;
  const rawHost = hostContext.aemHost || fallbackAemHost || '';
  if (!rawHost) return null;
  const normalizedHost = String(rawHost).trim().replace(/\/+$/, '');
  const repoId = normalizedHost.replace(/^https?:\/\//i, '');
  const expOrigin = hostContext.experienceOrigin || 'https://experience.adobe.com';
  const tenantPart = hostContext.imsTenant ? `/@${hostContext.imsTenant}` : '';

  const timeQuery =
    timestampSec !== null && timestampSec !== undefined && Number.isFinite(Number(timestampSec))
      ? `?t=${Number(Number(timestampSec).toFixed(2))}`
      : '';

  return `${expOrigin}/?repoId=${encodeURIComponent(repoId)}#${tenantPart}/assets/detail${cleanPath}${timeQuery}`;
}

function broadcastPendingVideoSeek(assetPath, timestampSec) {
  if (timestampSec === null || timestampSec === undefined || !Number.isFinite(Number(timestampSec))) {
    return;
  }
  const cleanTime = Number(Number(timestampSec).toFixed(2));
  try {
    const prev = JSON.parse(localStorage.getItem(STORAGE_KEY_CTX) || '{}');
    const next = {
      ...prev,
      assetPath: assetPath || prev.assetPath,
      pendingSeekTimestamp: cleanTime,
      pendingSeekSavedAt: Date.now()
    };
    localStorage.setItem(STORAGE_KEY_CTX, JSON.stringify(next));
    if (typeof BroadcastChannel !== 'undefined') {
      const bc = new BroadcastChannel(STORAGE_KEY_CTX);
      bc.postMessage(next);
      bc.close();
    }
  } catch (e) {
    // ignore
  }
}

/**
 * Renders a group option inside a Spectrum <Picker> with a circular face avatar thumbnail.
 */
function renderGroupPickerItem(g, { includeFaceCount = true } = {}) {
  const label = includeFaceCount ? `${g.displayName} (${g.faceCount} faces)` : g.displayName;
  return (
    <Item key={g.groupId} textValue={label}>
      <Text>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          {g.coverAvatarDataUrl ? (
            <img
              src={g.coverAvatarDataUrl}
              alt=""
              style={{
                width: 22,
                height: 22,
                borderRadius: '50%',
                objectFit: 'cover',
                border: '1px solid #cbd5e1',
                flexShrink: 0,
                verticalAlign: 'middle'
              }}
            />
          ) : (
            <span
              style={{
                width: 22,
                height: 22,
                borderRadius: '50%',
                background: '#e2e8f0',
                display: 'inline-block',
                flexShrink: 0,
                verticalAlign: 'middle'
              }}
            />
          )}
          <span>{label}</span>
        </span>
      </Text>
    </Item>
  );
}

export default function AdminConsole() {
  const navigate = useNavigate();

  const [guestConnection, setGuestConnection] = useState(null);
  const [hostContext, setHostContext] = useState({
    inAemHost: false,
    hostResolved: false,
    imsToken: null,
    imsOrg: null,
    imsTenant: null,
    experienceOrigin: null,
    aemHost: null
  });
  const [serverAemHost, setServerAemHost] = useState('');

  useEffect(() => {
    let mounted = true;
    let storedCtx = {};
    try {
      storedCtx = JSON.parse(localStorage.getItem(STORAGE_KEY_CTX) || '{}');
    } catch (e) {
      storedCtx = {};
    }
    if (storedCtx.aemAuthorUrl || storedCtx.imsTenant || storedCtx.experienceOrigin) {
      setHostContext((prev) => ({
        ...prev,
        aemHost: storedCtx.aemAuthorUrl || prev.aemHost,
        imsTenant: storedCtx.imsTenant || prev.imsTenant,
        experienceOrigin: storedCtx.experienceOrigin || prev.experienceOrigin
      }));
    }

    (async () => {
      try {
        const gc = await Promise.race([
          attach({ id: extensionId }),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('Host connection timed out')), 10000)
          )
        ]);
        if (!gc || !mounted) return;
        setGuestConnection(gc);

        let imsToken = null;
        let imsOrg = null;
        let imsTenant = storedCtx.imsTenant || null;
        let experienceOrigin = storedCtx.experienceOrigin || null;
        let aemHost = storedCtx.aemAuthorUrl || null;

        try {
          const ref = document.referrer || '';
          const m = ref.match(/(https:\/\/experience(?:-stage)?\.adobe\.com)/i);
          if (m) experienceOrigin = m[1];
          const tenantFromRef = ref.match(/\/@([a-zA-Z0-9_-]+)\//);
          if (tenantFromRef) imsTenant = imsTenant || tenantFromRef[1];
        } catch (e) {
          // ignore
        }

        try {
          const imsInfo = await gc.host?.auth?.getIMSInfo?.();
          if (imsInfo) {
            imsToken = imsInfo.accessToken || imsInfo.imsToken || null;
            imsOrg = imsInfo.imsOrg || null;
            imsTenant = imsTenant || imsInfo.tenant || imsInfo.imsTenant || null;
          }
        } catch (e) {
          // ignore
        }

        try {
          const sharedContext = gc.sharedContext;
          if (sharedContext && typeof sharedContext.get === 'function') {
            const auth = sharedContext.get('auth') || {};
            imsToken = imsToken || auth.imsToken || auth.accessToken || null;
            imsOrg = imsOrg || auth.imsOrg || null;
            const dump = JSON.stringify({
              auth,
              org: sharedContext.get('org'),
              tenant: sharedContext.get('tenant')
            });
            const m = dump.match(/"(?:tenant|imsTenant|tenantId)"\s*:\s*"([a-zA-Z0-9_-]+)"/);
            if (m) imsTenant = imsTenant || m[1];
          }
        } catch (e) {
          // ignore
        }

        if (imsToken) {
          try {
            const prev = JSON.parse(localStorage.getItem(STORAGE_KEY_CTX) || '{}');
            localStorage.setItem(
              STORAGE_KEY_CTX,
              JSON.stringify({
                ...prev,
                imsToken,
                imsOrg: imsOrg || prev.imsOrg || null,
                tokenSavedAt: Date.now()
              })
            );
          } catch (e) {
            // ignore
          }
        }

        if (mounted) {
          setHostContext((prev) => ({
            ...prev,
            inAemHost: true,
            imsToken: imsToken || prev.imsToken,
            imsOrg: imsOrg || prev.imsOrg,
            imsTenant: imsTenant || prev.imsTenant,
            experienceOrigin: experienceOrigin || prev.experienceOrigin,
            aemHost: aemHost || prev.aemHost
          }));
        }
      } catch (e) {
        // Standalone mode outside AEM host
      } finally {
        if (mounted) {
          setHostContext((prev) => ({ ...prev, hostResolved: true }));
        }
      }
    })();

    return () => {
      mounted = false;
    };
  }, []);

  // Keyboard shortcut: press Esc to close the Face Management modal (unless an inner dialog/menu is open)
  useEffect(() => {
    if (!guestConnection) return undefined;
    const onKeyDown = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (
        typeof document !== 'undefined' &&
        document.querySelector('[role="alertdialog"], [role="dialog"], [role="listbox"]')
      ) {
        return;
      }
      guestConnection.host?.modal?.closeDialog?.();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [guestConnection]);

  // Current page of group summaries (filtered/searched server-side)
  const [groups, setGroups] = useState([]);
  const [groupOffset, setGroupOffset] = useState(0);
  const [stats, setStats] = useState({
    totalGroups: 0,
    namedCount: 0,
    unnamedCount: 0,
    matchedCount: 0,
    hasMore: false,
    totalFaces: 0,
    totalAssets: 0
  });
  // Lightweight list (no images) for the "combine into..." pickers
  const [groupOptions, setGroupOptions] = useState([]);
  // Selected group with a page of its faces
  const [activeGroup, setActiveGroup] = useState(null);
  const [activeGroupHasMoreFaces, setActiveGroupHasMoreFaces] = useState(false);
  const [loadingMoreFaces, setLoadingMoreFaces] = useState(false);
  const [settings, setSettings] = useState({
    awsAuthMode: 'accessKey',
    awsRegion: 'us-east-1',
    awsAccessKeyId: '',
    awsSecretAccessKey: '',
    awsSecretKeyMasked: '',
    hasAwsSecretKey: false,
    awsRoleArn: '',
    awsExternalId: '',
    collectionId: 'aem-assets-faces',
    similarityThreshold: 85,
    metadataProperty: 'xdm:faceNames',
    enableSecondaryMetadataProperty: true,
    secondaryMetadataProperty: 'xdm:persona',
    includeUnnamedInMetadata: true,
    processingProfileName: 'Face Recognition',
    requireProcessingProfile: true,
    enabledFoldersText: '/content/dam/events\n/content/dam/campaigns',
    allowedImageTypesText: '',
    minImageSize: 200,
    enableVideoFaceRecognition: false,
    enableLicenseSuggestions: false,
    allowedVideoTypesText: 'video/mp4, video/quicktime, video/webm, video/x-m4v',
    videoSceneThreshold: 0.28,
    videoShotOffsetSec: 0.6,
    videoMaxSampleIntervalSec: 4.0,
    videoMaxFramesPerAsset: 24,
    restrictCuratorActionsToAdmins: false,
    curatorGroupsText: 'administrators, dam-administrators',
    awsGovernanceAcknowledged: false,
    awsGovernanceAcknowledgedAt: null
  });
  const [isAdmin, setIsAdmin] = useState(false);
  const [canManageGroups, setCanManageGroups] = useState(true);
  const [processingProfiles, setProcessingProfiles] = useState([
    {
      name: 'Face Recognition',
      path: '/conf/global/settings/dam/processing/face-recognition'
    }
  ]);

  const [loading, setLoading] = useState(true);
  const [filterMode, setFilterMode] = useState('all'); // 'all' | 'named' | 'unnamed'
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [selectedGroupId, setSelectedGroupId] = useState(null);
  const [bulkMergeMode, setBulkMergeMode] = useState(false);
  const [selectedGroupIdsForMerge, setSelectedGroupIdsForMerge] = useState([]);
  const [mergeTargetGroupId, setMergeTargetGroupId] = useState('');

  // Active Group Detail Drawer state
  const [groupNameInput, setGroupNameInput] = useState('');
  const [selectedFaceIds, setSelectedFaceIds] = useState([]);
  const [splitNewGroupName, setSplitNewGroupName] = useState('');
  const [moveTargetGroupId, setMoveTargetGroupId] = useState('');

  // Visual DAM Browser state (defaults to the current folder in AEM Assets View)
  const [currentFolderPath, setCurrentFolderPath] = useState(() => {
    const hash = window.location.hash || '';
    const qIdx = hash.indexOf('?');
    const sp = new URLSearchParams(qIdx >= 0 ? hash.slice(qIdx + 1) : window.location.search);
    if (sp.get('folderPath')) return sp.get('folderPath');
    try {
      const stored = JSON.parse(localStorage.getItem(STORAGE_KEY_CTX) || '{}');
      if (stored.folderPath) return stored.folderPath;
      if (stored.assetPath && stored.assetPath.startsWith('/content/dam')) {
        return /\.[a-z0-9]+$/i.test(stored.assetPath)
          ? stored.assetPath.slice(0, stored.assetPath.lastIndexOf('/')) || '/content/dam'
          : stored.assetPath;
      }
    } catch (e) {
      // ignore
    }
    return '/content/dam';
  });
  const [folderContents, setFolderContents] = useState({
    folderPath: '/content/dam',
    folderTitle: 'Assets',
    folders: [],
    assets: []
  });
  const [browsingFolder, setBrowsingFolder] = useState(false);
  const [scanResult, setScanResult] = useState(null);
  const [rescanExisting, setRescanExisting] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState(null);
  const [scanningAssetPath, setScanningAssetPath] = useState(null);

  const [banner, setBanner] = useState(null);

  // Guards against out-of-order responses (fast typing / paging / switching groups)
  const groupsRequestRef = useRef(0);
  const selectedGroupIdRef = useRef(selectedGroupId);
  selectedGroupIdRef.current = selectedGroupId;
  const lastLoadedGroupIdRef = useRef(null);

  // Filter or search changes always start from the first page. The page reset happens in the
  // same update so only one request is sent.
  const debouncedQueryRef = useRef('');
  useEffect(() => {
    const next = searchQuery.trim();
    const t = setTimeout(() => {
      if (next === debouncedQueryRef.current) return;
      debouncedQueryRef.current = next;
      unstable_batchedUpdates(() => {
        setDebouncedQuery(next);
        setGroupOffset(0);
      });
    }, 300);
    return () => clearTimeout(t);
  }, [searchQuery]);

  const handleFilterChange = (key) => {
    setFilterMode(key);
    setGroupOffset(0);
  };

  const loadGroupsPage = useCallback(async () => {
    if (!hostContext.hostResolved) return;
    const requestId = ++groupsRequestRef.current;
    setLoading(true);
    try {
      const res = await api.listGroups(hostContext, {
        offset: groupOffset,
        limit: GROUP_PAGE_SIZE,
        filter: filterMode,
        query: debouncedQuery
      });
      if (requestId !== groupsRequestRef.current) return;
      const loaded = res.groups || [];
      // Deleting/merging can leave us past the last page
      if (loaded.length === 0 && groupOffset > 0 && res.matchedCount > 0) {
        setGroupOffset(Math.max(0, Math.floor((res.matchedCount - 1) / GROUP_PAGE_SIZE) * GROUP_PAGE_SIZE));
        return;
      }
      setGroups(loaded);
      if (res.aemHost) setServerAemHost(res.aemHost);
      if (typeof res.canManageGroups === 'boolean') {
        setCanManageGroups(res.canManageGroups);
      }
      setStats({
        totalGroups: res.totalGroups || 0,
        namedCount: res.namedCount || 0,
        unnamedCount: res.unnamedCount || 0,
        matchedCount: res.matchedCount ?? loaded.length,
        hasMore: Boolean(res.hasMore),
        totalFaces: res.totalFaces || 0,
        totalAssets: res.totalAssets || 0
      });
    } catch (err) {
      if (requestId === groupsRequestRef.current) {
        setBanner({ type: 'negative', text: err.message });
      }
    } finally {
      if (requestId === groupsRequestRef.current) setLoading(false);
    }
  }, [hostContext, groupOffset, filterMode, debouncedQuery]);

  const loadActiveGroup = useCallback(async () => {
    if (!hostContext.hostResolved) return;
    const requestedId = selectedGroupId;
    if (!requestedId) {
      setActiveGroup(null);
      setActiveGroupHasMoreFaces(false);
      lastLoadedGroupIdRef.current = null;
      return;
    }
    try {
      const res = await api.getGroup(requestedId, hostContext, {
        faceOffset: 0,
        faceLimit: GROUP_FACES_PAGE_SIZE
      });
      if (selectedGroupIdRef.current !== requestedId) return;
      setActiveGroup(res.group);
      setActiveGroupHasMoreFaces(Boolean(res.hasMoreFaces));
      if (lastLoadedGroupIdRef.current !== requestedId) {
        setGroupNameInput(res.group.name || '');
        lastLoadedGroupIdRef.current = requestedId;
      }
    } catch (err) {
      if (err.status === 404) {
        // Group was merged away or emptied; clear the selection only if it is still current
        setSelectedGroupId((cur) => (cur === requestedId ? null : cur));
        if (selectedGroupIdRef.current === requestedId) setActiveGroup(null);
      } else if (selectedGroupIdRef.current === requestedId) {
        setBanner({ type: 'negative', text: err.message });
      }
    }
  }, [hostContext, selectedGroupId]);

  const loadGroupOptions = useCallback(async () => {
    if (!hostContext.hostResolved) return;
    try {
      const res = await api.listGroupOptions(hostContext);
      setGroupOptions(res.options || []);
    } catch (err) {
      setBanner({ type: 'negative', text: err.message });
    }
  }, [hostContext]);

  const loadSettings = useCallback(async () => {
    if (!hostContext.hostResolved) return;
    try {
      const settingsRes = await api.getSettings(hostContext);
      if (typeof settingsRes.isAdmin === 'boolean') {
        setIsAdmin(settingsRes.isAdmin);
      }
      if (typeof settingsRes.canManageGroups === 'boolean') {
        setCanManageGroups(settingsRes.canManageGroups);
      }
      if (Array.isArray(settingsRes.processingProfiles) && settingsRes.processingProfiles.length > 0) {
        setProcessingProfiles(settingsRes.processingProfiles);
      }
      if (settingsRes.settings) {
        setSettings((prev) => ({
          ...prev,
          ...settingsRes.settings,
          awsSecretAccessKey: '',
          enabledFoldersText: (settingsRes.settings.enabledFolders || ['/content/dam']).join('\n'),
          allowedImageTypesText: (settingsRes.settings.allowedImageTypes || []).join(', '),
          allowedVideoTypesText: (
            settingsRes.settings.allowedVideoTypes || ['video/mp4', 'video/quicktime', 'video/webm']
          ).join(', '),
          curatorGroupsText: (
            settingsRes.settings.curatorGroups || ['administrators', 'dam-administrators']
          ).join(', ')
        }));
      }
    } catch (err) {
      setBanner({ type: 'negative', text: err.message });
    }
  }, [hostContext]);

  useEffect(() => {
    loadGroupsPage();
  }, [loadGroupsPage]);

  useEffect(() => {
    loadActiveGroup();
  }, [loadActiveGroup]);

  useEffect(() => {
    loadGroupOptions();
    loadSettings();
  }, [loadGroupOptions, loadSettings]);

  /** Refreshes everything after a change (rename, split, merge, scan, settings). */
  const loadAll = useCallback(
    () => Promise.all([loadGroupsPage(), loadActiveGroup(), loadGroupOptions(), loadSettings()]),
    [loadGroupsPage, loadActiveGroup, loadGroupOptions, loadSettings]
  );

  const handleLoadMoreFaces = async () => {
    if (!activeGroup) return;
    const requestedId = activeGroup.groupId;
    setLoadingMoreFaces(true);
    try {
      const res = await api.getGroup(requestedId, hostContext, {
        faceOffset: activeGroup.faces.length,
        faceLimit: GROUP_FACES_PAGE_SIZE
      });
      if (selectedGroupIdRef.current !== requestedId) return;
      setActiveGroup((prev) =>
        prev && prev.groupId === requestedId
          ? { ...res.group, faces: [...prev.faces, ...(res.group.faces || [])] }
          : prev
      );
      setActiveGroupHasMoreFaces(Boolean(res.hasMoreFaces));
    } catch (err) {
      setBanner({ type: 'negative', text: err.message });
    } finally {
      setLoadingMoreFaces(false);
    }
  };

  const handleSelectGroupForDetail = (grp) => {
    if (grp.groupId !== selectedGroupId) {
      setActiveGroup(null);
      setActiveGroupHasMoreFaces(false);
    }
    setSelectedGroupId(grp.groupId);
    setGroupNameInput(grp.name || '');
    lastLoadedGroupIdRef.current = grp.groupId;
    setSelectedFaceIds([]);
    setSplitNewGroupName('');
    setMoveTargetGroupId('');
  };

  const handleRenameActiveGroup = async () => {
    if (!activeGroup) return;
    try {
      const res = await api.renameGroup(activeGroup.groupId, groupNameInput, hostContext);
      await loadAll();
      setBanner(resultBanner(`Saved name "${res.group.displayName}" and updated ${settings.metadataProperty} across ${res.syncedAssetCount} asset(s).`, res));
    } catch (err) {
      setBanner({ type: 'negative', text: err.message });
    }
  };

  const handleSplitSelectedFaces = async () => {
    if (selectedFaceIds.length === 0) return;
    try {
      const res = await api.splitFaces(selectedFaceIds, splitNewGroupName, hostContext);
      setSelectedFaceIds([]);
      setSplitNewGroupName('');
      await loadAll();
      setSelectedGroupId(res.newGroup.groupId);
      setGroupNameInput(res.newGroup.name || '');
      setBanner(resultBanner(`Split ${res.newGroup.faceCount} face(s) into new group "${res.newGroup.displayName}" and updated AEM metadata.`, res));
    } catch (err) {
      setBanner({ type: 'negative', text: err.message });
    }
  };

  const handleMoveSelectedFaces = async () => {
    if (selectedFaceIds.length === 0 || !moveTargetGroupId) return;
    try {
      const res = await api.moveFaces(selectedFaceIds, moveTargetGroupId, hostContext);
      setSelectedFaceIds([]);
      setMoveTargetGroupId('');
      await loadAll();
      setBanner(resultBanner(`Moved face(s) into "${res.targetGroup.displayName}" and recomputed AEM metadata.`, res));
    } catch (err) {
      setBanner({ type: 'negative', text: err.message });
    }
  };

  const handleMergeGroups = async (sourceIds, targetId) => {
    if (!targetId || !sourceIds.length) return;
    try {
      const res = await api.mergeGroups(sourceIds, targetId, hostContext);
      setSelectedGroupIdsForMerge([]);
      setMergeTargetGroupId('');
      setSelectedGroupId(targetId);
      await loadAll();
      setBanner(resultBanner(`Combined ${res.movedFaceCount} face(s) into "${res.targetGroup.displayName}" and synced ${res.syncedAssetCount} asset(s).`, res));
    } catch (err) {
      setBanner({ type: 'negative', text: err.message });
    }
  };

  const handleDeleteActiveGroup = async () => {
    if (!activeGroup) return;
    const groupIdToDelete = activeGroup.groupId;
    try {
      const res = await api.deleteGroup(groupIdToDelete, hostContext);
      setSelectedGroupId(null);
      setActiveGroup(null);
      setSelectedFaceIds([]);
      setSelectedGroupIdsForMerge((prev) => prev.filter((id) => id !== groupIdToDelete));
      await loadAll();
      setBanner(
        resultBanner(
          `Deleted group "${res.deletedDisplayName}" (${res.deletedFaceCount} face(s)) from AWS Rekognition and synced ${res.syncedAssetCount} asset(s).`,
          res
        )
      );
    } catch (err) {
      setBanner({ type: 'negative', text: err.message });
    }
  };

  const handleSaveSettings = async () => {
    try {
      const payload = {
        ...settings,
        allowedImageTypes: settings.allowedImageTypesText
          .split(/[\s,]+/)
          .map((t) => t.trim())
          .filter(Boolean),
        minImageSize: Number(settings.minImageSize),
        enableVideoFaceRecognition: Boolean(settings.enableVideoFaceRecognition),
        enableLicenseSuggestions: Boolean(settings.enableLicenseSuggestions),
        allowedVideoTypes: (settings.allowedVideoTypesText || '')
          .split(/[\s,]+/)
          .map((t) => t.trim())
          .filter(Boolean),
        videoSceneThreshold: Number(settings.videoSceneThreshold),
        videoShotOffsetSec: Number(settings.videoShotOffsetSec),
        videoMaxSampleIntervalSec: Number(settings.videoMaxSampleIntervalSec),
        videoMaxFramesPerAsset: Number(settings.videoMaxFramesPerAsset),
        restrictCuratorActionsToAdmins: Boolean(settings.restrictCuratorActionsToAdmins),
        awsGovernanceAcknowledged: Boolean(settings.awsGovernanceAcknowledged),
        curatorGroups: (settings.curatorGroupsText || '')
          .split(',')
          .map((g) => g.trim())
          .filter(Boolean),
        enabledFolders: settings.enabledFoldersText
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean)
      };
      const res = await api.saveSettings(payload, hostContext);
      let totalResynced = res.resyncedAssets || 0;
      if (res.hasMoreToSync) {
        const rest = await api.resyncAllAssets(hostContext);
        totalResynced += rest.syncedAssetCount || 0;
      }
      await loadAll();
      setBanner({
        type: 'positive',
        text: `Settings saved. ${
          totalResynced
            ? `Re-synced ${settings.metadataProperty} across ${totalResynced} asset(s).`
            : ''
        }`
      });
    } catch (err) {
      setBanner({ type: 'negative', text: err.message });
    }
  };

  const handleTestAwsConnection = async () => {
    try {
      const res = await api.testConnection(settings, hostContext);
      setBanner({
        type: 'positive',
        text: `AWS Rekognition connected! Collection "${res.collectionId}" is ready (${res.faceCount} indexed faces, ${res.userCount} user groups).`
      });
    } catch (err) {
      setBanner({ type: 'negative', text: err.message });
    }
  };

  const handleRunFolderScan = async () => {
    setScanning(true);
    setScanProgress(null);
    setScanResult(null);
    try {
      const res = await api.scanFolder(
        currentFolderPath,
        hostContext,
        (prog) => setScanProgress(prog),
        { rescan: rescanExisting }
      );
      setScanResult(res);
      await loadAll();
      const summaryText = res.summary
        ? describeScanSummary(res.summary)
        : `${res.totalAssets} asset(s) processed.`;
      setBanner(resultBanner(`Folder scan complete for ${res.folderPath}. ${summaryText}`, res));
    } catch (err) {
      setBanner({ type: 'negative', text: err.message });
    } finally {
      setScanning(false);
      setScanProgress(null);
    }
  };

  return (
    <View padding="size-300" maxWidth="1280px" marginX="auto">
      <Flex direction="column" gap="size-250">
        {/* Sticky Top Navigation Header (stays visible when scrolling) */}
        <div
          style={{
            position: 'sticky',
            top: 0,
            zIndex: 50,
            background: '#ffffff',
            paddingTop: 8,
            paddingBottom: 12,
            borderBottom: '1px solid #e2e8f0'
          }}
        >
        <Flex justifyContent="space-between" alignItems="center" wrap gap="size-150">
          <View>
            <Heading level={1} margin={0}>
              AEM Facial Recognition & Group Management
            </Heading>
            <Text UNSAFE_style={{ color: '#475569' }}>
              Manage AWS Rekognition Face Groups, split or combine faces, and control{' '}
              <code>{settings.metadataProperty}</code> asset metadata
            </Text>
          </View>
          <Flex gap="size-100">
            <Button
              variant="primary"
              onPress={handleRunFolderScan}
              isDisabled={scanning || !settings.awsGovernanceAcknowledged}
            >
              {scanning
                ? scanProgress
                  ? `Scanning Folder (${scanProgress.completed}/${scanProgress.total})...`
                  : 'Scanning Current Folder...'
                : 'Scan Current Folder'}
            </Button>
            <Checkbox isSelected={rescanExisting} onChange={setRescanExisting} isDisabled={scanning}>
              <span style={{ fontSize: 12 }}>Include already-scanned images</span>
            </Checkbox>
            {guestConnection ? (
              <Button
                variant="secondary"
                onPress={() => guestConnection.host?.modal?.closeDialog?.()}
              >
                Close
              </Button>
            ) : (
              <Button
                variant="secondary"
                onPress={() => navigate('/face-recognition-panel')}
              >
                Open Asset Details Side Panel
              </Button>
            )}
          </Flex>
        </Flex>
        </div>

        {!settings.awsGovernanceAcknowledged && (
          <View
            padding="size-150"
            borderRadius="medium"
            backgroundColor="notice"
            UNSAFE_style={{
              backgroundColor: '#fffbeb',
              border: '1px solid #fcd34d'
            }}
          >
            <Text UNSAFE_style={{ color: '#92400e', fontSize: 13 }}>
              Facial recognition scanning is paused until an AEM Administrator confirms the
              Third-Party Processing, Biometric Data & Demo-Use Notice in the BYOK AWS
              Rekognition & Metadata Settings tab.
            </Text>
          </View>
        )}

        {banner && (
          <View
            padding="size-150"
            borderRadius="small"
            UNSAFE_style={{
              background: banner.type === 'negative' ? '#fef2f2' : '#f0fdf4',
              border: `1px solid ${banner.type === 'negative' ? '#fecaca' : '#bbf7d0'}`,
              color: banner.type === 'negative' ? '#991b1b' : '#166534',
              fontWeight: 500
            }}
          >
            {banner.text}
          </View>
        )}

        {/* Compact Summary Pill Bar */}
        <Flex
          gap="size-150"
          wrap
          alignItems="center"
          UNSAFE_style={{
            background: '#f8fafc',
            border: '1px solid #e2e8f0',
            borderRadius: 8,
            padding: '8px 14px',
            fontSize: 12,
            color: '#334155'
          }}
        >
          <span>
            <strong>{stats.totalGroups}</strong> Groups ({stats.namedCount} named,{' '}
            {stats.unnamedCount} placeholders)
          </span>
          <span style={{ color: '#cbd5e1' }}>•</span>
          <span>
            <strong>{stats.totalFaces}</strong> Faces
          </span>
          <span style={{ color: '#cbd5e1' }}>•</span>
          <span>
            <strong>{stats.totalAssets}</strong> Assets
          </span>
          <span style={{ color: '#cbd5e1' }}>•</span>
          <span>
            Placeholders in <code>{settings.metadataProperty}</code>:{' '}
            <strong>
              {settings.includeUnnamedInMetadata ? 'Shown' : 'Hidden until named'}
            </strong>
          </span>
        </Flex>

        {/* Main Workspace Tabs */}
        <Tabs aria-label="Face Recognition Admin Tabs">
          <TabList>
            <Item key="groups">Face Groups & Split / Merge Manager</Item>
            {isAdmin && (
              <Item key="settings">BYOK AWS Rekognition & Metadata Settings</Item>
            )}
          </TabList>

          <TabPanels marginTop="size-250">
            {/* ============================================================ */}
            {/* TAB 1: FACE GROUPS & SPLIT / MERGE MANAGER                   */}
            {/* ============================================================ */}
            <Item key="groups">
              <Flex gap="size-300" alignItems="start" wrap>
                {/* Left Column: Face Groups Grid */}
                <View flex="3" minWidth="480px">
                  <Flex direction="column" gap="size-200">
                    {/* Filter & Bulk Merge Bar */}
                    <Well>
                      <Flex
                        justifyContent="space-between"
                        alignItems="end"
                        wrap
                        gap="size-150"
                      >
                        <Flex gap="size-100" alignItems="end" wrap>
                          <Picker
                            label="Filter Groups"
                            selectedKey={filterMode}
                            onSelectionChange={handleFilterChange}
                            width="size-2000"
                          >
                            <Item key="all" textValue={`All Groups (${stats.totalGroups})`}>
                              {`All Groups (${stats.totalGroups})`}
                            </Item>
                            <Item key="named" textValue={`Named People (${stats.namedCount})`}>
                              {`Named People (${stats.namedCount})`}
                            </Item>
                            <Item
                              key="unnamed"
                              textValue={`Unnamed Placeholders (${stats.unnamedCount})`}
                            >
                              {`Unnamed Placeholders (${stats.unnamedCount})`}
                            </Item>
                          </Picker>
                          <TextField
                            label="Search by Name or ID"
                            value={searchQuery}
                            onChange={setSearchQuery}
                            width="size-2400"
                          />
                          {canManageGroups && (
                            <Switch
                              isSelected={bulkMergeMode}
                              onChange={(val) => {
                                setBulkMergeMode(val);
                                if (!val) {
                                  setSelectedGroupIdsForMerge([]);
                                  setMergeTargetGroupId('');
                                }
                              }}
                            >
                              Bulk Merge Mode
                            </Switch>
                          )}
                        </Flex>

                        {/* Bulk Combine / Merge Selected Groups */}
                        {canManageGroups && bulkMergeMode && selectedGroupIdsForMerge.length >= 2 && (
                          <Flex gap="size-100" alignItems="end">
                            <Picker
                              label={`Combine ${selectedGroupIdsForMerge.length} checked groups into:`}
                              selectedKey={mergeTargetGroupId}
                              onSelectionChange={setMergeTargetGroupId}
                              width="size-2400"
                            >
                              {groupOptions
                                .filter((g) => selectedGroupIdsForMerge.includes(g.groupId))
                                .map((g) =>
                                  renderGroupPickerItem(g, { includeFaceCount: false })
                                )}
                            </Picker>
                            <Button
                              variant="cta"
                              isDisabled={!mergeTargetGroupId}
                              onPress={() =>
                                handleMergeGroups(
                                  selectedGroupIdsForMerge.filter(
                                    (id) => id !== mergeTargetGroupId
                                  ),
                                  mergeTargetGroupId
                                )
                              }
                            >
                              Merge Groups
                            </Button>
                          </Flex>
                        )}
                      </Flex>
                    </Well>

                    {/* Face Groups Grid */}
                    {loading ? (
                      <Flex justifyContent="center" paddingY="size-400">
                        <ProgressCircle aria-label="Loading groups..." isIndeterminate />
                      </Flex>
                    ) : groups.length === 0 && stats.totalGroups > 0 ? (
                      <Well>
                        <Text UNSAFE_style={{ color: '#475569' }}>
                          No face groups match this filter or search.
                        </Text>
                      </Well>
                    ) : groups.length === 0 ? (
                      <Well>
                        <Flex direction="column" gap="size-150" alignItems="start">
                          <Heading level={3} margin={0}>
                            No Face Groups Indexed Yet
                          </Heading>
                          <Text UNSAFE_style={{ color: '#475569' }}>
                            Select one or more assets in AEM Assets View and click{' '}
                            <strong>Recognize Faces</strong> in the bottom action bar, upload
                            images to a folder with the <strong>Face Recognition</strong>{' '}
                            Processing Profile enabled, or click{' '}
                            <strong>Scan Current Folder</strong> above.
                          </Text>
                        </Flex>
                      </Well>
                    ) : (
                      <div
                        style={{
                          display: 'grid',
                          gridTemplateColumns: 'repeat(auto-fill, minmax(210px, 1fr))',
                          gap: 16
                        }}
                      >
                        {groups.map((grp) => {
                          const isSelected = grp.groupId === selectedGroupId;
                          const isCheckedForMerge = selectedGroupIdsForMerge.includes(
                            grp.groupId
                          );
                          return (
                            <div
                              key={grp.groupId}
                              onClick={() => handleSelectGroupForDetail(grp)}
                              style={{
                                border: isSelected
                                  ? '2px solid #0284c7'
                                  : '1px solid #cbd5e1',
                                borderRadius: 12,
                                padding: 14,
                                background: isSelected ? '#f0f9ff' : '#ffffff',
                                cursor: 'pointer',
                                boxShadow: '0 1px 2px rgba(0,0,0,0.04)'
                              }}
                            >
                              <Flex justifyContent="space-between" alignItems="start">
                                {canManageGroups && bulkMergeMode ? (
                                  <Checkbox
                                    isSelected={isCheckedForMerge}
                                    onChange={(checked) => {
                                      setSelectedGroupIdsForMerge((prev) =>
                                        checked
                                          ? [...prev, grp.groupId]
                                          : prev.filter((id) => id !== grp.groupId)
                                      );
                                    }}
                                  >
                                    <span style={{ fontSize: 11, color: '#64748b' }}>
                                      Select to Merge
                                    </span>
                                  </Checkbox>
                                ) : (
                                  <span />
                                )}
                                <span
                                  title={`Group ID: ${grp.groupId}`}
                                  style={{
                                    fontSize: 10,
                                    padding: '2px 7px',
                                    borderRadius: 999,
                                    fontWeight: 600,
                                    background: grp.isNamed ? '#dcfce7' : '#fef3c7',
                                    color: grp.isNamed ? '#166534' : '#92400e'
                                  }}
                                >
                                  {grp.isNamed ? 'Named' : 'Placeholder'}
                                </span>
                              </Flex>

                              <Flex
                                direction="column"
                                alignItems="center"
                                gap="size-100"
                                marginTop="size-100"
                              >
                                <img
                                  src={grp.coverAvatarDataUrl}
                                  alt={grp.displayName}
                                  style={{
                                    width: 88,
                                    height: 88,
                                    borderRadius: '50%',
                                    objectFit: 'cover',
                                    border: '3px solid #e2e8f0'
                                  }}
                                />
                                <Text
                                  UNSAFE_style={{
                                    fontWeight: 700,
                                    fontSize: 15,
                                    color: '#0f172a',
                                    textAlign: 'center'
                                  }}
                                >
                                  {grp.displayName}
                                </Text>
                                <Text UNSAFE_style={{ fontSize: 12, color: '#475569' }}>
                                  {grp.faceCount} face(s) • {grp.assetCount} asset(s)
                                </Text>
                              </Flex>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {/* Pagination */}
                    {!loading && stats.matchedCount > GROUP_PAGE_SIZE && (
                      <Flex justifyContent="space-between" alignItems="center">
                        <Text UNSAFE_style={{ fontSize: 12, color: '#475569' }}>
                          Showing {groupOffset + 1}–{groupOffset + groups.length} of{' '}
                          {stats.matchedCount} group(s)
                        </Text>
                        <Flex gap="size-100">
                          <Button
                            variant="secondary"
                            isDisabled={groupOffset === 0}
                            onPress={() => setGroupOffset(Math.max(0, groupOffset - GROUP_PAGE_SIZE))}
                          >
                            Previous
                          </Button>
                          <Button
                            variant="secondary"
                            isDisabled={!stats.hasMore}
                            onPress={() => setGroupOffset(groupOffset + GROUP_PAGE_SIZE)}
                          >
                            Next
                          </Button>
                        </Flex>
                      </Flex>
                    )}
                  </Flex>
                </View>

                {/* Right Column: Sticky Selected Group Inspector (follows scroll) */}
                <div
                  style={{
                    flex: 2,
                    minWidth: 380,
                    position: 'sticky',
                    top: 72,
                    maxHeight: 'calc(100vh - 90px)',
                    overflowY: 'auto'
                  }}
                >
                  <Well>
                    {!activeGroup && selectedGroupId ? (
                      <Flex justifyContent="center" paddingY="size-400">
                        <ProgressCircle aria-label="Loading group..." isIndeterminate />
                      </Flex>
                    ) : !activeGroup ? (
                      <Flex direction="column" gap="size-100" paddingY="size-300">
                        <Heading level={3} margin={0}>
                          Select a Face Group
                        </Heading>
                        <Text UNSAFE_style={{ color: '#475569' }}>
                          Click any Face Group card on the left to name the person, inspect
                          all individual face avatars inside that group, remove/split a
                          misgrouped face into its own group, or combine groups.
                        </Text>
                      </Flex>
                    ) : (
                      <Flex direction="column" gap="size-200">
                        <Flex justifyContent="space-between" alignItems="center" wrap gap="size-100">
                          <Heading
                            level={3}
                            margin={0}
                            UNSAFE_style={{ cursor: 'default' }}
                          >
                            <span title={`Group ID: ${activeGroup.groupId}`}>
                              Manage Group: {activeGroup.displayName}
                            </span>
                          </Heading>
                          <Flex alignItems="center" gap="size-100">
                            {canManageGroups ? (
                              <DialogTrigger>
                                <ActionButton isQuiet>
                                  <span style={{ color: '#dc2626', fontSize: 12, fontWeight: 600 }}>
                                    Delete Group
                                  </span>
                                </ActionButton>
                                <AlertDialog
                                  variant="destructive"
                                  title={`Delete "${activeGroup.displayName}"?`}
                                  primaryActionLabel="Delete Group"
                                  cancelLabel="Cancel"
                                  onPrimaryAction={() => {
                                    setTimeout(() => {
                                      handleDeleteActiveGroup();
                                    }, 0);
                                  }}
                                >
                                  Permanently remove &quot;{activeGroup.displayName}&quot; (
                                  {activeGroup.faceCount} face(s)), delete its vectors from AWS
                                  Rekognition, delete its cropped avatars, and remove it from{' '}
                                  <code>{settings.metadataProperty}</code> on {activeGroup.assetCount}{' '}
                                  asset(s)?
                                </AlertDialog>
                              </DialogTrigger>
                            ) : (
                              <Badge variant="neutral">Read-Only View</Badge>
                            )}
                          </Flex>
                        </Flex>

                        {/* 1. Name / Rename Group */}
                        {canManageGroups && (
                          <Flex gap="size-100" alignItems="end">
                            <TextField
                              label={`Person Name (synced to ${settings.metadataProperty} on ${activeGroup.assetCount} asset(s))`}
                              value={groupNameInput}
                              onChange={setGroupNameInput}
                              width="100%"
                            />
                            <Button variant="cta" onPress={handleRenameActiveGroup}>
                              Save Name
                            </Button>
                          </Flex>
                        )}

                        {/* 2. Combine Entire Group Into Another Group */}
                        {canManageGroups && groupOptions.length > 1 && (
                          <Flex gap="size-100" alignItems="end">
                            <Picker
                              label="Combine this entire group into another group:"
                              width="100%"
                              onSelectionChange={(targetId) =>
                                handleMergeGroups([activeGroup.groupId], targetId)
                              }
                            >
                              {groupOptions
                                .filter((g) => g.groupId !== activeGroup.groupId)
                                .map((g) => renderGroupPickerItem(g))}
                            </Picker>
                          </Flex>
                        )}

                        <Divider size="S" />

                        {/* 3. Individual Faces in Group (Select to Split or Reassign) */}
                        <Flex justifyContent="space-between" alignItems="center">
                          <Text UNSAFE_style={{ fontWeight: 700, fontSize: 13 }}>
                            Faces in this Group ({activeGroup.faceCount})
                          </Text>
                          <Text UNSAFE_style={{ fontSize: 11, color: '#64748b' }}>
                            {canManageGroups
                              ? 'Check face(s) below to remove/split or move'
                              : `${activeGroup.assetCount} asset(s)`}
                          </Text>
                        </Flex>

                        <div
                          style={{
                            display: 'grid',
                            gridTemplateColumns: 'repeat(auto-fill, minmax(145px, 1fr))',
                            gap: 12
                          }}
                        >
                          {activeGroup.faces.map((face) => {
                            const isFaceSelected = canManageGroups && selectedFaceIds.includes(face.faceId);
                            return (
                              <div
                                key={face.faceId}
                                onClick={() => {
                                  if (!canManageGroups) return;
                                  setSelectedFaceIds((prev) =>
                                    prev.includes(face.faceId)
                                      ? prev.filter((id) => id !== face.faceId)
                                      : [...prev, face.faceId]
                                  );
                                }}
                                style={{
                                  border: isFaceSelected
                                    ? '2px solid #0284c7'
                                    : '1px solid #cbd5e1',
                                  borderRadius: 10,
                                  padding: 10,
                                  background: isFaceSelected ? '#e0f2fe' : '#ffffff',
                                  cursor: 'pointer'
                                }}
                              >
                                <Flex direction="column" alignItems="center" gap="size-75">
                                  <img
                                    src={face.avatarDataUrl}
                                    alt={face.faceId}
                                    title={`Face ID: ${face.faceId} • Detection confidence: ${face.confidence}%`}
                                    style={{
                                      width: 72,
                                      height: 72,
                                      borderRadius: 10,
                                      objectFit: 'cover'
                                    }}
                                  />
                                  <span
                                    style={{
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      justifyContent: 'center',
                                      gap: 4,
                                      maxWidth: '100%'
                                    }}
                                  >
                                    <Text
                                      UNSAFE_style={{
                                        fontSize: 11,
                                        fontWeight: 600,
                                        color: '#1e293b',
                                        textAlign: 'center',
                                        wordBreak: 'break-all'
                                      }}
                                    >
                                      {face.assetTitle}
                                    </Text>
                                    {(() => {
                                      const primaryTs =
                                        face.timestampSec !== undefined &&
                                        face.timestampSec !== null &&
                                        Number.isFinite(Number(face.timestampSec))
                                          ? Number(face.timestampSec)
                                          : null;
                                      const detailUrl = buildAssetDetailUrl(
                                        face.assetPath,
                                        hostContext,
                                        serverAemHost,
                                        { timestampSec: primaryTs }
                                      );
                                      if (!detailUrl) return null;
                                      return (
                                        <a
                                          href={detailUrl}
                                          target="_blank"
                                          rel="noopener noreferrer"
                                          aria-label={`Open ${face.assetTitle} in new tab`}
                                          title={
                                            primaryTs !== null
                                              ? `Open ${face.assetTitle} at ${formatVideoTimestamp(primaryTs)} in new tab`
                                              : `Open ${face.assetTitle} detail page in new tab`
                                          }
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            if (primaryTs !== null) {
                                              broadcastPendingVideoSeek(face.assetPath, primaryTs);
                                            }
                                          }}
                                          style={{
                                            display: 'inline-flex',
                                            alignItems: 'center',
                                            color: '#0284c7',
                                            textDecoration: 'none',
                                            flexShrink: 0,
                                            padding: 2
                                          }}
                                        >
                                          <svg
                                            width="12"
                                            height="12"
                                            viewBox="0 0 24 24"
                                            fill="none"
                                            stroke="currentColor"
                                            strokeWidth="2.2"
                                            strokeLinecap="round"
                                            strokeLinejoin="round"
                                          >
                                            <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
                                            <polyline points="15 3 21 3 21 9" />
                                            <line x1="10" y1="14" x2="21" y2="3" />
                                          </svg>
                                        </a>
                                      );
                                    })()}
                                  </span>
                                  {(() => {
                                    const times =
                                      Array.isArray(face.timestampsSec) && face.timestampsSec.length > 0
                                        ? face.timestampsSec
                                        : face.timestampSec !== undefined &&
                                          face.timestampSec !== null &&
                                          Number.isFinite(Number(face.timestampSec))
                                        ? [Number(face.timestampSec)]
                                        : [];
                                    if (times.length === 0) return null;
                                    return (
                                      <span
                                        style={{
                                          fontSize: 10,
                                          background: '#e0f2fe',
                                          color: '#0369a1',
                                          padding: '1px 6px',
                                          borderRadius: 999,
                                          fontWeight: 600,
                                          textAlign: 'center'
                                        }}
                                        title={`Video scene timestamps: ${times.map((t) => formatVideoTimestamp(t)).join(', ')}`}
                                      >
                                        🎬 {times.slice(0, 3).map((t) => formatVideoTimestamp(t)).join(', ')}
                                        {times.length > 3 ? ` +${times.length - 3}` : ''}
                                      </span>
                                    );
                                  })()}
                                  {canManageGroups && (
                                    <div onClick={(e) => e.stopPropagation()}>
                                      <Checkbox
                                        isSelected={isFaceSelected}
                                        onChange={(checked) =>
                                          setSelectedFaceIds((prev) =>
                                            checked
                                              ? prev.includes(face.faceId)
                                                ? prev
                                                : [...prev, face.faceId]
                                              : prev.filter((id) => id !== face.faceId)
                                          )
                                        }
                                      >
                                        <span style={{ fontSize: 11 }}>Select</span>
                                      </Checkbox>
                                    </div>
                                  )}
                                </Flex>
                              </div>
                            );
                          })}
                        </div>

                        {activeGroupHasMoreFaces && (
                          <Flex justifyContent="center">
                            <Button
                              variant="secondary"
                              isDisabled={loadingMoreFaces}
                              onPress={handleLoadMoreFaces}
                            >
                              {loadingMoreFaces
                                ? 'Loading...'
                                : `Load more faces (${activeGroup.faces.length} of ${activeGroup.faceCount})`}
                            </Button>
                          </Flex>
                        )}

                        {/* Actions when 1 or more faces are checked */}
                        {canManageGroups && selectedFaceIds.length > 0 && (
                          <View
                            backgroundColor="gray-100"
                            padding="size-150"
                            borderRadius="small"
                          >
                            <Flex direction="column" gap="size-150">
                              <Text UNSAFE_style={{ fontWeight: 700, fontSize: 13 }}>
                                Actions for {selectedFaceIds.length} Selected Face(s):
                              </Text>

                              {/* Option A: Remove from group & make its own group */}
                              <Flex gap="size-100" alignItems="end">
                                <TextField
                                  label="Split into a New Standalone Group (optional name):"
                                  value={splitNewGroupName}
                                  onChange={setSplitNewGroupName}
                                  width="100%"
                                />
                                <Button
                                  variant="primary"
                                  onPress={handleSplitSelectedFaces}
                                >
                                  Split to New Group
                                </Button>
                              </Flex>

                              {/* Option B: Move selected face(s) to another existing group */}
                              {groupOptions.length > 1 && (
                                <Flex gap="size-100" alignItems="end">
                                  <Picker
                                    label="Or combine selected face(s) into existing group:"
                                    selectedKey={moveTargetGroupId}
                                    onSelectionChange={setMoveTargetGroupId}
                                    width="100%"
                                  >
                                    {groupOptions
                                      .filter((g) => g.groupId !== activeGroup.groupId)
                                      .map((g) => renderGroupPickerItem(g))}
                                  </Picker>
                                  <Button
                                    variant="secondary"
                                    isDisabled={!moveTargetGroupId}
                                    onPress={handleMoveSelectedFaces}
                                  >
                                    Move Faces
                                  </Button>
                                </Flex>
                              )}
                            </Flex>
                          </View>
                        )}
                      </Flex>
                    )}
                  </Well>
                </div>
              </Flex>
            </Item>

            {/* ============================================================ */}
            {/* TAB 2: BYOK AWS REKOGNITION & METADATA SETTINGS (ADMIN ONLY) */}
            {/* ============================================================ */}
            {isAdmin && (
            <Item key="settings">
              <Flex direction="column" gap="size-300">
                <Flex gap="size-300" wrap>
                  {/* Customer BYOK AWS Rekognition Credentials */}
                  <Well flex="1" minWidth="400px">
                    <Flex direction="column" gap="size-200">
                      <Heading level={3} margin={0}>
                        Customer AWS Rekognition Credentials (BYOK)
                      </Heading>
                      <Text UNSAFE_style={{ color: '#475569', fontSize: 13 }}>
                        Supply your AWS account credentials or a Cross-Account IAM Role for
                        Rekognition Collections. Secrets are encrypted with per-tenant
                        HKDF AES-256-GCM at rest in App Builder storage and never returned in
                        plaintext.
                      </Text>

                      <Picker
                        label="AWS Authentication Method"
                        selectedKey={settings.awsAuthMode || 'accessKey'}
                        onSelectionChange={(key) =>
                          setSettings((s) => ({ ...s, awsAuthMode: String(key) }))
                        }
                        width="100%"
                      >
                        <Item key="accessKey">IAM Access Key ID & Secret Key (BYOK)</Item>
                        <Item key="iamRole">Cross-Account IAM Role (STS AssumeRole)</Item>
                      </Picker>

                      <TextField
                        label="AWS Region"
                        value={settings.awsRegion}
                        onChange={(v) => setSettings((s) => ({ ...s, awsRegion: v }))}
                        width="100%"
                      />

                      {settings.awsAuthMode === 'iamRole' && (
                        <>
                          <TextField
                            label="Cross-Account AWS IAM Role ARN"
                            value={settings.awsRoleArn || ''}
                            onChange={(v) => setSettings((s) => ({ ...s, awsRoleArn: v }))}
                            width="100%"
                          />
                          <TextField
                            label="IAM Role External ID (optional)"
                            value={settings.awsExternalId || ''}
                            onChange={(v) => setSettings((s) => ({ ...s, awsExternalId: v }))}
                            width="100%"
                          />
                        </>
                      )}

                      <TextField
                        label="AWS Access Key ID"
                        value={settings.awsAccessKeyId}
                        onChange={(v) => setSettings((s) => ({ ...s, awsAccessKeyId: v }))}
                        width="100%"
                      />

                      <TextField
                        label={`AWS Secret Access Key ${
                          settings.hasAwsSecretKey
                            ? `(Stored: ${settings.awsSecretKeyMasked})`
                            : '(Not set)'
                        }`}
                        type="password"
                        value={settings.awsSecretAccessKey}
                        onChange={(v) =>
                          setSettings((s) => ({ ...s, awsSecretAccessKey: v }))
                        }
                        width="100%"
                      />

                      <TextField
                        label="Rekognition Collection ID"
                        value={settings.collectionId}
                        onChange={(v) => setSettings((s) => ({ ...s, collectionId: v }))}
                        width="100%"
                      />

                      <TextField
                        label="Face Matching Similarity Threshold (%)"
                        value={String(settings.similarityThreshold)}
                        onChange={(v) =>
                          setSettings((s) => ({
                            ...s,
                            similarityThreshold: Number(v) || 85
                          }))
                        }
                        width="100%"
                      />

                      <View
                        padding="size-150"
                        borderWidth="thin"
                        borderColor="gray-400"
                        borderRadius="medium"
                        backgroundColor="gray-100"
                      >
                        <Flex direction="column" gap="size-100">
                          <Text UNSAFE_style={{ fontWeight: 600, fontSize: 13 }}>
                            Third-Party Processing, Biometric Data & Demo-Use Notice
                          </Text>
                          <Text UNSAFE_style={{ color: '#475569', fontSize: 12 }}>
                            Eligible DAM image renditions (and optional video frames) are sent to your
                            customer-owned AWS Rekognition account in the AWS region configured above.
                            AWS Rekognition stores biometric face vectors (not source images) in your
                            collection, and cropped thumbnails are stored in tenant-isolated App Builder
                            storage. Use Delete Group to erase an individual person across AWS Rekognition
                            and App Builder storage, or Clear All Data / AWS Console to purge the collection.
                            Intended for demonstration and customer-approved environments only; confirm legal,
                            privacy (GDPR Art. 9, BIPA, CCPA), and AWS account ownership approval before
                            enabling on production DAM folders.
                          </Text>
                          <Checkbox
                            isSelected={Boolean(settings.awsGovernanceAcknowledged)}
                            onChange={(val) =>
                              setSettings((s) => ({ ...s, awsGovernanceAcknowledged: val }))
                            }
                          >
                            I confirm this AWS account and region are customer-approved and that
                            biometric-data retention and deletion policies have been reviewed.
                          </Checkbox>
                        </Flex>
                      </View>

                      <View>
                        <ActionButton
                          onPress={handleTestAwsConnection}
                          isDisabled={!settings.awsGovernanceAcknowledged}
                        >
                          Test AWS Connection & Verify Collection
                        </ActionButton>
                      </View>
                    </Flex>
                  </Well>

                  {/* AEM Metadata & Processing Profile Rules */}
                  <Well flex="1" minWidth="400px">
                    <Flex direction="column" gap="size-200">
                      <Heading level={3} margin={0}>
                        AEM Metadata & Processing Profile Scope
                      </Heading>

                      <TextField
                        label="Target AEM Asset Metadata Property (multi-value String[])"
                        value={settings.metadataProperty}
                        onChange={(v) =>
                          setSettings((s) => ({ ...s, metadataProperty: v }))
                        }
                        width="100%"
                      />

                      <Switch
                        isSelected={Boolean(settings.enableSecondaryMetadataProperty)}
                        onChange={(val) =>
                          setSettings((s) => ({ ...s, enableSecondaryMetadataProperty: val }))
                        }
                      >
                        Also dual-write face names to <code>{settings.secondaryMetadataProperty || 'xdm:persona'}</code> (pre-indexed OOTB field for AEM Assets View Search Filters)
                      </Switch>
                      {settings.enableSecondaryMetadataProperty && (
                        <TextField
                          label="Secondary AEM Asset Metadata Property (multi-value String[])"
                          value={settings.secondaryMetadataProperty}
                          onChange={(v) =>
                            setSettings((s) => ({ ...s, secondaryMetadataProperty: v }))
                          }
                          width="100%"
                        />
                      )}

                      <Switch
                        isSelected={settings.includeUnnamedInMetadata}
                        onChange={(val) =>
                          setSettings((s) => ({ ...s, includeUnnamedInMetadata: val }))
                        }
                      >
                        Include unnamed placeholder labels (e.g. &quot;Person #3&quot;) in{' '}
                        <code>{settings.metadataProperty}</code>
                      </Switch>
                      <Text UNSAFE_style={{ fontSize: 12, color: '#64748b' }}>
                        When enabled, newly clustered groups appear as placeholder names (e.g.{' '}
                        <code>Person #3</code>) on the asset&apos;s{' '}
                        <code>{settings.metadataProperty}</code> property immediately. Turn off
                        to only write names to <code>{settings.metadataProperty}</code> after an
                        admin names the group.
                      </Text>

                      <Divider size="S" />

                      <Switch
                        isSelected={settings.requireProcessingProfile}
                        onChange={(val) =>
                          setSettings((s) => ({ ...s, requireProcessingProfile: val }))
                        }
                      >
                        Only auto-process uploads in folders with Face Recognition Processing
                        Profile enabled
                      </Switch>

                      <Picker
                        label="AEM Processing Profile Name"
                        selectedKey={settings.processingProfileName}
                        onSelectionChange={(val) =>
                          setSettings((s) => ({ ...s, processingProfileName: String(val) }))
                        }
                        width="100%"
                      >
                        {processingProfiles.map((p) => (
                          <Item key={p.name} textValue={p.name}>
                            {p.name}
                          </Item>
                        ))}
                      </Picker>

                      <Divider size="S" />

                      <Heading level={4} margin={0}>
                        AWS cost controls
                      </Heading>
                      <TextField
                        label="Image types to analyze (comma-separated)"
                        value={settings.allowedImageTypesText}
                        onChange={(v) => setSettings((s) => ({ ...s, allowedImageTypesText: v }))}
                        width="100%"
                      />
                      <TextField
                        label="Skip images smaller than (pixels, shorter side)"
                        value={String(settings.minImageSize ?? '')}
                        onChange={(v) => setSettings((s) => ({ ...s, minImageSize: v }))}
                        inputMode="numeric"
                        width="size-3000"
                      />
                      <Text UNSAFE_style={{ fontSize: 12, color: '#64748b' }}>
                        Other file types (PDFs, SVGs, GIFs...) and small images such as
                        logos and icons are never sent to AWS. Folder scans also skip assets that
                        were already scanned unless &quot;Include already-scanned images&quot; is
                        checked.
                      </Text>

                      <Divider size="S" />

                      <Heading level={4} margin={0}>
                        License Suggestions (experimental)
                      </Heading>
                      <Switch
                        isSelected={Boolean(settings.enableLicenseSuggestions)}
                        onChange={(val) =>
                          setSettings((s) => ({ ...s, enableLicenseSuggestions: val }))
                        }
                      >
                        Suggest AEM licenses for people in an image by matching the face in each
                        license&apos;s contract headshot (uses the pre-GA license API and the
                        signed-in user&apos;s permissions)
                      </Switch>

                      <Divider size="S" />

                      <Heading level={4} margin={0}>
                        Video Scene-Change Facial Recognition
                      </Heading>
                      <Switch
                        isSelected={Boolean(settings.enableVideoFaceRecognition)}
                        onChange={(val) =>
                          setSettings((s) => ({ ...s, enableVideoFaceRecognition: val }))
                        }
                      >
                        Enable Video Face Recognition &amp; Scene-Change Frame Extraction (writes{' '}
                        <code>xdm:faceTimestamps</code>)
                      </Switch>
                      {settings.enableVideoFaceRecognition && (
                        <Flex direction="column" gap="size-150">
                          <TextField
                            label="Video types to analyze (comma-separated)"
                            value={settings.allowedVideoTypesText}
                            onChange={(v) =>
                              setSettings((s) => ({ ...s, allowedVideoTypesText: v }))
                            }
                            width="100%"
                          />
                          <Flex gap="size-150" wrap>
                            <TextField
                              label="Post-cut settle offset (seconds)"
                              value={String(settings.videoShotOffsetSec ?? 0.6)}
                              onChange={(v) =>
                                setSettings((s) => ({ ...s, videoShotOffsetSec: v }))
                              }
                              width="size-2400"
                            />
                            <TextField
                              label="Scene-change threshold (0.05-0.95)"
                              value={String(settings.videoSceneThreshold ?? 0.28)}
                              onChange={(v) =>
                                setSettings((s) => ({ ...s, videoSceneThreshold: v }))
                              }
                              width="size-2400"
                            />
                            <TextField
                              label="Max frames per video"
                              value={String(settings.videoMaxFramesPerAsset ?? 24)}
                              onChange={(v) =>
                                setSettings((s) => ({ ...s, videoMaxFramesPerAsset: v }))
                              }
                              width="size-2000"
                            />
                          </Flex>
                          <Text UNSAFE_style={{ fontSize: 12, color: '#64748b' }}>
                            Samples each scene at{' '}
                            <code>t_cut + min(offset, 0.45 × shotDuration)</code> to avoid
                            cross-dissolves and motion blur while clamping to short cuts, and
                            consolidates duplicate shots of the same person into one face record
                            with clickable timestamps.
                          </Text>
                        </Flex>
                      )}

                      <Divider size="S" />

                      <Heading level={4} margin={0}>
                        Face Curation &amp; Role Permissions
                      </Heading>
                      <Switch
                        isSelected={settings.restrictCuratorActionsToAdmins}
                        onChange={(val) =>
                          setSettings((s) => ({ ...s, restrictCuratorActionsToAdmins: val }))
                        }
                      >
                        Restrict group management (name, rename, merge, split, delete) to
                        Administrators &amp; Curator Groups only
                      </Switch>
                      <TextField
                        label="Allowed AEM Curator Groups (comma-separated)"
                        value={settings.curatorGroupsText}
                        onChange={(v) => setSettings((s) => ({ ...s, curatorGroupsText: v }))}
                        width="100%"
                      />
                      <Text UNSAFE_style={{ fontSize: 12, color: '#64748b' }}>
                        When enabled, only members of these AEM user groups can name, rename,
                        combine/merge, split, or delete Face Groups. All other DAM users get a
                        read-only view of recognized faces.
                      </Text>
                    </Flex>
                  </Well>
                </Flex>

                <Flex justifyContent="end">
                  <Button
                    variant="cta"
                    onPress={handleSaveSettings}
                    isDisabled={!settings.awsGovernanceAcknowledged}
                  >
                    Save Settings & Sync Asset Metadata
                  </Button>
                </Flex>
              </Flex>
            </Item>
            )}
          </TabPanels>
        </Tabs>
      </Flex>
    </View>
  );
}
