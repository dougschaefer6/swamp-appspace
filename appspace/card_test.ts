import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { stub } from "jsr:@std/testing@1.0.16/mock";
import { zipSync } from "npm:fflate@0.8.4";
import {
  chromiumSandboxFlags,
  DownloadLimitError,
  model,
  pullLimits,
  SubprocessTimeoutError,
  subprocessTimeouts,
} from "./card.ts";
import { AppspaceHttpError } from "./_client.ts";
import {
  type Answer,
  fakeContext as sharedFakeContext,
  type Seen,
  stubAppspace,
} from "./_testing.ts";

let ctxCounter = 0;
/** Shared fake context (schema-validated writes) with a fresh token key. */
function fakeContext(subjectId = `card-${++ctxCounter}`) {
  return sharedFakeContext(subjectId, model);
}

// deno-lint-ignore no-explicit-any
const methods = model.methods as any;

async function scaffoldInto(dir: string) {
  const { context } = fakeContext();
  await methods.scaffold.execute({
    path: dir,
    id: "com.example.test.card",
    name: "Test Card",
    developer: "Example",
  }, context);
}

async function validate(dir: string): Promise<string[]> {
  const { context, written } = fakeContext();
  await methods.validate.execute({ path: dir }, context);
  // deno-lint-ignore no-explicit-any
  return (written[0].data as any).warnings;
}

Deno.test("scaffold writes an array-form model matching the schema", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await scaffoldInto(dir);
    const model = JSON.parse(await Deno.readTextFile(`${dir}/model.json`));
    const schema = JSON.parse(await Deno.readTextFile(`${dir}/schema.json`));
    assert(Array.isArray(model.inputs), "model.inputs must be an array");
    assertEquals(
      model.inputs.map((i: { name: string }) => i.name),
      schema.inputs.map((i: { name: string }) => i.name),
    );
    for (const input of model.inputs) {
      assertEquals(input.name, input.name.toLowerCase());
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("scaffold output validates with no warnings", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await scaffoldInto(dir);
    assertEquals(await validate(dir), []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("scaffold wires index.html to the bundled CardAPI and documents it", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await scaffoldInto(dir);
    const html = await Deno.readTextFile(`${dir}/index.html`);
    assert(html.includes('src="console/cardapi.js"'));
    assert(html.includes('src="console/jquery-3.7.1.min.js"'));
    assert(html.includes("subscribeModelUpdate"));
    assert(html.includes("notifyOnLoad"));
    assert(!html.includes("new window.CardAPI"), "stale CardAPI usage");
    const sources = await Deno.readTextFile(`${dir}/SOURCES.md`);
    assert(sources.includes("console/cardapi.js"));
    assert((await Deno.stat(`${dir}/console`)).isDirectory);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("validate flags an object-form model", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await scaffoldInto(dir);
    await Deno.writeTextFile(
      `${dir}/model.json`,
      JSON.stringify({
        inputs: {
          headline: { value: "x" },
          backgroundcolor: { value: "#000" },
        },
      }),
    );
    const warnings = await validate(dir);
    assert(
      warnings.some((w) => w.includes("expect an array")),
      `expected an object-form warning, got ${JSON.stringify(warnings)}`,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/** Swap globalThis.fetch for a stub keyed by URL path; returns restore. */
function stubFetch(files: Record<string, string>, seen: string[]) {
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request) => {
    const u = new URL(input.toString());
    seen.push(u.href);
    const body = files[u.pathname];
    return Promise.resolve(
      body === undefined
        ? new Response("missing", { status: 404 })
        : new Response(body, { status: 200 }),
    );
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

const BUNDLE = "/contents/net1/abc123/";

Deno.test("pullCard by contentUrl fetches the bundle root without the template API", async () => {
  const dir = await Deno.makeTempDir();
  const seen: string[] = [];
  const restore = stubFetch({
    [`${BUNDLE}manifest.json`]: "{}",
    [`${BUNDLE}schema.json`]: "{}",
    [`${BUNDLE}model.json`]: "[]",
    [`${BUNDLE}index.html`]: '<script src="js/app.js"></script>',
    [`${BUNDLE}js/app.js`]: "1",
  }, seen);
  const { context, written } = fakeContext();
  try {
    await methods.pullCard.execute({
      contentUrl: `https://cdn.example.com${BUNDLE}index.html`,
      destDir: dir,
      includeAssets: true,
    }, context);
  } finally {
    restore();
  }
  assert(seen.every((u) => u.startsWith(`https://cdn.example.com${BUNDLE}`)));
  assertEquals(await Deno.readTextFile(`${dir}/js/app.js`), "1");
  assertEquals(written[0].name, "abc123");
  await Deno.remove(dir, { recursive: true });
});

Deno.test("pullCard refuses index.html refs that escape destDir", async () => {
  const root = await Deno.makeTempDir();
  const dir = `${root}/dest`;
  const seen: string[] = [];
  const restore = stubFetch({
    [`${BUNDLE}manifest.json`]: "{}",
    [`${BUNDLE}schema.json`]: "{}",
    [`${BUNDLE}model.json`]: "[]",
    [`${BUNDLE}index.html`]:
      '<script src="../escape.js"></script><link href="a/../../b.css">',
    "/contents/net1/escape.js": "pwned",
  }, seen);
  const { context } = fakeContext();
  try {
    await methods.pullCard.execute({
      contentUrl: `https://cdn.example.com${BUNDLE}index.html`,
      destDir: dir,
      includeAssets: true,
    }, context);
  } finally {
    restore();
  }
  let escaped = true;
  try {
    await Deno.stat(`${root}/escape.js`);
  } catch {
    escaped = false;
  }
  assertEquals(escaped, false);
  assert(!seen.some((u) => u.includes("escape.js")));
  await Deno.remove(root, { recursive: true });
});

Deno.test("pullCard needs exactly one of templateId or contentUrl, and https", async () => {
  const { context } = fakeContext();
  for (
    const args of [
      { destDir: "/nonexistent" },
      {
        destDir: "/nonexistent",
        templateId: "t",
        contentUrl: "https://x.example/a/index.html",
      },
      { destDir: "/nonexistent", contentUrl: "http://x.example/a/index.html" },
    ]
  ) {
    let threw = false;
    try {
      await methods.pullCard.execute(args, context);
    } catch {
      threw = true;
    }
    assert(threw, JSON.stringify(args));
  }
});

/** Fake pid used by the Deno.Command fakes; never a real process group. */
const FAKE_PID = 1;

function streamOf(text: string | Uint8Array): ReadableStream<Uint8Array> {
  const bytes = typeof text === "string"
    ? new TextEncoder().encode(text)
    : text;
  return new ReadableStream({
    start(c) {
      if (bytes.length) c.enqueue(bytes);
      c.close();
    },
  });
}

/** A finished fake ChildProcess: piped output and an exit status. */
function finishedChild(code: number, stdout: string, stderr: string) {
  return {
    pid: FAKE_PID,
    stdout: streamOf(stdout),
    stderr: streamOf(stderr),
    status: Promise.resolve({ code, success: code === 0, signal: null }),
    kill: () => {},
  };
}

/** A Deno.Command stand-in whose child exits with a fixed result. */
function fakeCommand(
  calls: Array<{ cmd: string; args: string[]; cwd?: string }>,
  code: number,
  stdout: string,
  stderr: string,
) {
  // A plain function: `new` on it returns the object below, and stub() can
  // call it without `new` too.
  return function (cmd: string, opts: { args: string[]; cwd?: string }) {
    calls.push({ cmd, args: opts.args, cwd: opts.cwd });
    return { spawn: () => finishedChild(code, stdout, stderr) };
  };
}

Deno.test("card build runs the command in the project dir and records its output", async () => {
  const calls: Array<{ cmd: string; args: string[]; cwd?: string }> = [];
  const s = stub(
    Deno,
    "Command",
    // deno-lint-ignore no-explicit-any
    fakeCommand(calls, 0, "built", "") as any,
  );
  const { context, written } = fakeContext();
  try {
    await methods.build.execute(
      { path: "/tmp/acme-card", command: "npm", args: ["run", "build"] },
      context,
    );
  } finally {
    s.restore();
  }
  assertEquals(calls, [{
    cmd: "npm",
    args: ["run", "build"],
    cwd: "/tmp/acme-card",
  }]);
  assertEquals(written.length, 1);
  assertEquals(written[0].spec, "cardBuild");
  const data = written[0].data as Record<string, unknown>;
  assertEquals(data.command, "npm run build");
  assertEquals(data.stdout, "built");
});

Deno.test("card build fails with the exit code and stderr on a non-zero exit", async () => {
  const calls: Array<{ cmd: string; args: string[]; cwd?: string }> = [];
  const s = stub(
    Deno,
    "Command",
    // deno-lint-ignore no-explicit-any
    fakeCommand(calls, 2, "", "missing script") as any,
  );
  const { context, written } = fakeContext();
  try {
    await assertRejects(
      () =>
        methods.build.execute(
          { path: "/tmp/acme-card", command: "npm", args: ["run", "build"] },
          context,
        ),
      Error,
      "exit 2",
    );
  } finally {
    s.restore();
  }
  assertEquals(written.length, 0);
});

Deno.test("card templateUpdate schema matches UpdateCardTemplate's boolean answer", () => {
  const schema = model.resources.templateUpdate.schema;
  assert(
    schema.safeParse({
      id: "tpl-1",
      patch: {
        cardTemplateId: "tpl-1",
        cardTemplateTypeId: "type-1",
        name: "Acme Lobby",
        model: { a: 1 },
      },
      result: true,
    }).success,
  );
  assert(!schema.safeParse({ id: "tpl-1", patch: {}, result: "yes" }).success);
});

const TPL = "00000000-0000-0000-0000-0000000000a1";
const TYPE = "00000000-0000-0000-0000-0000000000b1";
const TPL_PATH = `/api/v3/libraries/cardtemplates/${TPL}`;

function paged(items: unknown[]): Answer {
  return {
    status: 200,
    body: { items, limit: 100, size: items.length, start: 0 },
  };
}

/** A paged route that honours start/limit over a fixed item list. */
function pagedRoute(all: Array<Record<string, unknown>>) {
  return (seen: Seen): Answer => {
    const start = Number(seen.url.searchParams.get("start") ?? 0);
    const limit = Number(seen.url.searchParams.get("limit") ?? 100);
    const items = all.slice(start, start + limit);
    return {
      status: 200,
      body: { items, limit, size: items.length, start },
    };
  };
}

function apiCalls(seen: Seen[]) {
  return seen.filter((c) => c.url.pathname !== "/api/v3/authorization/token");
}

Deno.test("updateTemplate merges the existing template into the full-replace PUT", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    [`GET ${TPL_PATH}`]: {
      status: 200,
      body: {
        id: TPL,
        name: "Acme Lobby",
        cardTemplateType: {
          id: TYPE,
          key: "acme.lobby",
          name: "Acme Lobby Type",
        },
        model: { inputs: [{ name: "headline", value: "Hello" }] },
        schema: { inputs: [{ name: "headline" }] },
        permissions: [{ userId: "u1" }],
      },
    },
    [`PUT ${TPL_PATH}`]: { status: 200, body: true },
  });
  const { context, written } = fakeContext();
  try {
    await methods.updateTemplate.execute(
      { id: TPL, name: "Acme Lobby West" },
      context,
    );
  } finally {
    restore();
  }
  const api = apiCalls(seen);
  assertEquals(api.map((c) => c.method), ["GET", "PUT"]);
  assertEquals(api[1].body, {
    cardTemplateId: TPL,
    cardTemplateTypeId: TYPE,
    name: "Acme Lobby West",
    model: { inputs: [{ name: "headline", value: "Hello" }] },
    schema: { inputs: [{ name: "headline" }] },
    permissions: [{ userId: "u1" }],
  });
  assertEquals(written[0].spec, "templateUpdate");
  assertEquals((written[0].data as { result: boolean }).result, true);
});

Deno.test("updateTemplate overrides only the fields passed and keeps a given type id", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    [`GET ${TPL_PATH}`]: {
      status: 200,
      body: { id: TPL, name: "Acme Lobby", model: { a: 1 }, schema: { b: 2 } },
    },
    [`PUT ${TPL_PATH}`]: { status: 200, body: true },
  });
  const { context } = fakeContext();
  try {
    await methods.updateTemplate.execute(
      { id: TPL, cardTemplateTypeId: TYPE, model: { a: 9 }, theme: { c: 3 } },
      context,
    );
  } finally {
    restore();
  }
  assertEquals(apiCalls(seen)[1].body, {
    cardTemplateId: TPL,
    cardTemplateTypeId: TYPE,
    name: "Acme Lobby",
    model: { a: 9 },
    schema: { b: 2 },
    theme: { c: 3 },
  });
});

Deno.test("updateTemplate refuses to PUT when the type ID cannot be recovered", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    [`GET ${TPL_PATH}`]: { status: 200, body: { id: TPL } },
  });
  const { context, written } = fakeContext();
  try {
    await assertRejects(
      () => methods.updateTemplate.execute({ id: TPL }, context),
      Error,
      "no cardTemplateType.id",
    );
  } finally {
    restore();
  }
  assert(!seen.some((c) => c.method === "PUT"));
  assertEquals(written.length, 0);
});

Deno.test("createTemplate returns an existing same-named template without POSTing", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "GET /api/v3/libraries/cardtemplates": paged([
      {
        id: TPL,
        name: "Acme Lobby",
        cardTemplateType: {
          id: TYPE,
          key: "acme.lobby",
          name: "Acme Lobby Type",
        },
      },
      {
        id: "other",
        name: "Acme Lobby 2",
        cardTemplateType: {
          id: TYPE,
          key: "acme.lobby",
          name: "Acme Lobby Type",
        },
      },
    ]),
  });
  const { context, written } = fakeContext();
  try {
    await methods.createTemplate.execute(
      { cardTemplateTypeId: TYPE, name: "Acme Lobby" },
      context,
    );
  } finally {
    restore();
  }
  assert(
    !seen.some((c) =>
      c.method === "POST" && c.url.pathname !== "/api/v3/authorization/token"
    ),
  );
  const get = apiCalls(seen)[0];
  assertEquals(get.url.searchParams.get("keyword"), "Acme Lobby");
  assertEquals(get.url.searchParams.get("cardtemplatetypeid"), TYPE);
  assertEquals(written.length, 1);
  assertEquals(written[0].name, TPL);
});

Deno.test("createTemplate POSTs when absent and reads the new record back by name", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "GET /api/v3/libraries/cardtemplates": [
      paged([]),
      paged([{
        id: TPL,
        name: "Acme Lobby",
        cardTemplateType: {
          id: TYPE,
          key: "acme.lobby",
          name: "Acme Lobby Type",
        },
      }]),
    ],
    "POST /api/v3/libraries/cardtemplates": { status: 200, body: true },
  });
  const { context, written } = fakeContext();
  try {
    await methods.createTemplate.execute(
      { cardTemplateTypeId: TYPE, name: "Acme Lobby", model: { a: 1 } },
      context,
    );
  } finally {
    restore();
  }
  const api = apiCalls(seen);
  assertEquals(api.map((c) => c.method), ["GET", "POST", "GET"]);
  assertEquals(api[1].body, {
    cardTemplateTypeId: TYPE,
    name: "Acme Lobby",
    model: { a: 1 },
  });
  assertEquals(written[0].name, TPL);
  assert(written.every((w) => w.name !== "new"));
});

Deno.test("createTemplate refuses to guess between duplicate same-named templates", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "GET /api/v3/libraries/cardtemplates": paged([
      { id: "t1", name: "Acme Lobby" },
      { id: "t2", name: "Acme Lobby" },
    ]),
  });
  const { context, written } = fakeContext();
  try {
    await assertRejects(
      () =>
        methods.createTemplate.execute(
          { cardTemplateTypeId: TYPE, name: "Acme Lobby" },
          context,
        ),
      Error,
      "refusing to guess",
    );
  } finally {
    restore();
  }
  assertEquals(written.length, 0);
});

Deno.test("createTemplate fails when the API answers false", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "GET /api/v3/libraries/cardtemplates": paged([]),
    "POST /api/v3/libraries/cardtemplates": { status: 200, body: false },
  });
  const { context, written } = fakeContext();
  try {
    await assertRejects(
      () =>
        methods.createTemplate.execute(
          { cardTemplateTypeId: TYPE, name: "Acme Lobby" },
          context,
        ),
      Error,
      "answered false",
    );
  } finally {
    restore();
  }
  assertEquals(written.length, 0);
});

Deno.test("listTemplates pages to maxItems and records truncation", async () => {
  const seen: Seen[] = [];
  const all = [1, 2, 3].map((n) => ({ id: `tpl-${n}`, name: "Acme" }));
  const restore = stubAppspace(seen, {
    "/api/v3/libraries/cardtemplates": pagedRoute(all),
  });
  const { context, written } = fakeContext();
  try {
    await methods.listTemplates.execute({ maxItems: 2 }, context);
  } finally {
    restore();
  }
  const templates = written.filter((w) => w.spec === "cardTemplate");
  assertEquals(templates.map((w) => w.name), ["tpl-1", "tpl-2"]);
  const result = written.find((w) => w.spec === "listResult")!;
  assertEquals((result.data as { truncated: boolean }).truncated, true);
  assertEquals((result.data as { count: number }).count, 2);
});

Deno.test("getTemplate surfaces an AppspaceHttpError with the status", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {});
  const { context, written } = fakeContext();
  try {
    const err = await assertRejects(
      () => methods.getTemplate.execute({ id: "missing" }, context),
      AppspaceHttpError,
    );
    assertEquals(err.status, 404);
  } finally {
    restore();
  }
  assertEquals(written.length, 0);
});

const CH = "00000000-0000-0000-0000-0000000000c1";

Deno.test("inspectChannel writes channel, playlist items and a truncated listResult", async () => {
  const seen: Seen[] = [];
  const items = [1, 2, 3].map((n) => ({
    id: `item-${n}`,
    name: "2",
    channelId: CH,
    contentId: `content-${n}`,
    type: "Card",
    contentURL: `https://cdn.example.com/contents/n/content-${n}/1/index.html`,
  }));
  const restore = stubAppspace(seen, {
    [`/api/v3/channeldirectory/${CH}`]: {
      status: 200,
      body: { id: CH, name: "Acme Lobby" },
    },
    [`/api/v3/channelplaylist/${CH}/items`]: pagedRoute(items),
  });
  const { context, written } = fakeContext();
  try {
    await methods.inspectChannel.execute(
      { channelId: CH, includeContentModels: false, maxItems: 2 },
      context,
    );
  } finally {
    restore();
  }
  assertEquals(written.map((w) => w.spec), [
    "channel",
    "channelPlaylistItem",
    "channelPlaylistItem",
    "listResult",
  ]);
  const result = written[3].data as { truncated: boolean; scope: string };
  assertEquals(result.truncated, true);
  assertEquals(result.scope, CH);
});

Deno.test("inspectChannel stores deployed content models for card items", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    [`/api/v3/channeldirectory/${CH}`]: {
      status: 200,
      body: { id: CH, name: "Acme Lobby" },
    },
    [`/api/v3/channelplaylist/${CH}/items`]: paged([{
      id: "item-1",
      name: "Welcome",
      channelId: CH,
      contentId: "content-1",
      type: "Card",
      contentURL: "https://api.example.com/contents/n/content-1/7/index.html",
    }]),
    "/contents/n/content-1/7/model.json": {
      status: 200,
      body: { inputs: [{ name: "headline", value: "Hi" }] },
    },
  });
  const { context, written } = fakeContext();
  try {
    await methods.inspectChannel.execute(
      { channelId: CH, includeContentModels: true, maxItems: 500 },
      context,
    );
  } finally {
    restore();
  }
  const cm = written.find((w) => w.spec === "contentModel")!;
  assertEquals(cm.name, "content-1-v7");
  assertEquals((cm.data as { version: string }).version, "7");
  const result = written.find((w) => w.spec === "listResult")!;
  assertEquals((result.data as { truncated: boolean }).truncated, false);
});

function contentRoutes(modelAnswer: (seen: Seen) => Answer) {
  return {
    "/api/v3/libraries/contents/content-1": {
      status: 200,
      body: {
        contentURL: "https://cdn.example.com/contents/n/content-1/3/index.html",
      },
    },
    "/contents/n/content-1/3/model.json": modelAnswer,
  };
}

for (const status of [401, 403]) {
  Deno.test(`getContentModel rethrows a ${status} instead of falling back to the CDN`, async () => {
    const seen: Seen[] = [];
    const restore = stubAppspace(
      seen,
      contentRoutes(() => ({ status, body: { message: "denied" } })),
    );
    const { context, written } = fakeContext();
    try {
      const err = await assertRejects(
        () =>
          methods.getContentModel.execute({ contentId: "content-1" }, context),
        AppspaceHttpError,
      );
      assertEquals(err.status, status);
    } finally {
      restore();
    }
    assert(!seen.some((c) => c.url.host === "cdn.example.com"));
    assertEquals(written.length, 0);
  });
}

Deno.test("getContentModel falls back to the CDN URL on a non-auth API failure", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(
    seen,
    contentRoutes((s) =>
      s.url.host === "cdn.example.com"
        ? { status: 200, body: { inputs: [], customData: { k: 1 } } }
        : { status: 404, body: { message: "not here" } }
    ),
  );
  const { context, written } = fakeContext();
  try {
    await methods.getContentModel.execute({ contentId: "content-1" }, context);
  } finally {
    restore();
  }
  const cdn = seen.find((c) => c.url.host === "cdn.example.com")!;
  assertEquals(cdn.auth, null);
  assertEquals(written[0].spec, "contentModel");
  assertEquals((written[0].data as { customData: unknown }).customData, {
    k: 1,
  });
});

Deno.test("pullCard fails when a required file exceeds the per-file cap", async () => {
  const dir = await Deno.makeTempDir();
  const saved = { ...pullLimits };
  pullLimits.maxFileBytes = 10;
  const restore = stubFetch({
    [`${BUNDLE}manifest.json`]: JSON.stringify({ padding: "x".repeat(40) }),
  }, []);
  const { context, written } = fakeContext();
  try {
    await assertRejects(
      () =>
        methods.pullCard.execute({
          contentUrl: `https://cdn.example.com${BUNDLE}index.html`,
          destDir: dir,
          includeAssets: true,
        }, context),
      DownloadLimitError,
    );
  } finally {
    restore();
    Object.assign(pullLimits, saved);
    await Deno.remove(dir, { recursive: true });
  }
  assertEquals(written.length, 0);
});

Deno.test("pullCard does not swallow an oversized optional asset", async () => {
  const dir = await Deno.makeTempDir();
  const saved = { ...pullLimits };
  pullLimits.maxFileBytes = 64;
  const restore = stubFetch({
    [`${BUNDLE}manifest.json`]: "{}",
    [`${BUNDLE}schema.json`]: "{}",
    [`${BUNDLE}model.json`]: "[]",
    [`${BUNDLE}index.html`]: '<script src="js/app.js"></script>',
    [`${BUNDLE}js/app.js`]: "x".repeat(500),
  }, []);
  const { context } = fakeContext();
  try {
    await assertRejects(
      () =>
        methods.pullCard.execute({
          contentUrl: `https://cdn.example.com${BUNDLE}index.html`,
          destDir: dir,
          includeAssets: true,
        }, context),
      DownloadLimitError,
      "js/app.js",
    );
  } finally {
    restore();
    Object.assign(pullLimits, saved);
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("pullCard fails when the whole pull exceeds the total cap", async () => {
  const dir = await Deno.makeTempDir();
  const saved = { ...pullLimits };
  pullLimits.maxTotalBytes = 30;
  const restore = stubFetch({
    [`${BUNDLE}manifest.json`]: "x".repeat(20),
    [`${BUNDLE}schema.json`]: "y".repeat(20),
  }, []);
  const { context } = fakeContext();
  try {
    await assertRejects(
      () =>
        methods.pullCard.execute({
          contentUrl: `https://cdn.example.com${BUNDLE}index.html`,
          destDir: dir,
          includeAssets: false,
        }, context),
      DownloadLimitError,
      "schema.json",
    );
  } finally {
    restore();
    Object.assign(pullLimits, saved);
    await Deno.remove(dir, { recursive: true });
  }
});

async function scaffoldWithAssets(dir: string) {
  await scaffoldInto(dir);
  await Deno.writeTextFile(`${dir}/console/cardapi.js`, "// cardapi stub");
  await Deno.writeTextFile(
    `${dir}/console/jquery-3.7.1.min.js`,
    "// jquery stub",
  );
}

Deno.test("package zips the project contents at the root and verifyPackage passes it", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await scaffoldWithAssets(dir);
    await Deno.mkdir(`${dir}/.swamp`);
    await Deno.writeTextFile(`${dir}/.swamp/_extension_catalog.db`, "db");
    await Deno.writeTextFile(`${dir}/stray.db`, "db");
    const zip = `${dir}/dist/card.zip`;
    const { context, written } = fakeContext();
    await methods.package.execute({
      sourceDir: dir,
      outputZip: zip,
      excludeGlobs: [".swamp", "dist", "SOURCES.md"],
    }, context);
    const pkg = written[0].data as {
      fileCount: number;
      manifestId: string;
      manifestVersion: string;
    };
    assertEquals(written[0].spec, "cardPackage");
    assertEquals(pkg.manifestId, "com.example.test.card");
    assertEquals(pkg.manifestVersion, "1.0.0");

    const v = fakeContext();
    await methods.verifyPackage.execute({ zipPath: zip }, v.context);
    const verdict = v.written[0].data as {
      uploadSafe: boolean;
      forbiddenEntries: string[];
      fileCount: number;
    };
    assertEquals(verdict.uploadSafe, true);
    assertEquals(verdict.forbiddenEntries, []);
    assertEquals(verdict.fileCount, pkg.fileCount);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("package refuses a .json entry that is not valid JSON", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await scaffoldWithAssets(dir);
    await Deno.writeTextFile(`${dir}/broken.json`, "<html>404</html>");
    const { context, written } = fakeContext();
    await assertRejects(
      () =>
        methods.package.execute({
          sourceDir: dir,
          outputZip: `${dir}/dist/card.zip`,
          excludeGlobs: ["dist"],
        }, context),
      Error,
      "broken.json",
    );
    assertEquals(written.length, 0);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("verifyPackage records and throws on forbidden, missing and unreferenced entries", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const enc = (t: string) => new TextEncoder().encode(t);
    const zip = `${dir}/bad.zip`;
    await Deno.writeFile(
      zip,
      zipSync({
        "manifest.json": enc(
          JSON.stringify({ Schema: "schema.json", Startup: "index.html" }),
        ),
        "index.html": enc('<script src="console/app.js"></script>'),
        ".swamp/_extension_catalog.db": enc("db"),
      }),
    );
    const { context, written } = fakeContext();
    await assertRejects(
      () => methods.verifyPackage.execute({ zipPath: zip }, context),
      Error,
      "NOT upload-safe",
    );
    const verdict = written[0].data as {
      uploadSafe: boolean;
      forbiddenEntries: string[];
      missingRequired: string[];
      missingReferencedAssets: string[];
    };
    assertEquals(verdict.uploadSafe, false);
    assertEquals(verdict.forbiddenEntries, [".swamp/_extension_catalog.db"]);
    assertEquals(verdict.missingRequired, ["schema.json"]);
    assertEquals(verdict.missingReferencedAssets, ["console/app.js"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("Chromium keeps its sandbox unless running as root or opted out", () => {
  const saved = Deno.env.get("SWAMP_CHROMIUM_NO_SANDBOX");
  Deno.env.delete("SWAMP_CHROMIUM_NO_SANDBOX");
  try {
    let uid: number | null = 501;
    const s = stub(Deno, "uid", () => uid);
    try {
      assertEquals(chromiumSandboxFlags(), []);
      uid = null;
      assertEquals(chromiumSandboxFlags(), []);
      uid = 0;
      assertEquals(chromiumSandboxFlags(), ["--no-sandbox"]);
      uid = 501;
      for (const v of ["1", "true", "TRUE"]) {
        Deno.env.set("SWAMP_CHROMIUM_NO_SANDBOX", v);
        assertEquals(chromiumSandboxFlags(), ["--no-sandbox"]);
      }
      Deno.env.set("SWAMP_CHROMIUM_NO_SANDBOX", "0");
      assertEquals(chromiumSandboxFlags(), []);
    } finally {
      s.restore();
    }
  } finally {
    if (saved === undefined) Deno.env.delete("SWAMP_CHROMIUM_NO_SANDBOX");
    else Deno.env.set("SWAMP_CHROMIUM_NO_SANDBOX", saved);
  }
});

Deno.test("renderScreens launches the browser without --no-sandbox as a normal user", async () => {
  const dir = await Deno.makeTempDir();
  const saved = Deno.env.get("SWAMP_CHROMIUM_NO_SANDBOX");
  Deno.env.delete("SWAMP_CHROMIUM_NO_SANDBOX");
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const uidStub = stub(Deno, "uid", () => 501);
  const cmdStub = stub(
    Deno,
    "Command",
    // deno-lint-ignore no-explicit-any
    function (cmd: string, opts: { args: string[] }): any {
      calls.push({ cmd, args: opts.args });
      const shot = opts.args.find((a) => a.startsWith("--screenshot="))!;
      return {
        spawn: () => {
          Deno.writeFileSync(
            shot.slice("--screenshot=".length),
            new Uint8Array([1]),
          );
          return finishedChild(0, "", "");
        },
      };
      // deno-lint-ignore no-explicit-any
    } as any,
  );
  try {
    await Deno.mkdir(`${dir}/harness`);
    await Deno.writeTextFile(`${dir}/harness/home.html`, "<p>Acme</p>");
    const browser = `${dir}/fake-chromium`;
    await Deno.writeTextFile(browser, "");
    const { context, written } = fakeContext();
    await methods.renderScreens.execute({
      sourceDir: dir,
      sizes: ["800x600"],
      browserBin: browser,
    }, context);
    assertEquals(calls.length, 1);
    assert(!calls[0].args.includes("--no-sandbox"));
    assert(calls[0].args.includes("--window-size=800,600"));
    const shots = written[0].data as {
      screenshots: Array<{ rendered: boolean }>;
    };
    assertEquals(shots.screenshots[0].rendered, true);
  } finally {
    cmdStub.restore();
    uidStub.restore();
    if (saved !== undefined) Deno.env.set("SWAMP_CHROMIUM_NO_SANDBOX", saved);
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("card api-reachable check covers the template writes and reports failure", async () => {
  const check = model.checks["api-reachable"];
  assertEquals(check.appliesTo, [
    "createTemplate",
    "updateTemplate",
    "deleteTemplate",
  ]);
  const seen: Seen[] = [];
  let restore = stubAppspace(seen, {
    "/api/v3/users/me": { status: 200, body: { id: "u1" } },
  });
  try {
    assertEquals(
      (await check.execute(fakeContext().context)).pass,
      true,
    );
  } finally {
    restore();
  }
  restore = stubAppspace(seen, {
    "/api/v3/users/me": { status: 401, body: { message: "expired" } },
  });
  try {
    const r = await check.execute(fakeContext().context);
    assertEquals(r.pass, false);
  } finally {
    restore();
  }
});

/** A Deno.Command fake whose child never exits until it is killed. */
function hangingCommand(killed: string[]) {
  return function (_cmd: string, _opts: { args: string[] }) {
    let finish: (v: unknown) => void = () => {};
    const status = new Promise((r) => finish = r);
    // Pipes that stay open until cancelled, like a grandchild holding them.
    const open = () => new ReadableStream<Uint8Array>({ start() {} });
    return {
      spawn: () => ({
        pid: FAKE_PID,
        stdout: open(),
        stderr: open(),
        status,
        kill: (sig: string) => {
          killed.push(sig);
          finish({ code: 137, success: false, signal: sig });
        },
      }),
    };
  };
}

Deno.test("card build kills a build that outlives its deadline", async () => {
  const killed: string[] = [];
  const saved = subprocessTimeouts.buildMs;
  subprocessTimeouts.buildMs = 5;
  // deno-lint-ignore no-explicit-any
  const s = stub(Deno, "Command", hangingCommand(killed) as any);
  const { context, written } = fakeContext();
  try {
    await assertRejects(
      () =>
        methods.build.execute(
          { path: "/tmp/acme-card", command: "npm", args: ["run", "build"] },
          context,
        ),
      SubprocessTimeoutError,
      "did not finish within 5 ms",
    );
  } finally {
    s.restore();
    subprocessTimeouts.buildMs = saved;
  }
  assertEquals(killed, ["SIGKILL"]);
  assertEquals(written.length, 0);
});

Deno.test("renderScreens kills a browser that hangs on a fixture", async () => {
  const dir = await Deno.makeTempDir();
  const killed: string[] = [];
  const saved = subprocessTimeouts.renderMs;
  subprocessTimeouts.renderMs = 5;
  // deno-lint-ignore no-explicit-any
  const s = stub(Deno, "Command", hangingCommand(killed) as any);
  try {
    await Deno.mkdir(`${dir}/harness`);
    await Deno.writeTextFile(`${dir}/harness/home.html`, "<p>Acme</p>");
    const browser = `${dir}/fake-chromium`;
    await Deno.writeTextFile(browser, "");
    const { context } = fakeContext();
    await assertRejects(
      () =>
        methods.renderScreens.execute({
          sourceDir: dir,
          sizes: ["800x600"],
          browserBin: browser,
        }, context),
      SubprocessTimeoutError,
    );
    assertEquals(killed, ["SIGKILL"]);
  } finally {
    s.restore();
    subprocessTimeouts.renderMs = saved;
    await Deno.remove(dir, { recursive: true });
  }
});

const TEMPLATE_ID = "00000000-0000-0000-0000-0000000000c1";
const TEMPLATE_PATH = `/api/v3/libraries/cardtemplates/${TEMPLATE_ID}`;
const TEMPLATE = {
  id: TEMPLATE_ID,
  name: "Acme Lobby",
  cardTemplateType: { id: "00000000-0000-0000-0000-0000000000a1" },
};

Deno.test("deleteTemplate is dry-run by default: reads the template, sends no DELETE", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    [`GET ${TEMPLATE_PATH}`]: { status: 200, body: TEMPLATE },
  });
  const { context, written } = fakeContext();
  try {
    const args = model.methods.deleteTemplate.arguments.parse({
      id: TEMPLATE_ID,
    });
    await methods.deleteTemplate.execute(args, context);
  } finally {
    restore();
  }
  assertEquals(seen.filter((x) => x.method === "DELETE").length, 0);
  assertEquals(written.length, 1);
  assertEquals(written[0].spec, "templateDeletion");
  const rec = written[0].data as Record<string, unknown>;
  assertEquals(rec.dryRun, true);
  assertEquals(rec.deleted, false);
  assertEquals(rec.alreadyGone, false);
  assertEquals(rec.name, "Acme Lobby");
  assertEquals(rec.cardTemplateTypeId, TEMPLATE.cardTemplateType.id);
  assertEquals(rec.request, { method: "DELETE", path: TEMPLATE_PATH });
});

Deno.test("deleteTemplate refuses a live delete without confirm:true", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {});
  const { context, written } = fakeContext();
  try {
    await assertRejects(
      () =>
        methods.deleteTemplate.execute(
          { id: TEMPLATE_ID, dryRun: false, confirm: false },
          context,
        ),
      Error,
      "confirm:true",
    );
  } finally {
    restore();
  }
  assertEquals(seen.length, 0);
  assertEquals(written.length, 0);
});

Deno.test("deleteTemplate live sends DELETE to the template path", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    [`GET ${TEMPLATE_PATH}`]: { status: 200, body: TEMPLATE },
    [`DELETE ${TEMPLATE_PATH}`]: { status: 204, body: undefined },
  });
  const { context, written } = fakeContext();
  try {
    await methods.deleteTemplate.execute(
      { id: TEMPLATE_ID, dryRun: false, confirm: true },
      context,
    );
  } finally {
    restore();
  }
  const dels = seen.filter((x) => x.method === "DELETE");
  assertEquals(dels.length, 1);
  assertEquals(dels[0].url.pathname, TEMPLATE_PATH);
  const rec = written[0].data as Record<string, unknown>;
  assertEquals(rec.deleted, true);
  assertEquals(rec.dryRun, false);
});

Deno.test("deleteTemplate treats a 404 as already gone", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {});
  const { context, written } = fakeContext();
  try {
    await methods.deleteTemplate.execute(
      { id: TEMPLATE_ID, dryRun: false, confirm: true },
      context,
    );
  } finally {
    restore();
  }
  assertEquals(seen.filter((x) => x.method === "DELETE").length, 0);
  const rec = written[0].data as Record<string, unknown>;
  assertEquals(rec.alreadyGone, true);
  assertEquals(rec.deleted, false);
});

Deno.test("deleteTemplate live still fails on a 403", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    [`GET ${TEMPLATE_PATH}`]: { status: 200, body: TEMPLATE },
    [`DELETE ${TEMPLATE_PATH}`]: { status: 403, body: { message: "no" } },
  });
  const { context, written } = fakeContext();
  try {
    const err = await assertRejects(
      () =>
        methods.deleteTemplate.execute(
          { id: TEMPLATE_ID, dryRun: false, confirm: true },
          context,
        ),
      AppspaceHttpError,
    );
    assertEquals(err.status, 403);
  } finally {
    restore();
  }
  assertEquals(written.length, 0);
});

Deno.test("listTemplateTypes sends GET cardtemplatetypes with start/limit paging", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/libraries/cardtemplatetypes": {
      status: 200,
      body: {
        items: [{
          id: "00000000-0000-0000-0000-0000000000a1",
          key: "com.example.acme.card",
          name: "Acme Card",
        }],
      },
    },
  });
  const { context, written } = fakeContext();
  try {
    await methods.listTemplateTypes.execute({ maxItems: 10 }, context);
  } finally {
    restore();
  }
  const reqs = seen.filter((x) =>
    x.url.pathname === "/api/v3/libraries/cardtemplatetypes"
  );
  assertEquals(reqs.length, 1);
  assertEquals(reqs[0].method, "GET");
  assertEquals(reqs[0].url.searchParams.get("start"), "0");
  assertEquals(reqs[0].url.searchParams.get("limit"), "11");
  assertEquals(reqs[0].body, null);
  assertEquals(written.map((w) => w.spec), ["cardTemplateType", "listResult"]);
  const lr = written[1].data as Record<string, unknown>;
  assertEquals(lr.truncated, false);
  assertEquals(lr.count, 1);
});

Deno.test("updateTemplate fails when the PUT answers false and records nothing", async () => {
  for (
    const answer of [false, {
      isSuccess: false,
      result: false,
      statusCode: "Ok",
    }]
  ) {
    const seen: Seen[] = [];
    const restore = stubAppspace(seen, {
      [`GET ${TPL_PATH}`]: {
        status: 200,
        body: { id: TPL, name: "Acme Lobby", cardTemplateType: { id: TYPE } },
      },
      [`PUT ${TPL_PATH}`]: { status: 200, body: answer },
    });
    const { context, written } = fakeContext();
    try {
      await assertRejects(
        () => methods.updateTemplate.execute({ id: TPL, name: "X" }, context),
        Error,
        "refused to update card template",
      );
    } finally {
      restore();
    }
    assertEquals(written.length, 0);
  }
});

Deno.test({
  name:
    "exec deadline bounds the method even when a grandchild holds the pipes",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const saved = subprocessTimeouts.buildMs;
    subprocessTimeouts.buildMs = 1_000;
    const dir = await Deno.makeTempDir();
    const { context, written } = fakeContext();
    const started = Date.now();
    try {
      await assertRejects(
        () =>
          methods.build.execute(
            { path: dir, command: "sh", args: ["-c", "sleep 8 & wait"] },
            context,
          ),
        SubprocessTimeoutError,
        "did not finish within 1000 ms",
      );
    } finally {
      subprocessTimeouts.buildMs = saved;
      await Deno.remove(dir, { recursive: true });
    }
    const elapsed = Date.now() - started;
    assert(elapsed < 4_000, `took ${elapsed} ms`);
    assertEquals(written.length, 0);
  },
});
