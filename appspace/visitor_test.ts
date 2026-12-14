import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./visitor.ts";
import { fakeContext, type Seen, stubAppspace } from "./_testing.ts";

// deno-lint-ignore no-explicit-any
const methods = model.methods as any;

Deno.test("visitor get reads /api/v3/visitormanagement/visitors/id-1 and writes one visitor", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/visitormanagement/visitors/id-1": {
      status: 200,
      body: { id: "id-1", email: "v@example.com" },
    },
  });
  const { context, written } = fakeContext("visitor-ok", model);
  try {
    await methods.get.execute({ id: "id-1" }, context);
  } finally {
    restore();
  }
  const call = seen.find((s) =>
    s.url.pathname === "/api/v3/visitormanagement/visitors/id-1"
  )!;
  assertEquals(call.method, "GET");
  assertEquals(call.auth, "Bearer test-access");
  assertEquals(written.length, 1);
  assertEquals(written[0].spec, "visitor");
});

Deno.test("visitor get surfaces a 404 with the path and writes nothing", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {});
  const { context, written } = fakeContext("visitor-404", model);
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
  assert(
    seen.some((s) =>
      s.url.pathname === "/api/v3/visitormanagement/visitors/id-1"
    ),
  );
});

Deno.test("visitor delete sends DELETE and records the boolean answer", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "DELETE /api/v3/visitormanagement/visitors/id-1": {
      status: 200,
      body: true,
    },
  });
  const { context, written } = fakeContext("visitor-del", model);
  try {
    await methods.delete.execute({ id: "id-1" }, context);
  } finally {
    restore();
  }
  const call = seen.find((s) =>
    s.url.pathname === "/api/v3/visitormanagement/visitors/id-1"
  )!;
  assertEquals(call.method, "DELETE");
  assertEquals(written[0].spec, "visitorDeletion");
  assertEquals(written[0].data, {
    id: "id-1",
    result: true,
    alreadyGone: false,
  });
  assert(
    model.resources.visitorDeletion.schema.safeParse(written[0].data).success,
  );
  assert(
    !model.resources.visitorDeletion.schema.safeParse({
      id: "id-1",
      result: {},
      alreadyGone: false,
    }).success,
  );
});

const ALICE = {
  id: "v-0001",
  firstName: "Alice",
  lastName: "Example",
  email: "alice@example.com",
  visitorType: "Guest",
};

Deno.test("visitor create POSTs the visitor body and stores the server record", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "POST /api/v3/visitormanagement/visitors": { status: 201, body: ALICE },
  });
  const { context, written } = fakeContext("visitor-create", model);
  try {
    await methods.create.execute({
      firstName: "Alice",
      lastName: "Example",
      email: "alice@example.com",
      visitorType: "Guest",
      customFields: [],
    }, context);
  } finally {
    restore();
  }
  const post = seen.find((s) =>
    s.method === "POST" &&
    s.url.pathname === "/api/v3/visitormanagement/visitors"
  )!;
  assertEquals(post.body, {
    firstName: "Alice",
    lastName: "Example",
    email: "alice@example.com",
    visitorType: "Guest",
    customFields: [],
  });
  assertEquals(written, [{
    spec: "visitor",
    name: "alice-example-com-v0001",
    data: ALICE,
  }]);
});

Deno.test("visitor create on 409 re-reads the existing visitor (with its id)", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "POST /api/v3/visitormanagement/visitors": {
      status: 409,
      body: { message: "exists" },
    },
    "GET /api/v3/visitormanagement/visitors": {
      status: 200,
      body: {
        start: 0,
        limit: 101,
        size: 2,
        items: [
          { id: "v-0002", email: "alice.other@example.com" },
          { id: "v-0001", email: "Alice@Example.com" },
        ],
      },
    },
    "GET /api/v3/visitormanagement/visitors/v-0001": {
      status: 200,
      body: ALICE,
    },
  });
  const { context, written } = fakeContext("visitor-create-409", model);
  try {
    await methods.create.execute({
      firstName: "Alice",
      lastName: "Example",
      email: "alice@example.com",
      visitorType: "Guest",
      customFields: [],
    }, context);
  } finally {
    restore();
  }
  const lookup = seen.find((s) =>
    s.method === "GET" &&
    s.url.pathname === "/api/v3/visitormanagement/visitors"
  )!;
  assertEquals(lookup.url.searchParams.get("keyword"), "alice@example.com");
  assertEquals(written.length, 1);
  assertEquals((written[0].data as { id: string }).id, "v-0001");
});

Deno.test("visitor create on 409 fails when the existing visitor cannot be identified", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "POST /api/v3/visitormanagement/visitors": {
      status: 409,
      body: { message: "exists" },
    },
    "GET /api/v3/visitormanagement/visitors": {
      status: 200,
      body: { start: 0, limit: 101, size: 0, items: [] },
    },
  });
  const { context, written } = fakeContext("visitor-create-409-miss", model);
  try {
    await assertRejects(
      () =>
        methods.create.execute({
          firstName: "Alice",
          lastName: "Example",
          email: "alice@example.com",
          visitorType: "Guest",
          customFields: [],
        }, context),
      Error,
      "could be identified",
    );
  } finally {
    restore();
  }
  assertEquals(written.length, 0);
});

Deno.test("visitor create does not treat a 400 that mentions 409 as a conflict", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "POST /api/v3/visitormanagement/visitors": {
      status: 400,
      body: { message: "field 409 is invalid" },
    },
  });
  const { context, written } = fakeContext("visitor-create-400", model);
  try {
    await assertRejects(
      () =>
        methods.create.execute({
          firstName: "Alice",
          lastName: "Example",
          email: "alice@example.com",
          visitorType: "Guest",
          customFields: [],
        }, context),
      Error,
      "400",
    );
  } finally {
    restore();
  }
  assertEquals(written.length, 0);
  assert(
    !seen.some((s) =>
      s.method === "GET" &&
      s.url.pathname === "/api/v3/visitormanagement/visitors"
    ),
  );
});

const DROPIN_ARGS = {
  firstName: "Alice",
  lastName: "Example",
  email: "alice@example.com",
  company: "Acme",
  hostUserId: "u-host",
  hostEmail: "bob@example.com",
  additionalHosts: [{ email: "frontdesk@example.com" }],
  resourceId: "room-1",
  durationMinutes: 15,
  visitorType: "Guest",
  purpose: "Visiting",
  timezone: "America/New_York",
  invitationType: "DropIn",
  dryRun: false,
};

/** An empty invitation list: no open invitation to converge on. */
const NO_INVITES = {
  "GET /api/v3/visitormanagement/invitations": {
    status: 200,
    body: { items: [] },
  },
};

Deno.test("createDropInInvitation creates the visitor then posts the invitation", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    ...NO_INVITES,
    "POST /api/v3/visitormanagement/visitors": { status: 201, body: ALICE },
    "POST /api/v3/visitormanagement/invitations": {
      status: 201,
      body: { id: "inv-1", type: "DropIn" },
    },
  });
  const { context, written } = fakeContext("visitor-dropin", model);
  try {
    await methods.createDropInInvitation.execute(DROPIN_ARGS, context);
  } finally {
    restore();
  }
  const invite = seen.find((s) =>
    s.method === "POST" &&
    s.url.pathname === "/api/v3/visitormanagement/invitations"
  )!;
  assertEquals(invite.method, "POST");
  const body = invite.body as Record<string, unknown>;
  assertEquals(body.type, "DropIn");
  assertEquals(body.title, "Walk-in: Alice Example — Acme");
  assertEquals(body.hosts, [
    { userId: "u-host", email: "bob@example.com" },
    { email: "frontdesk@example.com" },
  ]);
  assertEquals(body.resourceIds, ["room-1"]);
  assertEquals(body.visitors, [ALICE]);
  assertEquals(body.startTimeZone, "America/New_York");
  const span = Date.parse(body.endAt as string) -
    Date.parse(body.startAt as string);
  assertEquals(span, 15 * 60 * 1000);
  assertEquals(written.map((w) => [w.spec, w.name]), [
    ["visitor", "alice-example-com-v0001"],
    ["invitation", "alice-example-com-dropin-inv1"],
  ]);
});

Deno.test("createDropInInvitation on 409 invites the re-read visitor, not a stub", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    ...NO_INVITES,
    "POST /api/v3/visitormanagement/visitors": { status: 409, body: {} },
    "GET /api/v3/visitormanagement/visitors": {
      status: 200,
      body: {
        start: 0,
        limit: 101,
        size: 1,
        items: [{ id: "v-0001", email: "alice@example.com" }],
      },
    },
    "GET /api/v3/visitormanagement/visitors/v-0001": {
      status: 200,
      body: ALICE,
    },
    "POST /api/v3/visitormanagement/invitations": {
      status: 201,
      body: { id: "inv-2" },
    },
  });
  const { context, written } = fakeContext("visitor-dropin-409", model);
  try {
    await methods.createDropInInvitation.execute(DROPIN_ARGS, context);
  } finally {
    restore();
  }
  const invite = seen.find((s) =>
    s.method === "POST" &&
    s.url.pathname === "/api/v3/visitormanagement/invitations"
  )!;
  assertEquals((invite.body as Record<string, unknown>).visitors, [ALICE]);
  assertEquals((written[0].data as { id: string }).id, "v-0001");
});

Deno.test("createDropInInvitation sends no invitation when the visitor create fails", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    ...NO_INVITES,
    "POST /api/v3/visitormanagement/visitors": { status: 403, body: {} },
  });
  const { context, written } = fakeContext("visitor-dropin-403", model);
  try {
    await assertRejects(
      () => methods.createDropInInvitation.execute(DROPIN_ARGS, context),
      Error,
      "403",
    );
  } finally {
    restore();
  }
  assert(
    !seen.some((s) =>
      s.method === "POST" &&
      s.url.pathname === "/api/v3/visitormanagement/invitations"
    ),
  );
  assertEquals(written.length, 0);
});

Deno.test("visitor delete treats 404 as already gone", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {});
  const { context, written } = fakeContext("visitor-del-404", model);
  try {
    await methods.delete.execute({ id: "gone" }, context);
  } finally {
    restore();
  }
  assertEquals(written[0].data, {
    id: "gone",
    result: null,
    alreadyGone: true,
  });
});

Deno.test("visitor listEvents writes visitorEvent records and a listResult", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/visitormanagement/events": {
      status: 200,
      body: {
        start: 0,
        limit: 501,
        size: 2,
        items: [{ id: "EV-1", type: "Planned", status: "Upcoming" }, {
          title: "no id",
        }],
      },
    },
  });
  const { context, written, logs } = fakeContext("visitor-events", model);
  try {
    await methods.listEvents.execute({ maxItems: 500 }, context);
  } finally {
    restore();
  }
  assertEquals(written.map((w) => [w.spec, w.name]), [
    ["visitorEvent", "ev-1"],
    ["listResult", "listevents"],
  ]);
  assert(!written.some((w) => w.spec === "invitation"));
  assert(logs.some((l) => l.msg.startsWith("WARNING: skipped")));
});

Deno.test("visitor checkin posts a body and re-reads the visitor", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "POST /api/v3/visitormanagement/events/ev-1/visitors/v-0001/checkin": {
      status: 200,
      body: true,
    },
    "POST /api/v3/visitormanagement/events/ev-1/visitors/v-0001/checkout": {
      status: 200,
      body: true,
    },
    "GET /api/v3/visitormanagement/visitors/v-0001": {
      status: 200,
      body: ALICE,
    },
  });
  const a = fakeContext("visitor-checkin", model);
  const b = fakeContext("visitor-checkout", model);
  try {
    await methods.checkin.execute(
      { eventId: "ev-1", visitorId: "v-0001" },
      a.context,
    );
    await methods.checkout.execute(
      { eventId: "ev-1", visitorId: "v-0001" },
      b.context,
    );
  } finally {
    restore();
  }
  const checkin = seen.find((s) => s.url.pathname.endsWith("/checkin"))!;
  assertEquals(checkin.body, {});
  assertEquals(a.written[0].name, "alice-example-com-v0001");
  assertEquals(b.written[0].spec, "visitor");
  assert(a.logs.some((l) => l.msg.startsWith("Checking visitor")));
});

Deno.test("visitor api-reachable check gates every mutating method", () => {
  const applies = model.checks["api-reachable"].appliesTo;
  for (
    const m of [
      "create",
      "createDropInInvitation",
      "update",
      "checkin",
      "checkout",
      "delete",
    ]
  ) {
    assert(applies.includes(m), m);
  }
});

Deno.test("visitor list reads one page with no start/limit, names email plus id, flags truncation", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "GET /api/v3/visitormanagement/visitors": {
      status: 200,
      body: {
        items: [
          { id: "aaaaaaaa-1", email: "first.last@example.com" },
          { id: "bbbbbbbb-2", email: "first_last@example.com" },
        ],
        size: 9,
      },
    },
  });
  const { context, written } = fakeContext("visitor-list", model);
  try {
    await methods.list.execute({ maxItems: 500 }, context);
  } finally {
    restore();
  }
  const call = seen.find((s) =>
    s.url.pathname === "/api/v3/visitormanagement/visitors"
  )!;
  assertEquals([call.method, call.url.search], ["GET", ""]);
  assertEquals(written.map((w) => [w.spec, w.name]), [
    ["visitor", "first-last-example-com-aaaaaaaa"],
    ["visitor", "first-last-example-com-bbbbbbbb"],
    ["listResult", "list"],
  ]);
  assertEquals((written[2].data as { truncated: boolean }).truncated, true);
});

Deno.test("visitor getConfiguration GETs configurations/me and writes it", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "GET /api/v3/visitormanagement/configurations/me": {
      status: 200,
      body: { isVisitorEmailRequired: true, visitorTypes: ["Guest"] },
    },
  });
  const { context, written, logs } = fakeContext("visitor-config", model);
  try {
    await methods.getConfiguration.execute({}, context);
  } finally {
    restore();
  }
  const call = seen.find((s) => s.url.pathname.endsWith("/configurations/me"))!;
  assertEquals([call.method, call.url.search], ["GET", ""]);
  assertEquals(written.map((w) => [w.spec, w.name]), [
    ["visitorConfiguration", "current"],
  ]);
  assert(logs.some((l) => l.msg.startsWith("Read the visitor management")));
});

Deno.test("visitor update defaults to dry-run and records the exact PATCH", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {});
  const { context, written } = fakeContext("visitor-update-dry", model);
  try {
    await methods.update.execute(
      model.methods.update.arguments.parse({
        id: "v-0001",
        lastName: "Example-Smith",
        visitorType: "Contractor",
      }),
      context,
    );
  } finally {
    restore();
  }
  assertEquals(seen.length, 0);
  assertEquals(written.length, 1);
  assertEquals(written[0].spec, "visitorUpdatePlan");
  const plan = written[0].data as Record<string, unknown>;
  assertEquals(plan.method, "PATCH");
  assertEquals(plan.path, "/api/v3/visitormanagement/visitors/v-0001");
  assertEquals(plan.body, {
    lastName: "Example-Smith",
    visitorType: "Contractor",
  });
});

Deno.test("visitor update live PATCHes only the fields given and stores the answer", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "PATCH /api/v3/visitormanagement/visitors/v-0001": {
      status: 201,
      body: { ...ALICE, lastName: "Example-Smith" },
    },
  });
  const { context, written } = fakeContext("visitor-update-live", model);
  try {
    await methods.update.execute(
      { id: "v-0001", lastName: "Example-Smith", dryRun: false },
      context,
    );
    await assertRejects(
      () => methods.update.execute({ id: "v-0001", dryRun: false }, context),
      Error,
      "at least one field",
    );
  } finally {
    restore();
  }
  const patches = seen.filter((s) => s.method === "PATCH");
  assertEquals(patches.length, 1);
  assertEquals(patches[0].body, { lastName: "Example-Smith" });
  assertEquals(written.map((w) => [w.spec, w.name]), [
    ["visitor", "alice-example-com-v0001"],
  ]);
});

Deno.test("createDropInInvitation defaults to dry-run: nothing sent, both bodies recorded", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {});
  const { context, written } = fakeContext("visitor-dropin-dry", model);
  const { dryRun: _live, ...rest } = DROPIN_ARGS;
  try {
    await methods.createDropInInvitation.execute(
      model.methods.createDropInInvitation.arguments.parse(rest),
      context,
    );
  } finally {
    restore();
  }
  assertEquals(seen.length, 0, "no request at all: nobody is notified");
  assertEquals(written.map((w) => w.spec), ["dropInPlan"]);
  const plan = written[0].data as {
    visitorRequest: { method: string; path: string; body: unknown };
    invitationRequest: {
      method: string;
      path: string;
      body: Record<string, unknown>;
    };
  };
  assertEquals(plan.visitorRequest, {
    method: "POST",
    path: "/api/v3/visitormanagement/visitors",
    body: {
      firstName: "Alice",
      lastName: "Example",
      email: "alice@example.com",
      visitorType: "Guest",
      customFields: [],
    },
  });
  assertEquals(plan.invitationRequest.method, "POST");
  assertEquals(
    plan.invitationRequest.path,
    "/api/v3/visitormanagement/invitations",
  );
  assertEquals(plan.invitationRequest.body.type, "DropIn");
  assertEquals(plan.invitationRequest.body.hosts, [
    { userId: "u-host", email: "bob@example.com" },
    { email: "frontdesk@example.com" },
  ]);
});

Deno.test("createDropInInvitation live reuses an open invitation for the same visitor and host", async () => {
  const future = new Date(Date.now() + 10 * 60_000).toISOString();
  const past = new Date(Date.now() - 10 * 60_000).toISOString();
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "GET /api/v3/visitormanagement/invitations": {
      status: 200,
      body: {
        items: [
          // ended: not open
          {
            id: "inv-old",
            type: "DropIn",
            endAt: past,
            visitors: [{ email: "alice@example.com" }],
            hosts: [{ email: "bob@example.com" }],
          },
          // different host
          {
            id: "inv-other",
            type: "DropIn",
            endAt: future,
            visitors: [{ email: "alice@example.com" }],
            hosts: [{ email: "carol@example.com" }],
          },
          {
            id: "inv-open",
            type: "DropIn",
            endAt: future,
            visitors: [{ email: "ALICE@example.com" }],
            hosts: [{ userId: "u-host" }],
          },
        ],
      },
    },
  });
  const { context, written } = fakeContext("visitor-dropin-converge", model);
  try {
    await methods.createDropInInvitation.execute(DROPIN_ARGS, context);
  } finally {
    restore();
  }
  const lookup = seen.find((s) =>
    s.url.pathname === "/api/v3/visitormanagement/invitations"
  )!;
  assertEquals(lookup.method, "GET");
  assertEquals(
    Object.fromEntries(lookup.url.searchParams),
    { keyword: "alice@example.com" },
  );
  assert(
    !seen.some((s) =>
      s.method === "POST" && s.url.pathname.startsWith("/api/v3/visitor")
    ),
    "no visitor or invitation POST, so no re-notification",
  );
  assertEquals(written.map((w) => [w.spec, w.name]), [
    ["invitation", "alice-example-com-dropin-invopen"],
  ]);
});

Deno.test("visitor create and createDropInInvitation refuse an empty email", () => {
  for (const m of ["create", "createDropInInvitation"] as const) {
    const parsed = model.methods[m].arguments.safeParse({
      ...DROPIN_ARGS,
      email: "   ",
    });
    assert(!parsed.success, m);
  }
});

Deno.test("createDropInInvitation throws when the invitation comes back without an id", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    ...NO_INVITES,
    "POST /api/v3/visitormanagement/visitors": { status: 201, body: ALICE },
    "POST /api/v3/visitormanagement/invitations": {
      status: 201,
      body: { type: "DropIn" },
    },
  });
  const { context, written } = fakeContext("visitor-dropin-noid", model);
  try {
    await assertRejects(
      () => methods.createDropInInvitation.execute(DROPIN_ARGS, context),
      Error,
      "notifications may already have fired",
    );
  } finally {
    restore();
  }
  assertEquals(written.filter((w) => w.spec === "invitation").length, 0);
});
