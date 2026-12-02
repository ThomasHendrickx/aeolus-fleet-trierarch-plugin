/**
 * The trierarch plugin's API: one tRPC router, which the console's server
 * calls with the console's session cookie, as squadrons' (decision 0030).
 * Every procedure but the installation's is the operator's: the cookie must
 * be a signed-in console session of a fleet at the fleet's URL, and the
 * procedure works on that fleet. A fleet the trierarch plugin does not serve
 * (switched off) gets only `connection.status`; only `connection` works
 * before the trierarch plugin is connected to the fleet. The installation
 * procedures take the installation token instead (decision 0021). A change
 * of a fleet's MCP or guard configuration also needs the console's Origin.
 */
import { timingSafeEqual } from 'node:crypto';

import { crewLineSchema, harnessSchema, idempotencyKeySchema, idSchema, modelSchema, shipHandleSchema, trierarchReportDetailsSchema, type FleetId, type ScopeName } from '@aeolus-fleet/common';
import { initTRPC, TRPCError } from '@trpc/server';
import { z } from 'zod';

import type { Connect } from '../../core/connection/connect.js';
import type { ReadConnection } from '../../core/connection/read-connection.js';
import { OVERSIGHT_GRACE_MAX_SECONDS, OVERSIGHT_GRACE_MIN_SECONDS } from '../../core/guard/guard-configuration.js';
import type { ManageGuardConfiguration } from '../../core/guard/manage-guard-configuration.js';
import { GUARD_SCOPE } from '../../core/scopes/plugin-scopes.js';
import type { InstallationConnect } from '../../core/installation/installation-connect.js';
import type { DeleteFleet } from '../../core/installation/delete-fleet.js';
import type { InstallationMode } from '../../core/installation/ports.js';
import type { ReadFleet } from '../../core/installation/read-fleet.js';
import type { IsServed } from '../../core/installation/served.js';
import type { SetFleetEnabled } from '../../core/installation/set-fleet-enabled.js';
import type { CheckCrewSettings } from '../../core/assignment/check-crew-settings.js';
import type { JoinMachine } from '../../core/machines/join-machine.js';
import { SETUP_HARNESSES } from '../../core/machines/setup-line.js';
import type { MakeNewSetupLine } from '../../core/machines/new-setup-line.js';
import type { ListMachines } from '../../core/machines/list-machines.js';
import type { ReadMcpConfiguration } from '../../core/mcp-configuration/read-mcp-configuration.js';
import type { ReplaceMcpConfiguration } from '../../core/mcp-configuration/replace-mcp-configuration.js';
import type { ListEnabledModels } from '../../core/models/list-enabled-models.js';
import type { SetModelEnabled } from '../../core/models/set-model-enabled.js';
import type { AuthenticateOperator } from '../../core/operator/authenticate-operator.js';
import { TOKEN_KINDS, type ReadTokenUsage, type SeriesAmounts } from '../../core/usage/read-token-usage.js';
import type { ReadSubscriptionWindows } from '../../core/usage/read-subscription-windows.js';
import type { ReadUsageValues } from '../../core/usage/read-usage-values.js';
import type { WindowsChartKey } from '../../core/usage/subscription-windows.js';
import { USAGE_BREAKDOWNS, USAGE_MEASURES } from '../../core/usage/token-usage.js';
import type { UsageValue } from '../../core/usage/usage-values.js';

export interface Context {
  /** The Cookie header the console's server forwarded. */
  cookie: string | undefined;
  /** The Origin header the console's server forwarded: the browser's, which the fleet checks on a change made with the cookie. */
  origin: string | undefined;
  /** The configured Origin for changes to a fleet's MCP or guard configuration. */
  consoleOrigin: string;
  authenticateOperator: AuthenticateOperator;
  /** Whether the trierarch plugin is connected to the fleet. */
  isConnected: (fleetId: FleetId) => Promise<boolean>;
  isServed: IsServed;
  /** The fleet's connection as the trierarch plugin holds it, without asking the fleet: what a fleet that is off reads. */
  heldConnection: ReadConnection;
  /** The installation token header the caller sent, if any. */
  installationTokenSent: string | undefined;
  installation: { mode: InstallationMode; token: string | undefined };
  installationConnect: InstallationConnect;
  setFleetEnabled: SetFleetEnabled;
  readFleet: ReadFleet;
  deleteFleet: DeleteFleet;
  readConnection: ReadConnection;
  connect: Connect;
  joinMachine: JoinMachine;
  newSetupLine: MakeNewSetupLine;
  listMachines: ListMachines;
  checkCrewSettings: CheckCrewSettings;
  listEnabledModels: ListEnabledModels;
  setModelEnabled: SetModelEnabled;
  guard: ManageGuardConfiguration;
  readMcpConfiguration: ReadMcpConfiguration;
  replaceMcpConfiguration: ReplaceMcpConfiguration;
  readTokenUsage: ReadTokenUsage;
  readUsageValues: ReadUsageValues;
  readSubscriptionWindows: ReadSubscriptionWindows;
}

/** What a caller reads of a failure: nothing of it, so no crew token, secret or query ever leaves; the log holds it whole. */
export const INTERNAL_ERROR_MESSAGE = 'Internal error';

const t = initTRPC.context<Context>().create({
  isDev: false,
  errorFormatter: ({ shape, error }) => (error.code === 'INTERNAL_SERVER_ERROR' ? { ...shape, message: INTERNAL_ERROR_MESSAGE } : shape),
});

const operatorProcedure = t.procedure.use(async ({ ctx, next }) => {
  const operator = await ctx.authenticateOperator(ctx.cookie);
  if (!operator.isOk) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: operator.error.message });
  }
  return next({ ctx: { fleetId: operator.value.fleetId, kind: operator.value.kind, accountId: operator.value.accountId ?? null, scopes: operator.value.scopes } });
});

/**
 * What changes the fleet needs the session's ship to hold fleet:manage: the
 * operator does, a viewer session (fleet:read only, decision 0022) does not,
 * so it is served reads only. Checked before the input is read.
 */
function managing(procedure: typeof operatorProcedure) {
  return procedure.use(({ ctx, next }) => {
    if (!ctx.scopes.includes('fleet:manage')) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Needs fleet:manage: a viewer session only reads' });
    }
    return next();
  });
}

function withScope(procedure: typeof operatorProcedure, scope: ScopeName) {
  return procedure.use(({ ctx, next }) => {
    if (!ctx.scopes.includes(scope)) {
      throw new TRPCError({ code: 'FORBIDDEN', message: `Needs ${scope}` });
    }
    return next();
  });
}

/** Whether the token sent is the installation token, compared in constant time. */
function isInstallationToken(sent: string | undefined, token: string): boolean {
  const expected = Buffer.from(token);
  const given = Buffer.from(sent ?? '');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * The installation's procedures (decision 0021): with no installation token
 * configured they do not exist (NOT_FOUND); with one, the caller presents it
 * in `x-aeolus-installation-token` or is refused (UNAUTHORIZED).
 */
const installationProcedure = t.procedure.use(async ({ ctx, next }) => {
  if (ctx.installation.mode === 'open' || ctx.installation.token === undefined) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'No such procedure' });
  }
  if (!isInstallationToken(ctx.installationTokenSent, ctx.installation.token)) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'The installation token is missing or wrong' });
  }
  return next();
});

/** The operator's procedures that need the trierarch plugin to serve their fleet: while it is off, FORBIDDEN. */
const servedProcedure = operatorProcedure.use(async ({ ctx, next }) => {
  if (!(await ctx.isServed(ctx.fleetId))) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'The trierarch plugin is off for this fleet' });
  }
  return next();
});

/** The operator's procedures that need the trierarch plugin connected to their fleet: until then, PRECONDITION_FAILED. */
const connectedProcedure = servedProcedure.use(async ({ ctx, next }) => {
  if (!(await ctx.isConnected(ctx.fleetId))) {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'The trierarch plugin is not connected to this fleet: connect it in the console' });
  }
  return next();
});

/**
 * A change that must come from the console itself, as the fleet checks its
 * own console's: the forwarded Origin is exactly the configured console
 * origin, or FORBIDDEN before the input is read or anything written.
 */
function fromTheConsole(procedure: typeof operatorProcedure, configuration = 'MCP') {
  return procedure.use(({ ctx, next }) => {
    if (ctx.origin !== ctx.consoleOrigin) {
      throw new TRPCError({ code: 'FORBIDDEN', message: `Needs the console's Origin: a change of the ${configuration} configuration comes only from the console` });
    }
    return next();
  });
}

/** The refusals of connecting, as the API states them. */
const CONNECT_CODES = {
  ALREADY_CONNECTED: 'CONFLICT',
  SECRET_REFUSED: 'BAD_REQUEST',
  OTHER_FLEET: 'BAD_REQUEST',
  MISSING_SCOPES: 'BAD_REQUEST',
} as const satisfies Record<string, TRPCError['code']>;

/** The refusals of joining a machine, as the API states them. */
const JOIN_CODES = {
  NEEDS_SCOPE: 'FORBIDDEN',
  NOT_CONNECTED: 'PRECONDITION_FAILED',
  NAME_TAKEN: 'CONFLICT',
  FLEET_UNAVAILABLE: 'BAD_GATEWAY',
  INVALID_SETUP_OPTION: 'BAD_REQUEST',
} as const satisfies Record<string, TRPCError['code']>;

/** The refusals of a new setup line, as the API states them: the fleet's refusal of the operator is theirs to read. */
const NEW_SETUP_LINE_CODES = {
  NOT_CONNECTED: 'PRECONDITION_FAILED',
  NOT_A_MACHINE: 'NOT_FOUND',
  FLEET_REFUSED: 'FORBIDDEN',
  FLEET_UNAVAILABLE: 'BAD_GATEWAY',
  INVALID_SETUP_OPTION: 'BAD_REQUEST',
} as const satisfies Record<string, TRPCError['code']>;

/** The refusals of reading the fleet (listing the machines, checking settings), as the API states them. */
const LIST_CODES = {
  NOT_CONNECTED: 'PRECONDITION_FAILED',
  FLEET_UNAVAILABLE: 'BAD_GATEWAY',
} as const satisfies Record<string, TRPCError['code']>;

/** The refusals of reading usage, as the API states them. */
const USAGE_CODES = {
  INVALID_RANGE: 'BAD_REQUEST',
  NOT_CONNECTED: 'PRECONDITION_FAILED',
  FLEET_UNAVAILABLE: 'BAD_GATEWAY',
} as const satisfies Record<string, TRPCError['code']>;

/** The API codes for refusals shared by MCP and guard configuration replacement. */
const REPLACE_CONFIGURATION_CODES = {
  VERSION_CONFLICT: 'CONFLICT',
  INVALID_CONFIGURATION: 'BAD_REQUEST',
} as const satisfies Record<string, TRPCError['code']>;

/** A server of a fleet's MCP configuration, as the API reads and takes it. */
const mcpServerSchema = z.strictObject({
  name: z.string(),
  url: z.string(),
  tools: z.array(z.string()),
  credential: z.strictObject({ secret: z.string(), header: z.string() }).optional(),
});

const guardRepositorySchema = z.strictObject({ repository: z.string(), folder: z.string(), access: z.enum(['public', 'private']) });
const guardCatalogueOutputSchema = z.object({
  version: z.int().nonnegative(),
  repositories: z.array(guardRepositorySchema.extend({ readCommit: z.string().nullable() })),
  floor: z.array(z.string()),
  oversightGraceSeconds: z.int(),
  sets: z.array(z.object({ name: z.string(), repository: z.string(), commit: z.string(), file: z.string(), rulesCount: z.int().nonnegative() })),
  errors: z.array(z.object({ repository: z.string(), file: z.string().optional(), reason: z.string() })),
  conflicts: z.array(z.object({ name: z.string(), repositories: z.array(z.string()) })),
});

/** A fleet's MCP configuration as `mcp.get` answers it: secret names, never a value. */
const mcpConfigurationOutputSchema = z.object({ version: z.int().nonnegative(), servers: z.array(mcpServerSchema), secrets: z.array(z.string()) });

/** The refusals of deleting a fleet, as the installation API states them. */
const DELETE_CODES = {
  REQUEST_ID_USED: 'CONFLICT',
  FLEET_UNAVAILABLE: 'BAD_GATEWAY',
} as const satisfies Record<string, TRPCError['code']>;

/** The connection as the console reads it: whether the trierarch plugin serves the fleet, and its connection. */
const connectionStatusOutputSchema = z.object({
  enabled: z.boolean(),
  state: z.enum(['not-connected', 'connected']),
  ship: z.object({ shipId: z.string(), name: z.string() }).nullable(),
  lastShipId: z.string().nullable(),
});

/** What checking crew settings answers: a trierarch fits, none takes them (naming the settings field at fault), or none has room now. */
export const checkedSettingsOutputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('fits') }),
  z.object({ kind: z.literal('refused'), field: z.string(), reason: z.string() }),
  z.object({ kind: z.literal('noRoom'), reason: z.string() }),
]);

/** The most paths or git URLs one join names, and the longest one. */
const JOIN_REPOSITORIES_MAX = 100;
const JOIN_REPOSITORY_MAX_LENGTH = 2048;

/** One path or git URL of a join: its length only. What the trierarch can read is the domain's rule (checkedSetupOptions). */
const joinRepositorySchema = z.string().max(JOIN_REPOSITORY_MAX_LENGTH);

/** What a join takes: the machine's name, and the optional harness and repository options that become the line's flags. */
export const joinMachineInputSchema = z.strictObject({
  name: shipHandleSchema,
  service: z.enum(['yes', 'no']).optional(),
  maxShips: z.number().int().positive().optional(),
  maxRunning: z.number().int().positive().optional(),
  folders: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('list'), entries: z.array(z.strictObject({ name: z.string().min(1), path: joinRepositorySchema.min(1) })).max(JOIN_REPOSITORIES_MAX) }),
    z.strictObject({ kind: z.literal('none') }),
  ]).optional(),
  harnesses: z.array(z.enum(SETUP_HARNESSES)).max(SETUP_HARNESSES.length).optional(),
  unattended: z.array(z.enum(SETUP_HARNESSES)).max(SETUP_HARNESSES.length).optional(),
  repositories: z
    .discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('list'), entries: z.array(joinRepositorySchema).max(JOIN_REPOSITORIES_MAX) }),
      z.strictObject({ kind: z.literal('folder'), path: joinRepositorySchema.min(1) }),
      z.strictObject({ kind: z.literal('none') }),
    ])
    .optional(),
});

/** A joined machine: its trierarch's ship, its starting prompt (decision 0019) and its setup line, each shown once. */
export const joinedMachineOutputSchema = z.object({
  shipId: idSchema('ship'),
  name: z.string(),
  prompt: z.string(),
  crewLines: z.array(crewLineSchema),
  secret: z.string(),
  setupLine: z.string(),
});

/** A machine as the console reads it (ISO 8601 in UTC): its trierarch's ship, its last report and the details it reported. */
export const machineOutputSchema = z.object({
  shipId: idSchema('ship'),
  name: z.string(),
  status: z.enum(['awaitingCrew', 'crewed']),
  lastSeenAt: z.iso.datetime().nullable(),
  /** Its trierarch's last seen is older than the threshold: it gets no new requests, and keeps those it holds. */
  isSilent: z.boolean(),
  report: z.object({ state: z.string(), note: z.string().nullable(), reportedAt: z.iso.datetime() }).nullable(),
  details: trierarchReportDetailsSchema.nullable(),
});

/** The longest cursor a page of values answers: a token count and a value. */
const USAGE_CURSOR_MAX_LENGTH = 1024;

/** The most values one filter narrows to: more than a filter menu offers. */
const USAGE_FILTER_MAX_VALUES = 100;

/** The values usage is narrowed to, per breakdown; a null login is "not reported". */
const usageFiltersSchema = z.strictObject({
  machineShipIds: z.array(idSchema('ship')).max(USAGE_FILTER_MAX_VALUES).optional(),
  harnesses: z.array(harnessSchema).max(USAGE_FILTER_MAX_VALUES).optional(),
  models: z.array(modelSchema).max(USAGE_FILTER_MAX_VALUES).optional(),
  shipIds: z.array(idSchema('ship')).max(USAGE_FILTER_MAX_VALUES).optional(),
  logins: z.array(z.string().min(1).nullable()).max(USAGE_FILTER_MAX_VALUES).optional(),
});

const tokenCountsSchema = z.object({ input: z.number(), output: z.number(), cacheRead: z.number(), cacheWrite: z.number() });

/** A series' tokens per kind, with its estimated cost and its tokens not priced added up over the kinds it holds. */
const seriesAmountsSchema = z.object({ tokens: tokenCountsSchema, estimatedCostUsd: z.number(), unpricedTokens: z.number() });

/** Token usage as the Usage page reads it (ISO 8601 in UTC): its series named and largest first, each bucket holding usage, and the range's totals. */
export const tokenUsageOutputSchema = z.object({
  grain: z.enum(['hour', 'day']),
  series: z.array(
    z.object({
      key: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('value'), value: z.string().nullable() }),
        z.object({ kind: z.literal('other') }),
        z.object({ kind: z.literal('all') }),
        z.object({ kind: z.literal('tokenKind'), tokenKind: z.enum(TOKEN_KINDS) }),
      ]),
      name: z.string().nullable(),
      amounts: seriesAmountsSchema,
    }),
  ),
  buckets: z.array(z.object({ at: z.iso.datetime(), amounts: z.array(seriesAmountsSchema.extend({ series: z.int().nonnegative() })) })),
  totals: seriesAmountsSchema,
  unpricedModels: z.array(z.string()),
});

/** Where a page of usage values left off, as the caller passes it back: the last value and its tokens. */
const usageValueCursorSchema = z.strictObject({ tokens: z.number().nonnegative(), value: z.string().nullable() });

/** Where a page of subscription windows left off: its last machine and harness. */
const windowsCursorSchema = z.strictObject({ machineShipId: idSchema('ship'), harness: z.string().min(1) });

/** A page's cursor as the caller passes it back: the place it left off, opaque. */
function encodeCursor(after: UsageValue | WindowsChartKey): string {
  return Buffer.from(JSON.stringify(after)).toString('base64url');
}

/** The place a page left off, from its cursor, or undefined for any text no page answered. */
function decodeCursor<T>(cursor: string, schema: z.ZodType<T>): T | undefined {
  try {
    const parsed = schema.safeParse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
    return parsed.success ? parsed.data : undefined;
  } catch {
    // Not JSON: not a cursor this API gave.
    return undefined;
  }
}

/** One machine and harness with its windows' readings (ISO 8601 in UTC), the machine named; null for one the fleet does not know. */
const windowsChartOutputSchema = z.object({
  machineShipId: idSchema('ship'),
  machineName: z.string().nullable(),
  harness: z.string(),
  windows: z.array(z.object({ windowMinutes: z.int().positive(), readings: z.array(z.object({ readAt: z.iso.datetime(), usedPercent: z.number(), resetsAt: z.iso.datetime() })) })),
});

/** A bucket's amounts as the API answers them. */
function amountsOutput(amount: SeriesAmounts & { series: number }) {
  return { series: amount.series, tokens: amount.tokens, estimatedCostUsd: amount.estimatedCostUsd, unpricedTokens: amount.unpricedTokens };
}

export const trierarchPluginRouter = t.router({
  connection: t.router({
    /** Whether the trierarch plugin is connected to the operator's fleet, as which ship, and the ship it was last connected as. */
    status: operatorProcedure.output(connectionStatusOutputSchema).query(async ({ ctx }) => {
      // A fleet that is off is read from what the trierarch plugin holds: it asks its fleet nothing then.
      const isServed = await ctx.isServed(ctx.fleetId);
      const connection = isServed ? await ctx.readConnection(ctx.fleetId) : await ctx.heldConnection(ctx.fleetId);
      return { enabled: isServed, ...connection };
    }),
    /**
     * Connects the trierarch plugin with its ship's secret, which the
     * console's server hands over server to server: it registers with it and
     * keeps only the crew token. Only while not connected, and while the
     * trierarch plugin serves the fleet.
     */
    connect: managing(servedProcedure)
      .input(z.object({ shipId: idSchema('ship'), secret: z.string().min(1) }))
      .output(connectionStatusOutputSchema)
      .mutation(async ({ ctx, input }) => {
        const connected = await ctx.connect({ operatorFleetId: ctx.fleetId, ...input });
        if (!connected.isOk) {
          throw new TRPCError({ code: CONNECT_CODES[connected.error.kind], message: connected.error.message });
        }
        // Answered as connection.status answers: connect works only while the trierarch plugin serves the fleet.
        return { enabled: true, ...connected.value };
      }),
  }),
  machines: t.router({
    /** Brings a machine into the fleet: commissions its trierarch's ship and answers its starting prompt and setup line, once. */
    join: connectedProcedure
      .input(joinMachineInputSchema)
      .output(joinedMachineOutputSchema)
      .mutation(async ({ ctx, input }) => {
        const joined = await ctx.joinMachine({ fleetId: ctx.fleetId, name: input.name, actor: { kind: ctx.kind, scopes: ctx.scopes }, options: { harnesses: input.harnesses, unattended: input.unattended, repositories: input.repositories, folders: input.folders, maxShips: input.maxShips, maxRunning: input.maxRunning, service: input.service } });
        if (!joined.isOk) {
          throw new TRPCError({ code: JOIN_CODES[joined.error.kind], message: joined.error.message });
        }
        return joined.value;
      }),
    /**
     * A machine's new setup line, once (aeolus-fleet#1239): a crewed machine's
     * ship is released, then gets a new starting prompt, both as the operator
     * with the forwarded session and Origin, so the operator's own rights
     * decide. The old line stops working.
     */
    newSetupLine: connectedProcedure
      .input(z.strictObject({ shipId: idSchema('ship') }))
      .output(z.object({ shipId: idSchema('ship'), setupLine: z.string() }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.cookie === undefined) {
          throw new TRPCError({ code: 'UNAUTHORIZED', message: 'No signed-in console session' });
        }
        const line = await ctx.newSetupLine({ fleetId: ctx.fleetId, shipId: input.shipId, session: { cookie: ctx.cookie, origin: ctx.origin } });
        if (!line.isOk) {
          throw new TRPCError({ code: NEW_SETUP_LINE_CODES[line.error.kind], message: line.error.message });
        }
        return line.value;
      }),
    /** The fleet's machines, each with its trierarch's last report and details, read from the fleet. */
    list: connectedProcedure.output(z.array(machineOutputSchema)).query(async ({ ctx }) => {
      const listed = await ctx.listMachines(ctx.fleetId);
      if (!listed.isOk) {
        throw new TRPCError({ code: LIST_CODES[listed.error.kind], message: listed.error.message });
      }
      return listed.value.map((machine) => ({
        ...machine,
        lastSeenAt: machine.lastSeenAt?.toISOString() ?? null,
        report: machine.report && { ...machine.report, reportedAt: machine.report.reportedAt.toISOString() },
      }));
    }),
  }),
  requests: t.router({
    /**
     * Whether crew settings would be placed now, by assignment's rules, before
     * the console requests a crew with them (#245). It writes nothing.
     */
    check: connectedProcedure
      .input(z.object({ settings: z.unknown() }))
      .output(checkedSettingsOutputSchema)
      .query(async ({ ctx, input }) => {
        const checked = await ctx.checkCrewSettings(ctx.fleetId, input.settings);
        if (!checked.isOk) {
          throw new TRPCError({ code: LIST_CODES[checked.error.kind], message: checked.error.message });
        }
        return checked.value;
      }),
  }),
  models: t.router({
    /** The fleet's enabled models by id (model governance, M6): every signed-in session's, viewer included; none is no rule. */
    list: connectedProcedure.output(z.array(z.string())).query(({ ctx }) => ctx.listEnabledModels(ctx.fleetId)),
    /** Enables a model by its exact id and answers the fleet's enabled models; the next assignment pass places by them. */
    enable: managing(connectedProcedure)
      .input(z.strictObject({ model: modelSchema }))
      .output(z.array(z.string()))
      .mutation(({ ctx, input }) => ctx.setModelEnabled({ fleetId: ctx.fleetId, model: input.model, isEnabled: true })),
    /** Disables a model by its exact id and answers the fleet's enabled models; crews already running keep their model. */
    disable: managing(connectedProcedure)
      .input(z.strictObject({ model: modelSchema }))
      .output(z.array(z.string()))
      .mutation(({ ctx, input }) => ctx.setModelEnabled({ fleetId: ctx.fleetId, model: input.model, isEnabled: false })),
  }),
  guard: t.router({
    get: withScope(servedProcedure, 'fleet:read')
      .output(guardCatalogueOutputSchema)
      .query(async ({ ctx }) => {
        const catalogue = await ctx.guard.get(ctx.fleetId).catch(() => undefined);
        if (catalogue === undefined) {
          throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'The guard catalogue could not be read' });
        }
        return {
          version: catalogue.version,
          repositories: catalogue.repositories.map(({ repository, folder, access, readCommit }) => ({ repository, folder, access, readCommit })),
          floor: [...catalogue.floor],
          oversightGraceSeconds: catalogue.oversightGraceSeconds,
          sets: [...catalogue.sets],
          errors: [...catalogue.errors],
          conflicts: catalogue.conflicts.map(({ name, repositories }) => ({ name, repositories: [...repositories] })),
        };
      }),
    update: fromTheConsole(withScope(servedProcedure, GUARD_SCOPE), 'guard')
      .input(z.strictObject({ repository: z.string().optional() }))
      .output(guardCatalogueOutputSchema)
      .mutation(async ({ ctx, input }) => {
        const updated = await ctx.guard.update(ctx.fleetId, input.repository).catch(() => undefined);
        if (updated === undefined) {
          throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'The guard repositories could not be updated' });
        }
        if (!updated.isOk) {
          throw new TRPCError({ code: 'NOT_FOUND', message: updated.error.message });
        }
        const catalogue = updated.value;
        return { ...catalogue, repositories: [...catalogue.repositories], floor: [...catalogue.floor], sets: [...catalogue.sets], errors: [...catalogue.errors], conflicts: catalogue.conflicts.map(({ name, repositories }) => ({ name, repositories: [...repositories] })) };
      }),
    replace: fromTheConsole(withScope(servedProcedure, GUARD_SCOPE), 'guard')
      .input(z.strictObject({
        expectedVersion: z.int().nonnegative(),
        repositories: z.array(guardRepositorySchema),
        floor: z.array(z.string()),
        oversightGraceSeconds: z.int().min(OVERSIGHT_GRACE_MIN_SECONDS).max(OVERSIGHT_GRACE_MAX_SECONDS).optional(),
        secrets: z.array(z.string()),
        secretValues: z.record(z.string(), z.string()),
      }))
      .output(guardCatalogueOutputSchema)
      .mutation(async ({ ctx, input }) => {
        const replaced = await ctx.guard.replace(ctx.fleetId, input).catch(() => undefined);
        if (replaced === undefined) {
          // A store failure may quote credential values. Neither the cause nor its message goes on.
          throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'The guard configuration could not be saved' });
        }
        if (!replaced.isOk) {
          throw new TRPCError({ code: REPLACE_CONFIGURATION_CODES[replaced.error.kind], message: replaced.error.message });
        }
        const catalogue = replaced.value;
        return { ...catalogue, repositories: [...catalogue.repositories], floor: [...catalogue.floor], sets: [...catalogue.sets], errors: [...catalogue.errors], conflicts: catalogue.conflicts.map(({ name, repositories }) => ({ name, repositories: [...repositories] })) };
      }),
  }),
  mcp: t.router({
    /** The fleet's MCP configuration (the fleet crew MCP design, section 4): its version, servers and secret names, never a value. fleet:manage only. */
    get: managing(servedProcedure)
      .output(mcpConfigurationOutputSchema)
      .query(async ({ ctx }) => {
        const read = await ctx.readMcpConfiguration(ctx.fleetId);
        return { version: read.version, servers: read.servers.map((server) => ({ ...server, tools: [...server.tools] })), secrets: [...read.secrets] };
      }),
    /**
     * Replaces the fleet's MCP configuration whole at the version read: every
     * server, every secret it retains by name, and the new or replacement
     * values. fleet:manage, from the console's Origin. Saved, not yet applied
     * on any trierarch. A failure answers no detail: the log holds no value
     * either.
     */
    replace: fromTheConsole(managing(servedProcedure))
      .input(z.strictObject({ expectedVersion: z.int().nonnegative(), servers: z.array(mcpServerSchema), secrets: z.array(z.string()), secretValues: z.record(z.string(), z.string()) }))
      .output(z.object({ version: z.int().positive() }))
      .mutation(async ({ ctx, input }) => {
        const replaced = await ctx.replaceMcpConfiguration({ fleetId: ctx.fleetId, actor: { kind: ctx.kind, accountId: ctx.accountId }, replacement: input }).catch(() => undefined);
        if (replaced === undefined) {
          // The store's error may quote what it was given, values included: neither its message nor its cause goes on.
          throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'The MCP configuration could not be saved' });
        }
        if (!replaced.isOk) {
          throw new TRPCError({ code: REPLACE_CONFIGURATION_CODES[replaced.error.kind], message: replaced.error.message });
        }
        return replaced.value;
      }),
  }),
  usage: t.router({
    /**
     * The fleet's token usage in a range (the usage design): hours up to 7
     * days, UTC days past that, split by one breakdown, by token kind or not
     * at all, the 7 largest series by the measure and other for the rest.
     * Every signed-in session's, viewer included.
     */
    tokens: connectedProcedure
      .input(
        z.strictObject({
          from: z.iso.datetime(),
          to: z.iso.datetime(),
          splitBy: z.enum([...USAGE_BREAKDOWNS, 'kind']).nullable(),
          measure: z.enum(USAGE_MEASURES),
          filters: usageFiltersSchema,
        }),
      )
      .output(tokenUsageOutputSchema)
      .query(async ({ ctx, input }) => {
        const usage = await ctx.readTokenUsage({ fleetId: ctx.fleetId, from: new Date(input.from), to: new Date(input.to), splitBy: input.splitBy, measure: input.measure, filters: input.filters });
        if (!usage.isOk) {
          throw new TRPCError({ code: USAGE_CODES[usage.error.kind], message: usage.error.message });
        }
        return {
          grain: usage.value.grain,
          series: usage.value.series.map((series) => ({ ...series })),
          buckets: usage.value.buckets.map((bucket) => ({ at: bucket.at.toISOString(), amounts: bucket.amounts.map(amountsOutput) })),
          totals: usage.value.totals,
          unpricedModels: [...usage.value.unpricedModels],
        };
      }),
    /**
     * The values of one breakdown in a range with their tokens, for the Usage
     * page's filter menus: 20 a page, largest first, the next page after the
     * cursor a page answered. Every signed-in session's, viewer included.
     */
    values: connectedProcedure
      .input(z.strictObject({ from: z.iso.datetime(), to: z.iso.datetime(), breakdown: z.enum(USAGE_BREAKDOWNS), cursor: z.string().max(USAGE_CURSOR_MAX_LENGTH).nullable() }))
      .output(z.object({ values: z.array(z.object({ value: z.string().nullable(), name: z.string().nullable(), tokens: z.number() })), nextCursor: z.string().nullable() }))
      .query(async ({ ctx, input }) => {
        const after = input.cursor === null ? null : decodeCursor(input.cursor, usageValueCursorSchema);
        if (after === undefined) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'The cursor is not one a page of values answered' });
        }
        const page = await ctx.readUsageValues({ fleetId: ctx.fleetId, from: new Date(input.from), to: new Date(input.to), breakdown: input.breakdown, after });
        if (!page.isOk) {
          throw new TRPCError({ code: USAGE_CODES[page.error.kind], message: page.error.message });
        }
        return { values: page.value.values.map((value) => ({ ...value })), nextCursor: page.value.next && encodeCursor(page.value.next) };
      }),
    /**
     * How full each harness's subscription windows were on each machine in a
     * range: per machine and harness, 20 a page, each window's readings oldest
     * first, the next page after the cursor a page answered. Every signed-in
     * session's, viewer included.
     */
    windows: connectedProcedure
      .input(
        z.strictObject({
          from: z.iso.datetime(),
          to: z.iso.datetime(),
          filters: z.strictObject({
            machineShipIds: z.array(idSchema('ship')).max(USAGE_FILTER_MAX_VALUES).optional(),
            harnesses: z.array(harnessSchema).max(USAGE_FILTER_MAX_VALUES).optional(),
          }),
          cursor: z.string().max(USAGE_CURSOR_MAX_LENGTH).nullable(),
        }),
      )
      .output(z.object({ charts: z.array(windowsChartOutputSchema), nextCursor: z.string().nullable() }))
      .query(async ({ ctx, input }) => {
        const after = input.cursor === null ? null : decodeCursor(input.cursor, windowsCursorSchema);
        if (after === undefined) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'The cursor is not one a page of windows answered' });
        }
        const page = await ctx.readSubscriptionWindows({ fleetId: ctx.fleetId, from: new Date(input.from), to: new Date(input.to), filters: input.filters, after });
        if (!page.isOk) {
          throw new TRPCError({ code: USAGE_CODES[page.error.kind], message: page.error.message });
        }
        return {
          charts: page.value.charts.map((chart) => ({
            machineShipId: chart.machineShipId,
            machineName: chart.machineName,
            harness: chart.harness,
            windows: chart.windows.map((window) => ({
              windowMinutes: window.windowMinutes,
              readings: window.readings.map((reading) => ({ readAt: reading.readAt.toISOString(), usedPercent: reading.usedPercent, resetsAt: reading.resetsAt.toISOString() })),
            })),
          })),
          nextCursor: page.value.next && encodeCursor(page.value.next),
        };
      }),
  }),
  installation: t.router({
    /** Hands over a commissioned plugin ship; only successful requests are replayed, after checking the fleet is served. */
    connect: installationProcedure
      .input(z.strictObject({ requestId: idempotencyKeySchema, fleetId: idSchema('fleet'), shipId: idSchema('ship'), secret: z.string().min(1) }))
      .output(z.strictObject({ enabled: z.literal(true), connected: z.literal(true) }))
      .mutation(async ({ ctx, input }) => {
        const connected = await ctx.installationConnect(input);
        if (!connected.isOk) {
          const codes = { ...CONNECT_CODES, OFF: 'FORBIDDEN', REQUEST_ID_USED: 'CONFLICT' } as const;
          throw new TRPCError({ code: codes[connected.error.kind], message: connected.error.message });
        }
        return { enabled: connected.value.isEnabled, connected: connected.value.isConnected };
      }),
    /** Switches the trierarch plugin on or off for a fleet; off keeps everything of it. A replayed request id answers its first answer. */
    setEnabled: installationProcedure
      .input(z.strictObject({ requestId: idempotencyKeySchema, fleetId: idSchema('fleet'), enabled: z.boolean() }))
      .output(z.object({ fleetId: z.string(), enabled: z.boolean() }))
      .mutation(async ({ ctx, input }) => {
        const set = await ctx.setFleetEnabled({ requestId: input.requestId, fleetId: input.fleetId, isEnabled: input.enabled });
        if (!set.isOk) {
          throw new TRPCError({ code: 'CONFLICT', message: set.error.message });
        }
        return { fleetId: set.value.fleetId, enabled: set.value.isEnabled };
      }),
    /** Whether the trierarch plugin serves the fleet, and whether it is connected to it. */
    get: installationProcedure
      .input(z.strictObject({ fleetId: idSchema('fleet') }))
      .output(z.object({ enabled: z.boolean(), connected: z.boolean() }))
      .query(async ({ ctx, input }) => {
        const fleet = await ctx.readFleet({ fleetId: input.fleetId });
        return { enabled: fleet.isEnabled, connected: fleet.isConnected };
      }),
    /** Withdraws its declared rules from the fleet, then forgets everything the trierarch plugin holds of it; refused while the fleet does not answer. A replayed request id answers its first answer. */
    delete: installationProcedure
      .input(z.strictObject({ requestId: idempotencyKeySchema, fleetId: idSchema('fleet') }))
      .output(z.strictObject({}))
      .mutation(async ({ ctx, input }) => {
        const deleted = await ctx.deleteFleet(input);
        if (!deleted.isOk) {
          throw new TRPCError({ code: DELETE_CODES[deleted.error.kind], message: deleted.error.message });
        }
        return {};
      }),
  }),
});

export type TrierarchPluginRouter = typeof trierarchPluginRouter;
