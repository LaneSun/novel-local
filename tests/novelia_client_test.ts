// Unit tests for the Novelia auth manager, polite rate limiter, and REST client.
// All tests use synthetic temp .env files, fake credentials, and mocked fetch.
// The workspace .env is never read.

import { join } from "@std/path";
import {
  classify401Response,
  decodeJwtPayload,
  maskUsername,
  NoveliaAuthManager,
  parseEnvFileCredentials,
  RedactedSecret,
} from "../server/novelia/auth.ts";
import { NoveliaApiError, NoveliaClient } from "../server/novelia/client.ts";
import { TokenBucketLimiter } from "../server/novelia/rate_limiter.ts";

function assert(condition: unknown, message = "Assertion failed"): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEquals(actual: unknown, expected: unknown, label = "value"): void {
  if (!Object.is(actual, expected)) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function base64UrlEncode(text: string): string {
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function makeJwt(payload: Record<string, unknown>): string {
  const header = base64UrlEncode(JSON.stringify({ alg: "none", typ: "JWT" }));
  const body = base64UrlEncode(JSON.stringify(payload));
  return `${header}.${body}.fake-signature`;
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  await Deno.mkdir("/tmp/opencode", { recursive: true });
  const dir = await Deno.makeTempDir({ dir: "/tmp/opencode", prefix: "novelia-test-" });
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

async function writeSyntheticEnv(dir: string): Promise<string> {
  const envPath = join(dir, "synthetic.env");
  await Deno.writeTextFile(
    envPath,
    [
      "# synthetic test credentials - not real",
      'NOVEL_USER_ID="alice_test"',
      "NOVEL_USER_PASS='dummy-password-123'",
      "",
    ].join("\n"),
  );
  return envPath;
}

function fastLimiter(): TokenBucketLimiter {
  return new TokenBucketLimiter({
    maxConcurrency: 8,
    rps: 10_000,
    minJitterMs: 0,
    maxJitterMs: 0,
  });
}

function plainJwtResponse(
  jwt: string,
  refreshToken?: string,
): Response {
  const headers: Record<string, string> = { "content-type": "text/plain" };
  if (refreshToken) {
    headers["set-cookie"] = `refresh-token=${refreshToken}; Path=/; HttpOnly`;
  }
  return new Response(jwt, { status: 200, headers });
}

function urlOf(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

Deno.test("RedactedSecret redacts toString, JSON.stringify, and Deno inspect", () => {
  const secret = new RedactedSecret("dummy-secret-value");
  assert(secret.reveal() === "dummy-secret-value");
  assertEquals(secret.toString(), "[REDACTED]");
  assertEquals(String(secret), "[REDACTED]");
  assertEquals(`${secret}`, "[REDACTED]");

  const json = JSON.stringify({ password: secret });
  assertEquals(json, '{"password":"[REDACTED]"}');
  assert(!json.includes("dummy-secret-value"));

  const inspected = Deno.inspect(secret);
  assert(!inspected.includes("dummy-secret-value"), inspected);
  assert(inspected.includes("REDACTED"), inspected);

  const inspectedNested = Deno.inspect({ password: secret });
  assert(!inspectedNested.includes("dummy-secret-value"), inspectedNested);
  assert(inspectedNested.includes("REDACTED"), inspectedNested);
});

Deno.test("parseEnvFileCredentials parses synthetic env and JWT helpers work", async () => {
  await withTempDir(async (dir) => {
    const envPath = await writeSyntheticEnv(dir);
    const creds = await parseEnvFileCredentials(envPath);
    assert(creds !== null);
    assertEquals(creds.username, "alice_test");
    assertEquals(creds.password.reveal(), "dummy-password-123");
    assert(creds.keysDetected.includes("NOVEL_USER_ID"));
    assert(creds.keysDetected.includes("NOVEL_USER_PASS"));
    assert(!JSON.stringify(creds).includes("dummy-password-123"));

    const exp = 1_900_000_000;
    const jwt = makeJwt({ sub: "u1", role: "user", crat: 1_700_000_000, exp });
    const payload = decodeJwtPayload(jwt);
    assert(payload !== null);
    assertEquals(payload.sub, "u1");
    assertEquals(payload.role, "user");
    assertEquals(payload.crat, 1_700_000_000);
    assertEquals(payload.exp, exp);
    assert(decodeJwtPayload("not-a-jwt") === null);

    assertEquals(maskUsername("alice"), "al***e");
    assertEquals(classify401Response(new Response("", { status: 401 }), "你还太年轻了"), "NSFW_AGE_RESTRICTED");
    assertEquals(classify401Response(new Response("", { status: 401 }), "Token不合法或者过期"), "TOKEN_INVALID");
    assertEquals(classify401Response(new Response("", { status: 401 }), "没有权限"), "ACCESS_DENIED");
  });
});

Deno.test("auth login caches JWT and refresh cookie, persists 0600 session, proactively refreshes", async () => {
  await withTempDir(async (dir) => {
    const envPath = await writeSyntheticEnv(dir);
    const runtimeDir = join(dir, "runtime");
    const nowSec = Math.floor(Date.now() / 1000);
    const token1 = makeJwt({
      sub: "u1",
      role: "user",
      exp: nowSec + 60, // within 120s proactive refresh margin
      crat: nowSec - 40 * 86400,
    });
    const token2 = makeJwt({
      sub: "u1",
      role: "admin",
      exp: nowSec + 3600,
      crat: nowSec - 10 * 86400,
    });
    const refreshToken = makeJwt({ sub: "u1", exp: nowSec + 7 * 86400 });

    let loginCalls = 0;
    let refreshCalls = 0;
    let refreshCookieHeader: string | null = null;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = urlOf(input);
      if (url === "https://auth.example.test/v1/auth/login") {
        loginCalls++;
        const body = JSON.parse(String(init?.body ?? "{}"));
        assertEquals(body.app, "n");
        assertEquals(body.username, "alice_test");
        assertEquals(body.password, "dummy-password-123");
        return plainJwtResponse(token1, refreshToken);
      }
      if (url === "https://auth.example.test/v1/auth/refresh?app=n") {
        refreshCalls++;
        refreshCookieHeader = new Headers(init?.headers).get("cookie");
        return plainJwtResponse(token2, refreshToken);
      }
      throw new Error(`unexpected auth URL ${url}`);
    };

    const auth = new NoveliaAuthManager({
      envFilePath: envPath,
      runtimeDir,
      authBaseUrl: "https://auth.example.test",
      fetchFn: mockFetch,
    });

    const first = await auth.getAccessToken();
    assertEquals(first.token, token1);
    assertEquals(first.generation, 1);
    assertEquals(loginCalls, 1);
    assertEquals(refreshCalls, 0);

    // Session file stored ONLY in runtimeDir, mode 0600, no access token/password.
    const sessionPath = join(runtimeDir, "novelia-session.json");
    const sessionText = await Deno.readTextFile(sessionPath);
    const sessionJson = JSON.parse(sessionText);
    assertEquals(sessionJson.refreshToken, refreshToken);
    assert(!sessionText.includes(token1), "session file must not contain access token");
    assert(!sessionText.includes("dummy-password-123"), "session file must not contain password");
    if (Deno.build.os !== "windows") {
      const stat = await Deno.stat(sessionPath);
      assert(stat.mode !== null);
      assertEquals(stat.mode & 0o777, 0o600, "session file permission");
    }

    // Exp is within 120s margin, so next call proactively refreshes.
    const second = await auth.getAccessToken();
    assertEquals(second.token, token2);
    assertEquals(second.generation, 2);
    assertEquals(loginCalls, 1);
    assertEquals(refreshCalls, 1);
    assertEquals(refreshCookieHeader, `refresh-token=${refreshToken}`);

    const status = await auth.getStatus();
    assert(status.configured);
    assertEquals(status.state, "authenticated");
    assert(status.envKeysDetected.includes("NOVEL_USER_ID"));
    assert(status.account !== null);
    assertEquals(status.account.usernameMasked, "al***t");
    assertEquals(status.account.role, "admin");
    assertEquals(status.account.nsfwEligible, true);
    const statusJson = JSON.stringify(status);
    assert(!statusJson.includes("dummy-password-123"));
    assert(!statusJson.includes(token1));
    assert(!statusJson.includes(token2));
    assert(!statusJson.includes(refreshToken));
    assert(!statusJson.includes("alice_test"));
  });
});

Deno.test("single-flight mutex coalesces 5 concurrent callers into one login/refresh", async () => {
  await withTempDir(async (dir) => {
    const envPath = await writeSyntheticEnv(dir);
    const runtimeDir = join(dir, "runtime");
    const nowSec = Math.floor(Date.now() / 1000);
    const token1 = makeJwt({ sub: "u1", role: "user", exp: nowSec + 3600 });
    const token2 = makeJwt({ sub: "u1", role: "user", exp: nowSec + 7200 });
    const refreshToken = makeJwt({ sub: "u1", exp: nowSec + 7 * 86400 });

    let loginCalls = 0;
    let refreshCalls = 0;
    let releaseLogin!: () => void;
    const loginGate = new Promise<void>((resolve) => {
      releaseLogin = resolve;
    });

    const mockFetch: typeof fetch = async (input) => {
      const url = urlOf(input);
      if (url === "https://auth.example.test/v1/auth/login") {
        loginCalls++;
        await loginGate;
        return plainJwtResponse(token1, refreshToken);
      }
      if (url === "https://auth.example.test/v1/auth/refresh?app=n") {
        refreshCalls++;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return plainJwtResponse(token2, refreshToken);
      }
      throw new Error(`unexpected auth URL ${url}`);
    };

    const auth = new NoveliaAuthManager({
      envFilePath: envPath,
      runtimeDir,
      authBaseUrl: "https://auth.example.test",
      fetchFn: mockFetch,
    });

    const loginPromises = Array.from({ length: 5 }, () => auth.getAccessToken());
    // Let performAuth reach fetch before releasing the gate.
    for (let i = 0; i < 100 && loginCalls === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    assertEquals(loginCalls, 1);
    releaseLogin();
    const loginResults = await Promise.all(loginPromises);
    for (const result of loginResults) {
      assertEquals(result.token, token1);
      assertEquals(result.generation, 1);
    }
    assertEquals(loginCalls, 1);

    const refreshPromises = Array.from(
      { length: 5 },
      () => auth.getAccessToken({ forceRefresh: true, failedGeneration: 1 }),
    );
    const refreshResults = await Promise.all(refreshPromises);
    for (const result of refreshResults) {
      assertEquals(result.token, token2);
      assertEquals(result.generation, 2);
    }
    assertEquals(refreshCalls, 1);
    assertEquals(loginCalls, 1);
  });
});

Deno.test("reactive 401 Token不合法或者过期 refreshes once and succeeds", async () => {
  await withTempDir(async (dir) => {
    const envPath = await writeSyntheticEnv(dir);
    const runtimeDir = join(dir, "runtime");
    const nowSec = Math.floor(Date.now() / 1000);
    const token1 = makeJwt({ sub: "u1", role: "user", exp: nowSec + 3600 });
    const token2 = makeJwt({ sub: "u1", role: "user", exp: nowSec + 7200 });
    const refreshToken = makeJwt({ sub: "u1", exp: nowSec + 7 * 86400 });

    let loginCalls = 0;
    let refreshCalls = 0;
    let apiCalls = 0;
    let secondAuthHeader: string | null = null;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = urlOf(input);
      if (url === "https://auth.example.test/v1/auth/login") {
        loginCalls++;
        return plainJwtResponse(token1, refreshToken);
      }
      if (url === "https://auth.example.test/v1/auth/refresh?app=n") {
        refreshCalls++;
        return plainJwtResponse(token2, refreshToken);
      }
      if (url === "https://api.example.test/api/user/favored") {
        apiCalls++;
        const authHeader = new Headers(init?.headers).get("authorization");
        if (apiCalls === 1) {
          assertEquals(authHeader, `Bearer ${token1}`);
          return new Response("Token不合法或者过期", { status: 401 });
        }
        secondAuthHeader = authHeader;
        return new Response(
          JSON.stringify({
            favoredWeb: [{ id: "fw1", title: "Favored Web" }],
            favoredWenku: [{ id: "fk1", title: "Favored Wenku" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected URL ${url}`);
    };

    const auth = new NoveliaAuthManager({
      envFilePath: envPath,
      runtimeDir,
      authBaseUrl: "https://auth.example.test",
      fetchFn: mockFetch,
    });
    const client = new NoveliaClient({
      auth,
      baseUrl: "https://api.example.test",
      fetchFn: mockFetch,
      jsonLimiter: fastLimiter(),
      wenkuFileLimiter: fastLimiter(),
      retryDelaysMs: [0, 0],
    });

    const favored = await client.listFavored();
    assertEquals(favored.favoredWeb.length, 1);
    assertEquals(favored.favoredWeb[0].id, "fw1");
    assertEquals(favored.favoredWenku.length, 1);
    assertEquals(loginCalls, 1);
    assertEquals(refreshCalls, 1);
    assertEquals(apiCalls, 2);
    assertEquals(secondAuthHeader, `Bearer ${token2}`);
  });
});

Deno.test("401 你还太年轻了 throws NSFW_AGE_RESTRICTED immediately with zero re-auth", async () => {
  await withTempDir(async (dir) => {
    const envPath = await writeSyntheticEnv(dir);
    const runtimeDir = join(dir, "runtime");
    const nowSec = Math.floor(Date.now() / 1000);
    const token1 = makeJwt({ sub: "u1", role: "user", exp: nowSec + 3600 });

    let loginCalls = 0;
    let refreshCalls = 0;
    let apiCalls = 0;

    const mockFetch: typeof fetch = async (input) => {
      const url = urlOf(input);
      if (url === "https://auth.example.test/v1/auth/login") {
        loginCalls++;
        return plainJwtResponse(token1);
      }
      if (url === "https://auth.example.test/v1/auth/refresh?app=n") {
        refreshCalls++;
        return plainJwtResponse(token1);
      }
      if (url === "https://api.example.test/api/novel/syosetu/n123") {
        apiCalls++;
        return new Response("你还太年轻了", { status: 401 });
      }
      throw new Error(`unexpected URL ${url}`);
    };

    const auth = new NoveliaAuthManager({
      envFilePath: envPath,
      runtimeDir,
      authBaseUrl: "https://auth.example.test",
      fetchFn: mockFetch,
    });
    const login = await auth.getAccessToken();
    assertEquals(login.generation, 1);
    assertEquals(loginCalls, 1);

    const client = new NoveliaClient({
      auth,
      baseUrl: "https://api.example.test",
      fetchFn: mockFetch,
      jsonLimiter: fastLimiter(),
      wenkuFileLimiter: fastLimiter(),
      retryDelaysMs: [0, 0],
    });

    let caught: unknown;
    try {
      await client.getWebNovel("syosetu", "n123");
    } catch (error) {
      caught = error;
    }

    assert(caught instanceof NoveliaApiError, "expected NoveliaApiError");
    assertEquals(caught.code, "NSFW_AGE_RESTRICTED");
    assertEquals(caught.status, 401);
    assertEquals(loginCalls, 1);
    assertEquals(refreshCalls, 0);
    assertEquals(apiCalls, 1);
  });
});

Deno.test("getWebChapter strips youdaoParagraphs and baiduParagraphs", async () => {
  await withTempDir(async (dir) => {
    const envPath = await writeSyntheticEnv(dir);
    const runtimeDir = join(dir, "runtime");
    const nowSec = Math.floor(Date.now() / 1000);
    const token = makeJwt({ sub: "u1", role: "user", exp: nowSec + 3600 });

    const mockFetch: typeof fetch = async (input) => {
      const url = urlOf(input);
      if (url === "https://auth.example.test/v1/auth/login") {
        return plainJwtResponse(token);
      }
      if (url === "https://api.example.test/api/novel/syosetu/n123/chapter/ch1") {
        return new Response(
          JSON.stringify({
            titleJp: "第一話",
            titleZh: "第一话",
            prevId: "ch0",
            nextId: "ch2",
            paragraphs: ["jp1", "jp2"],
            gptParagraphs: ["gpt1"],
            sakuraParagraphs: ["sakura1"],
            youdaoParagraphs: ["youdao1"],
            baiduParagraphs: ["baidu1"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected URL ${url}`);
    };

    const auth = new NoveliaAuthManager({
      envFilePath: envPath,
      runtimeDir,
      authBaseUrl: "https://auth.example.test",
      fetchFn: mockFetch,
    });
    await auth.getAccessToken();
    const client = new NoveliaClient({
      auth,
      baseUrl: "https://api.example.test",
      fetchFn: mockFetch,
      jsonLimiter: fastLimiter(),
      wenkuFileLimiter: fastLimiter(),
      retryDelaysMs: [0, 0],
    });

    const chapter = await client.getWebChapter("syosetu", "n123", "ch1");
    assertEquals(chapter.titleJp, "第一話");
    assertEquals(chapter.titleZh, "第一话");
    assertEquals(chapter.paragraphs.length, 2);
    assertEquals(chapter.gptParagraphs?.length, 1);
    assertEquals(chapter.sakuraParagraphs?.length, 1);
    assert(!("youdaoParagraphs" in chapter), "youdaoParagraphs must be stripped");
    assert(!("baiduParagraphs" in chapter), "baiduParagraphs must be stripped");
  });
});

Deno.test("downloadWenkuVolumeStream follows relative redirect against baseUrl", async () => {
  await withTempDir(async (dir) => {
    const envPath = await writeSyntheticEnv(dir);
    const runtimeDir = join(dir, "runtime");
    const nowSec = Math.floor(Date.now() / 1000);
    const token = makeJwt({ sub: "u1", role: "user", exp: nowSec + 3600 });

    let fileCalls = 0;
    let redirectCalls = 0;
    let redirectAuthHeader: string | null = null;

    const initialUrl = "https://api.example.test/api/wenku/wid1/file/vol1" +
      "?mode=jp-zh&translationsMode=priority&translations=gpt&filename=jp-zh.Yg.vol1";

    const mockFetch: typeof fetch = async (input, init) => {
      const url = urlOf(input);
      if (url === "https://auth.example.test/v1/auth/login") {
        return plainJwtResponse(token);
      }
      if (url === initialUrl) {
        fileCalls++;
        assertEquals(new Headers(init?.headers).get("authorization"), `Bearer ${token}`);
        return new Response(null, {
          status: 302,
          headers: { location: "/files-temp/wenku/final.epub" },
        });
      }
      if (url === "https://api.example.test/files-temp/wenku/final.epub") {
        redirectCalls++;
        redirectAuthHeader = new Headers(init?.headers).get("authorization");
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { "content-type": "application/epub+zip" },
        });
      }
      throw new Error(`unexpected URL ${url}`);
    };

    const auth = new NoveliaAuthManager({
      envFilePath: envPath,
      runtimeDir,
      authBaseUrl: "https://auth.example.test",
      fetchFn: mockFetch,
    });
    await auth.getAccessToken();
    const client = new NoveliaClient({
      auth,
      baseUrl: "https://api.example.test",
      fetchFn: mockFetch,
      jsonLimiter: fastLimiter(),
      wenkuFileLimiter: fastLimiter(),
      retryDelaysMs: [0, 0],
    });

    const bytes = await client.downloadWenkuVolumeStream("wid1", "vol1", "gpt");
    assertEquals(bytes.length, 4);
    assertEquals(bytes[0], 1);
    assertEquals(bytes[3], 4);
    assertEquals(fileCalls, 1);
    assertEquals(redirectCalls, 1);
    assertEquals(redirectAuthHeader, `Bearer ${token}`);
  });
});

Deno.test("TokenBucketLimiter enforces concurrency cap and aborts cleanly", async () => {
  const limiter = new TokenBucketLimiter({
    maxConcurrency: 2,
    rps: 1000,
    minJitterMs: 0,
    maxJitterMs: 0,
  });

  let active = 0;
  let maxActive = 0;
  const tasks = Array.from({ length: 5 }, (_, index) =>
    limiter.schedule(async () => {
      active++;
      if (active > maxActive) maxActive = active;
      await new Promise((resolve) => setTimeout(resolve, 15));
      active--;
      return index;
    }));

  const results = await Promise.all(tasks);
  assertEquals(results.length, 5);
  assertEquals(results.reduce((sum, value) => sum + value, 0), 10);
  assert(maxActive <= 2, `max concurrency exceeded: ${maxActive}`);
  assertEquals(maxActive, 2);
  assertEquals(active, 0);

  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let firstRan = false;
  const first = limiter.schedule(async () => {
    firstRan = true;
    await firstGate;
    return "first";
  });

  const controller = new AbortController();
  let secondRan = false;
  const second = limiter.schedule(async () => {
    secondRan = true;
    return "second";
  }, controller.signal);
  controller.abort();

  let abortError: unknown;
  try {
    await second;
  } catch (error) {
    abortError = error;
  }
  assert(abortError instanceof DOMException, "expected DOMException");
  assertEquals(abortError.name, "AbortError");
  assertEquals(secondRan, false);

  releaseFirst();
  assertEquals(await first, "first");
  assert(firstRan);

  const preAborted = new AbortController();
  preAborted.abort();
  let thirdRan = false;
  let preAbortError: unknown;
  try {
    await limiter.schedule(async () => {
      thirdRan = true;
      return "third";
    }, preAborted.signal);
  } catch (error) {
    preAbortError = error;
  }
  assert(preAbortError instanceof DOMException, "expected DOMException");
  assertEquals(preAbortError.name, "AbortError");
  assertEquals(thirdRan, false);
});

Deno.test("listAllFavoredWeb and listAllFavoredWenku paginate 0-indexed pages cleanly", async () => {
  await withTempDir(async (dir) => {
    const envPath = await writeSyntheticEnv(dir);
    const runtimeDir = join(dir, "runtime");
    const nowSec = Math.floor(Date.now() / 1000);
    const token = makeJwt({ sub: "u1", role: "user", exp: nowSec + 3600 });

    const seenPages: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = urlOf(input);
      if (url === "https://auth.example.test/v1/auth/login") {
        return plainJwtResponse(token);
      }
      if (url.includes("/api/user/favored-web/default?")) {
        const u = new URL(url);
        const page = u.searchParams.get("page");
        assertEquals(
          u.searchParams.get("provider"),
          "kakuyomu,syosetu,novelup,hameln,pixiv,alphapolis",
        );
        assertEquals(u.searchParams.get("type"), "0");
        assertEquals(u.searchParams.get("level"), "0");
        assertEquals(u.searchParams.get("translate"), "0");
        assertEquals(u.searchParams.get("sort"), "update");
        seenPages.push(`web:${page}`);
        if (page === "0") {
          return new Response(
            JSON.stringify({
              pageNumber: 2,
              items: [{ providerId: "syosetu", novelId: "n1", titleJp: "A", type: "连载中", attentions: [], keywords: [], total: 1, jp: 1, youdao: 0, gpt: 1, sakura: 1 }],
            }),
            { status: 200 },
          );
        }
        if (page === "1") {
          return new Response(
            JSON.stringify({
              pageNumber: 2,
              items: [{ providerId: "syosetu", novelId: "n2", titleJp: "B", type: "连载中", attentions: [], keywords: [], total: 1, jp: 1, youdao: 0, gpt: 0, sakura: 1 }],
            }),
            { status: 200 },
          );
        }
      }
      if (url.includes("/api/user/favored-wenku/default?")) {
        const u = new URL(url);
        const page = u.searchParams.get("page");
        seenPages.push(`wenku:${page}`);
        if (page === "0") {
          return new Response(
            JSON.stringify({
              pageNumber: 1,
              items: [{ id: "w1", title: "W1", titleZh: "W1", cover: "" }],
            }),
            { status: 200 },
          );
        }
      }
      throw new Error(`unexpected URL ${url}`);
    };

    const auth = new NoveliaAuthManager({
      envFilePath: envPath,
      runtimeDir,
      authBaseUrl: "https://auth.example.test",
      fetchFn: mockFetch,
    });
    const client = new NoveliaClient({
      auth,
      baseUrl: "https://api.example.test",
      fetchFn: mockFetch,
      jsonLimiter: fastLimiter(),
      wenkuFileLimiter: fastLimiter(),
      retryDelaysMs: [0],
    });

    const web = await client.listAllFavoredWeb("default");
    assertEquals(web.length, 2);
    assertEquals(web[0].novelId, "n1");
    assertEquals(web[1].novelId, "n2");

    const wenku = await client.listAllFavoredWenku("default");
    assertEquals(wenku.length, 1);
    assertEquals(wenku[0].id, "w1");
    assertEquals(JSON.stringify(seenPages), JSON.stringify(["web:0", "web:1", "wenku:0"]));
  });
});

Deno.test("warmup and getStatus auto-restore persisted refresh-token session without persisting access tokens", async () => {
  await withTempDir(async (dir) => {
    const envPath = await writeSyntheticEnv(dir);
    const runtimeDir = join(dir, "runtime");
    await Deno.mkdir(runtimeDir, { recursive: true });
    const nowSec = Math.floor(Date.now() / 1000);
    const accessToken = makeJwt({
      sub: "u1",
      role: "admin",
      exp: nowSec + 3600,
      crat: nowSec - 40 * 86400,
    });
    const refreshToken = makeJwt({ sub: "u1", exp: nowSec + 7 * 86400 });
    const sessionPath = join(runtimeDir, "novelia-session.json");
    await Deno.writeTextFile(
      sessionPath,
      JSON.stringify({ refreshToken }) + "\n",
      { mode: 0o600 },
    );

    let loginCalls = 0;
    let refreshCalls = 0;
    let refreshCookie: string | null = null;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = urlOf(input);
      if (url === "https://auth.example.test/v1/auth/login") {
        loginCalls++;
        return plainJwtResponse(accessToken, refreshToken);
      }
      if (url === "https://auth.example.test/v1/auth/refresh?app=n") {
        refreshCalls++;
        refreshCookie = new Headers(init?.headers).get("cookie");
        return plainJwtResponse(accessToken, refreshToken);
      }
      throw new Error(`unexpected auth URL ${url}`);
    };

    const auth = new NoveliaAuthManager({
      envFilePath: envPath,
      runtimeDir,
      authBaseUrl: "https://auth.example.test",
      fetchFn: mockFetch,
    });
    assertEquals(await auth.warmup(), true);
    assertEquals(loginCalls, 0);
    assertEquals(refreshCalls, 1);
    assertEquals(refreshCookie, `refresh-token=${refreshToken}`);
    // Already warm: another warmup makes zero network calls.
    assertEquals(await auth.warmup(), true);
    assertEquals(refreshCalls, 1);

    const status = await auth.getStatus();
    assertEquals(status.state, "authenticated");
    assertEquals(status.account?.usernameMasked, "al***t");
    assertEquals(status.account?.role, "admin");
    let sessionText = await Deno.readTextFile(sessionPath);
    let sessionJson = JSON.parse(sessionText);
    assertEquals(sessionJson.refreshToken, refreshToken);
    assert(!sessionText.includes(accessToken), "session file must not contain access token");
    assert(!sessionText.includes("dummy-password-123"), "session file must not contain password");
    assert(!Object.prototype.hasOwnProperty.call(sessionJson, "accessToken"));

    // Simulated restart: fresh auth instance auto-restores via getStatus().
    loginCalls = 0;
    refreshCalls = 0;
    const restarted = new NoveliaAuthManager({
      envFilePath: envPath,
      runtimeDir,
      authBaseUrl: "https://auth.example.test",
      fetchFn: mockFetch,
    });
    const restored = await restarted.getStatus();
    assertEquals(restored.state, "authenticated");
    assertEquals(restored.account?.usernameMasked, "al***t");
    assert(restored.tokenExpiresAt !== null);
    assertEquals(loginCalls, 0);
    assertEquals(refreshCalls, 1);
    sessionText = await Deno.readTextFile(sessionPath);
    sessionJson = JSON.parse(sessionText);
    assertEquals(sessionJson.refreshToken, refreshToken);
    assert(!sessionText.includes(accessToken), "restored session must not persist access token");

    // No credentials configured: warmup returns false with zero network I/O.
    let networkCalls = 0;
    const unconfigured = new NoveliaAuthManager({
      envFilePath: join(dir, "missing.env"),
      runtimeDir,
      authBaseUrl: "https://auth.example.test",
      fetchFn: async () => {
        networkCalls++;
        throw new Error("network must not be called");
      },
    });
    assertEquals(await unconfigured.warmup(), false);
    assertEquals(networkCalls, 0);
  });
});

Deno.test("updateRateLimits clamps jsonConcurrency to 8, jsonRps to 16, and switches jitter", async () => {
  await withTempDir(async (dir) => {
    const auth = new NoveliaAuthManager({
      envFilePath: join(dir, "missing.env"),
      runtimeDir: join(dir, "runtime"),
    });
    const client = new NoveliaClient({ auth });
    type LimiterSnapshot = {
      maxConcurrency: number;
      rps: number;
      minJitterMs: number;
      maxJitterMs: number;
      minIntervalMs: number;
    };
    const inspect = () => {
      const jsonLimiter = (client as unknown as {
        jsonLimiter: LimiterSnapshot;
      }).jsonLimiter;
      const wenkuLimiter = (client as unknown as {
        wenkuFileLimiter: LimiterSnapshot;
      }).wenkuFileLimiter;
      return {
        json: jsonLimiter,
        wenku: wenkuLimiter,
      };
    };

    client.updateRateLimits({
      jsonConcurrency: 99,
      jsonRps: 99,
      wenkuCooldownMs: 999_999,
    });
    let limits = inspect();
    assertEquals(limits.json.maxConcurrency, 8);
    assertEquals(limits.json.rps, 16);
    assertEquals(limits.json.minJitterMs, 20);
    assertEquals(limits.json.maxJitterMs, 80);
    assertEquals(limits.wenku.minIntervalMs, 10_000);

    client.updateRateLimits({
      jsonConcurrency: 4,
      jsonRps: 2,
      wenkuCooldownMs: 10,
    });
    limits = inspect();
    assertEquals(limits.json.maxConcurrency, 4);
    assertEquals(limits.json.rps, 2);
    assertEquals(limits.json.minJitterMs, 20);
    assertEquals(limits.json.maxJitterMs, 80);
    assertEquals(limits.wenku.minIntervalMs, 500);

    client.updateRateLimits({
      jsonConcurrency: 0,
      jsonRps: 0,
      wenkuCooldownMs: 0,
    });
    limits = inspect();
    assertEquals(limits.json.maxConcurrency, 1);
    assertEquals(limits.json.rps, 0.2);
    assertEquals(limits.json.minJitterMs, 100);
    assertEquals(limits.json.maxJitterMs, 350);
    assertEquals(limits.wenku.minIntervalMs, 500);

    client.updateRateLimits({
      jsonConcurrency: -5,
      jsonRps: 0.05,
      wenkuCooldownMs: -100,
    });
    limits = inspect();
    assertEquals(limits.json.maxConcurrency, 1);
    assertEquals(limits.json.rps, 0.2);
    assertEquals(limits.json.minJitterMs, 100);
    assertEquals(limits.json.maxJitterMs, 350);
    assertEquals(limits.wenku.minIntervalMs, 500);

    client.updateRateLimits({
      jsonConcurrency: 2,
      jsonRps: 8,
      wenkuCooldownMs: 1500,
    });
    limits = inspect();
    assertEquals(limits.json.maxConcurrency, 2);
    assertEquals(limits.json.rps, 8);
    assertEquals(limits.json.minJitterMs, 20);
    assertEquals(limits.json.maxJitterMs, 80);
  });
});
