import { assert, assertEquals } from "jsr:@std/assert@1.0.13";
import { model } from "./platform.ts";
import { fakeContext, type Seen, stubAppspace } from "./_testing.ts";

// deno-lint-ignore no-explicit-any
const methods = model.methods as any;

Deno.test("platform probe records status and shape, never field values", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/users": {
      status: 200,
      body: { items: [{ id: "secret-id", email: "a@example.com" }] },
    },
  });
  const { context, written } = fakeContext("platform-ok", model);
  try {
    await methods.probe.execute(
      { paths: ["/api/v3/users"], enumFields: [] },
      context,
    );
  } finally {
    restore();
  }
  assertEquals(written.length, 1);
  const rec = written[0].data as Record<string, unknown>;
  assertEquals(rec.httpStatus, 200);
  assert(!JSON.stringify(rec).includes("a@example.com"));
  assert(!JSON.stringify(rec).includes("secret-id"));
  assert(
    seen.every((s) =>
      s.method === "GET" || s.url.pathname === "/api/v3/authorization/token"
    ),
  );
});

Deno.test("platform probe records a 404 as an error shape and refuses cross-origin paths", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {});
  const { context, written } = fakeContext("platform-404", model);
  let crossOrigin = "";
  try {
    await methods.probe.execute(
      { paths: ["/api/v3/missing"], enumFields: [] },
      context,
    );
    try {
      await methods.probe.execute({
        paths: ["//evil.example/x"],
        enumFields: [],
      }, context);
    } catch (e) {
      crossOrigin = (e as Error).message;
    }
  } finally {
    restore();
  }
  assertEquals((written[0].data as Record<string, unknown>).httpStatus, 404);
  assert(crossOrigin.includes("cross-origin"));
  assert(!seen.some((s) => s.url.host === "evil.example"));
});

Deno.test("platform discover reads the index and each spec with GET only and records BETA labelling", async () => {
  const seen: Seen[] = [];
  const indexHtml =
    'urls: [{ url: "/api/v3/devices/openapi", name: "Devices BETA" }, { url: "/api/v3/users/openapi", name: "Users" }]';
  const restore = stubAppspace(seen, {
    "/api/v3/docs/": { status: 200, body: indexHtml },
    "/api/v3/devices/openapi": {
      status: 200,
      body: {
        openapi: "3.0.1",
        info: { title: "Devices", version: "v3" },
        paths: {
          "/api/v3/devices": { get: {}, post: {} },
          "/api/v3/devices/{id}": { get: {}, delete: {} },
        },
        tags: [{ name: "Devices" }],
      },
    },
    "/api/v3/users/openapi": {
      status: 200,
      body: {
        openapi: "3.0.1",
        info: { title: "Users", version: "v3", description: "webhook docs" },
        paths: { "/api/v3/users": { get: {} } },
      },
    },
  });
  const { context, written } = fakeContext("platform-discover", model);
  try {
    await methods.discover.execute({
      candidateServices: ["webhooks"],
      apiVersion: "v3",
      keywords: ["webhook"],
    }, context);
  } finally {
    restore();
  }
  const calls = seen.filter((s) =>
    s.url.pathname !== "/api/v3/authorization/token"
  );
  assert(calls.every((s) => s.method === "GET"));
  const index = calls.find((s) => s.url.pathname === "/api/v3/docs/")!;
  assertEquals(index.auth, null);
  assert(calls.some((s) => s.url.pathname === "/api/v3/webhooks/openapi"));

  const specs = written.filter((w) => w.spec === "serviceSpec");
  assertEquals(specs.map((w) => w.name), [
    "v3-devices",
    "v3-users",
    "v3-webhooks",
  ]);
  const devices = specs[0].data as Record<string, unknown>;
  assertEquals(devices.labeledBeta, true);
  assertEquals(devices.operationCounts, { GET: 2, POST: 1, DELETE: 1 });
  const users = specs[1].data as Record<string, unknown>;
  assertEquals(users.labeledBeta, false);
  assertEquals((users.keywordHits as Record<string, number>).webhook, 1);
  const webhooks = specs[2].data as Record<string, unknown>;
  assertEquals(webhooks.httpStatus, 404);
  assertEquals(webhooks.isOpenApi, false);

  const summary = written.find((w) => w.spec === "platformSummary")!
    .data as Record<string, unknown>;
  assertEquals(summary.specsFound, ["devices", "users"]);
  assertEquals(summary.betaServices, ["devices"]);
  assertEquals(summary.gaServices, ["users"]);
  assertEquals(summary.totalOperations, 5);
});

Deno.test("platform records drop undeclared fields (no passthrough)", () => {
  const parsed = model.resources.probeResult.schema.safeParse({
    path: "/x",
    method: "GET",
    httpStatus: 200,
    contentType: "application/json",
    shape: {},
    enumValues: {},
    errorSummary: null,
    probedAt: "2026-01-01T00:00:00Z",
    leaked: "value",
  });
  assert(parsed.success);
  assert(!("leaked" in parsed.data));
});
