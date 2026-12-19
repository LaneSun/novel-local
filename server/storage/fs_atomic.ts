import { dirname, join } from "@std/path";

const encoder = new TextEncoder();
const STAGING_MAX_AGE_MS = 60 * 60 * 1000;

export async function ensureDir(dirPath: string): Promise<void> {
  await Deno.mkdir(dirPath, { recursive: true });
}

async function writeAllToHandle(file: Deno.FsFile, data: Uint8Array): Promise<void> {
  let written = 0;
  while (written < data.byteLength) {
    const n = await file.write(data.subarray(written));
    if (n === 0) {
      throw new Error("Short write: wrote 0 bytes");
    }
    written += n;
  }
}

export async function atomicWriteBytes(
  dataRoot: string,
  targetPath: string,
  data: Uint8Array,
): Promise<void> {
  const parent = dirname(targetPath);
  await ensureDir(parent);
  const tmpRoot = join(dataRoot, ".tmp");
  await ensureDir(tmpRoot);

  const tmpPath = join(tmpRoot, `${crypto.randomUUID()}.tmp`);
  let file: Deno.FsFile | null = null;
  try {
    file = await Deno.open(tmpPath, { write: true, create: true, truncate: true });
    await writeAllToHandle(file, data);
    await file.syncData();
    file.close();
    file = null;
    await Deno.rename(tmpPath, targetPath);
  } catch (err) {
    if (file) {
      try {
        file.close();
      } catch {
        // Ignore close failures while cleaning up.
      }
    }
    try {
      await Deno.remove(tmpPath);
    } catch (removeErr) {
      if (!(removeErr instanceof Deno.errors.NotFound)) {
        // Preserve the original error.
      }
    }
    throw err;
  }
}

export async function atomicWriteJson(
  dataRoot: string,
  targetPath: string,
  value: unknown,
): Promise<void> {
  const json = JSON.stringify(value, null, 2);
  if (json === undefined) {
    throw new TypeError("Cannot serialize undefined as JSON");
  }
  const bytes = encoder.encode(json + "\n");
  await atomicWriteBytes(dataRoot, targetPath, bytes);
}

export async function writeJsonExclusive(
  targetPath: string,
  value: unknown,
): Promise<boolean> {
  const json = JSON.stringify(value, null, 2);
  if (json === undefined) {
    throw new TypeError("Cannot serialize undefined as JSON");
  }
  const bytes = encoder.encode(json + "\n");
  await ensureDir(dirname(targetPath));

  let file: Deno.FsFile;
  try {
    file = await Deno.open(targetPath, { write: true, createNew: true });
  } catch (err) {
    if (err instanceof Deno.errors.AlreadyExists) {
      return false;
    }
    throw err;
  }

  try {
    await writeAllToHandle(file, bytes);
    await file.syncData();
    return true;
  } catch (err) {
    try {
      await Deno.remove(targetPath);
    } catch {
      // Ignore cleanup failures.
    }
    throw err;
  } finally {
    file.close();
  }
}

export async function readJsonIfExists<T>(filePath: string): Promise<T | null> {
  let text: string;
  try {
    text = await Deno.readTextFile(filePath);
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) {
      return null;
    }
    throw err;
  }
  return JSON.parse(text) as T;
}

async function readDirEntries(dirPath: string): Promise<Deno.DirEntry[]> {
  const entries: Deno.DirEntry[] = [];
  for await (const entry of Deno.readDir(dirPath)) {
    entries.push(entry);
  }
  return entries;
}

async function sweepStagingDirectory(stagingDir: string, now: number): Promise<number> {
  let entries: Deno.DirEntry[];
  try {
    entries = await readDirEntries(stagingDir);
  } catch (err) {
    if (err instanceof Deno.errors.NotFound || err instanceof Deno.errors.NotADirectory) {
      return 0;
    }
    throw err;
  }

  let removed = 0;
  for (const entry of entries) {
    const fullPath = join(stagingDir, entry.name);
    let stat: Deno.FileInfo;
    try {
      stat = await Deno.lstat(fullPath);
    } catch (err) {
      if (err instanceof Deno.errors.NotFound) continue;
      throw err;
    }
    if (stat.isDirectory) {
      removed += await sweepStagingDirectory(fullPath, now);
      continue;
    }
    const mtimeMs = stat.mtime?.getTime() ?? 0;
    if (now - mtimeMs <= STAGING_MAX_AGE_MS) continue;
    try {
      await Deno.remove(fullPath);
      removed++;
    } catch (err) {
      if (!(err instanceof Deno.errors.NotFound)) throw err;
    }
  }
  return removed;
}

export async function sweepTmpDir(
  dataRoot: string,
  options?: { tmpMaxAgeMs?: number },
): Promise<number> {
  const tmpRoot = join(dataRoot, ".tmp");
  let entries: Deno.DirEntry[];
  try {
    entries = await readDirEntries(tmpRoot);
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return 0;
    throw err;
  }

  const now = Date.now();
  const tmpMaxAgeMs = Math.max(0, options?.tmpMaxAgeMs ?? 0);
  let removed = 0;
  for (const entry of entries) {
    const fullPath = join(tmpRoot, entry.name);
    if (entry.name === "import-staging") {
      if (entry.isDirectory) {
        removed += await sweepStagingDirectory(fullPath, now);
      } else {
        let stat: Deno.FileInfo;
        try {
          stat = await Deno.lstat(fullPath);
        } catch (err) {
          if (err instanceof Deno.errors.NotFound) continue;
          throw err;
        }
        if (now - (stat.mtime?.getTime() ?? 0) > STAGING_MAX_AGE_MS) {
          try {
            await Deno.remove(fullPath);
            removed++;
          } catch (err) {
            if (!(err instanceof Deno.errors.NotFound)) throw err;
          }
        }
      }
      continue;
    }
    if (entry.name.endsWith(".tmp") && !entry.isDirectory) {
      if (tmpMaxAgeMs > 0) {
        let stat: Deno.FileInfo;
        try {
          stat = await Deno.lstat(fullPath);
        } catch (err) {
          if (err instanceof Deno.errors.NotFound) continue;
          throw err;
        }
        if (now - (stat.mtime?.getTime() ?? now) <= tmpMaxAgeMs) {
          continue;
        }
      }
      try {
        await Deno.remove(fullPath);
        removed++;
      } catch (err) {
        if (!(err instanceof Deno.errors.NotFound)) throw err;
      }
    }
  }
  return removed;
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const input = new Uint8Array(data.byteLength);
  input.set(data);
  const digest = await crypto.subtle.digest("SHA-256", input);
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export class KeyedMutex {
  private tails = new Map<string, Promise<void>>();

  async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.catch(() => {}).then(() => gate);
    this.tails.set(key, tail);

    await previous.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === tail) {
        this.tails.delete(key);
      }
    }
  }
}
