/**
 * Regression tests adopted from the release-gate review: every
 * PublishingTargetType, in every form GET /publishto may report it, survives
 * publishToDevice Append and Overwrite against a stateful fake server.
 */
import { assert, assertEquals } from "jsr:@std/assert@1.0.13";
import { model, PUBLISHING_TARGET_TYPES } from "./channel.ts";
import { fakeContext, type Seen, stubAppspace } from "./_testing.ts";

// deno-lint-ignore no-explicit-any
const methods = model.methods as any;

/** PublishingTargetType, as declared by the Channel Directory OpenAPI. */
const ENUM = [
  "Portal",
  "Account",
  "Usergroup",
  "User",
  "Channel",
  "ChannelGroup",
  "Device",
  "DeviceGroup",
  "Network",
  "UserLocation",
  "Audience",
];
/** PlaylistPublishingTargetType from the Channel Playlist OpenAPI. */
const PLENUM = [
  "Undefined",
  "Portal",
  "Account",
  "UserGroup",
  "User",
  "Channel",
  "ChannelGroup",
  "Device",
  "DeviceGroup",
  "Network",
  "UserLocation",
  "Audience",
];

Deno.test("PUBLISHING_TARGET_TYPES equals the OpenAPI enum exactly, in order", () => {
  assertEquals([...PUBLISHING_TARGET_TYPES], ENUM);
  // The playlist enum is the same list with Undefined at 0, so the 1-based
  // ordinal GET reports is consistent across both services.
  assertEquals(
    PLENUM.slice(1).map((s) => s.toLowerCase()),
    ENUM.map((s) => s.toLowerCase()),
  );
});

const CH = "cccccccc-0000-0000-0000-000000000001";
const PATH = `/api/v3/channeldirectory/${CH}/publishto`;
const forms = [
  "ordinal",
  "ordinalString",
  "name",
  "lower",
  "playlistCase",
] as const;

function enc(i: number, form: typeof forms[number]): unknown {
  const n = ENUM[i];
  switch (form) {
    case "ordinal":
      return i + 1;
    case "ordinalString":
      return String(i + 1);
    case "name":
      return n;
    case "lower":
      return n.toLowerCase();
    case "playlistCase":
      return PLENUM[i + 1];
  }
}

let k = 0;
for (const rule of ["Append", "Overwrite"] as const) {
  for (const form of forms) {
    for (let i = 0; i < ENUM.length; i++) {
      for (const newType of ["Device", "DeviceGroup"] as const) {
        Deno.test(`${rule} ${form} existing=${ENUM[i]} new=${newType}`, async () => {
          // Stateful server: stores ordinals; GET reports them in `form`.
          let state = [
            {
              id: "pt-x",
              targetId: `t-${ENUM[i]}`,
              ord: i + 1,
              name: `n-${i}`,
            },
            // A target sharing the new id, of the existing type.
            { id: "pt-y", targetId: "new-id", ord: i + 1, name: "same-id" },
          ];
          const get = () => ({
            status: 200,
            body: {
              items: state.map((s) => ({
                id: s.id,
                targetId: s.targetId,
                targetType: enc(s.ord - 1, form),
                name: s.name,
              })),
              size: state.length,
              start: 0,
              limit: 100,
            },
          });
          const seen: Seen[] = [];
          let putBody: unknown = null;
          const restore = stubAppspace(seen, {
            [`GET ${PATH}`]: () => get(),
            [`PUT ${PATH}`]: (s: Seen) => {
              putBody = s.body;
              const entries = (s.body as {
                publishTo: Array<Record<string, unknown>>;
              }).publishTo;
              for (const e of entries) {
                assert(
                  ENUM.includes(e.targetType as string),
                  `not in enum: ${e.targetType}`,
                );
              }
              state = entries.map((e, j) => ({
                id: `p${j}`,
                targetId: e.targetId as string,
                ord: ENUM.indexOf(e.targetType as string) + 1,
                name: e.name as string,
              }));
              return {
                status: 200,
                body: { isSuccess: true, result: true, statusCode: "OK" },
              };
            },
          });
          const before = state.map((s) => `${s.targetId}|${s.ord}`);
          const { context } = fakeContext(`rt-${k++}`, model);
          try {
            await methods.publishToDevice.execute({
              channelId: CH,
              targetId: "new-id",
              targetType: newType,
              publishingRule: rule,
              preview: false,
            }, context);
          } finally {
            restore();
          }
          const after = state.map((s) => `${s.targetId}|${s.ord}`).sort();
          const newKey = `new-id|${ENUM.indexOf(newType) + 1}`;
          const already = before.includes(newKey);
          if (rule === "Append") {
            assertEquals(after, [...new Set([...before, newKey])].sort());
            if (already) assertEquals(putBody, null);
          } else {
            assertEquals(after, [newKey]);
          }
        });
      }
    }
  }
}

Deno.test("unknown types refuse (0, 12, 'Undefined', 'Kiosk', missing targetId or type) with no PUT", async () => {
  for (
    const bad of [
      { targetId: "a", targetType: 0 },
      { targetId: "a", targetType: 12 },
      { targetId: "a", targetType: "Undefined" },
      { targetId: "a", targetType: "Kiosk" },
      { targetType: 7 },
      { targetId: "a" },
    ]
  ) {
    const seen: Seen[] = [];
    const restore = stubAppspace(seen, {
      [`GET ${PATH}`]: { status: 200, body: { items: [bad], size: 1 } },
    });
    const { context, written } = fakeContext(`bad-${k++}`, model);
    let threw = false;
    try {
      await methods.publishToDevice.execute({
        channelId: CH,
        targetId: "n",
        targetType: "Device",
        publishingRule: "Append",
        preview: false,
      }, context);
    } catch {
      threw = true;
    } finally {
      restore();
    }
    assert(threw, JSON.stringify(bad));
    assert(!seen.some((s) => s.method === "PUT"));
    assertEquals(written.length, 0);
  }
});
