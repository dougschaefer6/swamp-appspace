import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./user.ts";
import { fakeContext, type Seen, stubAppspace } from "./_testing.ts";

// deno-lint-ignore no-explicit-any
const methods = model.methods as any;

Deno.test("user get reads /api/v3/users/id-1 and writes one user", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/users/id-1": {
      status: 200,
      body: { id: "id-1", email: "a@example.com" },
    },
  });
  const { context, written } = fakeContext("user-ok", model);
  try {
    await methods.get.execute({ id: "id-1" }, context);
  } finally {
    restore();
  }
  const call = seen.find((s) => s.url.pathname === "/api/v3/users/id-1")!;
  assertEquals(call.method, "GET");
  assertEquals(call.auth, "Bearer test-access");
  assertEquals(written.length, 1);
  assertEquals(written[0].spec, "user");
});

Deno.test("user get surfaces a 404 with the path and writes nothing", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {});
  const { context, written } = fakeContext("user-404", model);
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
  assert(seen.some((s) => s.url.pathname === "/api/v3/users/id-1"));
});

Deno.test("user listGroups gives same-named groups distinct names and records listResult", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/users/usergroups": {
      status: 200,
      body: {
        start: 0,
        limit: 501,
        size: 2,
        items: [
          { id: "11111111-aaaa-0000-0000-000000000000", name: "Admins" },
          { id: "22222222-bbbb-0000-0000-000000000000", name: "Admins" },
        ],
      },
    },
  });
  const { context, written, logs } = fakeContext("user-groups", model);
  try {
    await methods.listGroups.execute({ maxItems: 500 }, context);
  } finally {
    restore();
  }
  assertEquals(
    written.filter((w) => w.spec === "userGroup").map((w) => w.name),
    ["admins-11111111", "admins-22222222"],
  );
  const list = written.find((w) => w.spec === "listResult")!;
  assertEquals(list.name, "listgroups");
  assertEquals((list.data as { truncated: boolean }).truncated, false);
  assert(logs.some((l) => l.level === "info" && l.msg.startsWith("Listing")));
});

Deno.test("user list pages and flags truncation at maxItems", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "/api/v3/users": (req) => {
      const start = Number(req.url.searchParams.get("start"));
      const limit = Number(req.url.searchParams.get("limit"));
      const items = [];
      for (let i = start; i < Math.min(start + limit, 10); i++) {
        items.push({ id: `u-${i}`, email: `user${i}@example.com` });
      }
      return { status: 200, body: { start, limit, size: items.length, items } };
    },
  });
  const { context, written, logs } = fakeContext("user-list-trunc", model);
  try {
    await methods.list.execute({ maxItems: 4 }, context);
  } finally {
    restore();
  }
  assertEquals(written.filter((w) => w.spec === "user").length, 4);
  const list = written.find((w) => w.spec === "listResult")!.data as {
    truncated: boolean;
    count: number;
  };
  assertEquals(list.truncated, true);
  assertEquals(list.count, 4);
  assert(logs.some((l) => l.msg.startsWith("WARNING:")));
});

const CURSOR = "/api/v3/users/group-members/cursor";

Deno.test("getGroupMembers follows the documented cursor endpoint across pages", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    [CURSOR]: (req) =>
      req.url.searchParams.get("NextPage") === "cursor-2"
        ? {
          status: 200,
          body: {
            isEndOfPage: true,
            items: [{ id: "u-2", externalId: "x2", email: "bob@example.com" }],
          },
        }
        : {
          status: 200,
          body: {
            isEndOfPage: false,
            nextPage: "cursor-2",
            items: [{
              id: "u-1",
              externalId: "x1",
              email: "alice@example.com",
            }],
          },
        },
  });
  const { context, written } = fakeContext("user-members", model);
  try {
    await methods.getGroupMembers.execute(
      { groupId: "g-1", maxItems: 1000 },
      context,
    );
  } finally {
    restore();
  }
  const calls = seen.filter((s) => s.url.pathname === CURSOR);
  assertEquals(calls.length, 2);
  assertEquals(calls.map((c) => c.method), ["GET", "GET"]);
  assertEquals(
    calls.map((c) => Object.fromEntries(c.url.searchParams)),
    [
      { UserGroupIds: "g-1", limit: "1000" },
      { UserGroupIds: "g-1", limit: "1000", NextPage: "cursor-2" },
    ],
  );
  assert(!seen.some((s) => s.url.pathname.includes("/usergroups/")));
  assertEquals(written.map((w) => [w.spec, w.name]), [
    ["groupMember", "g1-alice-example-com-u1"],
    ["groupMember", "g1-bob-example-com-u2"],
    ["listResult", "getgroupmembers-g-1"],
  ]);
  const list = written[2].data as { truncated: boolean; count: number };
  assertEquals(list, { ...list, truncated: false, count: 2 });
});

Deno.test("getGroupMembers flags truncated only when members exist past maxItems", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    [CURSOR]: (req) => {
      const limit = Number(req.url.searchParams.get("limit"));
      const all = [1, 2, 3].map((i) => ({
        id: `u-${i}`,
        externalId: `x${i}`,
        email: `user${i}@example.com`,
      }));
      return {
        status: 200,
        body: {
          isEndOfPage: limit >= 3,
          nextPage: "more",
          items: all.slice(0, limit),
        },
      };
    },
  });
  const capped = fakeContext("user-members-cap", model);
  const exact = fakeContext("user-members-exact", model);
  try {
    await methods.getGroupMembers.execute(
      { groupId: "g-1", maxItems: 2 },
      capped.context,
    );
    await methods.getGroupMembers.execute(
      { groupId: "g-1", maxItems: 3 },
      exact.context,
    );
  } finally {
    restore();
  }
  const capList = capped.written.find((w) => w.spec === "listResult")!
    .data as { truncated: boolean; count: number };
  assertEquals([capList.truncated, capList.count], [true, 2]);
  assertEquals(
    capped.written.filter((w) => w.spec === "groupMember").length,
    2,
  );
  const exactList = exact.written.find((w) => w.spec === "listResult")!
    .data as { truncated: boolean; count: number };
  assertEquals([exactList.truncated, exactList.count], [false, 3]);
  // limit asks for one past the cap
  assertEquals(
    seen.filter((s) => s.url.pathname === CURSOR)[0].url.searchParams.get(
      "limit",
    ),
    "3",
  );
});

Deno.test("user list sends only paging parameters (no undocumented userType)", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "GET /api/v3/users": {
      status: 200,
      body: {
        start: 0,
        limit: 6,
        size: 1,
        items: [{ id: "u-1", email: "alice@example.com" }],
      },
    },
  });
  const { context } = fakeContext("user-list-params", model);
  try {
    await methods.list.execute(
      model.methods.list.arguments.parse({ maxItems: 5, userType: "Visitor" }),
      context,
    );
  } finally {
    restore();
  }
  const call = seen.find((s) => s.url.pathname === "/api/v3/users")!;
  assertEquals(call.method, "GET");
  assertEquals(Object.fromEntries(call.url.searchParams), {
    start: "0",
    limit: "6",
  });
});

Deno.test("findByEmail sends the documented Keyword filter and exact-matches client-side", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "GET /api/v3/users": {
      status: 200,
      body: {
        items: [
          { id: "u-1", email: "alice@example.com" },
          { id: "u-2", email: "alice@example.com.au" },
          { id: "u-3", email: "malice@example.com" },
        ],
      },
    },
  });
  const { context, written } = fakeContext("user-find", model);
  try {
    await methods.findByEmail.execute(
      model.methods.findByEmail.arguments.parse({ email: "Alice@Example.com" }),
      context,
    );
  } finally {
    restore();
  }
  const calls = seen.filter((s) => s.url.pathname === "/api/v3/users");
  assertEquals(calls.length, 1);
  assertEquals(calls[0].method, "GET");
  assertEquals(Object.fromEntries(calls[0].url.searchParams), {
    Keyword: "Alice@Example.com",
    start: "0",
    limit: "100",
  });
  assertEquals(written.map((w) => [w.spec, w.name]), [
    ["user", "alice-example-com-u1"],
    ["listResult", "findbyemail"],
  ]);
});

Deno.test("findByEmail exact defaults to true, and an empty email is refused", () => {
  const args = model.methods.findByEmail.arguments;
  assertEquals(args.parse({ email: "a@example.com" }).exact, true);
  assert(!args.safeParse({ email: "  " }).success);
  const desc = String(
    (args.shape.email as { description?: string }).description,
  );
  assert(desc.includes("Exact match by default"));
});

Deno.test("me GETs /users/me and names the record email plus id", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "GET /api/v3/users/me": {
      status: 200,
      body: { id: "u-me", email: "svc@example.com" },
    },
  });
  const { context, written, logs } = fakeContext("user-me", model);
  try {
    await methods.me.execute({}, context);
  } finally {
    restore();
  }
  const call = seen.find((s) => s.url.pathname === "/api/v3/users/me")!;
  assertEquals([call.method, call.url.search], ["GET", ""]);
  assertEquals(written.map((w) => [w.spec, w.name]), [
    ["me", "svc-example-com-ume"],
  ]);
  assert(logs.some((l) => l.msg.startsWith("Token user is")));
});

Deno.test("users whose emails sanitize alike (first.last@ vs first_last@) get distinct names", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    "GET /api/v3/users": {
      status: 200,
      body: {
        items: [
          { id: "aaaaaaaa-1", email: "first.last@example.com" },
          { id: "bbbbbbbb-2", email: "first_last@example.com" },
        ],
      },
    },
  });
  const { context, written } = fakeContext("user-collide", model);
  try {
    await methods.list.execute({ maxItems: 100 }, context);
  } finally {
    restore();
  }
  const names = written.filter((w) => w.spec === "user").map((w) => w.name);
  assertEquals(names, [
    "first-last-example-com-aaaaaaaa",
    "first-last-example-com-bbbbbbbb",
  ]);
});
