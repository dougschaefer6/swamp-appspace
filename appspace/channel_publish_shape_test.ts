/**
 * Regression tests adopted from the release-gate review: publishToDevice
 * Append must never turn a malformed GET /publishto answer into "no
 * targets" (the full-replace PUT would wipe the channel), and must not
 * ignore a failed PUT answer.
 */
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./channel.ts";
import {
  type Answer,
  fakeContext,
  type Seen,
  stubAppspace,
} from "./_testing.ts";

// deno-lint-ignore no-explicit-any
const methods = model.methods as any;
const CH = "cccccccc-0000-0000-0000-000000000002";
const PATH = `/api/v3/channeldirectory/${CH}/publishto`;
const ARGS = {
  channelId: CH,
  targetId: "new",
  targetType: "Device",
  publishingRule: "Append",
  preview: false,
};
let k = 0;

const SHAPES: Array<[string, Answer]> = [
  ["empty 200 body", { status: 200, body: undefined }],
  ["{} envelope", { status: 200, body: {} }],
  ["data key", {
    status: 200,
    body: { data: [{ targetId: "x", targetType: 9 }] },
  }],
  ["204", { status: 204, body: undefined }],
];

for (const [label, ans] of SHAPES) {
  Deno.test(`Append refuses when GET publishto answers ${label}: no PUT is sent`, async () => {
    const seen: Seen[] = [];
    let put: unknown = null;
    const restore = stubAppspace(seen, {
      [`GET ${PATH}`]: ans,
      [`PUT ${PATH}`]: (s: Seen) => {
        put = s.body;
        return {
          status: 200,
          body: { isSuccess: true, result: true, statusCode: "OK" },
        };
      },
    });
    const { context, written } = fakeContext(`shape-${k++}`, model);
    try {
      await assertRejects(
        () => methods.publishToDevice.execute(ARGS, context),
        Error,
        "refusing a full-replace write",
      );
    } finally {
      restore();
    }
    assertEquals(put, null);
    assertEquals(written.length, 0);
  });
}

Deno.test("Append fails when the PUT answers isSuccess:false", async () => {
  const seen: Seen[] = [];
  const restore = stubAppspace(seen, {
    [`GET ${PATH}`]: {
      status: 200,
      body: {
        items: [{ targetId: "a", targetType: 9 }],
        size: 1,
        start: 0,
        limit: 100,
      },
    },
    [`PUT ${PATH}`]: {
      status: 200,
      body: {
        isSuccess: false,
        result: false,
        statusCode: "BadRequest",
        errors: [{ message: "nope" }],
      },
    },
  });
  const { context, written } = fakeContext(`shape-${k++}`, model);
  try {
    await assertRejects(
      () => methods.publishToDevice.execute(ARGS, context),
      Error,
      "did not report success",
    );
  } finally {
    restore();
  }
  assertEquals(written.length, 0);
});
