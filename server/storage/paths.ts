import { join, relative } from "@std/path";
import {
  parseBookKey,
  safeBookKeyFilename,
  safePathSegment,
} from "@shared/models.ts";
import { packFilename } from "@shared/jsonl.ts";

export function storeManifestPath(dataRoot: string): string {
  return join(dataRoot, "store.json");
}

export function tmpDir(dataRoot: string): string {
  return join(dataRoot, ".tmp");
}

export function importStagingDir(dataRoot: string): string {
  return join(dataRoot, ".tmp", "import-staging");
}

export function webBookDir(dataRoot: string, providerId: string, novelId: string): string {
  return join(dataRoot, "web", safePathSegment(providerId), safePathSegment(novelId));
}

export function webMetaPath(dataRoot: string, providerId: string, novelId: string): string {
  return join(webBookDir(dataRoot, providerId, novelId), "meta.json");
}

export function webChaptersDir(dataRoot: string, providerId: string, novelId: string): string {
  return join(webBookDir(dataRoot, providerId, novelId), "chapters");
}

export function webAssetsDir(dataRoot: string, providerId: string, novelId: string): string {
  return join(webBookDir(dataRoot, providerId, novelId), "assets");
}

export function webPackPath(
  dataRoot: string,
  providerId: string,
  novelId: string,
  packNo: number,
): string {
  return join(webChaptersDir(dataRoot, providerId, novelId), packFilename(packNo));
}

export function wenkuBookDir(dataRoot: string, wenkuId: string): string {
  return join(dataRoot, "wenku", safePathSegment(wenkuId));
}

export function wenkuMetaPath(dataRoot: string, wenkuId: string): string {
  return join(wenkuBookDir(dataRoot, wenkuId), "meta.json");
}

export function wenkuVolumesDir(dataRoot: string, wenkuId: string): string {
  return join(wenkuBookDir(dataRoot, wenkuId), "volumes");
}

export function wenkuVolumeFilePath(
  dataRoot: string,
  wenkuId: string,
  volumeKey: string,
  ext: "epub" | "jsonl",
): string {
  return join(wenkuVolumesDir(dataRoot, wenkuId), `${safePathSegment(volumeKey)}.${ext}`);
}

export function wenkuVolumeMetaPath(
  dataRoot: string,
  wenkuId: string,
  volumeKey: string,
): string {
  return join(
    wenkuVolumesDir(dataRoot, wenkuId),
    `${safePathSegment(volumeKey)}.meta.json`,
  );
}

export function wenkuVolumeAssetsDir(
  dataRoot: string,
  wenkuId: string,
  volumeKey: string,
): string {
  return join(
    wenkuVolumesDir(dataRoot, wenkuId),
    `${safePathSegment(volumeKey)}.assets`,
  );
}

export function wenkuVolumeCoverPath(
  dataRoot: string,
  wenkuId: string,
  volumeKey: string,
  ext: string,
): string {
  const cleanExt = ext.replace(/^\.+/, "").toLowerCase() || "jpg";
  return join(
    wenkuVolumesDir(dataRoot, wenkuId),
    `${safePathSegment(volumeKey)}.cover.${safePathSegment(cleanExt)}`,
  );
}

export function localBookDir(dataRoot: string, localId: string): string {
  return join(dataRoot, "local", safePathSegment(localId));
}

export function localMetaPath(dataRoot: string, localId: string): string {
  return join(localBookDir(dataRoot, localId), "meta.json");
}

export function localChaptersJsonlPath(dataRoot: string, localId: string): string {
  return join(localBookDir(dataRoot, localId), "chapters.jsonl");
}

export function stateDir(dataRoot: string): string {
  return join(dataRoot, "state");
}

export function settingsPath(dataRoot: string): string {
  return join(dataRoot, "state", "settings.json");
}

export function foldersPath(dataRoot: string): string {
  return join(dataRoot, "state", "folders.json");
}

export function syncStatusPath(dataRoot: string): string {
  return join(dataRoot, "state", "sync-status.json");
}

export function syncDbPath(dataRoot: string): string {
  return join(dataRoot, "state", "sync.db");
}

export function progressDir(dataRoot: string): string {
  return join(dataRoot, "state", "progress");
}

export function progressPath(dataRoot: string, bookKey: string): string {
  return join(
    progressDir(dataRoot),
    `${safeBookKeyFilename(bookKey)}.json`,
  );
}

export function fontsDir(dataRoot: string): string {
  return join(dataRoot, "fonts");
}

export function cacheThumbsDir(cacheDir: string): string {
  return join(cacheDir, "thumbs");
}

export function bookDirForKey(dataRoot: string, bookKey: string): string {
  const parsed = parseBookKey(bookKey);
  if (!parsed) {
    throw new Error(`Invalid bookKey: ${bookKey}`);
  }
  switch (parsed.kind) {
    case "web":
      return webBookDir(dataRoot, parsed.providerId, parsed.novelId);
    case "wenku":
      return wenkuBookDir(dataRoot, parsed.wenkuId);
    case "local":
      return localBookDir(dataRoot, parsed.localId);
  }
}

export function toRelPath(dataRoot: string, absPath: string): string {
  return relative(dataRoot, absPath).replaceAll("\\", "/");
}
