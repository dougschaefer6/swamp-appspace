import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { isDisruptiveCommand, model } from "./device.ts";
import { fakeContext, type Seen, stubAppspace } from "./_testing.ts";
import { retryPolicy } from "./_client.ts";

// deno-lint-ignore no-explicit-any
const methods = model.methods as any;

Deno.test("device get reads /api/v3/devices/id-1 and writes one device", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/devices/id-1": {
      status: 200,
      body: { id: "id-1", name: "Display 1" },
    },
  });
  const { context, written } = fakeContext("device-ok", model);
  try {
    await methods.get.execute({ id: "id-1" }, context);
  } finally {
    restore();
  }
  const call = seen.find((s) => s.url.pathname === "/api/v3/devices/id-1")!;
  assertEquals(call.method, "GET");
  assertEquals(call.auth, "Bearer test-access");
  assertEquals(written.length, 1);
  assertEquals(written[0].spec, "device");
});

Deno.test("device get surfaces a 404 with the path and writes nothing", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {});
  const { context, written } = fakeContext("device-404", model);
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
  assert(seen.some((s) => s.url.pathname === "/api/v3/devices/id-1"));
});

const PROPS = {
  status: 200,
  body: {
    items: [
      { key: "site_code", value: "x", origin: { type: "Device" } },
      { key: "theme", value: "dark", origin: { type: "Network" } },
    ],
  },
};

Deno.test("device deleteProperties is a dry run by default: plans the POST and sends nothing", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/networks/devices/dev-1/properties": PROPS,
  });
  const { context, written } = fakeContext("device-del-dry", model);
  try {
    await methods.deleteProperties.execute(
      { deviceId: "dev-1", propertyNames: ["site_code", "absent"] },
      context,
    );
  } finally {
    restore();
  }
  assert(
    !seen.some((s) =>
      s.url.pathname !== "/api/v3/authorization/token" &&
      (s.method === "POST" || s.method === "DELETE")
    ),
  );
  assertEquals(written.length, 1);
  assertEquals(written[0].spec, "propertyDeletion");
  const plan = written[0].data as Record<string, unknown>;
  assertEquals(plan.dryRun, true);
  assertEquals(plan.applied, false);
  assertEquals(plan.presentKeys, ["site_code"]);
  assertEquals(plan.missingKeys, ["absent"]);
  assertEquals(plan.requests, [{
    method: "POST",
    path: "/api/v3/devices/dev-1/properties/delete",
    body: { keys: ["site_code"] },
  }]);
  assert(model.resources.propertyDeletion.schema.safeParse(plan).success);
});

Deno.test("device deleteProperties with dryRun false posts {keys} and re-reads", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/networks/devices/dev-1/properties": PROPS,
    "/api/v3/devices/dev-1/properties/delete": { status: 200, body: true },
  });
  const { context, written } = fakeContext("device-del-live", model);
  try {
    await methods.deleteProperties.execute(
      { deviceId: "dev-1", propertyNames: ["site_code"], dryRun: false },
      context,
    );
  } finally {
    restore();
  }
  const post = seen.filter((s) =>
    s.method === "POST" && s.url.pathname !== "/api/v3/authorization/token"
  );
  assertEquals(post.length, 1);
  assertEquals(post[0].url.pathname, "/api/v3/devices/dev-1/properties/delete");
  assertEquals(post[0].body, { keys: ["site_code"] });
  assertEquals(written.map((w) => w.spec), [
    "propertyDeletion",
    "deviceProperties",
  ]);
  assertEquals((written[0].data as Record<string, unknown>).applied, true);
});

Deno.test("device deleteProperties surfaces an API failure on the delete call", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/networks/devices/dev-1/properties": PROPS,
    "/api/v3/devices/dev-1/properties/delete": {
      status: 400,
      body: { message: "bad" },
    },
  });
  const { context, written } = fakeContext("device-del-400", model);
  try {
    await assertRejects(
      () =>
        methods.deleteProperties.execute(
          { deviceId: "dev-1", propertyNames: ["site_code"], dryRun: false },
          context,
        ),
      Error,
      "400",
    );
  } finally {
    restore();
  }
  assertEquals(written.length, 0);
});

Deno.test("device deleteProperties refuses blank keys before any request", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {});
  const { context } = fakeContext("device-del-blank", model);
  try {
    await assertRejects(
      () =>
        methods.deleteProperties.execute(
          { deviceId: "dev-1", propertyNames: [" "], dryRun: false },
          context,
        ),
      Error,
      "blank",
    );
  } finally {
    restore();
  }
  assertEquals(seen.length, 0);
  assert(
    !methods.deleteProperties.arguments.safeParse({
      deviceId: "d",
      propertyNames: [],
    }).success,
  );
  assertEquals(
    methods.deleteProperties.arguments.parse({
      deviceId: "d",
      propertyNames: ["k"],
    }).dryRun,
    true,
  );
});

Deno.test("location deleteLocationProperties sends one DELETE per present key with ?key=", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/networks/loc-1/properties": {
      status: 200,
      body: {
        items: [{ key: "theme", value: "dark" }, { key: "lang", value: "en" }],
      },
    },
  });
  const { context, written } = fakeContext("loc-del-live", model);
  try {
    await methods.deleteLocationProperties.execute(
      {
        locationId: "loc-1",
        propertyNames: ["theme", "lang", "nope"],
        dryRun: false,
      },
      context,
    );
  } finally {
    restore();
  }
  const deletes = seen.filter((s) => s.method === "DELETE");
  assertEquals(deletes.map((d) => d.url.pathname), [
    "/api/v3/networks/loc-1/properties",
    "/api/v3/networks/loc-1/properties",
  ]);
  assertEquals(deletes.map((d) => d.url.searchParams.get("key")), [
    "theme",
    "lang",
  ]);
  const plan = written[0].data as Record<string, unknown>;
  assertEquals(plan.missingKeys, ["nope"]);
  assertEquals(written.map((w) => w.spec), [
    "propertyDeletion",
    "locationProperties",
  ]);
});

Deno.test("location deleteLocationProperties dry run sends no DELETE", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/networks/loc-1/properties": {
      status: 200,
      body: { items: [{ key: "theme", value: "dark" }] },
    },
  });
  const { context, written } = fakeContext("loc-del-dry", model);
  try {
    await methods.deleteLocationProperties.execute(
      { locationId: "loc-1", propertyNames: ["theme"] },
      context,
    );
  } finally {
    restore();
  }
  assert(!seen.some((s) => s.method === "DELETE"));
  assertEquals(written.length, 1);
  assertEquals((written[0].data as Record<string, unknown>).applied, false);
});

Deno.test("device status, sync, integration and task-response schemas follow the Device Service OpenAPI", () => {
  const r = model.resources;
  assert(
    r.deviceStatuses.schema.safeParse({
      locationId: "loc-1",
      includeSubLocation: true,
      deviceIdsFilter: null,
      statuses: [{ deviceId: "dev-1", locationId: "loc-1", status: "Online" }],
      truncated: false,
    }).success,
  );
  assert(
    !r.deviceStatuses.schema.safeParse({
      locationId: "loc-1",
      includeSubLocation: true,
      deviceIdsFilter: null,
      statuses: [{ status: "Online" }],
      truncated: false,
    }).success,
  );
  assert(
    r.deviceSync.schema.safeParse({
      deviceIds: ["dev-1"],
      result: { isSuccess: true, result: true, statusCode: "OK" },
    }).success,
  );
  assert(
    r.deviceIntegrations.schema.safeParse({
      integrations: [{ id: "int-1", type: "MicrosoftTeamsRoom" }],
      truncated: false,
    }).success,
  );
  assert(
    r.taskResponses.schema.safeParse({
      deviceId: "dev-1",
      taskClass: "monitoring",
      responses: [{ id: "tr-1", deviceId: "dev-1", raw: "ok" }],
      truncated: false,
    }).success,
  );
  assert(
    !r.taskResponses.schema.safeParse({
      deviceId: "dev-1",
      taskClass: "monitoring",
      responses: [{ raw: "no id" }],
      truncated: false,
    }).success,
  );
  // Self-built records no longer pass undeclared fields through.
  assert(
    !("extra" in r.deviceCommand.schema.parse({
      deviceId: "d",
      command: "restart",
      parameters: {},
      result: null,
      sentAt: "2026-01-01T00:00:00Z",
      extra: 1,
    })),
  );
});

Deno.test("getStatuses sends locationId in one unpaged GET and filters deviceIds client-side", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/devices/devicestatuses": {
      status: 200,
      body: {
        start: 0,
        limit: 100,
        size: 3,
        items: [
          { deviceId: "dev-1", locationId: "loc-1", status: "Online" },
          { deviceId: "dev-2", locationId: "loc-1", status: "Offline" },
          { deviceId: "dev-3", locationId: "loc-2", status: "Online" },
        ],
      },
    },
  });
  const { context, written } = fakeContext("device-statuses", model);
  try {
    await methods.getStatuses.execute(
      { locationId: "loc-1", deviceIds: ["dev-2", "dev-9"] },
      context,
    );
  } finally {
    restore();
  }
  const call = seen.find((s) =>
    s.url.pathname === "/api/v3/devices/devicestatuses"
  )!;
  assertEquals(call.url.searchParams.get("locationId"), "loc-1");
  assertEquals(call.url.searchParams.get("includeSubLocation"), "true");
  assertEquals(call.url.searchParams.get("deviceIds"), null);
  assertEquals(call.url.searchParams.get("start"), null);
  assertEquals(call.url.searchParams.get("limit"), null);
  const data = written[0].data as {
    locationId: string;
    statuses: Array<{ deviceId: string }>;
    deviceIdsFilter: string[];
    truncated: boolean;
  };
  assertEquals(data.locationId, "loc-1");
  assertEquals(data.statuses.map((i) => i.deviceId), ["dev-2"]);
  assertEquals(data.deviceIdsFilter, ["dev-2", "dev-9"]);
  assertEquals(data.truncated, false);
  // No invented paging counters.
  assertEquals("size" in (data as Record<string, unknown>), false);
  assert(model.resources.deviceStatuses.schema.safeParse(data).success);
});

Deno.test("getStatuses requires a locationId", () => {
  assert(!methods.getStatuses.arguments.safeParse({}).success);
  const parsed = methods.getStatuses.arguments.parse({ locationId: "loc-1" });
  assertEquals(parsed.includeSubLocation, true);
});

Deno.test("getStatuses surfaces the API's 400", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/devices/devicestatuses": {
      status: 400,
      body: { message: "A location must be specified." },
    },
  });
  const { context, written } = fakeContext("device-statuses-400", model);
  try {
    await assertRejects(
      () => methods.getStatuses.execute({ locationId: "loc-1" }, context),
      Error,
      "A location must be specified",
    );
  } finally {
    restore();
  }
  assertEquals(written.length, 0);
});

// ---------------------------------------------------------------------------
// Player Property values are redacted by default
// ---------------------------------------------------------------------------

const SECRET_PROPS = {
  status: 200,
  body: {
    items: [
      {
        key: "site_code",
        value: "rdx-0001",
        origin: { id: "dev-1", type: "Device", isOverridden: false, extra: 1 },
      },
      { key: "theme", value: "dark", disabled: false },
    ],
  },
};

Deno.test("getProperties records keys and origin only by default", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/networks/devices/dev-1/properties": SECRET_PROPS,
  });
  const { context, written } = fakeContext("props-redacted", model);
  try {
    await methods.getProperties.execute({ deviceId: "dev-1" }, context);
  } finally {
    restore();
  }
  assertEquals(written.map((w) => w.spec), ["deviceProperties"]);
  const json = JSON.stringify(written);
  assert(!json.includes("rdx-0001"));
  assert(!json.includes("dark"));
  const data = written[0].data as {
    keys: Array<{ key: string; origin?: Record<string, unknown> }>;
    valuesIncluded: boolean;
  };
  assertEquals(data.keys.map((k) => k.key), ["site_code", "theme"]);
  assertEquals(data.keys[0].origin, {
    id: "dev-1",
    type: "Device",
    isOverridden: false,
  });
  assertEquals(data.valuesIncluded, false);
  const call = seen.find((s) =>
    s.url.pathname === "/api/v3/networks/devices/dev-1/properties"
  )!;
  assertEquals(call.url.searchParams.get("limit"), "999");
});

Deno.test("getProperties with includeValues writes values to the sensitive spec", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/networks/devices/dev-1/properties": SECRET_PROPS,
  });
  const { context, written } = fakeContext("props-values", model);
  try {
    await methods.getProperties.execute(
      { deviceId: "dev-1", includeValues: true },
      context,
    );
  } finally {
    restore();
  }
  assertEquals(written.map((w) => w.spec), [
    "deviceProperties",
    "devicePropertyValues",
  ]);
  assert(!JSON.stringify(written[0]).includes("rdx-0001"));
  assertEquals((written[1].data as { values: unknown }).values, {
    site_code: "rdx-0001",
    theme: "dark",
  });
  assertEquals(model.resources.devicePropertyValues.sensitiveOutput, true);
  assertEquals(model.resources.locationPropertyValues.sensitiveOutput, true);
  assertEquals(
    methods.getProperties.arguments.parse({ deviceId: "d" }).includeValues,
    false,
  );
});

Deno.test("setLocationProperties merges, then records keys only", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/networks/loc-1/properties": SECRET_PROPS,
  });
  const { context, written } = fakeContext("loc-set", model);
  try {
    await methods.setLocationProperties.execute(
      { locationId: "loc-1", properties: { site_code: "rdx-0002" } },
      context,
    );
  } finally {
    restore();
  }
  const put = seen.find((s) => s.method === "PUT")!;
  assertEquals(put.url.pathname, "/api/v3/networks/loc-1/properties");
  assertEquals(put.body, {
    properties: [{ key: "site_code", value: "rdx-0002" }],
    mode: "Merge",
  });
  assertEquals(written.map((w) => w.spec), ["locationProperties"]);
  assert(!JSON.stringify(written).includes("placeholder"));
});

// ---------------------------------------------------------------------------
// Commands and task deployments
// ---------------------------------------------------------------------------

Deno.test("sendCommand posts {command, parameters} to /devices/{id}/command", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/devices/dev-1/command": {
      status: 202,
      body: { isSuccess: true, statusCode: "Accepted", result: null },
    },
  });
  const { context, written } = fakeContext("send-cmd", model);
  try {
    await methods.sendCommand.execute(
      {
        deviceId: "dev-1",
        command: "restart",
        parameters: { delay: 5 },
        dryRun: false,
        confirm: true,
      },
      context,
    );
  } finally {
    restore();
  }
  const post = seen.find((s) =>
    s.method === "POST" &&
    s.url.pathname === "/api/v3/devices/dev-1/command"
  )!;
  assertEquals(post.body, { command: "restart", parameters: { delay: 5 } });
  assertEquals(written[0].spec, "deviceCommand");
  assertEquals(written[0].name, "cmd-restart-dev-1");
  const data = written[0].data as Record<string, unknown>;
  assertEquals(data.parameters, { delay: 5 });
});

Deno.test("sendCommand is not retried on 503 (POST is not idempotent)", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/devices/dev-1/command": { status: 503, body: { message: "busy" } },
  });
  const { context, written } = fakeContext("send-cmd-503", model);
  const saved = { ...retryPolicy };
  retryPolicy.baseDelayMs = 0;
  retryPolicy.maxDelayMs = 0;
  try {
    await assertRejects(
      () =>
        methods.sendCommand.execute(
          {
            deviceId: "dev-1",
            command: "restart",
            dryRun: false,
            confirm: true,
          },
          context,
        ),
      Error,
      "503",
    );
  } finally {
    Object.assign(retryPolicy, saved);
    restore();
  }
  assertEquals(
    seen.filter((s) => s.url.pathname === "/api/v3/devices/dev-1/command")
      .length,
    1,
  );
  assertEquals(written.length, 0);
});

Deno.test("createTaskDeployment posts the body and records the unwrapped TaskDeployment", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/devices/tasks/deployments": {
      status: 200,
      body: {
        isSuccess: true,
        statusCode: "OK",
        result: {
          id: "00000000-0000-0000-0000-0000000000d1",
          name: "Firmware",
          taskTemplateId: "tmpl-1",
          isActive: true,
        },
      },
    },
  });
  const { context, written } = fakeContext("task-create", model);
  try {
    await methods.createTaskDeployment.execute(
      {
        taskTemplateId: "tmpl-1",
        targetType: "deviceGroup",
        targetIds: ["grp-1", "grp-2"],
        scheduledAt: "2026-01-01T00:00:00Z",
        dryRun: false,
      },
      context,
    );
  } finally {
    restore();
  }
  const post = seen.find((s) =>
    s.method === "POST" &&
    s.url.pathname === "/api/v3/devices/tasks/deployments"
  )!;
  assertEquals(post.url.searchParams.get("taskId"), "tmpl-1");
  assertEquals(post.body, {
    taskTemplateId: "tmpl-1",
    targetType: "deviceGroup",
    targetIds: ["grp-1", "grp-2"],
    scheduledAt: "2026-01-01T00:00:00Z",
  });
  assertEquals(written.length, 1);
  assertEquals(written[0].spec, "taskDeployment");
  assertEquals(written[0].name, "firmware-00000000");
  assertEquals(
    (written[0].data as Record<string, unknown>).id,
    "00000000-0000-0000-0000-0000000000d1",
  );
});

Deno.test("createTaskDeployment on 409 fails clearly, reads nothing back and writes nothing", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "POST /api/v3/devices/tasks/deployments": {
      status: 409,
      body: { message: "exists" },
    },
  });
  const { context, written } = fakeContext("task-409", model);
  try {
    const err = await assertRejects(
      () =>
        methods.createTaskDeployment.execute(
          {
            taskTemplateId: "tmpl-1",
            targetType: "device",
            targetIds: ["d1"],
            dryRun: false,
          },
          context,
        ),
      Error,
      "listTaskDeployments",
    );
    assertEquals((err.cause as { status?: number }).status, 409);
  } finally {
    restore();
  }
  const api = seen.filter((s) =>
    s.url.pathname !== "/api/v3/authorization/token"
  );
  assertEquals(api.length, 1, "no read-back GET");
  assertEquals(api[0].method, "POST");
  assertEquals(written.length, 0);
});

Deno.test("createTaskDeployment live answer without a deployment id throws", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "POST /api/v3/devices/tasks/deployments": {
      status: 200,
      body: { isSuccess: true, statusCode: "OK", result: null },
    },
  });
  const { context, written } = fakeContext("task-noid", model);
  try {
    await assertRejects(
      () =>
        methods.createTaskDeployment.execute(
          {
            taskTemplateId: "tmpl-1",
            targetType: "device",
            targetIds: ["d1"],
            dryRun: false,
          },
          context,
        ),
      Error,
      "no deployment id",
    );
  } finally {
    restore();
  }
  assertEquals(written.length, 0);
});

Deno.test("createTaskDeployment propagates a non-409 error (403) unchanged", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "POST /api/v3/devices/tasks/deployments": {
      status: 403,
      body: { message: "forbidden" },
    },
  });
  const { context, written } = fakeContext("task-403", model);
  try {
    const err = await assertRejects(
      () =>
        methods.createTaskDeployment.execute(
          {
            taskTemplateId: "tmpl-1",
            targetType: "device",
            targetIds: ["d1"],
            dryRun: false,
          },
          context,
        ),
      Error,
    );
    assertEquals((err as { status?: number }).status, 403);
  } finally {
    restore();
  }
  assertEquals(written.length, 0);
});

Deno.test("createTaskDeployment treats a 400 whose body mentions 409 as a failure", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/devices/tasks/deployments": {
      status: 400,
      body: { message: "template 409 invalid" },
    },
  });
  const { context, written } = fakeContext("task-400", model);
  try {
    await assertRejects(
      () =>
        methods.createTaskDeployment.execute(
          {
            taskTemplateId: "tmpl-1",
            targetType: "device",
            targetIds: ["d1"],
            dryRun: false,
          },
          context,
        ),
      Error,
      "400",
    );
  } finally {
    restore();
  }
  assertEquals(written.length, 0);
  assert(!seen.some((s) => s.url.pathname.endsWith("/tmpl-1")));
});

Deno.test("listTaskDeployments sends the API's filters, reads `result`, and flags truncation", async () => {
  const seen: Seen[] = [];
  const all = [1, 2, 3].map((n) => ({ id: `dep-${n}`, name: "Same name" }));
  const restore = stubAppspace(seen, {
    "/api/v3/devices/tasks/deployments": (req) => {
      const start = Number(req.url.searchParams.get("start"));
      const limit = Number(req.url.searchParams.get("limit"));
      return {
        status: 200,
        body: {
          isSuccess: true,
          statusCode: "OK",
          result: all.slice(start, start + limit),
        },
      };
    },
  });
  const { context, written } = fakeContext("task-list", model);
  try {
    await methods.listTaskDeployments.execute(
      { taskClass: "configuration", targetId: "loc-1", maxItems: 2 },
      context,
    );
  } finally {
    restore();
  }
  const call = seen.find((s) =>
    s.url.pathname === "/api/v3/devices/tasks/deployments"
  )!;
  assertEquals(call.url.searchParams.get("taskClass"), "configuration");
  assertEquals(call.url.searchParams.get("targetId"), "loc-1");
  const deps = written.filter((w) => w.spec === "taskDeployment");
  assertEquals(deps.length, 2);
  assert(deps[0].name !== deps[1].name);
  const lr = written.find((w) => w.spec === "listResult")!.data as Record<
    string,
    unknown
  >;
  assertEquals(lr.truncated, true);
  assertEquals(lr.count, 2);
  assert(!methods.listTaskDeployments.arguments.safeParse({}).success);
});

Deno.test("getTaskResponses requires taskClass and validates the TaskResponse[] answer", async () => {
  assert(
    !methods.getTaskResponses.arguments.safeParse({ deviceId: "d" }).success,
  );
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/devices/tasks/responses": {
      status: 200,
      body: [{ id: "tr-1", deviceId: "dev-1", raw: "ok" }],
    },
  });
  const { context, written } = fakeContext("task-resp", model);
  try {
    await methods.getTaskResponses.execute(
      { deviceId: "dev-1", taskClass: "monitoring" },
      context,
    );
  } finally {
    restore();
  }
  const call = seen.find((s) =>
    s.url.pathname === "/api/v3/devices/tasks/responses"
  )!;
  assertEquals(call.url.searchParams.get("taskClass"), "monitoring");
  const data = written[0].data as Record<string, unknown>;
  assertEquals(data.truncated, false);
  assertEquals((data.responses as unknown[]).length, 1);
});

Deno.test("getTaskResponses rejects a malformed answer instead of writing it", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/devices/tasks/responses": {
      status: 200,
      body: [{ raw: "missing id" }],
    },
  });
  const { context, written } = fakeContext("task-resp-bad", model);
  try {
    await assertRejects(() =>
      methods.getTaskResponses.execute(
        { deviceId: "dev-1", taskClass: "monitoring" },
        context,
      )
    );
  } finally {
    restore();
  }
  assertEquals(written.length, 0);
});

// ---------------------------------------------------------------------------
// Lists: paging, truncation, name collisions, retry
// ---------------------------------------------------------------------------

function pagedRoute(items: Array<Record<string, unknown>>) {
  return (req: Seen) => {
    const start = Number(req.url.searchParams.get("start"));
    const limit = Number(req.url.searchParams.get("limit"));
    const page = items.slice(start, start + limit);
    return {
      status: 200,
      body: { start, limit, size: page.length, items: page },
    };
  };
}

Deno.test("device list pages until maxItems and records truncated", async () => {
  const seen: Seen[] = [];
  const all = Array.from({ length: 5 }, (_, n) => ({
    id: `0000000${n}-0000-0000-0000-000000000000`,
    name: `Display ${n}`,
  }));
  const restore = stubAppspace(seen, {
    "/api/v3/devices": pagedRoute(all),
  });
  const { context, written } = fakeContext("list-trunc", model);
  try {
    await methods.list.execute(
      { maxItems: 3, locationId: "loc-1", groupId: "grp-1", status: "Online" },
      context,
    );
  } finally {
    restore();
  }
  const call = seen.find((s) => s.url.pathname === "/api/v3/devices")!;
  const q = call.url.searchParams;
  assertEquals(q.get("LocationId"), "loc-1");
  assertEquals(q.get("GroupIds"), "grp-1");
  assertEquals(q.get("Statuses"), "Online");
  assertEquals(q.get("groupId"), null);
  assertEquals(q.get("status"), null);
  assertEquals(written.filter((w) => w.spec === "device").length, 3);
  const lr = written.find((w) => w.spec === "listResult")!;
  assertEquals(lr.name, "list");
  assertEquals((lr.data as Record<string, unknown>).truncated, true);
});

Deno.test("device list reports truncated false when everything fit", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/devices": pagedRoute([{ id: "d1", name: "Lobby" }]),
  });
  const { context, written } = fakeContext("list-full", model);
  try {
    await methods.list.execute({ maxItems: 3 }, context);
  } finally {
    restore();
  }
  const lr = written.find((w) => w.spec === "listResult")!;
  assertEquals((lr.data as Record<string, unknown>).truncated, false);
});

Deno.test("same-named devices and groups get distinct instance names", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/devices": pagedRoute([
      { id: "aaaaaaaa-0000-0000-0000-000000000001", name: "Lobby" },
      { id: "bbbbbbbb-0000-0000-0000-000000000002", name: "Lobby" },
    ]),
    "/api/v3/devices/devicegroups": {
      status: 200,
      body: {
        items: [
          { id: "cccccccc-0000-0000-0000-000000000001", name: "Floor 1" },
          { id: "dddddddd-0000-0000-0000-000000000002", name: "Floor 1" },
        ],
      },
    },
  });
  const { context, written } = fakeContext("list-dupes", model);
  try {
    await methods.list.execute({ maxItems: 10 }, context);
    await methods.listGroups.execute({}, context);
  } finally {
    restore();
  }
  assertEquals(
    written.filter((w) => w.spec === "device").map((w) => w.name),
    ["lobby-aaaaaaaa", "lobby-bbbbbbbb"],
  );
  assertEquals(
    written.filter((w) => w.spec === "deviceGroup").map((w) => w.name),
    ["floor-1-cccccccc", "floor-1-dddddddd"],
  );
});

Deno.test("device get names the record like list does", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/devices/aaaaaaaa-0000-0000-0000-000000000001": {
      status: 200,
      body: { id: "aaaaaaaa-0000-0000-0000-000000000001", name: "Lobby" },
    },
  });
  const { context, written } = fakeContext("get-name", model);
  try {
    await methods.get.execute(
      { id: "aaaaaaaa-0000-0000-0000-000000000001" },
      context,
    );
  } finally {
    restore();
  }
  assertEquals(written[0].name, "lobby-aaaaaaaa");
});

Deno.test("a GET answered 429 is retried after Retry-After and then succeeds", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/devices/id-1": [
      {
        status: 429,
        body: { message: "slow down" },
        headers: { "retry-after": "0" },
      },
      { status: 200, body: { id: "id-1", name: "Display 1" } },
    ],
  });
  const { context, written } = fakeContext("retry-429", model);
  const saved = { ...retryPolicy };
  retryPolicy.baseDelayMs = 0;
  retryPolicy.maxDelayMs = 0;
  try {
    await methods.get.execute({ id: "id-1" }, context);
  } finally {
    Object.assign(retryPolicy, saved);
    restore();
  }
  assertEquals(
    seen.filter((s) => s.url.pathname === "/api/v3/devices/id-1").length,
    2,
  );
  assertEquals(written.length, 1);
});

Deno.test("listIntegrations pages PagedResultOfDeviceIntegration and validates items", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/devices/integrations": pagedRoute([
      { id: "int-1", type: "MicrosoftTeamsRoom" },
      { id: "int-2", type: "ZoomRooms" },
    ]),
  });
  const { context, written } = fakeContext("integrations", model);
  try {
    await methods.listIntegrations.execute({ maxItems: 1 }, context);
  } finally {
    restore();
  }
  const rec = written.find((w) => w.spec === "deviceIntegrations")!
    .data as { integrations: unknown[]; truncated: boolean };
  assertEquals(rec.integrations.length, 1);
  assertEquals(rec.truncated, true);
});

Deno.test("sendCommand defaults to dry-run: records the request and sends nothing", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {});
  const { context, written } = fakeContext("cmd-dry", model);
  try {
    const args = model.methods.sendCommand.arguments.parse({
      deviceId: "dev-1",
      command: "restart",
    });
    await methods.sendCommand.execute(args, context as never);
  } finally {
    restore();
  }
  assertEquals(seen.length, 0, "no request at all, not even the token");
  assertEquals(written.length, 1);
  assertEquals(written[0].spec, "deviceCommandPlan");
  const plan = written[0].data as Record<string, unknown>;
  assertEquals(plan.method, "POST");
  assertEquals(plan.path, "/api/v3/devices/dev-1/command");
  assertEquals(plan.body, { command: "restart", parameters: {} });
  assertEquals(plan.dryRun, true);
});

Deno.test("sendCommand refuses a live restart without confirm:true", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {});
  const { context, written } = fakeContext("cmd-noconfirm", model);
  try {
    await assertRejects(
      () =>
        methods.sendCommand.execute(
          { deviceId: "dev-1", command: "factoryReset", dryRun: false },
          context as never,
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

Deno.test("sendCommand sends a non-disruptive command live without confirm", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/devices/dev-1/command": { status: 202, body: { isSuccess: true } },
  });
  const { context, written } = fakeContext("cmd-screenshot", model);
  try {
    await methods.sendCommand.execute(
      { deviceId: "dev-1", command: "screenshot", dryRun: false },
      context as never,
    );
  } finally {
    restore();
  }
  const posts = seen.filter((s) =>
    s.method === "POST" && s.url.pathname.endsWith("/command")
  );
  assertEquals(posts.length, 1);
  assertEquals(written[0].spec, "deviceCommand");
});

Deno.test("isDisruptiveCommand classifies reboot/reset/reconfigure commands", () => {
  for (
    const c of [
      "restart",
      "Reboot",
      "factoryReset",
      "powerOff",
      "firmwareUpdate",
      "applyConfig",
    ]
  ) {
    assert(isDisruptiveCommand(c), c);
  }
  for (const c of ["screenshot", "reload", "ping"]) {
    assert(!isDisruptiveCommand(c), c);
  }
});

Deno.test("createTaskDeployment defaults to dry-run: records the exact body and deploys nothing", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {});
  const { context, written } = fakeContext("task-dry", model);
  try {
    const args = model.methods.createTaskDeployment.arguments.parse({
      taskTemplateId: "tmpl-1",
      targetType: "location",
      targetIds: ["loc-1"],
    });
    await methods.createTaskDeployment.execute(args, context as never);
  } finally {
    restore();
  }
  assertEquals(seen.length, 0);
  assertEquals(written.length, 1);
  assertEquals(written[0].spec, "taskDeploymentPlan");
  assertEquals((written[0].data as Record<string, unknown>).body, {
    taskTemplateId: "tmpl-1",
    targetType: "location",
    targetIds: ["loc-1"],
  });
});

// ---------------------------------------------------------------------------
// Request-shape tests: method, path, query and body asserted exactly.
// ---------------------------------------------------------------------------

function apiCalls(seen: Seen[]) {
  return seen.filter((s) => s.url.pathname !== "/api/v3/authorization/token");
}

Deno.test("setProperties: GET then PUT merge body on the console properties path", async () => {
  const seen: Seen[] = [];
  const path = "/api/v3/networks/devices/dev-1/properties";
  const restore = stubAppspace(seen, {
    [path]: {
      status: 200,
      body: {
        items: [{
          key: "site_code",
          value: "rdx-0001",
          origin: { type: "Device" },
        }],
      },
    },
  });
  const { context, written } = fakeContext("shape-setprops", model);
  try {
    await methods.setProperties.execute(
      { deviceId: "dev-1", properties: { floor: "2" } },
      context,
    );
  } finally {
    restore();
  }
  const calls = apiCalls(seen);
  assert(calls.every((c) => c.url.pathname === path));
  const writes = calls.filter((c) => c.method !== "GET");
  assertEquals(writes.length, 1);
  assertEquals(writes[0].url.search, "");
  assert(
    JSON.stringify(writes[0].body).includes("floor"),
    "the new key is in the write body",
  );
  assertEquals(written[0].spec, "deviceProperties");
  assert(!JSON.stringify(written).includes("rdx-0001"), "no values stored");
});

Deno.test("getLocationProperties: one GET on /networks/{id}/properties, keys only", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/networks/loc-1/properties": {
      status: 200,
      body: {
        items: [{
          key: "site_code",
          value: "rdx-0002",
          origin: { type: "Network" },
        }],
      },
    },
  });
  const { context, written } = fakeContext("shape-getlocprops", model);
  try {
    await methods.getLocationProperties.execute(
      { locationId: "loc-1" },
      context,
    );
  } finally {
    restore();
  }
  const calls = apiCalls(seen);
  assertEquals(calls.length >= 1, true);
  assertEquals(calls[0].method, "GET");
  assertEquals(calls[0].url.pathname, "/api/v3/networks/loc-1/properties");
  assertEquals(calls[0].body, null);
  assertEquals(written.length, 1);
  assertEquals(written[0].spec, "locationProperties");
  assertEquals(
    (written[0].data as { keys: Array<{ key: string }> }).keys.map((k) =>
      k.key
    ),
    ["site_code"],
  );
  assert(!JSON.stringify(written).includes("rdx-0002"));
});

Deno.test("getConfiguration: GET /devices/{id}/configuration, no query or body", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/devices/dev-1/configuration": {
      status: 200,
      body: { volume: 40 },
    },
  });
  const { context, written } = fakeContext("shape-config", model);
  try {
    await methods.getConfiguration.execute({ deviceId: "dev-1" }, context);
  } finally {
    restore();
  }
  const calls = apiCalls(seen);
  assertEquals(calls.length, 1);
  assertEquals(calls[0].method, "GET");
  assertEquals(calls[0].url.pathname, "/api/v3/devices/dev-1/configuration");
  assertEquals(calls[0].url.search, "");
  assertEquals(calls[0].body, null);
  assertEquals(written[0].spec, "deviceConfiguration");
  assertEquals(written[0].data, {
    deviceId: "dev-1",
    configuration: { volume: 40 },
  });
});

Deno.test("screenCapture: GET the documented /devices/{id}/screencapture", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/devices/dev-1/screencapture": {
      status: 200,
      body: { url: "https://cdn.example.com/cap.png" },
    },
  });
  const { context, written } = fakeContext("shape-capture", model);
  try {
    await methods.screenCapture.execute({ deviceId: "dev-1" }, context);
  } finally {
    restore();
  }
  const calls = apiCalls(seen);
  assertEquals(calls.length, 1);
  assertEquals(calls[0].method, "GET");
  assertEquals(calls[0].url.pathname, "/api/v3/devices/dev-1/screencapture");
  assertEquals(written[0].data, {
    deviceId: "dev-1",
    capture: { url: "https://cdn.example.com/cap.png" },
  });
});

Deno.test("screenCapture: a 204 records capture null", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/devices/dev-1/screencapture": { status: 204, body: undefined },
  });
  const { context, written } = fakeContext("shape-capture-204", model);
  try {
    await methods.screenCapture.execute({ deviceId: "dev-1" }, context);
  } finally {
    restore();
  }
  assertEquals(written[0].data, { deviceId: "dev-1", capture: null });
});

Deno.test("sync: POST /devices/sync with the device id list", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "POST /api/v3/devices/sync": {
      status: 200,
      body: { isSuccess: true, statusCode: "OK", result: true },
    },
  });
  const { context, written } = fakeContext("shape-sync", model);
  try {
    await methods.sync.execute({ deviceIds: ["dev-1", "dev-2"] }, context);
  } finally {
    restore();
  }
  const calls = apiCalls(seen);
  assertEquals(calls.length, 1);
  assertEquals(calls[0].method, "POST");
  assertEquals(calls[0].url.pathname, "/api/v3/devices/sync");
  assertEquals(calls[0].body, { deviceIds: ["dev-1", "dev-2"] });
  assertEquals(written[0].spec, "deviceSync");
});

Deno.test("api-reachable check gates sync", () => {
  assert(model.checks["api-reachable"].appliesTo.includes("sync"));
});

Deno.test("listGroups sends no start/limit and reads truncation from the envelope", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/devices/devicegroups": {
      status: 200,
      body: { items: [{ id: "g1", name: "A" }], size: 4 },
    },
  });
  const { context, written } = fakeContext("groups-single", model);
  try {
    await methods.listGroups.execute({}, context);
  } finally {
    restore();
  }
  const call = apiCalls(seen)[0];
  assertEquals(call.url.searchParams.get("start"), null);
  assertEquals(call.url.searchParams.get("limit"), null);
  const lr = written.find((w) => w.spec === "listResult")!;
  assertEquals((lr.data as Record<string, unknown>).truncated, true);
});

Deno.test("createTaskDeployment dry run plan shows the taskId query", async () => {
  const { context, written } = fakeContext("task-dry-query", model);
  const args = model.methods.createTaskDeployment.arguments.parse({
    taskTemplateId: "tmpl-1",
    targetType: "device",
    targetIds: ["d1"],
  });
  await methods.createTaskDeployment.execute(args, context);
  assertEquals(
    (written[0].data as Record<string, unknown>).path,
    "/api/v3/devices/tasks/deployments?taskId=tmpl-1",
  );
});
