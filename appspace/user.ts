import { z } from "npm:zod@4.3.6";
import {
  appspaceApi,
  AppspaceGlobalArgsSchema,
  appspacePaged,
  instanceName,
  listResultResource,
  type MethodContext,
  writeListResult,
} from "./_client.ts";

const UserSchema = z.object({
  id: z.string(),
  email: z.string().optional(),
  userName: z.string().optional(),
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  name: z.string().optional(),
  status: z.string().optional(),
  userType: z.string().optional(),
  department: z.string().optional(),
  jobTitle: z.string().optional(),
  homeLocation: z.record(z.string(), z.unknown()).optional(),
  memberships: z.array(z.record(z.string(), z.unknown())).optional(),
  roles: z.array(z.record(z.string(), z.unknown())).optional(),
}).passthrough();

const UserGroupSchema = z.object({
  id: z.string(),
  name: z.string(),
  networkId: z.string().optional(),
  networkName: z.string().optional(),
  userGroupType: z.string().optional(),
  roles: z.array(z.record(z.string(), z.unknown())).optional(),
}).passthrough();

/**
 * A member of a user group as GET /users/usergroups/{id}/members lists it:
 * a user-shaped object, recorded under its own spec so a membership is
 * never mistaken for a full directory record.
 */
const GroupMemberSchema = z.object({
  id: z.string(),
  email: z.string().nullish(),
  userName: z.string().nullish(),
  name: z.string().nullish(),
  firstName: z.string().nullish(),
  lastName: z.string().nullish(),
  status: z.string().nullish(),
  externalId: z.string().nullish(),
  memberships: z.array(z.unknown()).nullish(),
}).passthrough();

/** Page size cap QueryGroupMembersWithCursorAsync documents. */
const GROUP_MEMBERS_MAX_LIMIT = 1000;

/**
 * Read a group's members through the documented cursor endpoint
 * (`GET /api/v3/users/group-members/cursor`, QueryGroupMembersWithCursorAsync,
 * answering CursorPagedResultOfGroupMemberProjection). Follows `nextPage`
 * via the `NextPage` query until `isEndOfPage`. Asks for one item past the
 * cap so `truncated` is true only when more members really exist.
 */
async function readGroupMembers(
  g: z.infer<typeof AppspaceGlobalArgsSchema>,
  groupId: string,
  maxItems: number,
): Promise<{ items: Array<Record<string, unknown>>; truncated: boolean }> {
  const items: Array<Record<string, unknown>> = [];
  let nextPage: string | undefined;
  while (items.length <= maxItems) {
    const limit = Math.min(
      GROUP_MEMBERS_MAX_LIMIT,
      maxItems + 1 - items.length,
    );
    const page = await appspaceApi(
      "/api/v3/users/group-members/cursor",
      g,
      { params: { UserGroupIds: groupId, limit, NextPage: nextPage } },
    ) as {
      items?: Array<Record<string, unknown>> | null;
      isEndOfPage?: boolean;
      nextPage?: string | null;
    } | null;
    const got = page?.items ?? [];
    items.push(...got);
    if (
      got.length === 0 || page?.isEndOfPage !== false ||
      typeof page?.nextPage !== "string" || page.nextPage === ""
    ) break;
    nextPage = page.nextPage;
  }
  if (items.length > maxItems) {
    return { items: items.slice(0, maxItems), truncated: true };
  }
  return { items, truncated: false };
}

/**
 * Instance name for a user record: email (or user name) plus an id suffix.
 * sanitizeId maps '.', '_', '+' and '@' all to '-', so two distinct
 * addresses can sanitize alike; the id suffix keeps them apart.
 */
function userName(u: Record<string, unknown>, prefix?: string): string {
  const label = typeof u.email === "string" && u.email.trim()
    ? u.email
    : typeof u.userName === "string" && u.userName.trim()
    ? u.userName
    : u.name;
  return instanceName(label, u.id, prefix);
}

const ListArgs = z.object({
  maxItems: z.number().optional().default(2000).describe(
    "Maximum users to return",
  ),
});

const GetArgs = z.object({
  id: z.string().describe("User UUID"),
});

const FindByEmailArgs = z.object({
  email: z.string().trim().min(1).describe(
    "Email to find (case-insensitive). Exact match by default; see `exact`.",
  ),
  exact: z.boolean().default(true).describe(
    "When true (the default), match the whole email; when false, substring match.",
  ),
  maxScan: z.number().optional().default(5000).describe(
    "Maximum Keyword-filtered directory entries to read before giving up",
  ),
});

const MeArgs = z.object({});

const ListGroupsArgs = z.object({
  maxItems: z.number().optional().default(500),
});

const GetGroupMembersArgs = z.object({
  groupId: z.string().describe("User group UUID"),
  maxItems: z.number().optional().default(1000),
});

/**
 * `@dougschaefer/appspace-user` model — directory and identity lookups on an
 * Appspace tenant. Covers list, get-by-id, current-user (`me`), find-by-
 * email (the documented `Keyword` filter, then an exact or substring email
 * match client-side), user group listing, and group-member enumeration via
 * the documented cursor endpoint. The
 * user shape exposes both `id` (the tenant-local UUID) and `cloudGuid`
 * (the cross-tenant identity) — these are distinct.
 */
export const model = {
  type: "@dougschaefer/appspace-user",
  version: "2026.12.14.2",
  globalArguments: AppspaceGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "listGroups names userGroup instances label+id (two same-named groups no longer collide); list methods write a listResult record with a truncated flag; " +
        "user and me instance names are email (or user name) plus an id suffix, since sanitized emails can collide; getGroupMembers writes the new groupMember spec " +
        "instead of user; findByEmail sends the documented Keyword filter instead of scanning the directory, and refuses an empty email; " +
        "list drops the userType argument (QueryUsersAsync has no such filter, so it was silently ignored); getGroupMembers reads the documented cursor endpoint " +
        "GET /api/v3/users/group-members/cursor?UserGroupIds= (NextPage cursor, honest truncated flag) instead of the undocumented /usergroups/{id}/members; globalArguments unchanged",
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
    listResult: listResultResource,
    user: {
      description:
        "Appspace user — directory record with email, location, roles, group memberships",
      schema: UserSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    userGroup: {
      description: "Appspace user group with role assignments and network",
      schema: UserGroupSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    groupMember: {
      description:
        "Member of a user group, as the group's member list returns it (named with the group id prefix so one user in two groups is two records)",
      schema: GroupMemberSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    me: {
      description:
        "Current user (the Service Account behind the API token); useful to confirm token identity",
      schema: UserSchema,
      lifetime: "1d",
      garbageCollection: 5,
    },
  },
  methods: {
    list: {
      description:
        "Query users with pagination. Returns the full user directory by default; pass maxItems to cap.",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Listing users (max {max})", {
          max: args.maxItems ?? "all",
        });
        // QueryUsersAsync has no user-type filter; the list is unfiltered.
        const { items: users, truncated } = await appspacePaged(
          "/api/v3/users",
          context.globalArgs,
          { maxItems: args.maxItems },
        );
        context.logger.info("Found {count} users", { count: users.length });

        const handles = [];
        for (const u of users) {
          const handle = await context.writeResource("user", userName(u), u);
          handles.push(handle);
        }
        handles.push(
          await writeListResult(context, "list", {
            count: users.length,
            truncated,
            maxItems: args.maxItems,
          }),
        );
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a specific user by ID.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Getting user {id}", { id: args.id });
        const user = await appspaceApi(
          `/api/v3/users/${encodeURIComponent(args.id)}`,
          context.globalArgs,
        ) as Record<string, unknown>;
        context.logger.info("Read user {id}", { id: user.id ?? args.id });
        const handle = await context.writeResource(
          "user",
          userName({ ...user, id: user.id ?? args.id }),
          user,
        );
        return { dataHandles: [handle] };
      },
    },

    findByEmail: {
      description:
        "Find users by email. Sends the documented Keyword filter to /users, then matches the email case-insensitively (exact by default). Returns the matched user(s) as data; flags truncation when more than maxScan entries match the keyword.",
      arguments: FindByEmailArgs,
      execute: async (
        args: z.infer<typeof FindByEmailArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Searching the directory for {email}", {
          email: args.email,
        });
        const target = args.email.toLowerCase();
        // `Keyword` is the documented /users filter (an `email` parameter is
        // silently ignored). The match itself is still checked client-side,
        // because Keyword also matches names and partial strings.
        const { items, truncated: capped } = await appspacePaged(
          "/api/v3/users",
          context.globalArgs,
          { params: { Keyword: args.email }, maxItems: args.maxScan },
        );
        const scanned = items.length;
        const matches = items.filter((u) => {
          const ue = String(u.email ?? u.userName ?? "").toLowerCase();
          if (!ue) return false;
          return args.exact ? ue === target : ue.includes(target);
        });
        const exhausted = !capped;
        const truncated = !exhausted;
        if (truncated && matches.length === 0) {
          context.logger.info(
            "WARNING: scanned {n} entries without finding {email}; consider raising maxScan",
            { n: scanned, email: args.email },
          );
        }

        context.logger.info(
          "Found {n} match(es) for {email} after scanning {scanned}",
          { n: matches.length, email: args.email, scanned },
        );

        const handles = [];
        for (const u of matches) {
          const handle = await context.writeResource("user", userName(u), u);
          handles.push(handle);
        }
        handles.push(
          await writeListResult(context, "findByEmail", {
            count: matches.length,
            truncated,
            maxItems: args.maxScan,
          }),
        );
        return { dataHandles: handles };
      },
    },

    me: {
      description:
        "Get the current user (the Service Account behind the API token). Useful for confirming token identity and inspecting account context.",
      arguments: MeArgs,
      execute: async (
        _args: z.infer<typeof MeArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Getting the token user");
        const me = await appspaceApi(
          "/api/v3/users/me",
          context.globalArgs,
        ) as Record<string, unknown>;
        context.logger.info("Token user is {id}", { id: me.id });
        const handle = await context.writeResource(
          "me",
          userName(me),
          me,
        );
        return { dataHandles: [handle] };
      },
    },

    listGroups: {
      description: "List all user groups in the account.",
      arguments: ListGroupsArgs,
      execute: async (
        args: z.infer<typeof ListGroupsArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Listing user groups (max {max})", {
          max: args.maxItems,
        });
        const { items: groups, truncated } = await appspacePaged(
          "/api/v3/users/usergroups",
          context.globalArgs,
          { maxItems: args.maxItems },
        );
        context.logger.info("Found {count} user groups", {
          count: groups.length,
        });
        const handles = [];
        for (const g of groups) {
          const handle = await context.writeResource(
            "userGroup",
            instanceName(g.name, g.id),
            g,
          );
          handles.push(handle);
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

    getGroupMembers: {
      description:
        "List members of a specific user group via the documented cursor endpoint (GET /api/v3/users/group-members/cursor?UserGroupIds=).",
      arguments: GetGroupMembersArgs,
      execute: async (
        args: z.infer<typeof GetGroupMembersArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Listing members of group {id} (max {max})", {
          id: args.groupId,
          max: args.maxItems,
        });
        const { items: members, truncated } = await readGroupMembers(
          context.globalArgs,
          args.groupId,
          args.maxItems,
        );
        const handles = [];
        let skipped = 0;
        for (const raw of members) {
          if (typeof raw.id !== "string" || raw.id === "") {
            skipped += 1;
            continue;
          }
          const u = GroupMemberSchema.parse(raw);
          const handle = await context.writeResource(
            "groupMember",
            userName(u, args.groupId.replace(/-/g, "").slice(0, 8)),
            u,
          );
          handles.push(handle);
        }
        if (skipped > 0) {
          context.logger.info(
            "WARNING: skipped {n} group member(s) with no id",
            { n: skipped },
          );
        }
        handles.push(
          await writeListResult(context, "getGroupMembers", {
            count: members.length - skipped,
            truncated,
            maxItems: args.maxItems,
            scope: args.groupId,
          }),
        );
        context.logger.info("Found {count} members in group {id}{more}", {
          count: members.length - skipped,
          id: args.groupId,
          more: truncated ? " (truncated)" : "",
        });
        return { dataHandles: handles };
      },
    },
  },
};
