import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import {
  appspaceApi,
  AppspaceHttpError,
  appspacePaged,
  appspaceSinglePage,
  instanceName,
  isHttpStatus,
  parseRetryAfter,
  retryPolicy,
} from "./_client.ts";
import { type Seen, stubAppspace } from "./_testing.ts";

function g(subjectId: string) {
  return {
    subjectId,
    refreshToken: "r",
    baseUrl: "https://api.example.com",
  };
}

async function withFastRetries(fn: () => Promise<void>) {
  const saved = { ...retryPolicy };
  retryPolicy.baseDelayMs = 0;
  retryPolicy.maxDelayMs = 0;
  try {
    await fn();
  } finally {
    Object.assign(retryPolicy, saved);
  }
}

const api = (seen: Seen[]) =>
  seen.filter((s) => s.url.pathname !== "/api/v3/authorization/token");

Deno.test("appspaceApi: non-2xx throws AppspaceHttpError carrying the status", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/things": { status: 409, body: { message: "id 404 taken" } },
  });
  try {
    const err = await assertRejects(
      () => appspaceApi("/api/v3/things", g("client-409"), { method: "POST" }),
      AppspaceHttpError,
    );
    assertEquals(err.status, 409);
    assertEquals(err.method, "POST");
    assert(isHttpStatus(err, 409));
    assert(!isHttpStatus(err, 404), "status comes from the response, not text");
  } finally {
    restore();
  }
});

Deno.test("appspaceApi: GET retries 429 then succeeds, honouring Retry-After", async () => {
  await withFastRetries(async () => {
    const seen: Seen[] = [];
    const restore = stubAppspace(seen, {
      "/api/v3/things": [
        { status: 429, body: {}, headers: { "retry-after": "0" } },
        { status: 503, body: {} },
        { status: 200, body: { ok: true } },
      ],
    });
    try {
      const out = await appspaceApi("/api/v3/things", g("client-429"));
      assertEquals(out, { ok: true });
      assertEquals(api(seen).length, 3);
    } finally {
      restore();
    }
  });
});

Deno.test("appspaceApi: POST is never retried on 429", async () => {
  await withFastRetries(async () => {
    const seen: Seen[] = [];
    const restore = stubAppspace(seen, {
      "/api/v3/things": { status: 429, body: {} },
    });
    try {
      const err = await assertRejects(
        () =>
          appspaceApi("/api/v3/things", g("client-post"), {
            method: "POST",
            body: { a: 1 },
          }),
        AppspaceHttpError,
      );
      assertEquals(err.status, 429);
      assertEquals(api(seen).length, 1);
    } finally {
      restore();
    }
  });
});

Deno.test("appspaceApi: GET gives up after maxRetries", async () => {
  await withFastRetries(async () => {
    const seen: Seen[] = [];
    const restore = stubAppspace(seen, {
      "/api/v3/things": { status: 500, body: {} },
    });
    try {
      await assertRejects(
        () => appspaceApi("/api/v3/things", g("client-500")),
        AppspaceHttpError,
      );
      assertEquals(api(seen).length, retryPolicy.maxRetries + 1);
    } finally {
      restore();
    }
  });
});

Deno.test("appspaceApi: refuses a cross-origin absolute path", async () => {
  await assertRejects(
    () => appspaceApi("https://evil.example.net/x", g("client-origin")),
    Error,
    "cross-origin",
  );
});

Deno.test("appspaceApi: every request carries an abort signal", async () => {
  const original = globalThis.fetch;
  const signals: Array<AbortSignal | null | undefined> = [];
  globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
    signals.push(init?.signal);
    const body = String(_input).includes("/authorization/token")
      ? { accessToken: "t", expiresIn: 3600 }
      : { ok: true };
    return Promise.resolve(new Response(JSON.stringify(body)));
  }) as typeof fetch;
  try {
    await appspaceApi("/api/v3/things", g("client-timeout"));
    assertEquals(signals.length, 2, "token exchange plus the call");
    assert(signals.every((s) => s instanceof AbortSignal));
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("appspacePaged: reports truncated when more items exist than maxItems", async () => {
  const seen: Seen[] = [];
  const all = Array.from({ length: 7 }, (_, i) => ({ id: `id-${i}` }));
  const restore = stubAppspace(seen, {
    "/api/v3/things": (s) => {
      const start = Number(s.url.searchParams.get("start"));
      const limit = Number(s.url.searchParams.get("limit"));
      return { status: 200, body: { items: all.slice(start, start + limit) } };
    },
  });
  try {
    const capped = await appspacePaged("/api/v3/things", g("paged-a"), {
      maxItems: 5,
      pageSize: 2,
    });
    assertEquals(capped.items.length, 5);
    assertEquals(capped.truncated, true);

    const exact = await appspacePaged("/api/v3/things", g("paged-a"), {
      maxItems: 7,
      pageSize: 3,
    });
    assertEquals(exact.items.length, 7);
    assertEquals(exact.truncated, false, "exactly maxItems is not truncated");

    const uncapped = await appspacePaged("/api/v3/things", g("paged-a"), {
      pageSize: 3,
    });
    assertEquals(uncapped.items.length, 7);
    assertEquals(uncapped.truncated, false);
  } finally {
    restore();
  }
});

Deno.test("parseRetryAfter: seconds, HTTP date, and junk", () => {
  assertEquals(parseRetryAfter("3"), 3000);
  assertEquals(parseRetryAfter(null), undefined);
  assertEquals(parseRetryAfter("soon"), undefined);
  const future = new Date(Date.now() + 10_000).toUTCString();
  const ms = parseRetryAfter(future)!;
  assert(ms > 5_000 && ms <= 10_000);
});

Deno.test("instanceName: same label, different ids never collide", () => {
  const a = instanceName(
    "Lobby Display",
    "aaaaaaaa-0000-0000-0000-000000000001",
  );
  const b = instanceName(
    "Lobby Display",
    "bbbbbbbb-0000-0000-0000-000000000001",
  );
  assert(a !== b);
  assertEquals(a, "lobby-display-aaaaaaaa");
  assertEquals(instanceName(undefined, "cccccccc-1"), "item-cccccccc");
});

Deno.test("appspacePaged: stops when the server ignores start and replays a page", async () => {
  const seen: Seen[] = [];
  const page = [{ id: "id-a" }, { id: "id-b" }];
  const restore = stubAppspace(seen, {
    "/api/v3/things": { status: 200, body: { items: page } },
  });
  try {
    const out = await appspacePaged("/api/v3/things", g("paged-replay"), {
      maxItems: 50,
      pageSize: 2,
    });
    assertEquals(out.items.map((i) => i.id), ["id-a", "id-b"]);
    assertEquals(api(seen).length, 2);
  } finally {
    restore();
  }
});

Deno.test("getAccessToken: a 2xx without accessToken fails clearly", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (() =>
    Promise.resolve(
      new Response(JSON.stringify({ expiresIn: 3600 })),
    )) as typeof fetch;
  try {
    await assertRejects(
      () => appspaceApi("/api/v3/things", g("client-badtoken")),
      Error,
      "without a usable accessToken",
    );
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("appspaceSinglePage: sends no start/limit and flags truncation from the envelope", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/one": { status: 200, body: { items: [{ id: "a" }], size: 3 } },
    "/api/v3/arr": {
      status: 200,
      body: [{ id: "a" }, { id: "b" }, { id: "c" }],
    },
  });
  try {
    const one = await appspaceSinglePage("/api/v3/one", g("single"), {
      params: { q: "x" },
    });
    assertEquals(one.items.length, 1);
    assertEquals(one.truncated, true);
    const req = api(seen)[0].url.searchParams;
    assertEquals(req.get("start"), null);
    assertEquals(req.get("limit"), null);
    assertEquals(req.get("q"), "x");

    const arr = await appspaceSinglePage("/api/v3/arr", g("single"), {
      maxItems: 2,
    });
    assertEquals(arr.items.map((i) => i.id), ["a", "b"]);
    assertEquals(arr.truncated, true);
  } finally {
    restore();
  }
});
