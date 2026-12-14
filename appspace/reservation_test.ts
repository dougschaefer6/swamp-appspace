import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./reservation.ts";
import {
  type Answer,
  fakeContext,
  type Route,
  type Seen,
  stubAppspace,
} from "./_testing.ts";

const ME = {
  "/api/v3/users/me": {
    status: 200,
    body: { id: "me-id", name: "Token User" },
  },
};

/** Routes for createReservation: directory, token user and the POST. */
function reservationRoutes(
  users: Array<Record<string, unknown>>,
  post: Answer = { status: 201, body: { id: "res-1" } },
): Record<string, Route> {
  return {
    ...ME,
    "/api/v3/users": { status: 200, body: { items: users } },
    "POST /api/v3/reservation/reservations": post,
  };
}

/** Shared-stub wrapper keeping the old (seen, users) call shape. */
function stubCreate(
  seen: Seen[],
  users: Array<Record<string, unknown>>,
): () => void {
  return stubAppspace(seen, reservationRoutes(users));
}

function ctx(subjectId: string) {
  return fakeContext(subjectId, model);
}

// deno-lint-ignore no-explicit-any
const create = (model.methods as any).createReservation;

Deno.test("createReservation sends CreateResourceReservationPayload with a Keyword organizer lookup", async () => {
  const seen: Seen[] = [];
  const restore = stubCreate(seen, [
    { id: "u-other", name: "Other", email: "other@example.com" },
    { id: "u-org", name: "Organizer", email: "Org@Example.com" },
  ]);
  const { context, written } = ctx("subject-a");
  try {
    await create.execute({
      title: "Sync",
      startAt: "2026-12-15T15:00:00",
      endAt: "2026-12-15T15:30:00",
      resourceIds: ["room-1"],
      organizerEmail: "org@example.com",
      attendees: ["a@example.com"],
      timeZone: "America/New_York",
      dryRun: false,
    }, context);
  } finally {
    restore();
  }
  const lookup = seen.find((s) => s.url.pathname === "/api/v3/users")!;
  assertEquals(lookup.url.searchParams.get("Keyword"), "org@example.com");
  assertEquals(lookup.url.searchParams.get("search"), null);
  const post = seen.find((s) =>
    s.method === "POST" &&
    s.url.pathname === "/api/v3/reservation/reservations"
  )!;
  assertEquals(post.body, {
    title: "Sync",
    effectiveStartAt: "2026-12-15T15:00:00",
    effectiveEndAt: "2026-12-15T15:30:00",
    startTimeZone: "America/New_York",
    endTimeZone: "America/New_York",
    resourceIds: ["room-1"],
    organizer: { id: "u-org", name: "Organizer", type: "User" },
    notes: "",
    isAllDay: false,
    attendees: [{ email: "a@example.com" }],
  });
  assertEquals(written.map(({ spec, name }) => ({ spec, name })), [
    { spec: "reservation", name: "res-1" },
  ]);
});

Deno.test("createReservation defaults the organizer to the token user and UTC", async () => {
  const seen: Seen[] = [];
  const restore = stubCreate(seen, []);
  const { context } = ctx("subject-b");
  try {
    await create.execute({
      title: "Hold",
      startAt: "2026-12-15T15:00:00Z",
      endAt: "2026-12-15T16:00:00Z",
      resourceIds: ["room-2"],
      dryRun: false,
    }, context);
  } finally {
    restore();
  }
  const post = seen.find((s) =>
    s.method === "POST" &&
    s.url.pathname === "/api/v3/reservation/reservations"
  )!;
  const body = post.body as Record<string, unknown>;
  assertEquals(body.organizer, {
    id: "me-id",
    name: "Token User",
    type: "User",
  });
  assertEquals(body.startTimeZone, "UTC");
  assert(!("attendees" in body));
});

Deno.test("createReservation refuses an organizer missing from the directory without posting", async () => {
  const seen: Seen[] = [];
  const restore = stubCreate(seen, [{ id: "x", email: "x@example.com" }]);
  const { context, written } = ctx("subject-c");
  try {
    await assertRejects(
      () =>
        create.execute({
          title: "T",
          startAt: "2026-12-15T15:00:00Z",
          endAt: "2026-12-15T16:00:00Z",
          resourceIds: ["room-3"],
          organizerEmail: "nobody@example.com",
        }, context),
      Error,
      "not found",
    );
  } finally {
    restore();
  }
  assert(
    !seen.some((s) => s.url.pathname === "/api/v3/reservation/reservations"),
  );
  assertEquals(written.length, 0);
});

Deno.test("createReservation is a dry run by default: plan recorded, nothing posted", async () => {
  const seen: Seen[] = [];
  const restore = stubCreate(seen, []);
  const { context, written } = ctx("subject-d");
  try {
    await create.execute({
      title: "Plan Only",
      startAt: "2026-12-15T15:00:00Z",
      endAt: "2026-12-15T16:00:00Z",
      resourceIds: ["room-4"],
    }, context);
  } finally {
    restore();
  }
  assert(
    !seen.some((s) =>
      s.method === "POST" &&
      s.url.pathname === "/api/v3/reservation/reservations"
    ),
  );
  assertEquals(written.length, 1);
  assertEquals(written[0].spec, "reservationPlan");
  const plan = written[0].data as Record<string, unknown>;
  assertEquals(plan.dryRun, true);
  assertEquals(plan.method, "POST");
  assertEquals(plan.path, "/api/v3/reservation/reservations");
  const body = plan.body as Record<string, unknown>;
  assertEquals(body.resourceIds, ["room-4"]);
  assertEquals(body.organizer, {
    id: "me-id",
    name: "Token User",
    type: "User",
  });
  // The recorded plan satisfies the declared resource schema.
  const schema = model.resources.reservationPlan.schema;
  assert(schema.safeParse(plan).success);
});

Deno.test("createReservation schema defaults dryRun to true", () => {
  const parsed = create.arguments.parse({
    title: "T",
    startAt: "2026-12-15T15:00:00Z",
    endAt: "2026-12-15T16:00:00Z",
    resourceIds: ["room-5"],
  });
  assertEquals(parsed.dryRun, true);
});

Deno.test("reservation result schemas accept documented payloads and reject malformed ones", () => {
  const r = model.resources;
  assert(
    r.reservationDeletion.schema.safeParse({
      reservationId: "res-1",
      result: { isSuccess: true, result: true, statusCode: "Accepted" },
      alreadyGone: false,
    }).success,
  );
  assert(
    !r.reservationDeletion.schema.safeParse({
      reservationId: "res-1",
      result: { result: true },
      alreadyGone: false,
    }).success,
  );
  assert(
    r.userAvailability.schema.safeParse({
      attendees: ["alice@example.com"],
      organizerId: "org-1",
      isAllDay: false,
      startAt: "a",
      endAt: "b",
      result: [{ email: "alice@example.com", status: "Busy" }],
    }).success,
  );
  assert(
    r.myEvents.schema.safeParse({
      startAt: null,
      endAt: null,
      items: [{ id: "ev-1", title: "Standup", vendorExtra: 1 }],
      count: 1,
      truncated: false,
    }).success,
  );
  assert(!r.myEvents.schema.safeParse({ items: [{ title: "no id" }] }).success);
  assert(
    r.schedule.schema.safeParse({
      resourceIds: ["room-1"],
      startAt: "a",
      endAt: "b",
      isAllDay: false,
      includeSourceObject: false,
      timeZone: null,
      schedule: { resources: [{ id: "room-1", type: "Room" }] },
    }).success,
  );
});

// deno-lint-ignore no-explicit-any
const availability = (model.methods as any).checkUserAvailability;

/** Stub for the availability endpoint; records request bodies. */
function stubAvailability(seen: Seen[]): () => void {
  return stubAppspace(seen, {
    ...ME,
    "/api/v3/reservation/useravailabilities": {
      status: 200,
      body: [{ email: "alice@example.com", status: "Available" }],
    },
  });
}

Deno.test("checkUserAvailability sends organizerId (token user) and isAllDay", async () => {
  const seen: Seen[] = [];
  const restore = stubAvailability(seen);
  const { context, written } = ctx("subject-ua1");
  try {
    await availability.execute({
      attendees: ["alice@example.com"],
      startAt: "2026-12-16T15:00:00Z",
      endAt: "2026-12-16T16:00:00Z",
    }, context);
  } finally {
    restore();
  }
  const post = seen.find((s) =>
    s.url.pathname === "/api/v3/reservation/useravailabilities"
  )!;
  assertEquals(post.method, "POST");
  assertEquals(post.body, {
    attendees: ["alice@example.com"],
    startAt: "2026-12-16T15:00:00Z",
    endAt: "2026-12-16T16:00:00Z",
    organizerId: "me-id",
    isAllDay: false,
  });
  assertEquals(written[0].spec, "userAvailability");
  assert(
    model.resources.userAvailability.schema.safeParse(written[0].data).success,
  );
});

Deno.test("checkUserAvailability uses a given organizerId without a lookup", async () => {
  const seen: Seen[] = [];
  const restore = stubAvailability(seen);
  const { context } = ctx("subject-ua2");
  try {
    await availability.execute({
      attendees: ["alice@example.com"],
      startAt: "a",
      endAt: "b",
      organizerId: "org-7",
      isAllDay: true,
      timeZone: "America/New_York",
    }, context);
  } finally {
    restore();
  }
  assert(!seen.some((s) => s.url.pathname.startsWith("/api/v3/users")));
  const post = seen.find((s) =>
    s.url.pathname === "/api/v3/reservation/useravailabilities"
  )!;
  const body = post.body as Record<string, unknown>;
  assertEquals(body.organizerId, "org-7");
  assertEquals(body.isAllDay, true);
  assertEquals(body.timeZone, "America/New_York");
});

Deno.test("checkUserAvailability requires an attendee and defaults isAllDay", () => {
  assert(
    !availability.arguments.safeParse({
      attendees: [],
      startAt: "a",
      endAt: "b",
    })
      .success,
  );
  assertEquals(
    availability.arguments.parse({
      attendees: ["alice@example.com"],
      startAt: "a",
      endAt: "b",
    }).isAllDay,
    false,
  );
});

// deno-lint-ignore no-explicit-any
const methods = model.methods as any;

Deno.test("createReservation fails on a 409 slot conflict and writes nothing", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(
    seen,
    reservationRoutes([], {
      status: 409,
      body: { message: "Resource is already reserved" },
    }),
  );
  const { context, written } = ctx("rsv-409");
  try {
    await assertRejects(
      () =>
        create.execute({
          title: "Clash",
          startAt: "2026-12-15T15:00:00Z",
          endAt: "2026-12-15T16:00:00Z",
          resourceIds: ["room-9"],
          dryRun: false,
        }, context),
      Error,
      "conflicts with an existing reservation",
    );
  } finally {
    restore();
  }
  assertEquals(written.length, 0);
  // A POST is never retried.
  assertEquals(
    seen.filter((s) =>
      s.method === "POST" &&
      s.url.pathname === "/api/v3/reservation/reservations"
    ).length,
    1,
  );
});

Deno.test("createReservation rejects a success answer without an id", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(
    seen,
    reservationRoutes([], { status: 201, body: {} }),
  );
  const { context, written } = ctx("rsv-noid");
  try {
    await assertRejects(
      () =>
        create.execute({
          title: "NoId",
          startAt: "a",
          endAt: "b",
          resourceIds: ["room-9"],
          dryRun: false,
        }, context),
      Error,
      "no id",
    );
  } finally {
    restore();
  }
  assertEquals(written.length, 0);
});

Deno.test("updateReservation PATCHes effectiveStartAt/effectiveEndAt, then re-reads", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "PATCH /api/v3/reservation/reservations/res-1": {
      status: 200,
      body: { id: "res-1" },
    },
    "GET /api/v3/reservation/reservations/res-1": {
      status: 200,
      body: { id: "res-1", title: "Moved" },
    },
  });
  const { context, written, logs } = ctx("rsv-upd");
  try {
    await methods.updateReservation.execute({
      reservationId: "res-1",
      title: "Moved",
      startAt: "2026-12-15T17:00:00Z",
      endAt: "2026-12-15T18:00:00Z",
    }, context);
  } finally {
    restore();
  }
  const patch = seen.find((s) => s.method === "PATCH")!;
  assertEquals(patch.body, {
    title: "Moved",
    effectiveStartAt: "2026-12-15T17:00:00Z",
    effectiveEndAt: "2026-12-15T18:00:00Z",
  });
  assertEquals(written[0].spec, "reservation");
  assertEquals(written[0].name, "res-1");
  assert(
    logs.some((l) =>
      l.level === "info" && l.msg.startsWith("Updated reservation")
    ),
    "completion line logged",
  );
});

Deno.test("updateReservation refuses an empty change", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {});
  const { context } = ctx("rsv-upd-empty");
  try {
    await assertRejects(
      () => methods.updateReservation.execute({ reservationId: "r" }, context),
      Error,
      "at least one field",
    );
  } finally {
    restore();
  }
  assert(!seen.some((s) => s.method === "PATCH"));
});

Deno.test("deleteReservation records the command result on success", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "DELETE /api/v3/reservation/reservations/res-1": {
      status: 202,
      body: { isSuccess: true, result: true, statusCode: "Accepted" },
    },
  });
  const { context, written } = ctx("rsv-del");
  try {
    await methods.deleteReservation.execute(
      { reservationId: "res-1" },
      context,
    );
  } finally {
    restore();
  }
  assertEquals(written[0].spec, "reservationDeletion");
  assertEquals(
    (written[0].data as Record<string, unknown>).alreadyGone,
    false,
  );
});

Deno.test("deleteReservation treats 404 as already deleted", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {});
  const { context, written } = ctx("rsv-del-404");
  try {
    await methods.deleteReservation.execute({ reservationId: "gone" }, context);
  } finally {
    restore();
  }
  assertEquals(written[0].data, {
    reservationId: "gone",
    result: null,
    alreadyGone: true,
  });
});

Deno.test("deleteReservation still fails on a 403", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "DELETE /api/v3/reservation/reservations/res-2": {
      status: 403,
      body: { message: "forbidden" },
    },
  });
  const { context, written } = ctx("rsv-del-403");
  try {
    await assertRejects(
      () =>
        methods.deleteReservation.execute({ reservationId: "res-2" }, context),
      Error,
      "403",
    );
  } finally {
    restore();
  }
  assertEquals(written.length, 0);
});

Deno.test("getMyEvents reads one page (no start/limit) and flags truncation at maxItems", async () => {
  const seen: Seen[] = [];
  const items = [];
  for (let i = 0; i < 5; i++) {
    items.push({ id: `ev-${i}`, title: `Event ${i}` });
  }
  const restore = stubAppspace(seen, {
    "/api/v3/reservation/users/me/events": { status: 200, body: { items } },
  });
  const { context, written } = ctx("rsv-my");
  try {
    await methods.getMyEvents.execute({
      startAt: "2026-12-15T00:00:00Z",
      maxItems: 3,
    }, context);
  } finally {
    restore();
  }
  const rec = written.find((w) => w.spec === "myEvents")!.data as {
    items: Array<{ id: string }>;
    count: number;
    truncated: boolean;
    startAt: string;
  };
  assertEquals(rec.items.map((e) => e.id), ["ev-0", "ev-1", "ev-2"]);
  assertEquals(rec.count, 3);
  assertEquals(rec.truncated, true);
  assertEquals(rec.startAt, "2026-12-15T00:00:00Z");
  const call = seen.find((s) =>
    s.url.pathname === "/api/v3/reservation/users/me/events"
  )!;
  assertEquals(call.url.searchParams.get("startAt"), "2026-12-15T00:00:00Z");
  // The endpoint declares no paging: nothing invented is sent.
  assertEquals(call.url.searchParams.get("start"), null);
  assertEquals(call.url.searchParams.get("limit"), null);
  assertEquals(
    seen.filter((s) => s.url.pathname === "/api/v3/reservation/users/me/events")
      .length,
    1,
  );
});

Deno.test("getMyEvents is not truncated when the list ends first", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/reservation/users/me/events": {
      status: 200,
      body: { start: 0, limit: 501, size: 1, items: [{ id: "ev-1" }] },
    },
  });
  const { context, written } = ctx("rsv-my-short");
  try {
    await methods.getMyEvents.execute({ maxItems: 500 }, context);
  } finally {
    restore();
  }
  const rec = written[0].data as { truncated: boolean; count: number };
  assertEquals(rec.truncated, false);
  assertEquals(rec.count, 1);
});

Deno.test("listReservableResources gives same-named rooms distinct instance names", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/reservation/resources/reservable": {
      status: 200,
      body: {
        isEndOfPage: true,
        items: [
          { id: "aaaa1111-0000-0000-0000-000000000000", name: "Board Room" },
          { id: "bbbb2222-0000-0000-0000-000000000000", name: "Board Room" },
        ],
      },
    },
  });
  const { context, written } = ctx("rsv-res");
  try {
    await methods.listReservableResources.execute({
      resourceType: "Room",
      buildingId: "loc-1",
      maxItems: 500,
    }, context);
  } finally {
    restore();
  }
  const names = written.filter((w) => w.spec === "reservableResource").map((
    w,
  ) => w.name);
  assertEquals(names, ["board-room-aaaa1111", "board-room-bbbb2222"]);
  const list = written.find((w) => w.spec === "listResult")!.data as {
    truncated: boolean;
    count: number;
  };
  assertEquals(list, { ...list, count: 2, truncated: false });
  const call = seen.find((s) =>
    s.url.pathname === "/api/v3/reservation/resources/reservable"
  )!;
  assertEquals(call.url.searchParams.get("types"), "Room");
  assertEquals(call.url.searchParams.get("locationId"), "loc-1");
  assertEquals(call.url.searchParams.get("Limit"), "501");
});

Deno.test("listReservableResources flags truncation when the cursor has more", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/reservation/resources/reservable": {
      status: 200,
      body: {
        isEndOfPage: false,
        nextPage: "cursor-2",
        items: [{ id: "r-1", name: "Desk" }, { id: "r-2", name: "Desk" }],
      },
    },
  });
  const { context, written } = ctx("rsv-res-trunc");
  try {
    await methods.listReservableResources.execute({ maxItems: 1 }, context);
  } finally {
    restore();
  }
  assertEquals(
    written.filter((w) => w.spec === "reservableResource").length,
    1,
  );
  const list = written.find((w) => w.spec === "listResult")!.data as {
    truncated: boolean;
  };
  assertEquals(list.truncated, true);
});

Deno.test("listEvents sends resourceIds and records listResult", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/reservation/events": {
      status: 200,
      body: { start: 0, limit: 501, size: 1, items: [{ id: "EV-1" }] },
    },
  });
  const { context, written } = ctx("rsv-events");
  try {
    await methods.listEvents.execute(
      { resourceId: "room-1", maxItems: 500 },
      context,
    );
  } finally {
    restore();
  }
  const call = seen.find((s) =>
    s.url.pathname === "/api/v3/reservation/events"
  )!;
  assertEquals(call.url.searchParams.get("resourceIds"), "room-1");
  assertEquals(written.map((w) => w.spec), ["event", "listResult"]);
  assertEquals(written[0].name, "ev-1");
});

Deno.test("event actions log, send their documented payloads, and re-read the event", async () => {
  const seen: Seen[] = [];
  const event = {
    status: 200,
    body: {
      id: "ev-1",
      resourceId: "room-1",
      resources: [{ resourceId: "room-2" }],
    },
  };
  const restore = stubAppspace(seen, {
    "GET /api/v3/reservation/events/ev-1": event,
    "POST /api/v3/reservation/events/ev-1/end": { status: 200, body: true },
    "POST /api/v3/reservation/events/ev-1/extend": { status: 200, body: true },
    "POST /api/v3/reservation/events/ev-1/release": { status: 200, body: true },
    "POST /api/v3/reservation/events/ev-1/checkin": { status: 200, body: true },
    "POST /api/v3/reservation/events/ev-1/cancel": { status: 200, body: true },
  });
  const posts: Record<string, unknown> = {};
  const logs: string[] = [];
  try {
    for (
      const [method, args] of [
        ["endEvent", {}],
        ["extendEvent", { endAt: "2026-12-15T18:00:00Z" }],
        ["releaseEvent", {}],
        ["checkinEvent", {}],
        ["cancelEvent", { updateOption: "ThisEventOnly" }],
      ] as const
    ) {
      const { context, written, logs: l } = ctx(`rsv-act-${method}`);
      await methods[method].execute({ eventId: "ev-1", ...args }, context);
      assertEquals(written.map((w) => w.spec), ["event"]);
      logs.push(...l.map((x) => x.msg));
    }
  } finally {
    restore();
  }
  for (
    const s of seen.filter((x) =>
      x.method === "POST" &&
      x.url.pathname.startsWith("/api/v3/reservation/events/")
    )
  ) {
    posts[s.url.pathname.split("/").pop()!] = s.body;
  }
  assertEquals(posts, {
    end: {},
    extend: { endAt: "2026-12-15T18:00:00Z" },
    release: { resourceIds: ["room-1", "room-2"] },
    checkin: {},
    cancel: { updateOption: "ThisEventOnly" },
  });
  for (
    const word of [
      "Ending",
      "Extending",
      "Releasing",
      "Checking in",
      "Cancelling",
    ]
  ) {
    assert(logs.some((m) => m.startsWith(word)), `no entry log for ${word}`);
  }
});

Deno.test("getSchedule rejects a malformed schedule answer", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/reservation/schedules": {
      status: 200,
      body: { resources: [{ name: "no id" }] },
    },
  });
  const { context, written } = ctx("rsv-sched-bad");
  try {
    await assertRejects(() =>
      methods.getSchedule.execute({
        resourceIds: ["room-1"],
        startAt: "a",
        endAt: "b",
      }, context)
    );
  } finally {
    restore();
  }
  assertEquals(written.length, 0);
});

Deno.test("getEvent GETs /reservation/events/{id} and writes one event", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "GET /api/v3/reservation/events/ev-9": {
      status: 200,
      body: { id: "ev-9", title: "Planning" },
    },
  });
  const { context, written, logs } = ctx("rsv-getevent");
  try {
    await methods.getEvent.execute({ eventId: "ev-9" }, context);
  } finally {
    restore();
  }
  const calls = seen.filter((s) =>
    s.url.pathname.startsWith("/api/v3/reservation")
  );
  assertEquals(calls.map((c) => [c.method, c.url.pathname, c.url.search]), [
    ["GET", "/api/v3/reservation/events/ev-9", ""],
  ]);
  assertEquals(written.map((w) => [w.spec, w.name]), [["event", "ev-9"]]);
  assert(logs.some((l) => l.msg.startsWith("Read event")));
});

Deno.test("getReservation GETs /reservation/reservations/{id} and writes one reservation", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "GET /api/v3/reservation/reservations/res-7": {
      status: 200,
      body: { id: "res-7", title: "Board" },
    },
  });
  const { context, written, logs } = ctx("rsv-getres");
  try {
    await methods.getReservation.execute({ reservationId: "res-7" }, context);
  } finally {
    restore();
  }
  const calls = seen.filter((s) =>
    s.url.pathname.startsWith("/api/v3/reservation")
  );
  assertEquals(calls.map((c) => [c.method, c.url.pathname, c.url.search]), [
    ["GET", "/api/v3/reservation/reservations/res-7", ""],
  ]);
  assertEquals(written.map((w) => [w.spec, w.name]), [[
    "reservation",
    "res-7",
  ]]);
  assert(logs.some((l) => l.msg.startsWith("Read reservation")));
});

Deno.test("listReservations resolves organizerEmail to the documented organizerId and sends no paging", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/users": {
      status: 200,
      body: {
        items: [
          { id: "u-bob", email: "bob@example.com", name: "Bob Example" },
          { id: "u-alice", email: "alice@example.com", name: "Alice Example" },
        ],
      },
    },
    "GET /api/v3/reservation/reservations": {
      status: 200,
      body: { items: [{ id: "res-1" }, { id: "res-2" }] },
    },
  });
  const { context, written } = ctx("rsv-list-org");
  try {
    await methods.listReservations.execute({
      startAt: "2026-12-15T00:00:00Z",
      resourceId: "room-1",
      organizerEmail: "Alice@Example.com",
      maxItems: 500,
    }, context);
  } finally {
    restore();
  }
  const lookup = seen.find((s) => s.url.pathname === "/api/v3/users")!;
  assertEquals(lookup.url.searchParams.get("Keyword"), "Alice@Example.com");
  const list = seen.find((s) =>
    s.url.pathname === "/api/v3/reservation/reservations"
  )!;
  assertEquals(Object.fromEntries(list.url.searchParams), {
    startAt: "2026-12-15T00:00:00Z",
    resourceIds: "room-1",
    organizerId: "u-alice",
  });
  assertEquals(written.map((w) => [w.spec, w.name]), [
    ["reservation", "res-1"],
    ["reservation", "res-2"],
    ["listResult", "listreservations"],
  ]);
  assertEquals(
    (written[2].data as { truncated: boolean }).truncated,
    false,
  );
});

Deno.test("listReservations passes organizerId straight through and fails on an unknown organizerEmail", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/users": { status: 200, body: { items: [] } },
    "GET /api/v3/reservation/reservations": {
      status: 200,
      body: { items: [], size: 0 },
    },
  });
  const a = ctx("rsv-list-orgid");
  const b = ctx("rsv-list-orgmissing");
  try {
    await methods.listReservations.execute(
      { organizerId: "u-1", maxItems: 10 },
      a.context,
    );
    await assertRejects(
      () =>
        methods.listReservations.execute(
          { organizerEmail: "nobody@example.com", maxItems: 10 },
          b.context,
        ),
      Error,
      "not found",
    );
  } finally {
    restore();
  }
  const lists = seen.filter((s) =>
    s.url.pathname === "/api/v3/reservation/reservations"
  );
  assertEquals(lists.length, 1, "no list call after a failed lookup");
  assertEquals(lists[0].url.searchParams.get("organizerId"), "u-1");
  assertEquals(lists[0].url.searchParams.get("organizer"), null);
  assertEquals(b.written.length, 0);
});

Deno.test("getSchedule POSTs GetScheduleRequest with its required includeSourceObject and isAllDay", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "POST /api/v3/reservation/schedules": {
      status: 200,
      body: { resources: [{ id: "room-1", type: "Room" }] },
    },
  });
  const a = ctx("rsv-sched-default");
  const b = ctx("rsv-sched-set");
  try {
    await methods.getSchedule.execute(
      model.methods.getSchedule.arguments.parse({
        resourceIds: ["room-1"],
        startAt: "2026-12-15T09:00:00Z",
        endAt: "2026-12-15T17:00:00Z",
      }),
      a.context,
    );
    await methods.getSchedule.execute({
      resourceIds: ["room-1"],
      startAt: "2026-12-15T00:00:00Z",
      endAt: "2026-12-16T00:00:00Z",
      isAllDay: true,
      includeSourceObject: true,
      timeZone: "America/New_York",
    }, b.context);
  } finally {
    restore();
  }
  const posts = seen.filter((s) =>
    s.url.pathname === "/api/v3/reservation/schedules"
  );
  assertEquals(posts.map((p) => p.method), ["POST", "POST"]);
  assertEquals(posts[0].body, {
    resourceIds: ["room-1"],
    startAt: "2026-12-15T09:00:00Z",
    endAt: "2026-12-15T17:00:00Z",
    includeSourceObject: false,
    isAllDay: false,
  });
  assertEquals(posts[1].body, {
    resourceIds: ["room-1"],
    startAt: "2026-12-15T00:00:00Z",
    endAt: "2026-12-16T00:00:00Z",
    includeSourceObject: true,
    isAllDay: true,
    timeZone: "America/New_York",
  });
  assertEquals(a.written[0].spec, "schedule");
  assert(a.logs.some((l) => l.msg.startsWith("Read schedule")));
});

Deno.test("cancelEvent no longer accepts or sends reason", async () => {
  const shape = model.methods.cancelEvent.arguments.shape as Record<
    string,
    unknown
  >;
  assert(!("reason" in shape));
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "POST /api/v3/reservation/events/ev-1/cancel": { status: 200, body: true },
    "GET /api/v3/reservation/events/ev-1": {
      status: 200,
      body: { id: "ev-1" },
    },
  });
  const { context } = ctx("rsv-cancel-noreason");
  try {
    await methods.cancelEvent.execute(
      { eventId: "ev-1", updateOption: "AllEvents", reason: "ignored" },
      context,
    );
  } finally {
    restore();
  }
  const post = seen.find((s) => s.url.pathname.endsWith("/cancel"))!;
  assertEquals(post.method, "POST");
  assertEquals(post.body, { updateOption: "AllEvents" });
});

Deno.test("listEvents reads one page with no start/limit and flags truncation from the envelope", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "GET /api/v3/reservation/events": {
      status: 200,
      body: { items: [{ id: "ev-1" }], size: 4 },
    },
  });
  const { context, written } = ctx("rsv-events-single");
  try {
    await methods.listEvents.execute(
      { resourceId: "room-1", maxItems: 500 },
      context,
    );
  } finally {
    restore();
  }
  const call = seen.find((s) =>
    s.url.pathname === "/api/v3/reservation/events"
  )!;
  assertEquals(Object.fromEntries(call.url.searchParams), {
    resourceIds: "room-1",
  });
  const list = written.find((w) => w.spec === "listResult")!.data as {
    truncated: boolean;
  };
  assertEquals(list.truncated, true);
});
