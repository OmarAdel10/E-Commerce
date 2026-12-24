// An installed app's storefront files in R2 (packages/plugin-sdk/docs/storefront.md):
// its storefront module, stylesheet, islands and public files, stored by the
// upload or registry install after `verifyStorefrontFiles`, beside an index
// of their digests. The storefront reads them through the public file route
// (immutable, by release) and its isolate loader reads the module. A file is
// served only for the app's current release and only when its bytes still
// match the index. Bundled apps never come here: their files are compiled
// into the storefront.

import type { Database } from "@scalius/database/client";
import { getPluginInstallation } from "@scalius/core/modules/plugins";
import { sha256Hex } from "@scalius/shared/plugins/registry";
import { STOREFRONT_FILE_PATH, storefrontFileContentType } from "@scalius/shared/plugins/storefront-protocol";
import { assertPrivateStorageKey } from "@scalius/core/integrations/storage-routing";
import { bucketForStorageKey } from "../storage/router";

function isSafeKeySegment(value: string): boolean {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 200 &&
    // eslint-disable-next-line no-control-regex -- intentional control-char rejection in key-segment validation
    !/[\\/%?#\u0000-\u001f\u007f]/.test(value) &&
    value !== "." &&
    value !== ".." &&
    !value.includes("..")
  );
}

function isSafeStorefrontPath(path: string): boolean {
  if (typeof path !== "string" || path.length === 0 || path.length > 200) return false;
  // eslint-disable-next-line no-control-regex -- intentional control-char rejection in storefront path validation
  if (/[\\%?#\s\u0000-\u001f\u007f]/.test(path)) return false;
  if (path.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) return false;
  return STOREFRONT_FILE_PATH.test(path) && Boolean(storefrontFileContentType(path));
}

/** Where one storefront file of a release is stored (private prefix: never served by the media host). */
export function pluginStorefrontFileKey(pluginId: string, version: string, sha256: string, path: string): string {
  if (!isSafeKeySegment(pluginId) || !isSafeKeySegment(version) || !/^[0-9a-f]{64}$/.test(sha256) || !isSafeStorefrontPath(path)) {
    throw new Error("Invalid plugin storefront file key.");
  }
  return assertPrivateStorageKey(`private/plugins/${pluginId}/${version}/${sha256}/storefront/${path}`);
}

/** The release's storefront file digests, written last by the install. */
export function pluginStorefrontIndexKey(pluginId: string, version: string, sha256: string): string {
  if (!isSafeKeySegment(pluginId) || !isSafeKeySegment(version) || !/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error("Invalid plugin storefront index key.");
  }
  return assertPrivateStorageKey(`private/plugins/${pluginId}/${version}/${sha256}/storefront.json`);
}

export interface StorefrontFile {
  bytes: Uint8Array;
  contentType: string;
}

/**
 * One storefront file of an installed app's current release, checked against
 * the release's index; null when the app, the release or the file is not
 * there (a bundled app's files are the storefront's own).
 */
export async function readPluginStorefrontFile(
  env: Pick<Env, "PRIVATE_BUCKET">,
  db: Database,
  pluginId: string,
  release: string,
  path: string,
): Promise<StorefrontFile | null> {
  if (!isSafeKeySegment(pluginId) || !/^[0-9a-f]{64}$/.test(release) || !isSafeStorefrontPath(path)) {
    return null;
  }
  const contentType = storefrontFileContentType(path);
  if (!contentType) return null;
  const installation = await getPluginInstallation(db, pluginId);
  if (!installation || installation.source === "bundled" || installation.bundleSha256 !== release) return null;
  if (!isSafeKeySegment(installation.version)) return null;
  let indexKey: string;
  let fileKey: string;
  try {
    indexKey = pluginStorefrontIndexKey(pluginId, installation.version, release);
    fileKey = pluginStorefrontFileKey(pluginId, installation.version, release, path);
  } catch {
    return null;
  }
  const bucket = bucketForStorageKey(env, indexKey);
  const indexObject = await bucket.get(indexKey);
  if (!indexObject || !("text" in indexObject)) return null;
  let digest: unknown;
  try {
    const parsed = JSON.parse(await indexObject.text()) as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(parsed, path)) return null;
    digest = parsed[path];
  } catch {
    return null;
  }
  if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) return null;
  const object = await bucketForStorageKey(env, fileKey).get(fileKey);
  if (!object || !("arrayBuffer" in object)) return null;
  const bytes = new Uint8Array(await object.arrayBuffer());
  if (await sha256Hex(bytes) !== digest) return null;
  return { bytes, contentType };
}
