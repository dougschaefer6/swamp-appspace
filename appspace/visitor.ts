import { z } from "npm:zod@4.3.6";
import {
  appspaceApi,
  AppspaceGlobalArgsSchema,
  appspaceSinglePage,
  type CheckContext,
  instanceName,
  isHttpStatus,
  listResultResource,
  type MethodContext,
  sanitizeId,
  writeListResult,
} from "./_client.ts";

// DELETE /api/v3/visitormanagement/visitors/{visitorId} answers a bare
// boolean per the Visitor Management OpenAPI (DeleteVisitor).
// A visitor that was already gone (404) records result null, alreadyGone true.
const VisitorDeletionSchema = z.object({
  id: z.string(),
  result: z.boolean().nullable(),
  alreadyGone: z.boolean(),
});

const VisitorSchema = z.object({
  id: z.string(),
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  fullName: z.string().optional(),
  email: z.string().optional(),
  visitorType: z.string().optional(),
  customFields: z.array(z.record(z.string(), z.unknown())).optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  visitorRegistrationStatus: z.string().optional(),
  lastVisit: z.record(z.string(), z.unknown()).optional(),
}).passthrough();

const VisitorConfigurationSchema = z.object({
  isVisitorPhotoRequired: z.boolean().optional(),
  isVisitorEmailRequired: z.boolean().optional(),
  isHostPrivacyEnabled: z.boolean().optional(),
  visitorFields: z.array(z.unknown()).optional(),
  visitorPurposes: z.array(z.unknown()).optional(),
  visitorTypes: z.array(z.unknown()).optional(),
  notification: z.record(z.string(), z.unknown()).optional(),
  retentionPolicies: z.unknown().optional(),
}).passthrough();

const InvitationSchema = z.object({
  id: z.string().optional(),
  type: z.string().optional(),
  title: z.string().optional(),
  startAt: z.string().optional(),
  endAt: z.string().optional(),
  hosts: z.array(z.record(z.string(), z.unknown())).optional(),
  visitors: z.array(z.record(z.string(), z.unknown())).optional(),
  resourceIds: z.array(z.string()).optional(),
}).passthrough();

/**
 * Visitor event: the runtime instance of an invitation (when visitors check
 * in and out), as GET /api/v3/visitormanagement/events lists it.
 */
const VisitorEventSchema = z.object({
  id: z.string(),
  type: z.string().nullish(),
  title: z.string().nullish(),
  status: z.string().nullish(),
  startAt: z.string().nullish(),
  endAt: z.string().nullish(),
  invitationId: z.string().nullish(),
  hosts: z.array(z.record(z.string(), z.unknown())).nullish(),
  visitors: z.array(z.record(z.string(), z.unknown())).nullish(),
  resourceIds: z.array(z.string()).nullish(),
}).passthrough();

/**
 * Dry run of createDropInInvitation: the visitor and invitation bodies that
 * would be POSTed. Nothing was sent, so no host was notified.
 */
const DropInPlanSchema = z.object({
  dryRun: z.literal(true),
  visitorRequest: z.object({
    method: z.literal("POST"),
    path: z.string(),
    body: z.record(z.string(), z.unknown()),
  }),
  invitationRequest: z.object({
    method: z.literal("POST"),
    path: z.string(),
    body: z.record(z.string(), z.unknown()),
  }),
  plannedAt: z.string(),
});

/** Dry run of update: the UpdateVisitorPayload PATCH that would be sent. */
const VisitorUpdatePlanSchema = z.object({
  dryRun: z.literal(true),
  method: z.literal("PATCH"),
  path: z.string(),
  body: z.record(z.string(), z.unknown()),
  plannedAt: z.string(),
});

/**
 * Instance name for a visitor: email plus an id suffix. sanitizeId maps
 * '.', '_', '+' and '@' all to '-', so two distinct addresses can sanitize
 * alike; the id suffix keeps them apart.
 */
function visitorName(v: Record<string, unknown>): string {
  return instanceName(v.email ?? v.fullName, v.id);
}

/** A non-empty, trimmed email argument. */
const EmailArg = z.string().trim().min(1, "email must not be empty");

const ListArgs = z.object({
  maxItems: z.number().optional().default(500),
});

const GetArgs = z.object({
  id: z.string().describe("Visitor UUID"),
});

const CreateArgs = z.object({
  firstName: z.string(),
  lastName: z.string(),
  email: EmailArg,
  visitorType: z.string().default("Guest").describe(
    "Visitor type label — free-form string. Defaults to 'Guest'.",
  ),
  customFields: z.array(z.object({
    id: z.string(),
    value: z.string(),
  })).default([]).describe(
    "Custom field values. Field IDs must be pre-configured in /visitormanagement/configurations/me/visitorfields.",
  ),
});

const DeleteArgs = z.object({
  id: z.string().describe("Visitor UUID"),
});

const GetConfigurationArgs = z.object({});

const UpdateArgs = z.object({
  id: z.string().min(1).describe("Visitor UUID"),
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  email: z.string().optional().describe(
    "New email; the API only accepts this when the visitor moves from Unregistered to Registered",
  ),
  visitorType: z.string().optional(),
  photoContentUrl: z.string().optional().describe(
    "Uploaded photo URL; an invalid URL clears the visitor's photo",
  ),
  customFields: z.array(z.object({ id: z.string(), value: z.string() }))
    .optional(),
  dryRun: z.boolean().default(true).describe(
    "Default true: record the exact PATCH in visitorUpdatePlan and send nothing. Pass false to update.",
  ),
});

const CreateDropInInvitationArgs = z.object({
  firstName: z.string(),
  lastName: z.string(),
  email: EmailArg,
  company: z.string().optional(),
  notes: z.string().optional(),
  hostUserId: z.string().optional().describe(
    "Appspace user UUID who hosts the drop-in (receives notification). Optional — omit to test whether an email-only host is accepted.",
  ),
  hostEmail: z.string().describe("Host's email"),
  additionalHosts: z.array(
    z.object({
      userId: z.string().optional(),
      email: z.string(),
    }),
  ).default([]).describe(
    "Extra recipients to notify (e.g. facilitators / front desk). Each gets the same host notification. userId optional.",
  ),
  resourceId: z.string().optional().describe(
    "Optional reservation resource UUID (routes to that resource's Concierges)",
  ),
  durationMinutes: z.number().default(15).describe(
    "Length of the drop-in invitation in minutes",
  ),
  visitorType: z.string().default("Guest"),
  purpose: z.string().default("Visiting"),
  timezone: z.string().default("UTC").describe(
    "IANA timezone for the invitation (e.g. 'America/New_York'). Default 'UTC'.",
  ),
  invitationType: z.enum(["DropIn", "Planned"]).default("DropIn")
    .describe(
      "Invitation type. 'DropIn' is the eventless walk-in (host notified, no arrival/check-in). 'Planned' is a scheduled invitation that generates a check-in-able event.",
    ),
  dryRun: z.boolean().default(true).describe(
    "Default true: record the visitor and invitation bodies in dropInPlan and send nothing (no host is notified). Pass false to create them.",
  ),
});

const ListEventsArgs = z.object({
  startAt: z.string().optional(),
  endAt: z.string().optional(),
  maxItems: z.number().optional().default(500),
});

const CheckinArgs = z.object({
  eventId: z.string(),
  visitorId: z.string(),
});

const CheckoutArgs = z.object({
  eventId: z.string(),
  visitorId: z.string(),
});

/**
 * Find the existing visitor record for an email after a create answered 409.
 * Pages the visitor directory (keyword filter, exact case-insensitive email
 * match) and re-GETs the match so the stored record is the server's, with
 * its id. Throws when no single record can be identified.
 */
async function findExistingVisitor(
  context: MethodContext,
  email: string,
): Promise<Record<string, unknown>> {
  // The visitor list is not in the published OpenAPI, so no paging is
  // assumed: one keyword-filtered read, exact email match below.
  const { items } = await appspaceSinglePage(
    "/api/v3/visitormanagement/visitors",
    context.globalArgs,
    { params: { keyword: email }, maxItems: 5000 },
  );
  const target = email.toLowerCase();
  const matches = items.filter((v) =>
    String(v.email ?? "").toLowerCase() === target &&
    typeof v.id === "string" && v.id !== ""
  );
  if (matches.length !== 1) {
    throw new Error(
      `Appspace answered 409 for visitor ${email}, but ${
        matches.length === 0 ? "no" : "more than one"
      } existing visitor with that email could be identified; nothing was written`,
    );
  }
  return VisitorSchema.parse(
    await appspaceApi(
      `/api/v3/visitormanagement/visitors/${
        encodeURIComponent(matches[0].id as string)
      }`,
      context.globalArgs,
    ),
  );
}

/**
 * Look for an open invitation of `type` that already names this visitor
 * email and host. The invitation list is not in the published OpenAPI, so
 * this is one keyword-filtered read (no paging assumed) matched exactly on
 * the client. An invitation counts as open while its endAt is in the future.
 * A 404/405 from the list (endpoint not available on the tenant) means no
 * convergence check is possible; that is logged and the create proceeds.
 */
async function findOpenInvitation(
  context: MethodContext,
  want: {
    type: string;
    visitorEmail: string;
    hostEmail: string;
    hostUserId?: string;
  },
): Promise<z.infer<typeof InvitationSchema> & { id: string } | null> {
  let items: Array<Record<string, unknown>>;
  try {
    ({ items } = await appspaceSinglePage(
      "/api/v3/visitormanagement/invitations",
      context.globalArgs,
      { params: { keyword: want.visitorEmail } },
    ));
  } catch (e) {
    if (isHttpStatus(e, 404) || isHttpStatus(e, 405)) {
      context.logger.info(
        "WARNING: the invitation list is not available on this tenant; cannot check for an existing open invitation",
      );
      return null;
    }
    throw e;
  }
  const lc = (v: unknown) => String(v ?? "").toLowerCase();
  const now = Date.now();
  for (const raw of items) {
    const inv = InvitationSchema.safeParse(raw);
    if (!inv.success || typeof inv.data.id !== "string" || !inv.data.id) {
      continue;
    }
    const i = inv.data;
    const id: string = inv.data.id;
    if (lc(i.type) !== lc(want.type)) continue;
    const end = i.endAt ? Date.parse(i.endAt) : NaN;
    if (!(end > now)) continue;
    const hasVisitor = (i.visitors ?? []).some((v) =>
      lc(v.email) === lc(want.visitorEmail)
    );
    const hasHost = (i.hosts ?? []).some((h) =>
      lc(h.email) === lc(want.hostEmail) ||
      (want.hostUserId !== undefined && h.userId === want.hostUserId)
    );
    if (hasVisitor && hasHost) return { ...i, id };
  }
  return null;
}

/** Re-fetch a visitor after an event action and write it. */
async function refreshVisitor(context: MethodContext, visitorId: string) {
  const updated = VisitorSchema.parse(
    await appspaceApi(
      `/api/v3/visitormanagement/visitors/${encodeURIComponent(visitorId)}`,
      context.globalArgs,
    ),
  );
  return await context.writeResource("visitor", visitorName(updated), updated);
}

/**
 * `@dougschaefer/appspace-visitor` model — visitor management lifecycle on
 * Appspace Cloud. Covers visitor records (list, get, create, delete),
 * configuration, drop-in invitations (the kiosk walk-in / procurement
 * flow), event listing for a visitor, and check-in / check-out actions.
 * Bare `createVisitor` does NOT trigger host notifications; pair with a
 * DropIn invitation against a host UUID to fire Appspace's configured
 * notification routing (Teams Passport, in-app push, Concierge, email).
 */
export const model = {
  type: "@dougschaefer/appspace-visitor",
  version: "2026.12.14.2",
  globalArguments: AppspaceGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "createDropInInvitation is dry-run by default (records dropInPlan; pass dryRun:false) and a live run reuses an open invitation of the same type for the same visitor and host " +
        "instead of re-notifying; new update method (PATCH UpdateVisitorPayload, dry-run by default); visitor instance names are email plus an id suffix (sanitized emails can collide) " +
        "and an empty email is refused; list, listEvents and the 409 lookup read one page (the visitor lists are not in the published OpenAPI) and flag truncation honestly; " +
        "create and createDropInInvitation recover from a 409 by re-reading the existing visitor (and fail if it cannot be identified) instead of writing an id-less stub; delete treats 404 as already gone; listEvents writes the new visitorEvent spec instead of invitation; checkin sends its required body; the api-reachable check now gates every mutating method; list methods write a listResult record; globalArguments unchanged",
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
    dropInPlan: {
      description:
        "Dry run of createDropInInvitation: the visitor and invitation requests that would be sent (nothing sent, nobody notified)",
      schema: DropInPlanSchema,
      lifetime: "7d",
      garbageCollection: 10,
    },
    visitorUpdatePlan: {
      description:
        "Dry run of update: the UpdateVisitorPayload PATCH that would be sent",
      schema: VisitorUpdatePlanSchema,
      lifetime: "7d",
      garbageCollection: 10,
    },
    visitorEvent: {
      description:
        "Visitor event — the runtime instance of an invitation, carrying check-in/out state",
      schema: VisitorEventSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    visitorDeletion: {
      description: "Result of deleting a visitor",
      schema: VisitorDeletionSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    visitor: {
      description: "Visitor record in the Appspace Visitor Management system",
      schema: VisitorSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    visitorConfiguration: {
      description:
        "Visitor Management configuration for the account — required fields, custom field definitions, visit purposes, types, retention, and notification settings (the rules that drive Teams Passport / push / email routing)",
      schema: VisitorConfigurationSchema,
      lifetime: "1d",
      garbageCollection: 5,
    },
    invitation: {
      description:
        "Visitor invitation — links visitors to hosts/resources and triggers Appspace's notification chain (Teams Passport bot, in-app push, Concierge, email)",
      schema: InvitationSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  checks: {
    "api-reachable": {
      description:
        "Verify the Appspace API is reachable and credentials are valid before executing mutating visitor operations.",
      labels: ["live"],
      appliesTo: [
        "create",
        "createDropInInvitation",
        "update",
        "checkin",
        "checkout",
        "delete",
      ],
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
      description: "Query the visitor list with optional filtering.",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Listing visitors (max {max})", {
          max: args.maxItems,
        });
        // Not in the published OpenAPI, so no paging is assumed: one read,
        // capped at maxItems, truncation judged from the envelope.
        const { items: visitors, truncated } = await appspaceSinglePage(
          "/api/v3/visitormanagement/visitors",
          context.globalArgs,
          { maxItems: args.maxItems },
        );
        context.logger.info("Found {count} visitors", {
          count: visitors.length,
        });
        const handles = [];
        let skipped = 0;
        for (const v of visitors) {
          if (typeof v.id !== "string" || v.id === "") {
            skipped += 1;
            continue;
          }
          const handle = await context.writeResource(
            "visitor",
            visitorName(v),
            v,
          );
          handles.push(handle);
        }
        if (skipped > 0) {
          context.logger.info("WARNING: skipped {n} visitor(s) with no id", {
            n: skipped,
          });
        }
        handles.push(
          await writeListResult(context, "list", {
            count: visitors.length - skipped,
            truncated,
            maxItems: args.maxItems,
          }),
        );
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a specific visitor by ID.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Getting visitor {id}", { id: args.id });
        const v = VisitorSchema.parse(
          await appspaceApi(
            `/api/v3/visitormanagement/visitors/${encodeURIComponent(args.id)}`,
            context.globalArgs,
          ),
        );
        context.logger.info("Read visitor {id}", { id: v.id });
        const handle = await context.writeResource(
          "visitor",
          visitorName(v),
          v,
        );
        return { dataHandles: [handle] };
      },
    },

    create: {
      description:
        "Create a visitor record. Required: firstName, lastName, email, visitorType. customFields must be empty array unless the account has custom visitor fields configured. When the visitor already exists (409) the existing record is re-read and stored. Note: bare visitor creation does NOT trigger the host-notification chain — pair with createDropInInvitation for walk-in workflows.",
      arguments: CreateArgs,
      execute: async (
        args: z.infer<typeof CreateArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Creating visitor {email}", { email: args.email });
        const body = {
          firstName: args.firstName,
          lastName: args.lastName,
          email: args.email,
          visitorType: args.visitorType,
          customFields: args.customFields,
        };
        let created: Record<string, unknown>;
        try {
          created = VisitorSchema.parse(
            await appspaceApi(
              "/api/v3/visitormanagement/visitors",
              context.globalArgs,
              { method: "POST", body },
            ),
          );
          context.logger.info(
            "Created visitor {id}: {name}",
            { id: created.id, name: created.fullName ?? args.email },
          );
        } catch (e) {
          if (!isHttpStatus(e, 409)) throw e;
          context.logger.info(
            "Visitor {email} already exists (409); re-reading the existing record",
            { email: args.email },
          );
          created = await findExistingVisitor(context, args.email);
        }
        const handle = await context.writeResource(
          "visitor",
          visitorName(created),
          created,
        );
        return { dataHandles: [handle] };
      },
    },

    delete: {
      description:
        "Delete a visitor by ID. A visitor that is already gone (404) counts as deleted.",
      arguments: DeleteArgs,
      execute: async (
        args: z.infer<typeof DeleteArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Deleting visitor {id}", { id: args.id });
        let result: boolean | null = null;
        let alreadyGone = false;
        try {
          result = z.boolean().nullable().parse(
            await appspaceApi(
              `/api/v3/visitormanagement/visitors/${
                encodeURIComponent(args.id)
              }`,
              context.globalArgs,
              { method: "DELETE" },
            ),
          );
          context.logger.info("Deleted visitor {id}", { id: args.id });
        } catch (e) {
          if (!isHttpStatus(e, 404)) throw e;
          alreadyGone = true;
          context.logger.info(
            "Visitor {id} not found (404); treating as already deleted",
            { id: args.id },
          );
        }
        const handle = await context.writeResource(
          "visitorDeletion",
          `delete-${sanitizeId(args.id)}`,
          { id: args.id, result, alreadyGone },
        );
        return { dataHandles: [handle] };
      },
    },

    getConfiguration: {
      description:
        "Get the account's Visitor Management configuration — required fields, custom field definitions, visit purposes, visitor types, retention, and the notification config block that controls Teams Passport / Appspace app push / email routing.",
      arguments: GetConfigurationArgs,
      execute: async (
        _args: z.infer<typeof GetConfigurationArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Getting the visitor management configuration");
        const config = await appspaceApi(
          "/api/v3/visitormanagement/configurations/me",
          context.globalArgs,
        ) as Record<string, unknown>;
        context.logger.info("Read the visitor management configuration");
        const handle = await context.writeResource(
          "visitorConfiguration",
          "current",
          config,
        );
        return { dataHandles: [handle] };
      },
    },

    update: {
      description:
        "Update a visitor (PATCH /api/v3/visitormanagement/visitors/{visitorId}, UpdateVisitorPayload). Dry-run by default: records the exact PATCH in visitorUpdatePlan; pass dryRun:false to send. Only the fields passed are sent.",
      arguments: UpdateArgs,
      execute: async (
        args: z.infer<typeof UpdateArgs>,
        context: MethodContext,
      ) => {
        const dryRun = args.dryRun !== false;
        context.logger.info("Updating visitor {id} (dryRun={dryRun})", {
          id: args.id,
          dryRun,
        });
        // UpdateVisitorPayload: customFields, email, firstName, lastName,
        // photoContentUrl, visitorType; all optional.
        const body: Record<string, unknown> = {};
        if (args.firstName !== undefined) body.firstName = args.firstName;
        if (args.lastName !== undefined) body.lastName = args.lastName;
        if (args.email !== undefined) body.email = args.email;
        if (args.visitorType !== undefined) {
          body.visitorType = args.visitorType;
        }
        if (args.photoContentUrl !== undefined) {
          body.photoContentUrl = args.photoContentUrl;
        }
        if (args.customFields !== undefined) {
          body.customFields = args.customFields;
        }
        if (Object.keys(body).length === 0) {
          throw new Error(
            "update needs at least one field to change (firstName, lastName, email, visitorType, photoContentUrl, customFields)",
          );
        }
        const path = `/api/v3/visitormanagement/visitors/${
          encodeURIComponent(args.id)
        }`;
        if (dryRun) {
          context.logger.info(
            "Dry run: would PATCH {path} with {n} field(s); nothing sent",
            { path, n: Object.keys(body).length },
          );
          const handle = await context.writeResource(
            "visitorUpdatePlan",
            `update-${sanitizeId(args.id)}`,
            {
              dryRun: true,
              method: "PATCH",
              path,
              body,
              plannedAt: new Date().toISOString(),
            },
          );
          return { dataHandles: [handle] };
        }
        const updated = VisitorSchema.parse(
          await appspaceApi(path, context.globalArgs, {
            method: "PATCH",
            body,
          }),
        );
        context.logger.info("Updated visitor {id}", { id: updated.id });
        const handle = await context.writeResource(
          "visitor",
          visitorName(updated),
          updated,
        );
        return { dataHandles: [handle] };
      },
    },

    createDropInInvitation: {
      description:
        "Create a walk-in visitor + DropIn invitation in a single call. Mirrors the kiosk's `visitorsKioskCreateDropin` flow: creates the visitor record (re-reading it when it already exists), then POSTs an invitation tied to the host. Appspace's configured Notifications fan out from there, so a live run notifies real people. Dry-run by default: records both request bodies in dropInPlan and sends nothing. A live run first looks for an open invitation of the same type for the same visitor email and host and, if one exists, records it instead of posting (and notifying) again.",
      arguments: CreateDropInInvitationArgs,
      execute: async (
        args: z.infer<typeof CreateDropInInvitationArgs>,
        context: MethodContext,
      ) => {
        const dryRun = args.dryRun !== false;
        context.logger.info(
          "Creating {type} invitation for {email}, host {host} (dryRun={dryRun})",
          {
            type: args.invitationType,
            email: args.email,
            host: args.hostEmail,
            dryRun,
          },
        );
        const visitorBody = {
          firstName: args.firstName,
          lastName: args.lastName,
          email: args.email,
          visitorType: args.visitorType,
          customFields: [],
        };
        const fullName = `${args.firstName} ${args.lastName}`.trim();
        const titleSuffix = args.company ? ` — ${args.company}` : "";
        const noteParts: string[] = [];
        if (args.notes) noteParts.push(args.notes);
        noteParts.push("Submitted as walk-in.");
        noteParts.push(`Visitor email: ${args.email}`);
        if (args.company) noteParts.push(`Company: ${args.company}`);
        const startAt = new Date();
        startAt.setSeconds(0, 0);
        const endAt = new Date(
          startAt.getTime() + args.durationMinutes * 60 * 1000,
        );
        // A host entry carries userId when known; email-only is allowed so
        // facilitators can be added without looking up each UUID.
        const toHost = (userId: string | undefined, email: string) =>
          userId ? { userId, email } : { email };
        const hosts = [
          toHost(args.hostUserId, args.hostEmail),
          ...args.additionalHosts.map((h) => toHost(h.userId, h.email)),
        ];
        const inviteFields = {
          type: args.invitationType,
          title: `Walk-in: ${fullName}${titleSuffix}`,
          notes: noteParts.join("\n"),
          purpose: args.purpose,
          hosts,
          resourceIds: args.resourceId ? [args.resourceId] : [],
          startAt: startAt.toISOString(),
          endAt: endAt.toISOString(),
          startTimeZone: args.timezone,
          endTimeZone: args.timezone,
          isAllDay: false,
        };

        if (dryRun) {
          context.logger.info(
            "Dry run: would create visitor {email} and a {type} invitation for host {host}; nothing sent, nobody notified",
            {
              email: args.email,
              type: args.invitationType,
              host: args.hostEmail,
            },
          );
          const handle = await context.writeResource(
            "dropInPlan",
            instanceName(`${args.email}-${args.invitationType}`, ""),
            {
              dryRun: true,
              visitorRequest: {
                method: "POST",
                path: "/api/v3/visitormanagement/visitors",
                body: visitorBody,
              },
              invitationRequest: {
                method: "POST",
                path: "/api/v3/visitormanagement/invitations",
                // The live body carries the created visitor record here.
                body: { ...inviteFields, visitors: [visitorBody] },
              },
              plannedAt: new Date().toISOString(),
            },
          );
          return { dataHandles: [handle] };
        }

        // Converge: an open invitation of this type for this visitor and
        // host already exists, so posting again would only re-notify.
        const existing = await findOpenInvitation(context, {
          type: args.invitationType,
          visitorEmail: args.email,
          hostEmail: args.hostEmail,
          hostUserId: args.hostUserId,
        });
        if (existing) {
          context.logger.info(
            "An open {type} invitation {id} for {email} and host {host} already exists; not posting again",
            {
              type: args.invitationType,
              id: existing.id,
              email: args.email,
              host: args.hostEmail,
            },
          );
          const handle = await context.writeResource(
            "invitation",
            instanceName(`${args.email}-dropin`, existing.id),
            existing,
          );
          return { dataHandles: [handle] };
        }

        // Step 1: Create the visitor (or re-read the existing one on 409)
        let visitor: Record<string, unknown>;
        try {
          visitor = VisitorSchema.parse(
            await appspaceApi(
              "/api/v3/visitormanagement/visitors",
              context.globalArgs,
              { method: "POST", body: visitorBody },
            ),
          );
        } catch (e) {
          if (!isHttpStatus(e, 409)) throw e;
          context.logger.info(
            "Visitor {email} already exists (409); re-reading the existing record",
            { email: args.email },
          );
          visitor = await findExistingVisitor(context, args.email);
        }

        // Step 2: Create the invitation (this fires the notifications)
        const invite = InvitationSchema.parse(
          await appspaceApi(
            "/api/v3/visitormanagement/invitations",
            context.globalArgs,
            {
              method: "POST",
              body: { ...inviteFields, visitors: [visitor] },
            },
          ) ?? {},
        );
        if (typeof invite.id !== "string" || !invite.id) {
          throw new Error(
            `Appspace accepted the ${args.invitationType} invitation for ${args.email} but returned no invitation id, so nothing was recorded. ` +
              `Host notifications may already have fired; check the visitor's invitations in Appspace before retrying. ` +
              `Response: ${JSON.stringify(invite).slice(0, 300)}`,
          );
        }
        context.logger.info(
          "Created {type} invitation {id} for {email}, host {host}",
          {
            type: args.invitationType,
            id: invite.id,
            email: args.email,
            host: args.hostEmail,
          },
        );
        const visitorHandle = await context.writeResource(
          "visitor",
          visitorName(visitor),
          visitor,
        );
        const inviteHandle = await context.writeResource(
          "invitation",
          instanceName(`${args.email}-dropin`, invite.id),
          invite,
        );
        return { dataHandles: [visitorHandle, inviteHandle] };
      },
    },

    listEvents: {
      description:
        "Query visitor events (the runtime instances of invitations — when visitors are actually checking in/out). Writes visitorEvent records.",
      arguments: ListEventsArgs,
      execute: async (
        args: z.infer<typeof ListEventsArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Listing visitor events (max {max})", {
          max: args.maxItems,
        });
        const params: Record<string, string> = {};
        if (args.startAt) params.startAt = args.startAt;
        if (args.endAt) params.endAt = args.endAt;

        // The event list is not in the published OpenAPI; no paging assumed.
        const { items: events, truncated } = await appspaceSinglePage(
          "/api/v3/visitormanagement/events",
          context.globalArgs,
          { params, maxItems: args.maxItems },
        );
        const handles = [];
        let skipped = 0;
        for (const e of events) {
          if (typeof e.id !== "string" || e.id === "") {
            skipped += 1;
            continue;
          }
          const handle = await context.writeResource(
            "visitorEvent",
            sanitizeId(e.id),
            e,
          );
          handles.push(handle);
        }
        if (skipped > 0) {
          context.logger.info(
            "WARNING: skipped {n} visitor event(s) with no id",
            { n: skipped },
          );
        }
        handles.push(
          await writeListResult(context, "listEvents", {
            count: events.length - skipped,
            truncated,
            maxItems: args.maxItems,
          }),
        );
        context.logger.info("Found {count} visitor events{more}", {
          count: events.length - skipped,
          more: truncated ? " (truncated)" : "",
        });
        return { dataHandles: handles };
      },
    },

    checkin: {
      description: "Check a visitor in to an event.",
      arguments: CheckinArgs,
      execute: async (
        args: z.infer<typeof CheckinArgs>,
        context: MethodContext,
      ) => {
        context.logger.info("Checking visitor {visitor} in to event {event}", {
          visitor: args.visitorId,
          event: args.eventId,
        });
        // VisitorCheckInPayload: body required, resourceId optional.
        await appspaceApi(
          `/api/v3/visitormanagement/events/${
            encodeURIComponent(args.eventId)
          }/visitors/${encodeURIComponent(args.visitorId)}/checkin`,
          context.globalArgs,
          { method: "POST", body: {} },
        );
        context.logger.info("Checked visitor {visitor} in to event {event}", {
          visitor: args.visitorId,
          event: args.eventId,
        });
        const handle = await refreshVisitor(context, args.visitorId);
        return { dataHandles: [handle] };
      },
    },

    checkout: {
      description: "Check a visitor out of an event.",
      arguments: CheckoutArgs,
      execute: async (
        args: z.infer<typeof CheckoutArgs>,
        context: MethodContext,
      ) => {
        context.logger.info(
          "Checking visitor {visitor} out of event {event}",
          { visitor: args.visitorId, event: args.eventId },
        );
        await appspaceApi(
          `/api/v3/visitormanagement/events/${
            encodeURIComponent(args.eventId)
          }/visitors/${encodeURIComponent(args.visitorId)}/checkout`,
          context.globalArgs,
          { method: "POST" },
        );
        context.logger.info(
          "Checked visitor {visitor} out of event {event}",
          { visitor: args.visitorId, event: args.eventId },
        );
        const handle = await refreshVisitor(context, args.visitorId);
        return { dataHandles: [handle] };
      },
    },
  },
};
