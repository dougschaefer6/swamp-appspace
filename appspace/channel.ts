import { z } from "npm:zod@4.3.6";
import {
  appspaceApi,
  AppspaceGlobalArgsSchema,
  appspacePaged,
  appspaceSinglePage,
  type CheckContext,
  instanceName,
  listResultResource,
  type MethodContext,
  pagedResultSchema,
  writeListResult,
} from "./_client.ts";

const ChannelSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  description: z.string().optional(),
  caption: z.string().optional(),
  type: z.number().optional(),
  accountId: z.string().optional(),
  networkId: z.string().optional(),
  networkName: z.string().optional(),
  permission: z.string().optional(),
  privacyType: z.union([z.string(), z.number()]).optional(),
  contentCount: z.number().optional(),
  contentLastPublishedAt: z.string().optional(),
  contentLastUpdatedAt: z.string().optional(),
  subscriptionMode: z.string().optional(),
  membershipMode: z.string().optional(),
  publishingRule: z.number().optional(),
  channelGroups: z.array(z.record(z.string(), z.unknown())).optional(),
  publishTo: z.array(z.record(z.string(), z.unknown())).optional(),
  inheritedPublishTo: z.array(z.record(z.string(), z.unknown())).optional(),
  metadata: z.array(z.record(z.string(), z.unknown())).optional(),
  libraryIds: z.array(z.string()).optional(),
  thumbnailResourceId: z.string().optional(),
}).passthrough();

const ChannelGroupSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  description: z.string().optional(),
  networkId: z.string().optional(),
  networkName: z.string().optional(),
}).passthrough();

const PlaylistItemSchema = z.object({
  id: z.string(),
  channelId: z.string().optional(),
  name: z.string().optional(),
  type: z.string().optional(),
  position: z.number().optional(),
  disabled: z.boolean().optional(),
  contentId: z.string().optional(),
  contentURL: z.string().optional(),
  articleUrl: z.string().optional(),
  thumbnailURL: z.string().optional(),
  contentFormat: z.string().optional(),
  // Appspace is inconsistent here: contentDuration comes back as a number but
  // contentNaturalDuration as a string on the same item. Accept both on each.
  contentDuration: z.union([z.number(), z.string()]).optional(),
  contentNaturalDuration: z.union([z.number(), z.string()]).optional(),
  contentTemplateId: z.string().optional(),
  contentTemplateType: z.string().optional(),
  contentTags: z.array(z.unknown()).optional(),
  contentMetadata: z.array(z.record(z.string(), z.unknown())).optional(),
  sourceId: z.string().optional(),
  sourceName: z.string().optional(),
  sourceType: z.union([z.string(), z.number()]).optional(),
  playoutSchedule: z.unknown().optional(),
  filter: z.unknown().optional(),
}).passthrough();

const PlaylistSourceSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  type: z.union([z.string(), z.number()]).optional(),
}).passthrough();

const PublishTargetSchema = z.object({
  id: z.string().optional(),
  targetId: z.string(),
  // GET reports the 1-based ordinal; the spec declares the string member.
  targetType: z.union([z.number(), z.string()]),
  createdAt: z.string().optional(),
  createdBy: z.string().optional(),
}).passthrough();

const EpgEntrySchema = z.object({
  id: z.string(),
  name: z.string().optional(),
}).passthrough();

/**
 * `PublishingTargetType` from the Channel Directory OpenAPI, in declaration
 * order. GET /publishto reports a target's type as the 1-based ordinal of
 * this list (7 = Device, 8 = DeviceGroup, 9 = Network, 3 = Usergroup), or,
 * per the spec, as the string member; the PUT body takes the string member.
 */
export const PUBLISHING_TARGET_TYPES = [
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
] as const;

/** One PublishingTargetType member name. */
export type PublishingTargetTypeName = typeof PUBLISHING_TARGET_TYPES[number];

/**
 * Map a target type as GET /publishto reports it (1-based ordinal, numeric
 * string, or member name in any case) to the PublishingTargetType member the
 * PUT body needs. Returns undefined for anything else, so callers can refuse
 * rather than guess.
 */
export function toTargetTypeName(
  t: unknown,
): PublishingTargetTypeName | undefined {
  if (typeof t === "number" && Number.isInteger(t)) {
    return PUBLISHING_TARGET_TYPES[t - 1];
  }
  if (typeof t === "string" && t.trim()) {
    const v = t.trim();
    if (/^\d+$/.test(v)) return toTargetTypeName(Number(v));
    return PUBLISHING_TARGET_TYPES.find((n) =>
      n.toLowerCase() === v.toLowerCase()
    );
  }
  return undefined;
}

/**
 * Convert the targets read from GET /publishto into PUT entries, keeping each
 * target's type exactly. Throws before any write when a target has no
 * targetId or a type outside PublishingTargetType, because the endpoint is a
 * full replace and a guessed type would corrupt or drop that target.
 */
function toPutEntries(
  existing: Array<Record<string, unknown>>,
  channelId: string,
): Array<Record<string, unknown>> {
  return existing.map((t) => {
    const type = toTargetTypeName(t.targetType);
    if (typeof t.targetId !== "string" || !t.targetId || !type) {
      throw new Error(
        `Channel ${channelId} has a publish target the model cannot re-send safely (targetId=${
          String(t.targetId)
        }, targetType=${
          String(t.targetType)
        }); refusing a full-replace write that would corrupt or drop it`,
      );
    }
    return {
      publishToId: t.targetId,
      targetId: t.targetId,
      targetType: type,
      ...(typeof t.name === "string" && t.name ? { name: t.name } : {}),
    };
  });
}

/** Same-target test: id plus type, whatever form GET reported the type in. */
function sameTarget(
  t: Record<string, unknown>,
  targetId: string,
  type: PublishingTargetTypeName,
): boolean {
  return typeof t.targetId === "string" &&
    t.targetId.toLowerCase() === targetId.toLowerCase() &&
    toTargetTypeName(t.targetType) === type;
}

/** `PagedResultOfPublishTo`, plus the cursor fields some answers carry. */
const PublishToPageSchema = pagedResultSchema(PublishTargetSchema).extend({
  isEndOfPage: z.boolean().nullish(),
  nextPage: z.string().nullish(),
});

/**
 * Which side of the PUT a strict read is on: before it ("pre", a failure
 * refuses the write) or after an accepted PUT ("readback", a failure means
 * the write happened but could not be confirmed).
 */
type PublishReadPhase = "pre" | "readback";

function publishReadFailure(
  phase: PublishReadPhase,
  channelId: string,
  what: string,
): Error {
  return new Error(
    phase === "pre"
      ? `Channel ${channelId}: GET publishto ${what}; refusing a full-replace write that could wipe or drop existing targets`
      : `Channel ${channelId}: the PUT was accepted; the read-back ${what}; run getPublishTo to confirm the current targets`,
  );
}

/**
 * Read a channel's complete publish-target list, strictly. The answer must
 * parse as `PagedResultOfPublishTo` (Channel Directory OpenAPI) with an
 * `items` array and numeric `start`/`limit`/`size`, and must be the whole
 * list: `start` 0, `size` not above the items returned, `isEndOfPage` not
 * false, and no `nextPage` cursor. Anything else throws, because a partial
 * or malformed list fed into a full-replace PUT would drop targets. In the
 * "readback" phase the message says the PUT was already accepted.
 */
async function readPublishTargetsStrict(
  path: string,
  g: MethodContext["globalArgs"],
  channelId: string,
  phase: PublishReadPhase = "pre",
): Promise<{ items: Array<Record<string, unknown>> }> {
  let raw: unknown;
  try {
    raw = await appspaceApi(path, g);
  } catch (e) {
    if (phase === "pre") throw e;
    throw publishReadFailure(phase, channelId, `failed (${String(e)})`);
  }
  const shape = raw === null || raw === undefined
    ? "an empty answer"
    : Array.isArray(raw)
    ? "a bare array"
    : typeof raw === "object"
    ? `an object with keys [${Object.keys(raw).join(", ")}]`
    : `a ${typeof raw}`;
  // An empty channel answers size 0 with items absent or null: that is a
  // complete, empty list (a channel's first publish), not a malformed one.
  const normalized = raw && typeof raw === "object" && !Array.isArray(raw) &&
      (raw as Record<string, unknown>).size === 0 &&
      (raw as Record<string, unknown>).items == null
    ? { ...(raw as Record<string, unknown>), items: [] }
    : raw;
  const parsed = PublishToPageSchema.safeParse(normalized);
  if (!parsed.success || !Array.isArray(parsed.data.items)) {
    throw publishReadFailure(
      phase,
      channelId,
      `answered ${shape}, not a PagedResultOfPublishTo with items and numeric start/limit/size`,
    );
  }
  const env = parsed.data;
  const items = env.items as Array<Record<string, unknown>>;
  const partial = env.start !== 0
    ? `started at ${env.start}, not 0`
    : env.size > items.length
    ? `reported size ${env.size} but returned ${items.length} items`
    : env.isEndOfPage === false
    ? "reported isEndOfPage:false"
    : typeof env.nextPage === "string" && env.nextPage !== ""
    ? "carried a nextPage cursor"
    : null;
  if (partial) {
    throw publishReadFailure(
      phase,
      channelId,
      `answered a partial list (${partial})`,
    );
  }
  return { items };
}

/**
 * Check the PUT /publishto answer as a `CommandResultOfBoolean`: it must be
 * an object with `isSuccess: true` and a `result` that is not false.
 */
function assertPublishPutSucceeded(answer: unknown, channelId: string): void {
  const o = answer && typeof answer === "object" && !Array.isArray(answer)
    ? answer as Record<string, unknown>
    : null;
  if (!o || o.isSuccess !== true || o.result === false) {
    const summary = JSON.stringify(answer ?? null).slice(0, 300);
    throw new Error(
      `Channel ${channelId}: PUT publishto did not report success (expected CommandResultOfBoolean with isSuccess:true): ${summary}. The targets may or may not have changed; run getPublishTo to check`,
    );
  }
}

/** `targetId|Type` key for comparing target sets. */
function targetKey(targetId: unknown, type: unknown): string {
  return `${String(targetId).toLowerCase()}|${
    toTargetTypeName(type) ?? String(type)
  }`;
}

/**
 * Confirm the read-back after a PUT holds exactly the intended target set
 * (targetId plus type); throw with the difference otherwise.
 */
function assertReadBackMatches(
  intended: Array<Record<string, unknown>>,
  verified: Array<Record<string, unknown>>,
  channelId: string,
): void {
  const want = new Set(
    intended.map((t) => targetKey(t.targetId, t.targetType)),
  );
  const got = new Set(verified.map((t) => targetKey(t.targetId, t.targetType)));
  const missing = [...want].filter((k) => !got.has(k));
  const extra = [...got].filter((k) => !want.has(k));
  if (missing.length || extra.length) {
    throw new Error(
      `Channel ${channelId}: the PUT was accepted; the read-back does not match the intended set (missing: ${
        missing.join(", ") || "none"
      }; unexpected: ${
        extra.join(", ") || "none"
      }); run getPublishTo to confirm the current targets`,
    );
  }
}

const ListArgs = z.object({
  maxItems: z.number().optional().default(500).describe(
    "Maximum channels to return",
  ),
});

const GetArgs = z.object({
  id: z.string().describe("Channel UUID"),
});

const FindByNameArgs = z.object({
  name: z.string().describe("Channel name to match (case-insensitive)"),
  exact: z.boolean().default(false).describe(
    "When true, match the whole name; when false, substring match.",
  ),
  maxItems: z.number().optional().default(500),
});

const ListGroupsArgs = z.object({
  maxItems: z.number().optional().default(200),
});

const ListPlaylistItemsArgs = z.object({
  channelId: z.string().describe("Channel UUID"),
  maxItems: z.number().optional().default(500),
});

const ListPlaylistSourcesArgs = z.object({
  channelId: z.string().describe("Channel UUID"),
});

const GetPublishToArgs = z.object({
  channelId: z.string().describe("Channel UUID"),
});

const ListLiveEpgArgs = z.object({
  maxItems: z.number().optional().default(200),
});

const SetPublishTargetsArgs = z.object({
  channelId: z.string().describe("Channel UUID"),
  targets: z.array(z.object({
    targetId: z.string(),
    targetType: z.enum(PUBLISHING_TARGET_TYPES).describe(
      "PublishingTargetType member, e.g. Device, DeviceGroup, Network, Usergroup",
    ),
    name: z.string().optional(),
  })).min(1).describe(
    "The COMPLETE desired target set (at least one). An empty list is rejected: it would unpublish the channel from every display.",
  ),
  preview: z.boolean().default(true).describe(
    "When true (default) log the intended set and write nothing.",
  ),
});

const PublishToDeviceArgs = z.object({
  channelId: z.string().describe("Channel UUID to publish"),
  targetId: z.string().describe("Device UUID, or device group UUID"),
  targetType: z.enum(["Device", "DeviceGroup"]).default("Device")
    .describe("Whether targetId names a device or a device group"),
  name: z.string().optional().describe(
    "Optional friendly label stored alongside the target",
  ),
  publishingRule: z.enum(["Append", "Overwrite"]).default("Append")
    .describe(
      "Append (default) keeps every existing target and adds this one; Overwrite REPLACES every existing target on the channel with this one target.",
    ),
  preview: z.boolean().default(true).describe(
    "When true (default) log what would be written and write nothing.",
  ),
});

/**
 * Appspace channel, playlist and live-channel reads for a tenant.
 *
 * Covers the three v3 services that together describe *what a device is
 * supposed to play*: channeldirectory (the channels themselves, their groups
 * and their publish targets), channelplaylist (the ordered content items and
 * dynamic sources inside a channel) and livechannel (EPG entries).
 *
 * Everything here is read-only except publishToDevice and setPublishTargets,
 * which default to preview mode and never write unless explicitly told to.
 * The publish endpoint is a full replace, so publishToDevice's Append rule is
 * a read-modify-write that resends the existing targets, and its Overwrite
 * rule sends only the new target.
 *
 * Channel `type` observed on this tenant: 1 = playlist channel, 2 = live
 * channel, 3 = dynamic/advanced. Publish `targetType`: 7 = device,
 * 8 = device group.
 */
export const model = {
  type: "@dougschaefer/appspace-channel",
  version: "2026.12.14.2",
  globalArguments: AppspaceGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "publishToDevice Overwrite now really replaces the target set (Append is unchanged and still the default) and refuses to write when the current target list reads back truncated; " +
        "publishToDevice Append re-sends every existing target with its exact PublishingTargetType (all 11 members, numeric or string as GET reports them; previously everything but " +
        "DeviceGroup was re-sent as Device) and refuses to write when a target has an unknown type; setPublishTargets rejects an empty target list and accepts every PublishingTargetType " +
        "member; publishToDevice and setPublishTargets refuse to write unless GET publishto answers a PagedResultOfPublishTo with an items array (an empty body, 204, {} or other " +
        "shape no longer reads as zero targets), fail when the PUT answer is not a CommandResultOfBoolean with isSuccess:true, and fail when the read-back does not hold exactly the " +
        "intended target set; both strict reads (before and after the PUT) refuse a page that is not complete (size missing or non-numeric, start not 0, size above items, " +
        "isEndOfPage false, or a nextPage cursor), a failed read-back says the PUT was accepted and asks you to confirm with getPublishTo, and target ids compare " +
        "case-insensitively; an empty channel (size 0 with items absent or null) is accepted as an empty target list; list methods also write a listResult record " +
        "with a truncated flag; globalArguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.14.2",
      description:
        "License metadata only. No change to globalArguments, methods or resource data.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  resources: {
    channel: {
      description:
        "Appspace channel — name, type, content counts, publish targets and metadata",
      schema: ChannelSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    channelGroup: {
      description: "Channel group used to organise channels within a network",
      schema: ChannelGroupSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    playlistItem: {
      description:
        "One content item in a channel playlist — image, video or card, with duration, format and playout schedule",
      schema: PlaylistItemSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    playlistSource: {
      description:
        "Dynamic source feeding a channel playlist (library folder, feed, etc.)",
      schema: PlaylistSourceSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    publishTarget: {
      description:
        "Publish target binding a channel to a device (targetType 7), device group (8), location (9), user group (3) or another PublishingTargetType member",
      schema: PublishTargetSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    epgEntry: {
      description: "Live-channel EPG entry",
      schema: EpgEntrySchema,
      lifetime: "1d",
      garbageCollection: 5,
    },
    listResult: listResultResource,
  },
  checks: {
    "api-reachable": {
      description:
        "Verify the Appspace API is reachable and credentials are valid before changing a channel's publish targets.",
      labels: ["live"],
      appliesTo: ["publishToDevice", "setPublishTargets"],
      execute: async (context: CheckContext) => {
        try {
          await appspaceApi("/api/v3/users/me", context.globalArgs);
          return { pass: true };
        } catch (err) {
          return {
            pass: false,
            errors: [
              `Appspace API not reachable or credentials invalid: ${
                String(err)
              }`,
            ],
          };
        }
      },
    },
  },
  methods: {
    list: {
      description:
        "List channels in the tenant. Returns every channel by default; pass maxItems to cap.",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Listing channels (maxItems {maxItems})", {
          maxItems: args.maxItems,
        });
        const { items: channels, truncated } = await appspacePaged(
          "/api/v3/channeldirectory",
          context.globalArgs,
          { maxItems: args.maxItems },
        );
        context.logger.info("Found {count} channels", {
          count: channels.length,
        });
        const handles = [];
        for (const c of channels) {
          const name = instanceName(c.name, c.id);
          handles.push(await context.writeResource("channel", name, c));
        }
        handles.push(
          await writeListResult(context, "list", {
            count: channels.length,
            truncated,
            maxItems: args.maxItems,
          }),
        );
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a single channel by ID.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Getting channel {id}", { id: args.id });
        const channel = await appspaceApi(
          `/api/v3/channeldirectory/${encodeURIComponent(args.id)}`,
          context.globalArgs,
        ) as Record<string, unknown>;
        const name = instanceName(channel.name, channel.id ?? args.id);
        const handle = await context.writeResource("channel", name, channel);
        context.logger.info("Read channel {id} ({name})", {
          id: args.id,
          name: String(channel.name ?? ""),
        });
        return { dataHandles: [handle] };
      },
    },

    findByName: {
      description:
        "Find channels by name. The directory endpoint has no name filter, so this pages and matches client-side.",
      arguments: FindByNameArgs,
      execute: async (
        args: z.infer<typeof FindByNameArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Finding channels named {name} (exact={exact})", {
          name: args.name,
          exact: args.exact,
        });
        const target = args.name.toLowerCase();
        const { items: channels, truncated } = await appspacePaged(
          "/api/v3/channeldirectory",
          context.globalArgs,
          { maxItems: args.maxItems },
        );
        const matches = channels.filter((c) => {
          const n = String(c.name ?? "").toLowerCase();
          return args.exact ? n === target : n.includes(target);
        });
        context.logger.info("Matched {n} of {total} channels for {name}", {
          n: matches.length,
          total: channels.length,
          name: args.name,
        });
        const handles = [];
        for (const c of matches) {
          const name = instanceName(c.name, c.id);
          handles.push(await context.writeResource("channel", name, c));
        }
        handles.push(
          await writeListResult(context, "findByName", {
            count: matches.length,
            truncated,
            maxItems: args.maxItems,
            scope: args.name,
          }),
        );
        return { dataHandles: handles };
      },
    },

    listGroups: {
      description: "List channel groups in the tenant.",
      arguments: ListGroupsArgs,
      execute: async (
        args: z.infer<typeof ListGroupsArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Listing channel groups (maxItems {maxItems})", {
          maxItems: args.maxItems,
        });
        const { items: groups, truncated } = await appspacePaged(
          "/api/v3/channeldirectory/groups",
          context.globalArgs,
          { maxItems: args.maxItems },
        );
        context.logger.info("Found {count} channel groups", {
          count: groups.length,
        });
        const handles = [];
        for (const g of groups) {
          const name = instanceName(g.name, g.id);
          handles.push(await context.writeResource("channelGroup", name, g));
        }
        handles.push(
          await writeListResult(context, "listGroups", {
            count: groups.length,
            truncated,
            maxItems: args.maxItems,
          }),
        );
        return { dataHandles: handles };
      },
    },

    listPlaylistItems: {
      description:
        "List the ordered content items in a channel's playlist — the authoritative answer to what a device assigned this channel will play. Each item carries type (Image/Video/Card), contentFormat (e.g. 'h264 (Main)'), duration and content URLs.",
      arguments: ListPlaylistItemsArgs,
      execute: async (
        args: z.infer<typeof ListPlaylistItemsArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Listing playlist items for channel {channelId}", {
          channelId: args.channelId,
        });
        const { items, truncated } = await appspacePaged(
          `/api/v3/channelplaylist/${encodeURIComponent(args.channelId)}/items`,
          context.globalArgs,
          { maxItems: args.maxItems },
        );

        const byType: Record<string, number> = {};
        for (const i of items) {
          const t = String(i.type ?? "Unknown");
          byType[t] = (byType[t] ?? 0) + 1;
        }
        context.logger.info(
          "Playlist {channelId} has {count} items ({breakdown})",
          {
            channelId: args.channelId,
            count: items.length,
            breakdown: Object.entries(byType).map(([k, v]) => `${k}=${v}`)
              .join(", "),
          },
        );

        // Playlist item names are NOT unique — real channels contain several
        // slides literally named "2", "4", "8", and the same content can appear
        // in more than one zone. Key on the item id (a UUID) so instance names
        // can't collide, keeping the label only for readability.
        const handles = [];
        for (const i of items) {
          const name = instanceName(
            i.name ?? i.contentId,
            i.id,
            args.channelId.slice(0, 8),
          );
          handles.push(await context.writeResource("playlistItem", name, i));
        }
        handles.push(
          await writeListResult(context, "listPlaylistItems", {
            count: items.length,
            truncated,
            maxItems: args.maxItems,
            scope: args.channelId,
          }),
        );
        return { dataHandles: handles };
      },
    },

    listPlaylistSources: {
      description:
        "List the dynamic sources feeding a channel playlist (library folders, feeds). Static playlists return an empty list. The endpoint takes no paging parameters, so the listResult record flags truncated when the response reports more sources than it returned.",
      arguments: ListPlaylistSourcesArgs,
      execute: async (
        args: z.infer<typeof ListPlaylistSourcesArgs>,
        context: MethodContext,
      ) => {
        context.logger.info(
          "Listing playlist sources for channel {channelId}",
          { channelId: args.channelId },
        );
        const { items: sources, truncated } = await appspaceSinglePage(
          `/api/v3/channelplaylist/${
            encodeURIComponent(args.channelId)
          }/sources`,
          context.globalArgs,
        );
        const handles = [];
        for (const s of sources) {
          const name = instanceName(s.name, s.id, args.channelId.slice(0, 8));
          handles.push(await context.writeResource("playlistSource", name, s));
        }
        context.logger.info("Channel {channelId} has {n} playlist source(s)", {
          channelId: args.channelId,
          n: sources.length,
        });
        handles.push(
          await writeListResult(context, "listPlaylistSources", {
            count: sources.length,
            truncated,
            scope: args.channelId,
          }),
        );
        return { dataHandles: handles };
      },
    },

    getPublishTo: {
      description:
        "List the publish targets for a channel — which devices (targetType 7), device groups (8), locations (9), user groups (3) and other PublishingTargetType members receive it.",
      arguments: GetPublishToArgs,
      execute: async (
        args: z.infer<typeof GetPublishToArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Reading publish targets for channel {channelId}", {
          channelId: args.channelId,
        });
        const { items: targets, truncated } = await appspaceSinglePage(
          `/api/v3/channeldirectory/${
            encodeURIComponent(args.channelId)
          }/publishto`,
          context.globalArgs,
        );
        context.logger.info("Channel {channelId} publishes to {n} target(s)", {
          channelId: args.channelId,
          n: targets.length,
        });
        const handles = [];
        for (const t of targets) {
          const name = instanceName(
            t.targetId,
            t.id ?? t.targetId,
            args.channelId.slice(0, 8),
          );
          handles.push(await context.writeResource("publishTarget", name, t));
        }
        handles.push(
          await writeListResult(context, "getPublishTo", {
            count: targets.length,
            truncated,
            scope: args.channelId,
          }),
        );
        return { dataHandles: handles };
      },
    },

    listLiveEpg: {
      description: "List live-channel EPG entries for the tenant.",
      arguments: ListLiveEpgArgs,
      execute: async (
        args: z.infer<typeof ListLiveEpgArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Listing live EPG entries (maxItems {maxItems})", {
          maxItems: args.maxItems,
        });
        const { items: entries, truncated } = await appspacePaged(
          "/api/v3/livechannel/epg",
          context.globalArgs,
          { maxItems: args.maxItems },
        );
        context.logger.info("Found {count} EPG entries", {
          count: entries.length,
        });
        const handles = [];
        for (const e of entries) {
          const name = instanceName(e.name, e.id);
          handles.push(await context.writeResource("epgEntry", name, e));
        }
        handles.push(
          await writeListResult(context, "listLiveEpg", {
            count: entries.length,
            truncated,
            maxItems: args.maxItems,
          }),
        );
        return { dataHandles: handles };
      },
    },

    setPublishTargets: {
      description:
        "Replace a channel's publish targets with an explicit, non-empty list. PREVIEW BY DEFAULT. Use this when you need exact control — publishToDevice is the safer everyday path. NOTE: the endpoint is a FULL REPLACE regardless of publishingRule, so whatever you pass here becomes the complete target set. An empty list is rejected.",
      arguments: SetPublishTargetsArgs,
      execute: async (
        args: z.infer<typeof SetPublishTargetsArgs>,
        context: MethodContext,
      ) => {
        context.logger.info(
          "Setting {n} publish target(s) on channel {channelId} (preview={preview})",
          {
            n: args.targets?.length ?? 0,
            channelId: args.channelId,
            preview: args.preview,
          },
        );
        if (!Array.isArray(args.targets) || args.targets.length === 0) {
          throw new Error(
            "setPublishTargets refuses an empty target list: the endpoint is a full replace and an empty list would unpublish the channel from every display",
          );
        }
        const path = `/api/v3/channeldirectory/${
          encodeURIComponent(args.channelId)
        }/publishto`;
        const { items: existing } = await readPublishTargetsStrict(
          path,
          context.globalArgs,
          args.channelId,
        );

        if (args.preview) {
          context.logger.info(
            "PREVIEW — would set channel {channelId} targets from {before} to {after}. Re-run with preview=false to apply.",
            {
              channelId: args.channelId,
              before: existing.length,
              after: args.targets.length,
            },
          );
          return { dataHandles: [] };
        }

        const publishTo = args.targets.map((t) => ({
          publishToId: t.targetId,
          targetId: t.targetId,
          targetType: t.targetType,
          ...(t.name ? { name: t.name } : {}),
        }));
        const answer = await appspaceApi(path, context.globalArgs, {
          method: "PUT",
          body: { publishingRule: "Append", publishTo },
        });
        assertPublishPutSucceeded(answer, args.channelId);

        const { items: verified } = await readPublishTargetsStrict(
          path,
          context.globalArgs,
          args.channelId,
          "readback",
        );
        assertReadBackMatches(publishTo, verified, args.channelId);
        context.logger.info(
          "Channel {channelId} targets: {before} -> {after}",
          {
            channelId: args.channelId,
            before: existing.length,
            after: verified.length,
          },
        );
        const handles = [];
        for (const t of verified) {
          handles.push(
            await context.writeResource(
              "publishTarget",
              instanceName(
                t.targetId,
                t.id ?? t.targetId,
                args.channelId.slice(0, 8),
              ),
              t,
            ),
          );
        }
        return { dataHandles: handles };
      },
    },

    publishToDevice: {
      description:
        "Publish a channel to a device or device group. PREVIEW BY DEFAULT — set preview=false to actually write. The underlying endpoint is a FULL REPLACE and ignores publishingRule 'Append', so Append (default) reads the current targets and resends them alongside the new one, while Overwrite sends only the new target and drops every other one. Refuses to write when the current target list reads back truncated.",
      arguments: PublishToDeviceArgs,
      execute: async (
        args: z.infer<typeof PublishToDeviceArgs>,
        context: MethodContext,
      ) => {
        context.logger.info(
          "Publishing channel {channelId} to {targetType} {targetId} (rule={rule}, preview={preview})",
          {
            channelId: args.channelId,
            targetType: args.targetType,
            targetId: args.targetId,
            rule: args.publishingRule,
            preview: args.preview,
          },
        );
        const path = `/api/v3/channeldirectory/${
          encodeURIComponent(args.channelId)
        }/publishto`;

        const { items: existing } = await readPublishTargetsStrict(
          path,
          context.globalArgs,
          args.channelId,
        );

        const already = existing.some((t) =>
          sameTarget(t, args.targetId, args.targetType)
        );
        const others = existing.filter((t) =>
          !sameTarget(t, args.targetId, args.targetType)
        );
        const converged = already &&
          (args.publishingRule === "Append" || others.length === 0);
        if (converged) {
          context.logger.info(
            "Channel {channelId} already publishes to {targetId}; nothing to do",
            { channelId: args.channelId, targetId: args.targetId },
          );
          const handles = [];
          for (const t of existing) {
            handles.push(
              await context.writeResource(
                "publishTarget",
                instanceName(
                  t.targetId,
                  t.id ?? t.targetId,
                  args.channelId.slice(0, 8),
                ),
                t,
              ),
            );
          }
          return { dataHandles: handles };
        }

        // The PUT body is an object, not an array: { publishingRule, publishTo }.
        // publishingRule is the STRING enum Append|Overwrite even though GET
        // returns it numerically, and targetType is the STRING enum member even
        // though GET returns its 1-based ordinal (7 = Device, 8 = DeviceGroup,
        // 9 = Network, 3 = Usergroup, ...; see PUBLISHING_TARGET_TYPES).
        // VERIFIED THE HARD WAY 2026-07-29: this endpoint is a FULL REPLACE and
        // publishingRule:"Append" does NOT append — sending only the new target
        // dropped a live channel from 3 targets to 1 and cut real displays off
        // the channel. Append therefore resends the existing targets alongside
        // the new one; Overwrite deliberately sends only the new target.
        // Every kept target keeps its exact type; an unknown type refuses the
        // write (before preview or PUT) instead of being re-sent as Device.
        const kept = args.publishingRule === "Overwrite"
          ? []
          : toPutEntries(existing, args.channelId);
        const body = {
          publishingRule: args.publishingRule,
          publishTo: [
            ...kept,
            {
              publishToId: args.targetId,
              targetId: args.targetId,
              targetType: args.targetType,
              ...(args.name ? { name: args.name } : {}),
            },
          ],
        };

        if (args.preview) {
          context.logger.info(
            "PREVIEW — would {rule} {targetType} {targetId} on channel {channelId} (currently {before} target(s), {after} after, {dropped} dropped). Re-run with preview=false to apply.",
            {
              rule: args.publishingRule.toLowerCase(),
              targetType: args.targetType,
              targetId: args.targetId,
              channelId: args.channelId,
              before: existing.length,
              after: body.publishTo.length,
              dropped: args.publishingRule === "Overwrite" ? others.length : 0,
            },
          );
          return { dataHandles: [] };
        }

        if (args.publishingRule === "Overwrite") {
          context.logger.info(
            "WARNING: Overwrite drops {dropped} existing target(s) on channel {channelId}; only {targetId} will remain",
            {
              dropped: others.length,
              channelId: args.channelId,
              targetId: args.targetId,
            },
          );
        }

        const answer = await appspaceApi(path, context.globalArgs, {
          method: "PUT",
          body,
        });
        assertPublishPutSucceeded(answer, args.channelId);

        const { items: verified } = await readPublishTargetsStrict(
          path,
          context.globalArgs,
          args.channelId,
          "readback",
        );
        assertReadBackMatches(body.publishTo, verified, args.channelId);
        context.logger.info(
          "Published channel {channelId} to {targetId}; targets went {before} -> {after}",
          {
            channelId: args.channelId,
            targetId: args.targetId,
            before: existing.length,
            after: verified.length,
          },
        );

        const handles = [];
        for (const t of verified) {
          handles.push(
            await context.writeResource(
              "publishTarget",
              instanceName(
                t.targetId,
                t.id ?? t.targetId,
                args.channelId.slice(0, 8),
              ),
              t,
            ),
          );
        }
        return { dataHandles: handles };
      },
    },
  },
};
