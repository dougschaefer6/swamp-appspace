import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model, PUBLISHING_TARGET_TYPES, toTargetTypeName } from "./channel.ts";
import { fakeContext, type Seen, stubAppspace } from "./_testing.ts";

// deno-lint-ignore no-explicit-any
const methods = model.methods as any;
// deno-lint-ignore no-explicit-any
const checks = model.checks as any;

const CH = "00000000-0000-0000-0000-0000000000c1";
const PUBLISH = `/api/v3/channeldirectory/${CH}/publishto`;

/** Requests other than the token exchange. */
function apiCalls(seen: Seen[]): Seen[] {
  return seen.filter((s) => s.url.pathname !== "/api/v3/authorization/token");
}

/**
 * A stateful fake of GET/PUT publishto: GET answers a PagedResultOfPublishTo
 * of the stored targets (types as 1-based ordinals, as the API reports them);
 * PUT replaces the store from the body and answers CommandResultOfBoolean.
 */
/** A complete PagedResultOfPublishTo envelope for the given targets. */
function pt(items: Array<Record<string, unknown>>) {
  return { items, start: 0, limit: 100, size: items.length };
}

function publishServer(initial: Array<Record<string, unknown>>) {
  let state = initial.map((t) => ({ ...t }));
  return {
    [`GET ${PUBLISH}`]: () => ({
      status: 200,
      body: { items: state, start: 0, limit: 100, size: state.length },
    }),
    [`PUT ${PUBLISH}`]: (req: Seen) => {
      const body = req.body as { publishTo: Array<Record<string, unknown>> };
      state = body.publishTo.map((e, i) => ({
        id: `p${i}`,
        targetId: e.targetId,
        targetType: PUBLISHING_TARGET_TYPES.indexOf(
          e.targetType as typeof PUBLISHING_TARGET_TYPES[number],
        ) + 1,
        ...(e.name ? { name: e.name } : {}),
      }));
      return {
        status: 200,
        body: { isSuccess: true, result: true, statusCode: "OK" },
      };
    },
  };
}

Deno.test("channel get reads /api/v3/channeldirectory/id-1 and writes one channel", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/channeldirectory/id-1": {
      status: 200,
      body: { id: "id-1", name: "Lobby" },
    },
  });
  const { context, written, logs } = fakeContext("channel-ok", model);
  try {
    await methods.get.execute({ id: "id-1" }, context);
  } finally {
    restore();
  }
  const call = seen.find((s) =>
    s.url.pathname === "/api/v3/channeldirectory/id-1"
  )!;
  assertEquals(call.method, "GET");
  assertEquals(call.auth, "Bearer test-access");
  assertEquals(written.length, 1);
  assertEquals(written[0].spec, "channel");
  assert(logs.some((l) => l.level === "info" && l.msg.includes("Getting")));
});

Deno.test("channel get surfaces a 404 with the path and writes nothing", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {});
  const { context, written } = fakeContext("channel-404", model);
  try {
    await assertRejects(
      () => methods.get.execute({ id: "id-1" }, context),
      Error,
      "404",
    );
  } finally {
    restore();
  }
  assertEquals(written.length, 0);
  assert(seen.some((s) => s.url.pathname === "/api/v3/channeldirectory/id-1"));
});

Deno.test("channel list pages with start/limit, flags truncation, and keeps same-named channels apart", async () => {
  const all = [
    { id: "aaaaaaaa-0000-0000-0000-000000000001", name: "Lobby" },
    { id: "bbbbbbbb-0000-0000-0000-000000000002", name: "Lobby" },
    { id: "cccccccc-0000-0000-0000-000000000003", name: "Cafe" },
    { id: "dddddddd-0000-0000-0000-000000000004", name: "Atrium" },
    { id: "eeeeeeee-0000-0000-0000-000000000005", name: "Annex" },
  ];
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/channeldirectory": (req) => {
      const start = Number(req.url.searchParams.get("start"));
      const limit = Number(req.url.searchParams.get("limit"));
      return {
        status: 200,
        body: {
          items: all.slice(start, start + limit),
          start,
          limit,
          size: all.length,
        },
      };
    },
  });
  const { context, written } = fakeContext("channel-list-trunc", model);
  try {
    await methods.list.execute({ maxItems: 3 }, context);
  } finally {
    restore();
  }
  const reads = apiCalls(seen);
  assertEquals(reads[0].url.searchParams.get("start"), "0");
  // One beyond the cap, so truncation is detected rather than guessed.
  assertEquals(reads[0].url.searchParams.get("limit"), "4");
  const channels = written.filter((w) => w.spec === "channel");
  assertEquals(channels.length, 3);
  const names = channels.map((w) => w.name);
  assertEquals(new Set(names).size, 3);
  assertEquals(names[0], "lobby-aaaaaaaa");
  assertEquals(names[1], "lobby-bbbbbbbb");
  const summary = written.find((w) => w.spec === "listResult")!;
  assertEquals(summary.name, "list");
  const data = summary.data as Record<string, unknown>;
  assertEquals(data.truncated, true);
  assertEquals(data.count, 3);
  assertEquals(data.maxItems, 3);
});

Deno.test("channel list walks several pages and reports not truncated when the list ends", async () => {
  const all = Array.from({ length: 150 }, (_, i) => ({
    id: `00000000-0000-0000-0000-${String(i).padStart(12, "0")}`,
    name: `Channel ${i}`,
  }));
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/channeldirectory": (req) => {
      const start = Number(req.url.searchParams.get("start"));
      const limit = Number(req.url.searchParams.get("limit"));
      return {
        status: 200,
        body: { items: all.slice(start, start + limit), start, limit, size: 0 },
      };
    },
  });
  const { context, written } = fakeContext("channel-list-pages", model);
  try {
    await methods.list.execute({ maxItems: 500 }, context);
  } finally {
    restore();
  }
  const starts = apiCalls(seen).map((s) => s.url.searchParams.get("start"));
  assertEquals(starts, ["0", "100"]);
  assertEquals(written.filter((w) => w.spec === "channel").length, 150);
  const data = written.find((w) => w.spec === "listResult")!.data as Record<
    string,
    unknown
  >;
  assertEquals(data.truncated, false);
  assertEquals(data.count, 150);
});

Deno.test("channel listPlaylistSources flags truncated when size exceeds the items returned", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    [`/api/v3/channelplaylist/${CH}/sources`]: {
      status: 200,
      body: {
        items: [{ id: "s-1", name: "Folder A" }],
        start: 0,
        limit: 1,
        size: 4,
      },
    },
  });
  const { context, written } = fakeContext("channel-sources", model);
  try {
    await methods.listPlaylistSources.execute({ channelId: CH }, context);
  } finally {
    restore();
  }
  assertEquals(written.filter((w) => w.spec === "playlistSource").length, 1);
  const data = written.find((w) => w.spec === "listResult")!.data as Record<
    string,
    unknown
  >;
  assertEquals(data.truncated, true);
  assertEquals(data.scope, CH);
});

Deno.test("publishToDevice Append resends existing targets alongside the new one", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    [`GET ${PUBLISH}`]: [
      {
        status: 200,
        body: pt([{ id: "p-1", targetId: "dev-a", targetType: 7, name: "A" }]),
      },
      {
        status: 200,
        body: pt([
          { id: "p-1", targetId: "dev-a", targetType: 7, name: "A" },
          { id: "p-2", targetId: "dev-new", targetType: 7 },
        ]),
      },
    ],
    [`PUT ${PUBLISH}`]: { status: 200, body: { isSuccess: true } },
  });
  const { context, written } = fakeContext("publish-append", model);
  try {
    await methods.publishToDevice.execute({
      channelId: CH,
      targetId: "dev-new",
      targetType: "Device",
      publishingRule: "Append",
      preview: false,
    }, context);
  } finally {
    restore();
  }
  const put = seen.find((s) => s.method === "PUT")!;
  const body = put.body as {
    publishingRule: string;
    publishTo: Array<Record<string, unknown>>;
  };
  assertEquals(body.publishingRule, "Append");
  assertEquals(body.publishTo.map((t) => t.targetId), ["dev-a", "dev-new"]);
  assertEquals(body.publishTo[0].targetType, "Device");
  assertEquals(body.publishTo[0].name, "A");
  assertEquals(written.filter((w) => w.spec === "publishTarget").length, 2);
});

Deno.test("publishToDevice Overwrite sends only the new target and logs a WARNING", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    [`GET ${PUBLISH}`]: [
      {
        status: 200,
        body: pt([
          { id: "p-1", targetId: "dev-a", targetType: 7 },
          { id: "p-2", targetId: "grp-b", targetType: 8 },
        ]),
      },
      {
        status: 200,
        body: pt([{ id: "p-3", targetId: "grp-new", targetType: 8 }]),
      },
    ],
    [`PUT ${PUBLISH}`]: { status: 200, body: { isSuccess: true } },
  });
  const { context, written, logs } = fakeContext("publish-overwrite", model);
  try {
    await methods.publishToDevice.execute({
      channelId: CH,
      targetId: "grp-new",
      targetType: "DeviceGroup",
      publishingRule: "Overwrite",
      preview: false,
    }, context);
  } finally {
    restore();
  }
  const puts = seen.filter((s) => s.method === "PUT");
  assertEquals(puts.length, 1);
  const body = puts[0].body as {
    publishingRule: string;
    publishTo: Array<Record<string, unknown>>;
  };
  assertEquals(body.publishingRule, "Overwrite");
  assertEquals(body.publishTo, [{
    publishToId: "grp-new",
    targetId: "grp-new",
    targetType: "DeviceGroup",
  }]);
  assert(
    logs.some((l) => l.level === "info" && l.msg.startsWith("WARNING:")),
  );
  assert(!logs.some((l) => l.level === "warn" || l.level === "warning"));
  assertEquals(written.filter((w) => w.spec === "publishTarget").length, 1);
});

Deno.test("publishToDevice is a no-op when already converged for the chosen rule", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    [`GET ${PUBLISH}`]: {
      status: 200,
      body: pt([{ id: "p-1", targetId: "dev-a", targetType: 7 }]),
    },
  });
  const { context } = fakeContext("publish-noop", model);
  const { context: context2 } = fakeContext("publish-noop-2", model);
  try {
    await methods.publishToDevice.execute({
      channelId: CH,
      targetId: "dev-a",
      targetType: "Device",
      publishingRule: "Append",
      preview: false,
    }, context);
    await methods.publishToDevice.execute({
      channelId: CH,
      targetId: "dev-a",
      targetType: "Device",
      publishingRule: "Overwrite",
      preview: false,
    }, context2);
  } finally {
    restore();
  }
  assertEquals(seen.filter((s) => s.method === "PUT").length, 0);
});

Deno.test("publishToDevice Overwrite still writes when the target exists beside others", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    [`GET ${PUBLISH}`]: [
      {
        status: 200,
        body: pt([
          { id: "p-1", targetId: "dev-a", targetType: 7 },
          { id: "p-2", targetId: "dev-b", targetType: 7 },
        ]),
      },
      {
        status: 200,
        body: pt([{ id: "p-1", targetId: "dev-a", targetType: 7 }]),
      },
    ],
    [`PUT ${PUBLISH}`]: { status: 200, body: { isSuccess: true } },
  });
  const { context } = fakeContext("publish-ow-existing", model);
  try {
    await methods.publishToDevice.execute({
      channelId: CH,
      targetId: "dev-a",
      targetType: "Device",
      publishingRule: "Overwrite",
      preview: false,
    }, context);
  } finally {
    restore();
  }
  const put = seen.find((s) => s.method === "PUT")!;
  const body = put.body as { publishTo: Array<Record<string, unknown>> };
  assertEquals(body.publishTo.map((t) => t.targetId), ["dev-a"]);
});

Deno.test("publishToDevice preview reads but never writes", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    [`GET ${PUBLISH}`]: { status: 200, body: pt([]) },
  });
  const { context, written } = fakeContext("publish-preview", model);
  try {
    const out = await methods.publishToDevice.execute({
      channelId: CH,
      targetId: "dev-new",
      targetType: "Device",
      publishingRule: "Append",
      preview: true,
    }, context);
    assertEquals(out.dataHandles, []);
  } finally {
    restore();
  }
  assert(apiCalls(seen).every((s) => s.method === "GET"));
  assertEquals(written.length, 0);
});

Deno.test("publishToDevice refuses to write when the current target list is truncated", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    [`GET ${PUBLISH}`]: {
      status: 200,
      body: {
        items: [{ id: "p-1", targetId: "dev-a", targetType: 7 }],
        start: 0,
        limit: 1,
        size: 3,
      },
    },
    [`PUT ${PUBLISH}`]: { status: 200, body: { isSuccess: true } },
  });
  const { context } = fakeContext("publish-trunc", model);
  try {
    await assertRejects(
      () =>
        methods.publishToDevice.execute({
          channelId: CH,
          targetId: "dev-new",
          targetType: "Device",
          publishingRule: "Append",
          preview: false,
        }, context),
      Error,
      "partial list",
    );
  } finally {
    restore();
  }
  assertEquals(seen.filter((s) => s.method === "PUT").length, 0);
});

Deno.test("setPublishTargets rejects an empty target list before any request", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {});
  const { context } = fakeContext("set-empty", model);
  try {
    await assertRejects(
      () =>
        methods.setPublishTargets.execute(
          { channelId: CH, targets: [], preview: false },
          context,
        ),
      Error,
      "empty target list",
    );
  } finally {
    restore();
  }
  assertEquals(seen.length, 0);
  // The argument schema rejects it too, before execute is reached.
  assert(
    !model.methods.setPublishTargets.arguments.safeParse({
      channelId: CH,
      targets: [],
    }).success,
  );
});

Deno.test("setPublishTargets PUTs exactly the given set and records the read-back", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    [`GET ${PUBLISH}`]: [
      {
        status: 200,
        body: pt([{ id: "p-1", targetId: "dev-a", targetType: 7 }]),
      },
      {
        status: 200,
        body: pt([
          { id: "p-2", targetId: "dev-b", targetType: 7 },
          { id: "p-3", targetId: "grp-c", targetType: 8 },
        ]),
      },
    ],
    [`PUT ${PUBLISH}`]: { status: 200, body: { isSuccess: true } },
  });
  const { context, written } = fakeContext("set-live", model);
  try {
    await methods.setPublishTargets.execute({
      channelId: CH,
      targets: [
        { targetId: "dev-b", targetType: "Device" },
        { targetId: "grp-c", targetType: "DeviceGroup", name: "Group C" },
      ],
      preview: false,
    }, context);
  } finally {
    restore();
  }
  const put = seen.find((s) => s.method === "PUT")!;
  assertEquals(put.body, {
    publishingRule: "Append",
    publishTo: [
      { publishToId: "dev-b", targetId: "dev-b", targetType: "Device" },
      {
        publishToId: "grp-c",
        targetId: "grp-c",
        targetType: "DeviceGroup",
        name: "Group C",
      },
    ],
  });
  assertEquals(written.filter((w) => w.spec === "publishTarget").length, 2);
});

Deno.test("setPublishTargets preview writes nothing", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    [`GET ${PUBLISH}`]: { status: 200, body: pt([]) },
  });
  const { context, written } = fakeContext("set-preview", model);
  try {
    await methods.setPublishTargets.execute({
      channelId: CH,
      targets: [{ targetId: "dev-b", targetType: "Device" }],
      preview: true,
    }, context);
  } finally {
    restore();
  }
  assertEquals(seen.filter((s) => s.method === "PUT").length, 0);
  assertEquals(written.length, 0);
});

Deno.test("channel api-reachable check covers the publish methods and reports failures", async () => {
  const check = checks["api-reachable"];
  assertEquals(check.appliesTo, ["publishToDevice", "setPublishTargets"]);
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/users/me": { status: 200, body: { id: "u-1" } },
  });
  try {
    const ok = await check.execute(
      fakeContext("check-ok", model).context,
    );
    assertEquals(ok.pass, true);
  } finally {
    restore();
  }
  const restore2 = stubAppspace([], {});
  try {
    const bad = await check.execute(
      fakeContext("check-bad", model).context,
    );
    assertEquals(bad.pass, false);
    assert(bad.errors[0].includes("404"));
  } finally {
    restore2();
  }
});

// ---------------------------------------------------------------------------
// Request-shape tests for the read methods.
// ---------------------------------------------------------------------------

/** Serve a start/limit paged list from `all`. */
function pagedFrom(all: Array<Record<string, unknown>>) {
  return (s: Seen) => {
    const start = Number(s.url.searchParams.get("start") ?? 0);
    const limit = Number(s.url.searchParams.get("limit") ?? 100);
    return {
      status: 200,
      body: { items: all.slice(start, start + limit), start, limit, size: 0 },
    };
  };
}

Deno.test("findByName GETs /channeldirectory with start/limit and matches by substring when exact is false", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/channeldirectory": pagedFrom([
      { id: "aaaaaaaa-1", name: "Lobby Loop" },
      { id: "bbbbbbbb-1", name: "Lobby" },
      { id: "cccccccc-1", name: "Cafe" },
    ]),
  });
  const { context, written } = fakeContext("ch-find", model);
  try {
    await methods.findByName.execute(
      { name: "lobby", exact: false, maxItems: 10 },
      context,
    );
  } finally {
    restore();
  }
  const calls = apiCalls(seen);
  assertEquals(calls.length, 1);
  assertEquals(calls[0].method, "GET");
  assertEquals(calls[0].url.pathname, "/api/v3/channeldirectory");
  assertEquals(calls[0].url.searchParams.get("start"), "0");
  assertEquals(calls[0].url.searchParams.get("limit"), "11");
  const channels = written.filter((w) => w.spec === "channel");
  assertEquals(channels.map((w) => w.name), [
    "lobby-loop-aaaaaaaa",
    "lobby-bbbbbbbb",
  ]);
  const lr = written.find((w) => w.spec === "listResult")!;
  assertEquals((lr.data as Record<string, unknown>).count, 2);
  assertEquals((lr.data as Record<string, unknown>).truncated, false);
});

Deno.test("listGroups GETs /channeldirectory/groups paged and writes channelGroup records", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/channeldirectory/groups": pagedFrom([
      { id: "aaaaaaaa-2", name: "Signage" },
      { id: "bbbbbbbb-2", name: "Signage" },
    ]),
  });
  const { context, written } = fakeContext("ch-groups", model);
  try {
    await methods.listGroups.execute({ maxItems: 1 }, context);
  } finally {
    restore();
  }
  const calls = apiCalls(seen);
  assertEquals(calls[0].method, "GET");
  assertEquals(calls[0].url.pathname, "/api/v3/channeldirectory/groups");
  assertEquals(calls[0].url.searchParams.get("limit"), "2");
  const groups = written.filter((w) => w.spec === "channelGroup");
  assertEquals(groups.map((w) => w.name), ["signage-aaaaaaaa"]);
  const lr = written.find((w) => w.spec === "listResult")!;
  assertEquals((lr.data as Record<string, unknown>).truncated, true);
});

Deno.test("listPlaylistItems GETs /channelplaylist/{id}/items paged and scopes names by channel", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    [`/api/v3/channelplaylist/${CH}/items`]: pagedFrom([
      { id: "aaaaaaaa-3", name: "2", type: "Image" },
      { id: "bbbbbbbb-3", name: "2", type: "Card" },
    ]),
  });
  const { context, written } = fakeContext("ch-items", model);
  try {
    await methods.listPlaylistItems.execute(
      { channelId: CH, maxItems: 50 },
      context,
    );
  } finally {
    restore();
  }
  const calls = apiCalls(seen);
  assertEquals(calls[0].method, "GET");
  assertEquals(calls[0].url.pathname, `/api/v3/channelplaylist/${CH}/items`);
  assertEquals(calls[0].url.searchParams.get("start"), "0");
  assertEquals(calls[0].url.searchParams.get("limit"), "51");
  const items = written.filter((w) => w.spec === "playlistItem");
  assertEquals(items.map((w) => w.name), [
    "00000000-2-aaaaaaaa",
    "00000000-2-bbbbbbbb",
  ]);
  const lr = written.find((w) => w.spec === "listResult")!;
  assertEquals((lr.data as Record<string, unknown>).scope, CH);
});

Deno.test("getPublishTo GETs /publishto once with no paging params and keeps numeric and string types", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    [PUBLISH]: {
      status: 200,
      body: {
        items: [
          { id: "p1", targetId: "aaaaaaaa-4", targetType: 9 },
          { id: "p2", targetId: "bbbbbbbb-4", targetType: "Usergroup" },
        ],
        start: 0,
        limit: 0,
        size: 2,
      },
    },
  });
  const { context, written } = fakeContext("ch-pubto", model);
  try {
    await methods.getPublishTo.execute({ channelId: CH }, context);
  } finally {
    restore();
  }
  const calls = apiCalls(seen);
  assertEquals(calls.length, 1);
  assertEquals(calls[0].method, "GET");
  assertEquals(calls[0].url.pathname, PUBLISH);
  assertEquals(calls[0].url.search, "");
  const targets = written.filter((w) => w.spec === "publishTarget");
  assertEquals(
    targets.map((w) => (w.data as Record<string, unknown>).targetType),
    [9, "Usergroup"],
  );
  const lr = written.find((w) => w.spec === "listResult")!;
  assertEquals((lr.data as Record<string, unknown>).truncated, false);
});

Deno.test("listLiveEpg GETs /livechannel/epg paged and writes epgEntry records", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/livechannel/epg": pagedFrom([
      { id: "aaaaaaaa-5", name: "Guide" },
    ]),
  });
  const { context, written } = fakeContext("ch-epg", model);
  try {
    await methods.listLiveEpg.execute({ maxItems: 20 }, context);
  } finally {
    restore();
  }
  const calls = apiCalls(seen);
  assertEquals(calls.length, 1);
  assertEquals(calls[0].method, "GET");
  assertEquals(calls[0].url.pathname, "/api/v3/livechannel/epg");
  assertEquals(calls[0].url.searchParams.get("start"), "0");
  assertEquals(calls[0].url.searchParams.get("limit"), "21");
  assertEquals(
    written.filter((w) => w.spec === "epgEntry").map((w) => w.name),
    [
      "guide-aaaaaaaa",
    ],
  );
});

// ---------------------------------------------------------------------------
// publishToDevice Append keeps every PublishingTargetType intact.
// ---------------------------------------------------------------------------

Deno.test("toTargetTypeName maps all 11 members from ordinal, numeric string and name", () => {
  assertEquals(PUBLISHING_TARGET_TYPES.length, 11);
  PUBLISHING_TARGET_TYPES.forEach((name, i) => {
    assertEquals(toTargetTypeName(i + 1), name);
    assertEquals(toTargetTypeName(String(i + 1)), name);
    assertEquals(toTargetTypeName(name), name);
    assertEquals(toTargetTypeName(name.toUpperCase()), name);
  });
  assertEquals(toTargetTypeName(9), "Network");
  assertEquals(toTargetTypeName(3), "Usergroup");
  assertEquals(toTargetTypeName("UserGroup"), "Usergroup");
  for (const bad of [0, 12, -1, 7.5, "Kiosk", "", null, undefined, {}]) {
    assertEquals(toTargetTypeName(bad), undefined, String(bad));
  }
});

for (const form of ["numeric", "string"] as const) {
  Deno.test(`publishToDevice Append re-sends every target type unchanged (${form} form)`, async () => {
    const existing = PUBLISHING_TARGET_TYPES.map((name, i) => ({
      id: `pt-${i + 1}`,
      targetId: `${String(i + 1).padStart(8, "0")}-0000-0000-0000-000000000000`,
      targetType: form === "numeric" ? i + 1 : name,
      name: `${name} target`,
    }));
    const seen: Seen[] = [];
    const restore = stubAppspace(seen, {
      ...publishServer(existing),
    });
    const { context } = fakeContext(`ch-append-${form}`, model);
    try {
      await methods.publishToDevice.execute(
        {
          channelId: CH,
          targetId: "dddddddd-0000-0000-0000-00000000000d",
          targetType: "Device",
          publishingRule: "Append",
          preview: false,
        },
        context,
      );
    } finally {
      restore();
    }
    const put = apiCalls(seen).find((s) => s.method === "PUT")!;
    const body = put.body as {
      publishingRule: string;
      publishTo: Array<Record<string, unknown>>;
    };
    assertEquals(body.publishingRule, "Append");
    assertEquals(body.publishTo.length, 12);
    PUBLISHING_TARGET_TYPES.forEach((name, i) => {
      assertEquals(body.publishTo[i], {
        publishToId: existing[i].targetId,
        targetId: existing[i].targetId,
        targetType: name,
        name: `${name} target`,
      });
    });
    assertEquals(body.publishTo[11].targetType, "Device");
    // The Network (9) and Usergroup (3) targets are never re-sent as Device.
    assertEquals(body.publishTo[8].targetType, "Network");
    assertEquals(body.publishTo[2].targetType, "Usergroup");
  });
}

Deno.test("publishToDevice refuses an existing target with an unknown type: no PUT, no writes, even in preview", async () => {
  for (const preview of [false, true]) {
    const seen: Seen[] = [];
    const restore = stubAppspace(seen, {
      [`GET ${PUBLISH}`]: {
        status: 200,
        body: pt([
          { id: "p1", targetId: "aaaaaaaa-6", targetType: 9 },
          { id: "p2", targetId: "bbbbbbbb-6", targetType: 42 },
        ]),
      },
      [`PUT ${PUBLISH}`]: { status: 200, body: null },
    });
    const { context, written } = fakeContext(`ch-unknown-${preview}`, model);
    try {
      await assertRejects(
        () =>
          methods.publishToDevice.execute(
            {
              channelId: CH,
              targetId: "dddddddd-6",
              targetType: "Device",
              publishingRule: "Append",
              preview,
            },
            context,
          ),
        Error,
        "targetType=42",
      );
    } finally {
      restore();
    }
    assertEquals(apiCalls(seen).filter((s) => s.method === "PUT").length, 0);
    assertEquals(written.length, 0);
  }
});

Deno.test("publishToDevice treats a string-typed existing target as the same target", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    [`GET ${PUBLISH}`]: {
      status: 200,
      body: pt([{ id: "p1", targetId: "dddddddd-7", targetType: "Device" }]),
    },
  });
  const { context } = fakeContext("ch-same-string", model);
  try {
    await methods.publishToDevice.execute(
      {
        channelId: CH,
        targetId: "dddddddd-7",
        targetType: "Device",
        publishingRule: "Append",
        preview: false,
      },
      context,
    );
  } finally {
    restore();
  }
  assertEquals(apiCalls(seen).filter((s) => s.method === "PUT").length, 0);
});

Deno.test("setPublishTargets accepts every PublishingTargetType member", () => {
  const parsed = model.methods.setPublishTargets.arguments.parse({
    channelId: CH,
    targets: [
      { targetId: "a", targetType: "Network" },
      { targetId: "b", targetType: "Usergroup" },
    ],
  });
  assertEquals(parsed.targets.map((t) => t.targetType), [
    "Network",
    "Usergroup",
  ]);
  assert(
    !model.methods.setPublishTargets.arguments.safeParse({
      channelId: CH,
      targets: [{ targetId: "a", targetType: "Kiosk" }],
    }).success,
  );
});

// ---------------------------------------------------------------------------
// Full-replace safety: the GET must be a PagedResultOfPublishTo, the PUT must
// answer CommandResultOfBoolean success, and the read-back must match.
// ---------------------------------------------------------------------------

const PUT_OK = { isSuccess: true, result: true, statusCode: "OK" };

const BAD_GETS: Array<[string, { status: number; body: unknown }]> = [
  ["an empty 200 body", { status: 200, body: undefined }],
  ["a 204", { status: 204, body: undefined }],
  ["{}", { status: 200, body: {} }],
  ["null", { status: 200, body: null }],
  ["an unexpected key", {
    status: 200,
    body: { data: [{ targetId: "x", targetType: 9 }] },
  }],
  ["a bare array", {
    status: 200,
    body: [{ targetId: "x", targetType: 9 }],
  }],
];

for (const [label, answer] of BAD_GETS) {
  Deno.test(`publishToDevice refuses to write when GET publishto answers ${label}`, async () => {
    const seen: Seen[] = [];
    const restore = stubAppspace(seen, {
      [`GET ${PUBLISH}`]: answer,
      [`PUT ${PUBLISH}`]: { status: 200, body: PUT_OK },
    });
    const { context, written } = fakeContext(`ch-badget-p-${label}`, model);
    try {
      await assertRejects(
        () =>
          methods.publishToDevice.execute({
            channelId: CH,
            targetId: "dev-new",
            targetType: "Device",
            publishingRule: "Append",
            preview: false,
          }, context),
        Error,
        "PagedResultOfPublishTo",
      );
    } finally {
      restore();
    }
    assertEquals(seen.filter((s) => s.method === "PUT").length, 0);
    assertEquals(written.length, 0);
  });

  Deno.test(`setPublishTargets refuses to write when GET publishto answers ${label}`, async () => {
    const seen: Seen[] = [];
    const restore = stubAppspace(seen, {
      [`GET ${PUBLISH}`]: answer,
      [`PUT ${PUBLISH}`]: { status: 200, body: PUT_OK },
    });
    const { context, written } = fakeContext(`ch-badget-s-${label}`, model);
    try {
      await assertRejects(
        () =>
          methods.setPublishTargets.execute({
            channelId: CH,
            targets: [{ targetId: "dev-b", targetType: "Device" }],
            preview: false,
          }, context),
        Error,
        "PagedResultOfPublishTo",
      );
    } finally {
      restore();
    }
    assertEquals(seen.filter((s) => s.method === "PUT").length, 0);
    assertEquals(written.length, 0);
  });
}

for (
  const [label, answer] of [
    ["isSuccess:false", {
      isSuccess: false,
      result: false,
      statusCode: "BadRequest",
      errors: [{ message: "nope" }],
    }],
    ["result:false", { isSuccess: true, result: false, statusCode: "OK" }],
    ["an empty body", undefined],
  ] as const
) {
  Deno.test(`publishToDevice fails when the PUT answers ${label}`, async () => {
    const seen: Seen[] = [];
    const restore = stubAppspace(seen, {
      [`GET ${PUBLISH}`]: {
        status: 200,
        body: pt([{ targetId: "net-a", targetType: 9 }]),
      },
      [`PUT ${PUBLISH}`]: { status: 200, body: answer },
    });
    const { context, written } = fakeContext(`ch-putfail-${label}`, model);
    try {
      await assertRejects(
        () =>
          methods.publishToDevice.execute({
            channelId: CH,
            targetId: "dev-new",
            targetType: "Device",
            publishingRule: "Append",
            preview: false,
          }, context),
        Error,
        "did not report success",
      );
    } finally {
      restore();
    }
    assertEquals(seen.filter((s) => s.method === "PUT").length, 1);
    assertEquals(written.length, 0);
  });
}

Deno.test("setPublishTargets fails when the PUT answers isSuccess:false", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    [`GET ${PUBLISH}`]: { status: 200, body: pt([]) },
    [`PUT ${PUBLISH}`]: {
      status: 200,
      body: { isSuccess: false, result: false, statusCode: "BadRequest" },
    },
  });
  const { context, written } = fakeContext("ch-set-putfail", model);
  try {
    await assertRejects(
      () =>
        methods.setPublishTargets.execute({
          channelId: CH,
          targets: [{ targetId: "dev-b", targetType: "Device" }],
          preview: false,
        }, context),
      Error,
      "did not report success",
    );
  } finally {
    restore();
  }
  assertEquals(written.length, 0);
});

Deno.test("publishToDevice fails when the read-back does not hold the intended set", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    [`GET ${PUBLISH}`]: [
      {
        status: 200,
        body: pt([
          { targetId: "net-a", targetType: 9 },
          { targetId: "ug-b", targetType: 3 },
        ]),
      },
      // The server dropped the Usergroup target and stored nothing new.
      { status: 200, body: pt([{ targetId: "net-a", targetType: 9 }]) },
    ],
    [`PUT ${PUBLISH}`]: { status: 200, body: PUT_OK },
  });
  const { context, written } = fakeContext("ch-readback-mismatch", model);
  let message = "";
  try {
    await methods.publishToDevice.execute({
      channelId: CH,
      targetId: "dev-new",
      targetType: "Device",
      publishingRule: "Append",
      preview: false,
    }, context);
  } catch (e) {
    message = String(e);
  } finally {
    restore();
  }
  assert(message.includes("does not match the intended set"), message);
  assert(message.includes("the PUT was accepted"), message);
  assert(message.includes("run getPublishTo"), message);
  assert(!message.includes("refusing"), message);
  assert(message.includes("ug-b|Usergroup"), message);
  assert(message.includes("dev-new|Device"), message);
  assertEquals(written.length, 0);
});

Deno.test("setPublishTargets fails when the read-back holds an unexpected target", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    [`GET ${PUBLISH}`]: [
      { status: 200, body: pt([]) },
      {
        status: 200,
        body: pt([
          { targetId: "dev-b", targetType: 7 },
          { targetId: "stray", targetType: 8 },
        ]),
      },
    ],
    [`PUT ${PUBLISH}`]: { status: 200, body: PUT_OK },
  });
  const { context, written } = fakeContext("ch-set-readback", model);
  try {
    await assertRejects(
      () =>
        methods.setPublishTargets.execute({
          channelId: CH,
          targets: [{ targetId: "dev-b", targetType: "Device" }],
          preview: false,
        }, context),
      Error,
      "stray|DeviceGroup",
    );
  } finally {
    restore();
  }
  assertEquals(written.length, 0);
});

/** The partial or malformed envelopes a strict read must refuse. */
const BAD_PAGES: Array<[string, Record<string, unknown>]> = [
  ["size missing", {
    items: [{ targetId: "net-a", targetType: 9 }],
    start: 0,
    limit: 100,
  }],
  ["size as a string", {
    items: [{ targetId: "net-a", targetType: 9 }],
    start: 0,
    limit: 100,
    size: "1",
  }],
  ["start > 0", {
    items: [{ targetId: "net-a", targetType: 9 }],
    start: 100,
    limit: 100,
    size: 1,
  }],
  ["isEndOfPage false with nextPage", {
    items: [{ targetId: "net-a", targetType: 9 }],
    start: 0,
    limit: 100,
    size: 1,
    isEndOfPage: false,
    nextPage: "cursor-2",
  }],
  ["size 0 with nextPage", {
    start: 0,
    limit: 100,
    size: 0,
    nextPage: "cursor-2",
  }],
  ["size 0 with isEndOfPage false", {
    start: 0,
    limit: 100,
    size: 0,
    isEndOfPage: false,
  }],
];

for (const [label, page] of BAD_PAGES) {
  Deno.test(`publishToDevice pre-read refuses a page with ${label}: no PUT, no writes`, async () => {
    const seen: Seen[] = [];
    const restore = stubAppspace(seen, {
      [`GET ${PUBLISH}`]: { status: 200, body: page },
      [`PUT ${PUBLISH}`]: { status: 200, body: PUT_OK },
    });
    const { context, written } = fakeContext(`ch-pre-${label}`, model);
    try {
      const err = await assertRejects(
        () =>
          methods.publishToDevice.execute({
            channelId: CH,
            targetId: "dev-new",
            targetType: "Device",
            publishingRule: "Append",
            preview: false,
          }, context),
        Error,
      );
      assert(
        err.message.includes("refusing a full-replace write"),
        err.message,
      );
    } finally {
      restore();
    }
    assertEquals(seen.filter((s) => s.method === "PUT").length, 0);
    assertEquals(written.length, 0);
  });

  Deno.test(`setPublishTargets pre-read refuses a page with ${label}: no PUT`, async () => {
    const seen: Seen[] = [];
    const restore = stubAppspace(seen, {
      [`GET ${PUBLISH}`]: { status: 200, body: page },
      [`PUT ${PUBLISH}`]: { status: 200, body: PUT_OK },
    });
    const { context, written } = fakeContext(`ch-set-pre-${label}`, model);
    try {
      await assertRejects(
        () =>
          methods.setPublishTargets.execute({
            channelId: CH,
            targets: [{ targetId: "dev-a", targetType: "Device" }],
            preview: false,
          }, context),
        Error,
        "refusing a full-replace write",
      );
    } finally {
      restore();
    }
    assertEquals(seen.filter((s) => s.method === "PUT").length, 0);
    assertEquals(written.length, 0);
  });

  Deno.test(`publishToDevice read-back with ${label} fails as an unconfirmed accepted PUT`, async () => {
    const seen: Seen[] = [];
    const restore = stubAppspace(seen, {
      [`GET ${PUBLISH}`]: [
        { status: 200, body: pt([{ targetId: "net-a", targetType: 9 }]) },
        { status: 200, body: page },
      ],
      [`PUT ${PUBLISH}`]: { status: 200, body: PUT_OK },
    });
    const { context, written } = fakeContext(`ch-rb-${label}`, model);
    try {
      const err = await assertRejects(
        () =>
          methods.publishToDevice.execute({
            channelId: CH,
            targetId: "dev-new",
            targetType: "Device",
            publishingRule: "Append",
            preview: false,
          }, context),
        Error,
      );
      assert(err.message.includes("the PUT was accepted"), err.message);
      assert(err.message.includes("run getPublishTo"), err.message);
      assert(!err.message.includes("refusing"), err.message);
    } finally {
      restore();
    }
    assertEquals(seen.filter((s) => s.method === "PUT").length, 1);
    assertEquals(written.length, 0);
  });

  Deno.test(`setPublishTargets read-back with ${label} fails as an unconfirmed accepted PUT`, async () => {
    const seen: Seen[] = [];
    const restore = stubAppspace(seen, {
      [`GET ${PUBLISH}`]: [
        { status: 200, body: pt([]) },
        { status: 200, body: page },
      ],
      [`PUT ${PUBLISH}`]: { status: 200, body: PUT_OK },
    });
    const { context, written } = fakeContext(`ch-set-rb-${label}`, model);
    try {
      await assertRejects(
        () =>
          methods.setPublishTargets.execute({
            channelId: CH,
            targets: [{ targetId: "net-a", targetType: "Network" }],
            preview: false,
          }, context),
        Error,
        "the PUT was accepted",
      );
    } finally {
      restore();
    }
    assertEquals(written.length, 0);
  });
}

Deno.test("publishToDevice read-back HTTP failure after an accepted PUT says so", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    [`GET ${PUBLISH}`]: [
      { status: 200, body: pt([]) },
      { status: 403, body: { message: "forbidden" } },
    ],
    [`PUT ${PUBLISH}`]: { status: 200, body: PUT_OK },
  });
  const { context } = fakeContext("ch-rb-403", model);
  try {
    await assertRejects(
      () =>
        methods.publishToDevice.execute({
          channelId: CH,
          targetId: "dev-new",
          targetType: "Device",
          publishingRule: "Append",
          preview: false,
        }, context),
      Error,
      "the PUT was accepted; the read-back failed",
    );
  } finally {
    restore();
  }
});

Deno.test("publishToDevice matches target ids case-insensitively (no duplicate PUT)", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    [`GET ${PUBLISH}`]: {
      status: 200,
      body: pt([{
        targetId: "AAAAAAAA-0000-0000-0000-000000000007",
        targetType: 7,
      }]),
    },
    [`PUT ${PUBLISH}`]: { status: 200, body: PUT_OK },
  });
  const { context } = fakeContext("ch-case", model);
  try {
    await methods.publishToDevice.execute({
      channelId: CH,
      targetId: "aaaaaaaa-0000-0000-0000-000000000007",
      targetType: "Device",
      publishingRule: "Append",
      preview: false,
    }, context);
  } finally {
    restore();
  }
  assertEquals(seen.filter((s) => s.method === "PUT").length, 0);
});

for (const [label, items] of [["absent", undefined], ["null", null]] as const) {
  Deno.test(`publishToDevice treats size 0 with items ${label} as an empty channel (first publish)`, async () => {
    const seen: Seen[] = [];
    const empty: Record<string, unknown> = { start: 0, limit: 100, size: 0 };
    if (items === null) empty.items = null;
    const restore = stubAppspace(seen, {
      [`GET ${PUBLISH}`]: [
        { status: 200, body: empty },
        {
          status: 200,
          body: pt([{ id: "p0", targetId: "dev-new", targetType: 7 }]),
        },
      ],
      [`PUT ${PUBLISH}`]: { status: 200, body: PUT_OK },
    });
    const { context, written } = fakeContext(`ch-empty-${label}`, model);
    try {
      await methods.publishToDevice.execute({
        channelId: CH,
        targetId: "dev-new",
        targetType: "Device",
        publishingRule: "Append",
        preview: false,
      }, context);
    } finally {
      restore();
    }
    const put = seen.find((s) => s.method === "PUT")!;
    assertEquals(
      (put.body as { publishTo: unknown[] }).publishTo,
      [{ publishToId: "dev-new", targetId: "dev-new", targetType: "Device" }],
    );
    assertEquals(written.map((w) => w.spec), ["publishTarget"]);
  });
}

Deno.test("publishToDevice still refuses items absent when size is not 0", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    [`GET ${PUBLISH}`]: {
      status: 200,
      body: { start: 0, limit: 100, size: 2 },
    },
    [`PUT ${PUBLISH}`]: { status: 200, body: PUT_OK },
  });
  const { context } = fakeContext("ch-noitems-size2", model);
  try {
    await assertRejects(
      () =>
        methods.publishToDevice.execute({
          channelId: CH,
          targetId: "dev-new",
          targetType: "Device",
          publishingRule: "Append",
          preview: false,
        }, context),
      Error,
      "refusing a full-replace write",
    );
  } finally {
    restore();
  }
  assertEquals(seen.filter((s) => s.method === "PUT").length, 0);
});
