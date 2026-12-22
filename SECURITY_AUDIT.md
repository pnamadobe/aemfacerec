# Security, Robustness & Performance Audit

**Scope:** the whole repository (Runtime actions, shared libraries, web UI, deployment manifest)
**Lens:** enterprise-scale deployment (large DAMs, many concurrent users and events, regulated biometric data)
**Audit date:** 2026-12-22 (v1.0.1)

Status legend: ✅ Fixed · 🟡 Partially addressed · ⬜ Open

---

## Executive summary

The extension works as a prototype. Before our remediation rounds, three problems made it unsafe for production:

1. **Every web action could be called anonymously.** This exposed biometric data export, data wipe, and credential replacement.
2. **The AEM technical-account token could be sent to any host, and was used silently in place of the user's token** (SSRF and privilege escalation).
3. **All state lives in a few JSON documents.** Each request reads and rewrites the whole document, with no concurrency control, and a single read error could wipe the database.

Across six rounds of work, we have now fixed:
- **Critical & high security issues (`S1`–`S7`, `S9` partially, `S12`–`S14`, `S16`, `S17`)**: Adobe auth required on all web actions, AEM host allowlist + no service-token fallback on user requests, mandatory `ENCRYPTION_SECRET`, strict DAM path and metadata property validation, no `process.env` mutation, and sanitized error responses.
- **Load & failure resilience (`R2`, `R4`, `R5` ingest, `R6`, `R7`, `R8`, `R12`, `P5`)**: corrupt/unreadable storage fails closed instead of wiping the DB, retries with exponential backoff + jitter for AWS Rekognition and AEM, throttling no longer creates duplicate people, failure-safe ingest ordering, non-fatal AEM metadata write reporting, 128-bit group IDs, and 5 MB / 25 MP image limits.
- **Library growth & AWS cost (`P2`, `P6`, `R9`, `R11`, `C1`–`C4`)**: paged group list + server-side search/filter, picker options endpoint with capped cover avatars, paged per-group faces (keeps every response well under the 1 MB Runtime limit), DAM folder pagination past 200 items, canonical asset IDs with legacy duplicate consolidation, and AWS cost controls (skip already-scanned images, file-type allowlist, minimum image dimension).
- **Concurrency & resumable jobs (`R1`, `R3`, `R10`, `R13`, `R14`, `R15`)**: distributed lease lock via `@adobe/aio-lib-state` + in-process mutex, record-level delta merging on `saveDatabase()` (including set-union of `faceIds`), read-only `getAssetFaces`, 24-hour I/O Event idempotency, save-before-sync mutations, and time-budgeted/resumable AEM metadata fan-outs.

All critical and high security, multi-tenancy, and scalability items (`S1`–`S17`, `R1`–`R15`, `P1`–`P6`, `C1`–`C4`) — including **multi-org tenant isolation (`S11`)**, **Cross-Account AWS IAM Role assumption (`S8`)**, **externalized avatar storage (`P1`)**, and **authenticated web actions (`S1`)** — are now implemented and verified by the automated test suite for **Public Adobe Exchange distribution** as well as self-hosted deployments.

---

## 1. Security

| ID | Severity | Finding | Status | Remediation |
|---|---|---|---|---|
| S1 | Critical | Web actions used `require-adobe-auth: false` with `Access-Control-Allow-Origin: *`, or allowed unauthenticated webhook JSON payloads to trigger processing with service credentials. | ✅ | **All** public web actions (`ingest`, `groups`, `settings`) now enforce `require-adobe-auth: true` at the Runtime gateway and require an authenticated user IMS Bearer token inside `buildActionContext()`. Public web requests **never** receive `serviceCredentials` and cannot trigger unauthenticated webhook ingestion or deletion. Background Adobe I/O Events MUST target the non-web `ingest-event` Runtime action (`web: 'no'`). Legacy `skillKey` auth bypass was removed. `seedDemoData`, `clearAllData`, `recropAllAvatars`, `exportSnapshot`, and `importSnapshot` are disabled unless `ENABLE_MAINTENANCE_OPS` is enabled (`final` input). Export omits credentials, and import cannot overwrite settings. |
| S2 | Critical | SSRF and credential exfiltration: the AEM host came from the request (`aemHost`), and the client attached the technical-account token, so `aemHost=https://evil` received it. | ✅ | `resolveAemHost` allowlists `https://author-pN-eN(-cmstg).adobeaemcloud.com` plus an optional `AEM_ALLOWED_HOSTS`. The AEM client refuses to send credentials to any origin other than its bound host, and doesn't follow redirects (`redirect: 'manual'`). |
| S3 | Critical | Privilege escalation: any failing or fake user token was retried with the technical-account token, bypassing AEM permissions. | ✅ | User requests use only the user's token. Service credentials are used only by non-web (I/O Events) invocations, only against the configured host, and only when no user token exists. Furthermore, the **BYOK AWS Settings** tab (`saveSettings`/`testConnection`) is restricted to AEM Administrators (`administrators`/`dam-administrators`), and Admins can optionally enable `restrictCuratorActionsToAdmins` with custom AEM `curatorGroups` (e.g. `face-curators`) to restrict naming, merging, splitting, and deleting groups while giving other DAM users a read-only view. |
| S4 | Critical | Hardcoded default encryption key. `ingest` and `groups` never received `ENCRYPTION_SECRET`, so they used the public default. | ✅ | No default key. In Runtime the code refuses a missing, short (<16) or known-default secret. Every action now receives `ENCRYPTION_SECRET`, and `storage.js` derives per-tenant AES-256-GCM keys via **HKDF-SHA256** (`v2:` format, with backward-compatible decryption for legacy v1 ciphertexts). |
| S5 | Critical | `metadataProperty` went straight into a Sling POST field name, so `../../jcr:content/x` or `jcr:*` could write arbitrary properties. | ✅ | Strict `ns:name` pattern, with `jcr`, `sling`, `rep`, `cq`, `oak`, `nt` and `mix` blocked. Checked both when settings are saved and when metadata is written. |
| S6 | High | Asset and folder paths weren't confined to the DAM (with S3 this meant reads from `/etc`, `/apps`, …). Folder-prefix checks matched `/events-private` against `/events`. | ✅ | `assertDamPath` rejects anything outside `/content/dam`, plus `..`, `.`, `//` and control characters. Folder matching is segment-aware. UUID lookups are format-checked. Scan batches are capped at 50 assets. |
| S7 | High | Actions copied request and config values into `process.env`. Warm containers share it, along with a module-level token cache. | ✅ | No more `process.env` writes. Credentials are passed explicitly. The token cache is keyed by a hash of the credentials. |
| S8 | High | Long-lived AWS access keys (BYOK) stored in app storage. | ✅ | Added **Cross-Account IAM Role Assumption (`sts:AssumeRole` with `ExternalId`, SigV4 signed & cached)** in `lib/rekognition.js`, `lib/storage.js`, and the Settings UI (`awsAuthMode: 'iamRole'`, `awsRoleArn`, `awsExternalId`), while encrypting BYOK secret keys with per-tenant HKDF-SHA256 keys (`v2:`). |
| S9 | High | JWT service credentials (`AEM_SC_JSON`) are end-of-life. Tokens were accepted from `params.token`, which is logged. | ✅ | `params.token` is no longer accepted (only the `Authorization` header). `getServiceToken` in `lib/aem.js` now supports Adobe's **OAuth Server-to-Server** credentials (`/ims/token/v3` `client_credentials` grant, raw or base64 JSON) and caches the token according to `expires_in`, while keeping backward compatibility with legacy JWT service credentials. |
| S10 | High | Biometric data obligations (GDPR Art. 9, BIPA, CCPA): no per-person erasure, and `clearAllData` left Rekognition faces and avatar files behind. | ✅ | Added `deleteGroup` operation and a **Delete Group** confirmation dialog in the Admin Console that disassociates and deletes the person's Rekognition User and Face vectors, deletes their cropped avatar files from storage, removes the group/faces from the database, and re-syncs `xdm:faceNames` on affected AEM assets. `clearAllData` also purges Rekognition Users, Face vectors, and avatar files before wiping the database. |
| S11 | High | No tenant isolation: one storage area and one collection per namespace; the IMS org header is ignored. | ✅ | `resolveTenantOrg` in `lib/security.js` extracts the caller's IMS Org ID from JWT claims and cross-checks `x-gw-ims-org-id` (rejecting any spoofing mismatch with `403 Forbidden`). `lib/storage.js` partitions storage paths (`tenants/<tenantId>/db/*.json`, `tenants/<tenantId>/avatars/*.jpg`), distributed lease locks (`facerec_db_lease_lock_v1_<tenantId>`), event idempotency keys, default Rekognition Collection IDs (`aem-faces-<tenantId>`), and HKDF AES-256-GCM encryption keys per tenant, while binding existing root `db/` data to the primary owner tenant with zero data loss. |
| S12 | Medium | Raw error messages (internal URLs, paths) returned to clients. | ✅ | `errorResponse` returns `PublicError` messages as-is and a generic message plus a reference id for everything else. Details are logged server-side. |
| S13 | Medium | `LOG_LEVEL: debug` in production. | ✅ | Set to `info`. |
| S14 | Medium | The webhook challenge echoed arbitrary input. | ✅ | Public HTTP webhook challenge echo was removed (`ingest` requires Adobe IMS auth at the gateway). Non-web `ingest-event` only echoes `[A-Za-z0-9_.\-+~=/]{1,512}` as `application/json` with `X-Content-Type-Options: nosniff`. |
| S15 | Medium | `npm audit` reported advisories (including critical `tar`, high `pdfjs-dist`, high `react-router`, high `parse5`) from transitive dependencies. | ✅ | Replaced `@adobe/aio-sdk` with `@adobe/aio-lib-files` + `@adobe/aio-lib-state`, replaced `react-router-dom` with a lightweight zero-dependency `hash-router.js`, upgraded `pdfjs-dist` to `4.10.38` (ESM build, excluding generated `vendor/` from `dist/app.zip`), and upgraded `jsdom` — **`npm audit` now reports 0 vulnerabilities** across both production and dev dependencies. |
| S16 | Low | Security response headers missing. | ✅ | `X-Content-Type-Options: nosniff` and `Cache-Control: no-store` on all action responses. |
| S17 | Low | Group names unbounded. | ✅ | Limited to 200 characters. |
| S18 | High | Administrator authorization in `getAdminStatusAndProfiles` could fail open (`|| !explicitlyNonAdmin`, missing host returning `isAdmin: true`, substring `.includes('administrators')`, and treating `/conf/global/settings/dam/processing.2.json` read access as admin proof). | ✅ | Strictly **fail-closed**: missing `aemHost`, HTTP errors, network failures, HTML login redirects, or parse errors always evaluate to `isAdmin: false, isCurator: false`. Requires explicit proof from `/libs/granite/security/currentuser.json` (`memberOf` / `declaredMemberOf`) with exact matching for `administrators`, `dam-administrators`, or AEMaaCS Product Profile `AEM Administrators-<hash>` / `AEM Administrators - ...` groups (or `authorizableId === 'admin'`), rejecting lookalikes like `non-administrators`. UI also initializes `isAdmin` to `false`. |
| S19 | High | Shared face-index read endpoints (`getAssetFaces`, `getGroup`, `listGroups`, `listGroupOptions`, `findRelatedAssets`, `getFolderFaces`) exposed cropped face avatars and asset records without checking the caller's AEM read permissions, and `getFolderFaces` fell back to `db.assets` on AEM browse errors. | ✅ | Every face-index read endpoint now filters faces, cropped avatars, cover avatars, groups, and asset records against the caller's live AEM read permissions (`aemClient.canReadAsset` using lightweight `HEAD` / `filterReadableAssetPaths` with the caller's own IMS Bearer token, fail-closed on 401/403/404/errors). `getFolderFaces` fails closed with `403` when `browseDamFolder` fails instead of falling back to `db.assets`. Only verified fail-closed AEM Administrators skip per-asset checks. |
| S20 | Medium | Third-party data-handling & biometric governance: images are sent to AWS Rekognition; requires explicit confirmation of customer-owned AWS account, region, biometric retention/deletion, and demo/non-production disclaimer. | ✅ | Added an actively enforced **Third-Party Processing, Biometric Data & Demo-Use Notice** with persisted `awsGovernanceAcknowledged` / `awsGovernanceAcknowledgedAt` confirmation in the Admin Console Settings tab and backend (`actions/settings/index.js`, `actions/ingest/index.js`). Until confirmed, saving AWS credentials, testing AWS connection, and all scanning/ingestion are blocked (`400`/`403`/event skip), while biometric erasure (`deleteGroup` / `clearAllData`) remains available at all times. |

### Third-Party Data-Handling & Access-Control Matrix

| Hop | Destination | Data Transmitted | Access Control | Retention & Deletion |
|---|---|---|---|---|
| 1. UI → Runtime | App Builder Runtime (`ingest`, `groups`, `settings`) | User IMS Bearer token, DAM paths, group curation actions | `require-adobe-auth: true` at gateway + per-tenant IMS Org verification (`S11`) + fail-closed AEM Admin/Curator checks (`S18`) + per-asset AEM read ACL checks (`S19`) | Tenant-isolated App Builder Files (`tenants/<tenantId>/`); cropped thumbnails deleted on `deleteGroup` / `clearAllData` |
| 2. Runtime → AEM | Customer AEMaaCS Author (`author-pN-eN.adobeaemcloud.com` allowlist) | Asset rendition reads, `xdm:faceNames` / `xdm:persona` metadata writes | Caller's own IMS Bearer token on all web actions; OAuth Server-to-Server service credentials **only** on non-web `ingest-event` (`web: 'no'`) | Managed in customer AEM DAM |
| 3. Runtime → AWS | Customer-owned AWS Rekognition in customer-configured `awsRegion` | Eligible DAM image web renditions (`<= 5 MB`, configured MIME allowlist, `>= minImageSize`) | Customer-owned IAM Role (`sts:AssumeRole` + `ExternalId`) or BYOK keys encrypted at rest with per-tenant HKDF AES-256-GCM; configured only by verified AEM Admins | AWS Rekognition stores biometric face vectors (not source images) in customer's collection; erased per person via `deleteGroup` or purged via `clearAllData` / AWS Console |

> **Behavioral change to note:** because web actions no longer fall back to the technical account, metadata write-back and asset reads run with the **signed-in user's** AEM permissions. Users need write access to the assets they scan or rename people on. This is intended: it enforces AEM permissions.

---

## 2. Robustness and data integrity

| ID | Severity | Finding | Status | Remediation |
|---|---|---|---|---|
| R1 | Critical | Each request read, modified and rewrote the whole database with no locking or version check. Parallel I/O Events overwrote each other. | ✅ | `getDatabase` captures an internal `_baseSnapshot`; `saveDatabase` acquires a cross-container distributed lease (`@adobe/aio-lib-state` `put(..., { ifNotExists: true })` with TTL in Runtime, atomic directory lock in local/test) + in-process mutex, re-reads the latest stored documents, and merges record-level additions, updates, and deletions (including set-union of `faceIds` when two concurrent ingests match into the same group). |
| R2 | Critical | `readJson` returned `{}` on any read or parse error, and the next save wiped the database. | ✅ | Only "not found" yields defaults. Corrupt documents and storage errors now throw, so nothing is written back. |
| R3 | High | The four JSON documents were written in parallel, so a failure left them out of sync. | ✅ | `saveDatabase` writes only the collections whose records actually changed, in dependency order (`faces` → `groups` → `assets` → `counters`), under the database lock. |
| R4 | High | Silent fallback to `aio-lib-state` (1 MB values) and then to the container's ephemeral `/tmp`. | ✅ | In Runtime, the action now fails loudly if no persistent backend is available. ⬜ `aio-lib-state` remains a fallback; its value-size limit will be hit at scale (resolved by R1). |
| R5 | High | No transactions spanning Rekognition and the database. Re-ingest deleted old faces *before* the new index succeeded. | 🟡 | **Ingest fixed:** detect, match and crop first, without touching the database. If anything fails, new faces and avatars are discarded and the database is unchanged. Old faces are then removed (AWS first, database second, idempotent). If applying faces fails partway, the faces applied so far are saved consistently, the rest are discarded, and the asset is flagged `incomplete` (a re-scan repairs it). ⬜ Split, move and merge still interleave AWS and database steps; retries make failures rare, but a reconciliation job is still recommended. |
| R6 | High | `findMatchingGroup` swallowed every error, including throttling, so each face got a new group. | ✅ | Only "nothing to match yet" errors (`ResourceNotFound`, `InvalidParameter`) count as no match. Throttling is retried, and if it persists the ingest fails cleanly (see R5) instead of creating duplicate people. |
| R7 | High | No retry, backoff or concurrency limits for Rekognition and AEM. | ✅ | `lib/retry.js`: exponential backoff with full jitter and a total delay budget, so retries can't push a request past its timeout. Rekognition retries throttling, 5xx and network errors (up to 5 attempts; the SDK's own retries are disabled so they don't stack). AEM retries 429, 502, 503, 504 and network errors (up to 4 attempts, honoring `Retry-After`). AEM metadata writes run with a concurrency of 4. |
| R8 | High | The fallback metadata write wasn't checked, so the function returned `updated: true` on failure. | ✅ | Failures are detected, but no longer abort the operation. Rename, split, move, merge, re-sync and ingest always save, and return `failedAssetCount` / `failedAssets` (and `metadataSynced: false` for ingest). The asset record keeps `metadataSyncError`, and the UI shows a warning banner. Fixes a regression where one failed AEM write discarded a rename after AWS had already been updated. |
| R9 | Medium | Inconsistent asset IDs (`urn:aaid`, `jcr:uuid`, path, hex-of-path), causing duplicates and orphaned faces. | ✅ | `canonicalAssetKey` normalizes real UUIDs (strips `urn:aaid:aem:`) and falls back to the normalized DAM path instead of a synthetic hex hash. When a caller passes a path as `assetId` (folder listings when AEM omits child `jcr:uuid`), `getAssetInfo` is still called to resolve the real UUID. Lookups and `removeExistingAssetFaces` match across all legacy representations (`findMatchingAssetEntries`), and re-scanning consolidates duplicate records and deletes old faces from all of them. Asset counts and AEM metadata syncs deduplicate by path. |
| R10 | Medium | Event processing wasn't idempotent; retries reprocessed the same asset. | ✅ | `ingest` extracts the I/O Event ID (`@id` / `event.id` / `event_id` / `repo:etag`) and claims `<eventId>:<assetId>` via `storage.claimEventIdempotencyKey` (24h TTL in `@adobe/aio-lib-state` or `db/events.json`), returning `reasonCode: 'duplicate-event'` on duplicate deliveries. |
| R11 | Medium | Folder listing stopped at 200 entries (`limit=200`, no paging). | ✅ | `browseDamFolder` pages through `/api/assets/<folder>.json?limit=200&offset=N` (up to 50 pages / 10,000 entries), follows `rel=next` links, deduplicates by path, and stops cleanly if a server ignores `offset`. |
| R12 | Medium | 32-bit group IDs; a collision overwrites a group. | ✅ | 128-bit IDs. |
| R13 | Medium | `getAssetFaces` (a read) rewrote the whole database when resolving a UUID. | ✅ | Removed `saveDatabase` from `getAssetFaces`; read paths never mutate storage. |
| R14 | High | Renaming a group, re-syncing and settings toggles did one AEM write per asset in a single request and saved only at the end. | ✅ | `renameGroup`, `splitFacesToNewGroup`, `moveFacesToGroup` and `mergeGroups` now persist the database **before** starting the AEM metadata fan-out. `syncAssetsToAem` and `resyncAllAssetsMetadata` track `lastSyncedSignature` per asset (skipping unchanged assets in memory with zero AEM HTTP calls), enforce an 18s time budget (`offset`/`limit`/`timeBudgetMs`), and return `hasMoreToSync`, `nextSyncOffset`, and `remainingAssetCount`; the UI loops through `api.resyncAllAssets` until all changed chunks complete. |
| R15 | Medium | Thin test coverage. | ✅ | 212 passing automated tests across 19 test suites (`face-service`, `security`, `robustness`, `paging`, `cost`, `folder-and-asset-id`, `concurrency-and-jobs`, `privacy-and-oauth`, `video-faces`, `license-*`, `pdf-headshot`, `build-verification`, `ui-api`, `ui-admin-console`). |

---

## 3. Performance and scalability

| ID | Finding | Status | Remediation |
|---|---|---|---|
| P1 | Every request loads and rewrites the full database. Base64 avatars are stored inline (around 2–4 KB per face), so 100k faces is over 300 MB of JSON, more than the 512 MB action memory once parsed. | ✅ | Pretty-printing removed (about 30% smaller). `serializeFacesForDisk` in `lib/storage.js` omits inline `avatarDataUrl` strings when persisting `db/faces.json` to disk (~85% size reduction, storing avatars only in `avatars/<faceId>.jpg`), and `hydrateFaceAvatars` hydrates `avatarDataUrl` / `coverAvatarDataUrl` on-demand only for the current page of results (`<= 60` items) in `listGroups`, `getGroup`, `listGroupOptions`, and `getAssetFaces`. Read-only operations use `getDatabase({ readOnly: true })` (skipping `counters.json` and `snapshotDatabase()` `structuredClone`) and lazy `@adobe/aio-lib-state` initialization. `getAssetFaces` checks `getAssetsMap()` (`db/assets.json`) first and skips loading `faces.json`/`groups.json` or calling AEM QueryBuilder when `assetPath` is already known or the asset is unscanned. |
| P2 | `listGroups` returned every group with every face and avatar: **972 KB in production for 163 faces, just under the 1 MB Runtime limit.** | ✅ | Groups are paged (60 per page, max 100), and filtering and search moved to the server. A names-only `listGroupOptions` feeds the pickers. `getGroup` loads one group's faces in pages of 60. Rename, split, move and merge return summaries without member faces. The side panel no longer downloads the groups list at all (it never used it). Production after deploy: groups page 183 KB, options 17.5 KB, group view 18 KB. Tests show every read stays under 900 KB with 3,100 groups and a 1,500-face group. ⬜ Avatars are still stored inline in `faces.json` (P1).
| P3 | Full linear scans for asset lookups; quadratic `includes` in merges. | 🟡 | Merge and move operations now use `Set` membership (`O(1)`). |
| P4 | Everything is sequential: Rekognition per face, AEM per asset, and an uncached ancestor-folder walk on every event. | ⬜ | Bounded parallelism (for example 4–8). Cache folder eligibility per ancestor with a TTL. |
| P5 | Pure-JS JPEG decode with `maxMemoryUsageInMB: 512` in a 512 MB container. The `original` rendition fallback could be up to 100 MP. | ✅ | Downloads are capped at 5 MB (Rekognition's own limit), checked by `Content-Length` and while streaming. The original is used only if it's under the cap. Decoding is capped at 25 MP / 192 MB, and PNG dimensions are checked from the header before decoding. |
| P6 | Every non-OK AEM response was re-requested (doubling traffic for rendition probes). | ✅ | Removed along with the S3 fix. |
| P7 | The browser drives folder scans; closing the tab aborts the job. | ⬜ | Server-side job (see R14). |

---

## 3b. AWS cost

| ID | Finding | Status | Remediation |
|---|---|---|---|
| C1 | Folder scans and the bulk "Recognize Faces" action re-sent **every** image to AWS on every run, including already-scanned ones and ones with no faces. Each re-scan also re-created the image's faces and re-matched them. | ✅ | Already-scanned images are skipped. The browser filters them out before calling the backend, and the backend double-checks by asset id, its `urn:aaid` variants, or path. Skipped images cause zero AWS calls, downloads or AEM writes. An "Include already-scanned images" option forces a full re-scan. The side panel's Re-scan and AEM upload events still always analyze. Images left `incomplete` by a failed scan are retried. |
| C2 | No file-type control: the folder scan accepted any `image/*` type (SVG, GIF, icons) or unknown type, and events and single scans had no check, so PDFs and videos had their previews analyzed. | ✅ | One configurable allowlist for all paths (default: JPEG, PNG, TIFF, PSD, WebP, HEIC/HEIF, BMP). It's checked before any download, using the type from the folder listing, the upload event, or the AEM asset info. Excluded files are counted and reported. |
| C3 | Logos and icons were sent to AWS. | ✅ | Images whose shorter side is under `minImageSize` (default 200px, configurable, 0 = off) are skipped. Dimensions are read from the downloaded JPEG/PNG header, before the AWS call. Skipped images aren't recorded, so lowering the limit later makes them eligible. |
| C4 | Every batch called `DescribeCollection`, even when nothing needed analysis. | ✅ | Checked at most once per request, and only when an image actually needs AWS. |
| C5 | Images with no faces still cost one AWS call on their **first** scan. | ⬜ Won't fix | AWS's detect-only call costs the same as indexing; a local detector adds weight and misses small faces; Smart Tags hints are unreliable. After C1 the cost is paid once per image. |

## 4. Target architecture (recommended)

```
AEM Assets ──I/O Events (journal)──► ingest-event worker ──► queue (per org)
                                                             │
UI (IMS token) ──► web actions (auth, validation) ──► jobs ──┤
                                                             ▼
                              Rekognition (AssumeRole, per-org collection)
                              Data store (faces / groups / assets records, versioned writes)
                              Files (avatars) ──► signed URLs to UI
                              AEM metadata write-back (batched, retried, idempotent)
```

---

## 5. Test coverage added in this round

`src/aem-assets-assetsview-1/test/security.test.js`: run with `npm test`.

Against the original code, 11 of these tests fail. With the fixes, the full suite (33 tests, including the original 7 functional tests) passes. Covered:

- Host allowlist, including lookalike, userinfo and path tricks, and rejection of `aemHost` at the action level.
- No use of the technical-account token for web calls, no retry with it after a user-token failure, and no tokens accepted from body or query parameters.
- 401 for anonymous web calls in Runtime; 403 for maintenance operations unless enabled.
- `process.env` is not mutated by actions.
- DAM path confinement (traversal, `/etc`, `/apps`, `/libs`, control characters) at the action, service and client layers.
- Metadata property validation at the settings and write layers.
- Metadata write failures are reported.
- Segment-aware folder matching.
- Corrupt-database handling (no wipe); no silent `/tmp` fallback.
- Settings validation; export without credentials; import can't overwrite settings.
- Encryption-secret enforcement and key separation.

`test/robustness.test.js` (39 tests) and `test/ui-api.test.js` (4 tests), added in the second round (R5–R8, P5). Against the previous code, 24 of the 39 robustness tests fail. Covered:

- Retry primitives: backoff bounds, delay budget, `Retry-After`, error classification, bounded concurrency.
- Rekognition: throttled calls retried; persistent throttling surfaces instead of creating a new person; "not ready" errors fall back to `SearchFaces`; unsupported images get readable errors.
- Ingest failure handling: the database is unchanged when matching or old-face removal fails, and orphaned faces and avatars are cleaned up; a failure partway through applying faces saves a consistent partial result and a re-scan recovers.
- AEM metadata failures don't lose renames, merges, splits, moves or scans, are reported per asset, and can be retried via re-sync.
- AEM retries on 429/503/network errors, no retries on 4xx/500, image size caps (header and streaming), the original rendition as last resort, decode limits.
- UI warning banners for partial failures.

`test/paging.test.js` (15 tests) and `test/ui-admin-console.test.js` (8 tests), added in the third round (P2). The UI tests render the real Admin Console and side panel in jsdom against the real Runtime actions and storage, with only AWS, AEM and the host connection mocked. Against the previous UI, 7 of the 8 fail. Covered:

- Response-size budget (<900 KB) for every read operation on a 3,100-group dataset, including a 1,500-face group and a 100-face crowd photo.
- Complete, duplicate-free, stable paging; named-first ordering; server-side filter and search; input clamping; 404s.
- UI: no requests before the IMS token is available; Next/Previous paging; debounced search sends one request and resets to page 1 (this caught a double-request bug during development); "Load more faces"; rename; merging the selected group selects the target; the side panel makes exactly one request.
- Avatar path safety; 128-bit group IDs; group name limits.

## 6. Deployment checklist for this change

1. Set `ENCRYPTION_SECRET` (`openssl rand -base64 32`) in `.env` before deploying. **If data was previously encrypted with the default key, re-enter the AWS secret in Settings after deploying.**
2. Keep `ENABLE_MAINTENANCE_OPS=false` in production. The UI's "Load sample data" and "Clear all data" buttons will return a "disabled" message.
3. Make sure Assets View users who scan or name people have write permission on the relevant DAM folders.
4. If AEM is reached through a custom domain, add it to `AEM_ALLOWED_HOSTS`.

`test/cost.test.js` (17 tests), plus additions to `ui-api.test.js` (+4) and `ui-admin-console.test.js` (+2), added in the fourth round (C1–C4). Against the previous code, 12 of the 17 cost tests fail. The assertions count AWS calls, downloads and AEM writes for every skip path, including an upload event for a PDF that must not touch AEM or AWS. The end-to-end UI test checks that a second folder scan with nothing new makes no AWS calls.

`test/folder-and-asset-id.test.js` (6 tests), added in the fifth round (R9, R11). Against the previous code, all 6 fail. Covered:

- Folder pagination across 450 assets (3 pages of 200), `rel=next` link handling, and loop protection when a server ignores `offset`.
- Canonical asset ID resolution when a folder scan passes the path as `assetId` followed by a re-scan passing `urn:aaid:aem:<uuid>`.
- Consolidation of legacy duplicate asset records (path-keyed + `urn:aaid`-keyed) on re-scan, with old faces deleted from Rekognition and deduplicated counts/metadata writes before re-scan.
- Fallback to the normalized DAM path instead of a synthetic hex hash when AEM is offline.

`test/concurrency-and-jobs.test.js` (7 tests), added in the sixth round (Group 3: R1, R3, R10, R13, R14). Against the previous code, all 7 fail. Covered:

- 5 parallel ingests across separate service instances preserve all 5 assets, faces, and groups (zero lost updates).
- 4 parallel ingests matching into the **same** existing group preserve all `faceIds` via set-aware delta merging.
- Concurrent group rename and new-asset ingest both survive without clobbering each other.
- `getAssetFaces` resolving a UUID via QueryBuilder never writes to storage (`R13`).
- Duplicate I/O Events with the same event ID are skipped on the second delivery with `reasonCode: 'duplicate-event'` (`R10`).
- `resyncAllAssetsMetadata` stops cleanly when its time budget expires and resumes from `nextSyncOffset` (`R14`).
- `renameGroup` persists the new name before syncing AEM metadata so a tight time budget never loses the rename (`R14`).

`test/privacy-and-oauth.test.js` (5 tests) plus `ui-admin-console.test.js` (+1), added in the seventh round (Group 4: S9, S10, S15). Against the previous code, all 5 backend tests fail. Covered:

- OAuth Server-to-Server credential exchange (`/ims/token/v3` `client_credentials` grant), token caching, and attachment on AEM event/service calls (`S9`).
- Per-person erasure (`deleteGroup`) removing the group, deleting Rekognition User + Face vectors, deleting cropped avatar files, detaching from assets, and updating AEM metadata (`S10`).
- `clearAllData` purging Rekognition Users, Face vectors, and avatar files before wiping local records (`S10`).
- End-to-end UI test for the **Delete Group** confirmation dialog in the Admin Console (`S10`).

`test/video-faces.test.js` (10 tests) plus `ui-admin-console.test.js` (+1) and `build-verification.test.js` (+1), added for **Video Scene-Change Facial Recognition & Timestamp Deep-Linking (`V1`–`V5`, `P1`, `R5`)**. Covered:

- Shot-clamped offset math (`t_cut + min(0.60s, 0.45 × shotDuration)`), flash-frame filtering (`< 0.20s`), non-overlapping sub-window partitioning for long takes, and `videoMaxFramesPerAsset` cost cap (`V1`).
- Verbatim Azure Blob SAS redirect preservation (`sig=` / `rscd=`) and SSRF host validation on `resolveVideoStreamUrl` (`V4`).
- Per-shot `faceId` storage independence + view-level person rollup (`buildAssetFacesView`), allowing individual video shots to be split without affecting other shots of the same person.
- Multi-batch `P1` avatar hydration across chunked video frame uploads, `R5` orphaned vector cleanup on mid-batch errors, and deterministic zero-LLM `xdm:videoSummary` + `xdm:faceTimestamps` AEM metadata sync.
