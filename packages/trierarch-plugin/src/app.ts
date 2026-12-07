import { pluginCallAnswerSchema, type FleetId, type ShipId } from '@aeolus-fleet/common';
import { fastifyTRPCPlugin, type FastifyTRPCPluginOptions } from '@trpc/server/adapters/fastify';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';

import { randomIdempotencyKeys } from './adapters/crypto/idempotency-keys.js';
import { sha256RequestHasher } from './adapters/crypto/request-hasher.js';
import { sealedBoxSealer } from './adapters/crypto/sealed-box-sealer.js';
import { createGithubGuardSource } from './adapters/github/guard-source.js';
import { createPrismaGuardStore } from './adapters/prisma/guard-store.js';
import { guardValidation } from './adapters/yaml/guard-validation.js';
import { createManageGuardConfiguration } from './core/guard/manage-guard-configuration.js';
import { createAnswerRuleSetsAsks } from './core/guard/answer-rule-sets-asks.js';
import { createReadGuardCatalogue, createRefreshGuardCatalogue } from './core/guard/refresh-guard-catalogue.js';
import { createFleetConsoleSessions } from './adapters/fleet/console-sessions.js';
import { createOperatorFleet } from './adapters/fleet/operator-fleet.js';
import { createShipWakeups } from './adapters/fleet/ship-wakeups.js';
import { createWatchFleetInboxes } from './core/connection/watch-fleet-inboxes.js';
import { createRestFleetDoor } from './adapters/fleet/rest-fleet-door.js';
import { runningVersion } from './adapters/http/version.js';
import { createPluginDispatch } from './adapters/http/plugin-dispatch.js';
import { createPluginServer } from './adapters/http/plugin-server.js';
import { createRepositoryProcedures } from './adapters/http/repository-procedures.js';
import { createPrismaPluginReservations } from './adapters/prisma/plugin-reservations.js';
import { createPrismaRepositories } from './adapters/prisma/repositories.js';
import { createManageRepositories } from './core/repositories/manage-repositories.js';
import { checkDatabase, createPrismaClient } from './adapters/prisma/client.js';
import { createPrismaConnectionStore } from './adapters/prisma/connection-store.js';
import { createPrismaEnabledModels } from './adapters/prisma/enabled-models.js';
import { createPrismaUsageHistory } from './adapters/prisma/usage-history.js';
import { createPrismaFleetForgetter } from './adapters/prisma/fleet-forgetter.js';
import { createPrismaFleetSwitches } from './adapters/prisma/fleet-switches.js';
import { createPrismaInstallationRequests } from './adapters/prisma/installation-requests.js';
import { createPrismaMcpConfigurations } from './adapters/prisma/mcp-configurations.js';
import { createPrismaMcpDeliveries } from './adapters/prisma/mcp-deliveries.js';
import { trierarchPluginRouter, type TrierarchPluginRouter } from './adapters/trpc/router.js';
import { createAnswerPings } from './core/connection/answer-pings.js';
import { createConnect } from './core/connection/connect.js';
import { createReadConnection, type ReadConnection } from './core/connection/read-connection.js';
import { createInstallationConnect } from './core/installation/installation-connect.js';
import { createDeleteFleet } from './core/installation/delete-fleet.js';
import type { InstallationMode } from './core/installation/ports.js';
import { createReadFleet } from './core/installation/read-fleet.js';
import { createIsServed } from './core/installation/served.js';
import { createSetFleetEnabled } from './core/installation/set-fleet-enabled.js';
import type { ReadAssignmentGuard } from './core/assignment/ports.js';
import { createAssignCrews, type AssignOutcome } from './core/assignment/assign-crews.js';
import { createResendGuardRules } from './core/assignment/resend-guard-rules.js';
import { createLabelMachines } from './core/machines/label-machines.js';
import { createCheckCrewSettings } from './core/assignment/check-crew-settings.js';
import { createTellCrewRequestReasons } from './core/assignment/tell-crew-request-reasons.js';
import { createTellModelMismatches } from './core/assignment/tell-model-mismatches.js';
import { createJoinMachine } from './core/machines/join-machine.js';
import { createNewSetupLine } from './core/machines/new-setup-line.js';
import { createDeclareNetworkRules, type Declarations } from './core/network/declare-network-rules.js';
import { createDeclareScopes } from './core/scopes/declare-scopes.js';
import { createReadMcpConfiguration } from './core/mcp-configuration/read-mcp-configuration.js';
import { createReplaceMcpConfiguration } from './core/mcp-configuration/replace-mcp-configuration.js';
import { createDistributeMcpConfiguration } from './core/mcp-configuration/distribute-mcp-configuration.js';
import { createTakeMcpConfigurationMessage } from './core/mcp-configuration/take-mcp-configuration-message.js';
import { createResendTrustedRepositories } from './core/repositories/resend-trusted-repositories.js';
import { createShareTrustedRepositories } from './core/repositories/share-trusted-repositories.js';
import type { TrustedRepositories } from './core/repositories/trusted-repositories.js';
import { createWithdrawNetworkRules } from './core/network/withdraw-network-rules.js';
import { createListMachines } from './core/machines/list-machines.js';
import { createAnswerEnabledModelsAsks } from './core/models/answer-enabled-models-asks.js';
import { createListEnabledModels } from './core/models/list-enabled-models.js';
import { createSetModelEnabled } from './core/models/set-model-enabled.js';
import { createKeepUsage } from './core/usage/keep-usage.js';
import { createPruneUsage } from './core/usage/prune-usage.js';
import { createReadTokenUsage } from './core/usage/read-token-usage.js';
import { createReadSubscriptionWindows } from './core/usage/read-subscription-windows.js';
import { createReadUsageValues } from './core/usage/read-usage-values.js';
import { DEFAULT_SILENT_AFTER_MS } from './core/machines/silent.js';
import { createAuthenticateOperator } from './core/operator/authenticate-operator.js';
import type { Clock } from './core/shared/clock.js';

/** Reconciles the locally kept served fleets and leases; inboxes are read only on wake or safety look. */
const CONNECTION_ROUND_MS = 1000;

/** Between passes pruning each fleet's usage by its retention (the usage design, "Scale and retention"). */
const PRUNE_USAGE_INTERVAL_MS = 60 * 60_000;

export const systemClock: Clock = { now: () => new Date() };

export interface TrierarchPluginApp {
  /** The HTTP server: `/api/health` and `/api/version` for whoever operates the installation. */
  server: FastifyInstance;
  pluginServer: FastifyInstance;
  /**
   * At start: reads every served fleet's kept connection, dropping a crew
   * token its fleet no longer takes; answers each fleet still connected, as
   * which ship.
   */
  restoreConnections: () => Promise<{ fleetId: FleetId; ship: string }[]>;
  /**
   * One assignment pass for every fleet it serves and is connected to, machine
   * labels and its declared rules first, and the declared rules withdrawn from
   * each fleet that is off; each fleet's refusal is logged, never thrown.
   */
  assignOnce: () => Promise<{ fleetId: FleetId; outcome: AssignOutcome }[]>;
  /** Runs an assignment pass every interval until the app closes. */
  startAssigning: (intervalMs: number) => void;
  /** Stops the server and disconnects the database. */
  close(): Promise<void>;
}

/**
 * The trierarch plugin wired to its own database and to the fleet's public
 * API. A pure API: the console's server calls it, with the console's session
 * cookie; it needs no public address of its own.
 */
export function createTrierarchPluginApp(options: {
  databaseUrl: string;
  fleetUrl: string;
  pluginSecrets?: readonly string[];
  /** The console's origin, the only Origin for changes to a fleet's MCP or guard configuration; the origin of fleetUrl unless given. */
  consoleOrigin?: string;
  clock?: Clock;
  logger?: FastifyServerOptions['logger'];
  /** The installation token (decision 0021): unset, the installation is open and every fleet is served. */
  installationToken?: string;
  /** A trierarch whose last seen is older than this is silent; five minutes unless given. */
  silentAfterMs?: number;
  /** The repositories every trierarch may clone on demand (aeolus-fleet#384); none unless given. */
  trustedRepositories?: TrustedRepositories;
}): TrierarchPluginApp {
  const prisma = createPrismaClient(options.databaseUrl);
  const server = Fastify({ logger: options.logger ?? true });
  const connections = createPrismaConnectionStore(prisma);
  const installation: InstallationMode = options.installationToken === undefined ? 'open' : 'enabled';
  const switches = createPrismaFleetSwitches(prisma);
  const isServed = createIsServed({ installation, switches });
  // Only the version this process runs (#432, #454): no authentication, so
  // nothing about its database, its migrations, its installation or fleets.
  const version = runningVersion();
  server.get('/api/version', () => ({ trierarchPlugin: version }));

  // Up and its database reachable; nothing about its installation or fleets.
  server.get('/api/health', async (_request, reply) => {
    try {
      await checkDatabase(prisma);
      return { status: 'ok' };
    } catch (error) {
      server.log.error({ err: error }, 'database unreachable');
      return reply.code(503).send({ status: 'unavailable' });
    }
  });

  server.addHook('onRequest', async (request, reply) => {
    if (request.headers['aeolus-plugin-secret'] !== undefined) await reply.code(401).send({ error: 'UNAUTHORIZED' });
  });
  const clock = options.clock ?? systemClock;
  const procedures = createRepositoryProcedures(createManageRepositories(createPrismaRepositories(prisma)));
  const dispatch = createPluginDispatch({
    secrets: options.pluginSecrets ?? [], now: () => clock.now(),
    connected: async (fleetId) => (await connections.find(fleetId))?.shipId,
    isServed: (fleetId) => isServed(fleetId), reservations: createPrismaPluginReservations(prisma, () => clock.now()),
    procedures: {
      'repositories.list': async (context) => pluginCallAnswerSchema.parse(await procedures['repositories.list'](context)),
      'repositories.add': async (context) => pluginCallAnswerSchema.parse(await procedures['repositories.add'](context)),
      'repositories.remove': async (context) => pluginCallAnswerSchema.parse(await procedures['repositories.remove'](context)),
    },
  });
  const pluginServer = createPluginServer(dispatch);
  const door = createRestFleetDoor(options.fleetUrl);
  const readConnection = createReadConnection({ door, store: connections });
  // A fleet's connection as the trierarch plugin holds it, asking the fleet nothing: what a fleet that is off reads.
  const heldConnection: ReadConnection = async (fleetId) => {
    const crew = await connections.find(fleetId);
    if (crew) {
      return { state: 'connected', ship: { shipId: crew.shipId, name: crew.name }, lastShipId: crew.shipId };
    }
    return { state: 'not-connected', ship: null, lastShipId: (await connections.binding(fleetId))?.shipId ?? null };
  };
  const requests = createPrismaInstallationRequests(prisma);
  // What this process declared to each fleet, so a pass declares or withdraws only what changed.
  const declarations: Declarations = new Map();
  const withdraw = createWithdrawNetworkRules({ door, connections, declarations });
  const setFleetEnabled = createSetFleetEnabled({ switches, requests, hasher: sha256RequestHasher, clock, withdraw });
  const readFleet = createReadFleet({ isServed, connections });
  const deleteFleet = createDeleteFleet({ forgetter: createPrismaFleetForgetter(prisma), requests, hasher: sha256RequestHasher, clock, withdraw });
  const joinMachine = createJoinMachine({ door, connections, keys: randomIdempotencyKeys, fleetUrl: options.fleetUrl });
  const newSetupLine = createNewSetupLine({ door, connections, operatorFleet: createOperatorFleet(options.fleetUrl), fleetUrl: options.fleetUrl });
  const silentAfterMs = options.silentAfterMs ?? DEFAULT_SILENT_AFTER_MS;
  const listMachines = createListMachines({ door, connections, clock, silentAfterMs });
  const models = createPrismaEnabledModels(prisma);
  const guardStore = createPrismaGuardStore(prisma);
  const guard = createManageGuardConfiguration({
    configurations: guardStore,
    read: createReadGuardCatalogue(guardStore),
    refresh: createRefreshGuardCatalogue({
      source: createGithubGuardSource({ configurations: guardStore, fetch: globalThis.fetch }),
      validation: guardValidation,
      snapshots: guardStore,
    }),
  });
  const readGuard: ReadAssignmentGuard = async (fleetId) => {
    const { catalogue, definitions, isReadFailed } = await guard.readForAssignment(fleetId);
    return { floor: catalogue.floor, oversightGraceSeconds: catalogue.oversightGraceSeconds, definitions, isReadFailed };
  };
  const mcpConfigurations = createPrismaMcpConfigurations(prisma);
  const mcpDeliveries = createPrismaMcpDeliveries(prisma);
  const assignCrews = createAssignCrews({ door, connections, models, configurations: mcpConfigurations, deliveries: mcpDeliveries, guardAssignments: guardStore, readGuard, keys: randomIdempotencyKeys, clock, silentAfterMs });
  const labelMachines = createLabelMachines({ door, connections });
  /** The fleets whose machine labels were last skipped, so the reason is logged once, not every pass. */
  const skippedLabels = new Set<FleetId>();
  /** Labels each trierarch ship from its machine before placement reads the labels; a refusal is logged and assignment goes on. */
  const labelOnce = async (fleetId: FleetId): Promise<void> => {
    const labelled = await labelMachines(fleetId);
    if (!labelled.isOk) {
      server.log.warn({ fleet: fleetId, refusal: labelled.error }, 'machine labels refused; the next pass tries again');
      return;
    }
    const { skipped, ...outcome } = labelled.value;
    if (skipped !== undefined) {
      if (!skippedLabels.has(fleetId)) {
        server.log.warn({ fleet: fleetId }, `machine labels skipped: ${skipped}`);
      }
      skippedLabels.add(fleetId);
      return;
    }
    skippedLabels.delete(fleetId);
    if (outcome.defined + outcome.assigned + outcome.unassigned > 0) {
      server.log.info({ fleet: fleetId, ...outcome }, 'machine labels');
    }
  };
  const declareNetworkRules = createDeclareNetworkRules({ door, connections, declarations });
  /** Declares the trierarch reach once the machine labels pass defined its label (#573); a refusal is logged and the next pass tries again. */
  const declareOnce = async (fleetId: FleetId): Promise<void> => {
    const declared = await declareNetworkRules(fleetId);
    if (!declared.isOk) {
      server.log.warn({ fleet: fleetId, refusal: declared.error }, 'network rules refused; the next pass tries again');
    } else if (declared.value.isDeclared) {
      server.log.info({ fleet: fleetId }, 'network rules declared');
    }
  };
  const declareScopes = createDeclareScopes({ door, connections });
  const connect = createConnect({ door, store: connections, clock, declareScopes });
  const installationConnect = createInstallationConnect({ requests, hasher: sha256RequestHasher, clock, isServed, connect });
  /** The fleets whose namespace was last refused, so a ship that cannot declare (no scopes:declare) is logged once, not every pass. */
  const refusedScopes = new Set<FleetId>();
  /** Declares the trierarch plugin's namespace with trierarch:join (decision 0055); a refusal is logged once and the next pass tries again. */
  const declareScopesOnce = async (fleetId: FleetId): Promise<void> => {
    const declared = await declareScopes(fleetId);
    if (!declared.isOk) {
      if (!refusedScopes.has(fleetId)) {
        server.log.warn({ fleet: fleetId, refusal: declared.error }, 'scopes refused; the next pass tries again');
      }
      refusedScopes.add(fleetId);
      return;
    }
    refusedScopes.delete(fleetId);
    if (declared.value.isDeclared) {
      server.log.info({ fleet: fleetId }, 'scopes declared');
    }
  };
  /** Withdraws the declared rules of a fleet that is off, which switching off could not while the fleet did not answer; logged, never thrown. */
  const withdrawOnce = async (fleetId: FleetId): Promise<void> => {
    const withdrawn = await withdraw(fleetId);
    if (!withdrawn.isOk) {
      server.log.warn({ fleet: fleetId, refusal: withdrawn.error }, 'withdrawing network rules refused; the next pass tries again');
    } else if (withdrawn.value.isWithdrawn) {
      server.log.info({ fleet: fleetId }, 'network rules withdrawn');
    }
  };
  // What this process compared already; the fleet keeps each notice once across restarts.
  const tellModelMismatches = createTellModelMismatches({ door, connections, checked: new Set() });
  /** Tells argo of the crewed ships whose stated model differs from their request's (#365); a refusal is logged and the pass goes on. */
  const tellOnce = async (fleetId: FleetId): Promise<void> => {
    const told = await tellModelMismatches(fleetId);
    if (!told.isOk) {
      server.log.warn({ fleet: fleetId, refusal: told.error }, 'model check refused; the next pass tries again');
    } else if (told.value.told > 0) {
      server.log.info({ fleet: fleetId, ...told.value }, 'model check told argo');
    }
  };
  // What this process told already; the fleet keeps each tell once across restarts.
  const tellCrewRequestReasons = createTellCrewRequestReasons({ door, connections, told: new Set() });
  /** Tells each requester, or argo, why its crew request waits (R4, R5); a refusal is logged and the pass goes on. */
  const tellReasonsOnce = async (fleetId: FleetId): Promise<void> => {
    const told = await tellCrewRequestReasons(fleetId);
    if (!told.isOk) {
      server.log.warn({ fleet: fleetId, refusal: told.error }, 'crew request reasons refused; the next pass tries again');
    } else if (told.value.refused > 0) {
      server.log.warn({ fleet: fleetId, ...told.value }, "argo's tell of a crew request reason was refused; it is tried no more");
    } else if (told.value.untold > 0) {
      server.log.warn({ fleet: fleetId, ...told.value }, 'a crew request reason was not told; the next pass tries again');
    } else if (told.value.told > 0) {
      server.log.info({ fleet: fleetId, ...told.value }, 'crew request reasons told');
    }
  };
  // The trierarchs this process sent the list; a restart sends it to every trierarch again, and so does a trierarch asking.
  const shared = new Set<ShipId>();
  const shareTrustedRepositories = createShareTrustedRepositories({
    door,
    connections,
    keys: randomIdempotencyKeys,
    trustedRepositories: options.trustedRepositories ?? { repositories: [] },
    shared,
  });
  const resendTrustedRepositories = createResendTrustedRepositories({ shared });
  const distributeMcpConfiguration = createDistributeMcpConfiguration({
    door,
    connections,
    configurations: mcpConfigurations,
    deliveries: mcpDeliveries,
    sealer: sealedBoxSealer,
    keys: randomIdempotencyKeys,
    clock,
    silentAfterMs,
  });
  /** The key last warned about per trierarch, so a key the sealer refuses is logged once, not every pass. */
  const warnedUnsealable = new Map<ShipId, string>();
  /** Reconciles the fleet's MCP configuration with each trierarch (the fleet crew MCP design, section 5); a refusal is logged, never a value, and the pass goes on. */
  const distributeOnce = async (fleetId: FleetId): Promise<void> => {
    const distributed = await distributeMcpConfiguration(fleetId);
    if (!distributed.isOk) {
      server.log.warn({ fleet: fleetId, refusal: distributed.error }, 'distributing the MCP configuration refused; the next pass tries again');
      return;
    }
    if (distributed.value.sent > 0) {
      server.log.info({ fleet: fleetId, sent: distributed.value.sent }, 'MCP configuration sent sealed');
    }
    for (const { shipId, publicKey } of distributed.value.unsealable) {
      if (warnedUnsealable.get(shipId) !== publicKey) {
        warnedUnsealable.set(shipId, publicKey);
        server.log.warn({ fleet: fleetId, shipId, publicKey }, "a trierarch's sealing key refuses a sealed box: it gets no MCP configuration until it states another key");
      }
    }
  };
  // The version each trierarch was last sent its ships' pinned rules at; a restart sends them to every trierarch again (#125).
  const resentGuardRules = new Map<ShipId, string>();
  const resendGuardRules = createResendGuardRules({ door, connections, guardAssignments: guardStore, readGuard, keys: randomIdempotencyKeys, clock, silentAfterMs, resent: resentGuardRules });
  /** Sends each ship's pinned guard rules with the grace period again to a trierarch that reconnects or reports a new version (#125); a refusal is logged and the pass goes on. */
  const resendGuardRulesOnce = async (fleetId: FleetId): Promise<void> => {
    const resent = await resendGuardRules(fleetId);
    if (!resent.isOk) {
      server.log.warn({ fleet: fleetId, refusal: resent.error }, 'sending the guard rules again refused; the next pass tries again');
    } else if (resent.value.resent > 0) {
      server.log.info({ fleet: fleetId, ...resent.value }, 'guard rules sent again with the grace period');
    }
  };
  const takeMcpConfigurationMessage = createTakeMcpConfigurationMessage({ configurations: mcpConfigurations, deliveries: mcpDeliveries });
  /** Sends each trierarch the trusted repositories once (aeolus-fleet#384); a refusal is logged and the pass goes on. */
  const shareOnce = async (fleetId: FleetId): Promise<void> => {
    const shared = await shareTrustedRepositories(fleetId);
    if (!shared.isOk) {
      server.log.warn({ fleet: fleetId, refusal: shared.error }, 'sharing the trusted repositories refused; the next pass tries again');
    } else if (shared.value.shared > 0) {
      server.log.info({ fleet: fleetId, ...shared.value }, 'trusted repositories sent');
    }
  };
  const checkCrewSettings = createCheckCrewSettings({ door, connections, models, configurations: mcpConfigurations, deliveries: mcpDeliveries, readGuard, clock, silentAfterMs });
  const listEnabledModels = createListEnabledModels({ models });
  const setModelEnabled = createSetModelEnabled({ models });
  const readMcpConfiguration = createReadMcpConfiguration({ configurations: mcpConfigurations });
  const replaceMcpConfiguration = createReplaceMcpConfiguration({ configurations: mcpConfigurations, clock });
  const usage = createPrismaUsageHistory(prisma);
  const readTokenUsage = createReadTokenUsage({ usage, door, connections });
  const readUsageValues = createReadUsageValues({ usage, door, connections });
  const readSubscriptionWindows = createReadSubscriptionWindows({ usage, door, connections });
  const assignOnce = async (): Promise<{ fleetId: FleetId; outcome: AssignOutcome }[]> => {
    const done: { fleetId: FleetId; outcome: AssignOutcome }[] = [];
    for (const crew of await connections.connected()) {
      if (!(await isServed(crew.fleetId))) {
        await withdrawOnce(crew.fleetId);
        continue;
      }
      await labelOnce(crew.fleetId);
      await declareOnce(crew.fleetId);
      await declareScopesOnce(crew.fleetId);
      await shareOnce(crew.fleetId);
      await distributeOnce(crew.fleetId);
      await resendGuardRulesOnce(crew.fleetId);
      const assigned = await assignCrews(crew.fleetId);
      await tellReasonsOnce(crew.fleetId);
      await tellOnce(crew.fleetId);
      if (assigned.isOk) {
        done.push({ fleetId: crew.fleetId, outcome: assigned.value });
      } else {
        server.log.warn({ fleet: crew.fleetId, refusal: assigned.error }, 'assignment pass refused; the next pass tries again');
      }
    }
    return done;
  };
  let assigning: NodeJS.Timeout | undefined;
  const keepUsage = createKeepUsage({ usage });
  const answerEnabledModelsAsk = createAnswerEnabledModelsAsks({ door, models, isServed });
  const answerRuleSetsAsk = createAnswerRuleSetsAsks({ door, readGuard, isServed });
  const answerPings = createAnswerPings({
    connections,
    inbox: door.inbox,
    // A store that fails leaves an ask or a trierarch's MCP configuration message unacked, handed again; said here, as the round only counts it.
    answerAsk: async (crew, delivery) => {
      const taken = await takeMcpConfigurationMessage(crew, delivery).catch((error: unknown) => {
        server.log.error({ err: error, fleet: crew.fleetId, senderShipId: delivery.senderShipId }, "a trierarch's MCP configuration message could not be kept; the fleet hands it again");
        throw error;
      });
      if (taken.kind === 'ignored') {
        server.log.warn({ fleet: crew.fleetId, senderShipId: delivery.senderShipId, contentType: delivery.contentType, reason: taken.reason }, "a trierarch's MCP configuration message was ignored");
      } else if (taken.kind !== 'notMcpConfiguration') {
        server.log.info({ fleet: crew.fleetId, senderShipId: delivery.senderShipId, taken: taken.kind }, taken.kind === 'applied' ? 'a trierarch applied the MCP configuration' : 'a trierarch asked for the MCP configuration: the next pass sends it');
      }
      if (taken.kind !== 'notMcpConfiguration') {
        return { kind: 'answered' };
      }
      const answered = await answerEnabledModelsAsk(crew, delivery).catch((error: unknown) => {
        server.log.error({ err: error, fleet: crew.fleetId, senderShipId: delivery.senderShipId }, 'an enabled models ask could not be answered; the fleet hands it again');
        throw error;
      });
      if (answered.kind !== 'notAsk') {
        return answered;
      }
      return answerRuleSetsAsk(crew, delivery).catch((error: unknown) => {
        server.log.error({ err: error, fleet: crew.fleetId, senderShipId: delivery.senderShipId }, 'a rule sets ask could not be answered; the fleet hands it again');
        throw error;
      });
    },
    // A store that fails leaves the delivery unacked, handed again; said here, as the round only counts it.
    keepUsage: (fleetId, delivery) =>
      keepUsage(fleetId, delivery).catch((error: unknown) => {
        server.log.error({ err: error, fleet: fleetId, senderShipId: delivery.senderShipId }, "a trierarch's usage could not be kept; the fleet hands it again");
        throw error;
      }),
  });
  /** Answers argo's ping, keeps the trierarchs' usage and acks what else reaches the plugin's ship in each fleet (aeolus-fleet#1113); logged, never thrown. */
  const answerOnce = async (fleetId: FleetId): Promise<void> => {
    const { acked, notHandled, refused } = await answerPings(fleetId);
    for (const { delivery, reason } of notHandled) {
      server.log.warn({ contentType: delivery.contentType, senderShipId: delivery.senderShipId, reason }, "the trierarch plugin's ship acked usage it does not handle");
    }
    for (const delivery of acked) {
      const { contentType, senderShipId } = delivery;
      if (resendTrustedRepositories(delivery)) {
        server.log.info({ senderShipId }, 'a trierarch asked for the trusted repositories: the next pass sends them');
      } else {
        server.log.info({ contentType, senderShipId }, "the trierarch plugin's ship acked a message it does not handle");
      }
    }
    if (refused > 0) {
      server.log.debug({ refused }, "the fleet refused some calls of the trierarch plugin's ship's inbox");
    }
  };
  const inboxes = createWatchFleetInboxes({
    connections,
    isServed,
    answer: answerOnce,
    start: (crewToken, events) => createShipWakeups({
      fleetUrl: options.fleetUrl,
      ...events,
      failed: (error) => { server.log.error({ err: error }, 'fleet wake stream failed; the next wake or reopen tries again'); },
    })(crewToken),
  });
  // Reconcile locally kept connections only; a slow receive never blocks another fleet's stream.
  let isAnswering = false;
  const answering = setInterval(() => {
    if (isAnswering) {
      return;
    }
    isAnswering = true;
    inboxes.reconcile()
      .catch((error: unknown) => {
        server.log.error({ err: error }, 'ping round failed; the next round tries again');
      })
      .finally(() => {
        isAnswering = false;
      });
  }, CONNECTION_ROUND_MS);

  const pruneUsage = createPruneUsage({ door, connections, usage, isServed, clock });
  // One pass at a time; a fleet that refused its limits is pruned on the next pass.
  let isPruning = false;
  const pruning = setInterval(() => {
    if (isPruning) {
      return;
    }
    isPruning = true;
    pruneUsage()
      .then((pruned) => {
        for (const { fleetId, outcome } of pruned) {
          if (outcome.kind === 'refused') {
            server.log.warn({ fleet: fleetId, refusal: outcome.refusal }, "reading the fleet's retention refused; its usage is pruned on the next pass");
          }
        }
      })
      .catch((error: unknown) => {
        server.log.error({ err: error }, 'pruning usage failed; the next pass tries again');
      })
      .finally(() => {
        isPruning = false;
      });
  }, PRUNE_USAGE_INTERVAL_MS);

  const trpc: FastifyTRPCPluginOptions<TrierarchPluginRouter> = {
    prefix: '/trpc',
    trpcOptions: {
      router: trierarchPluginRouter,
      onError: ({ error, path }) => {
        if (error.code === 'INTERNAL_SERVER_ERROR') {
          server.log.error({ err: error.cause ?? error, path }, 'procedure failed');
        }
      },
      createContext: ({ req }) => ({
        cookie: req.headers.cookie,
        origin: req.headers.origin,
        consoleOrigin: options.consoleOrigin ?? new URL(options.fleetUrl).origin,
        authenticateOperator: createAuthenticateOperator({ sessions: createFleetConsoleSessions(options.fleetUrl) }),
        isConnected: async (fleetId: FleetId) => (await connections.find(fleetId)) !== undefined,
        isServed,
        heldConnection,
        installationTokenSent: typeof req.headers['x-aeolus-installation-token'] === 'string' ? req.headers['x-aeolus-installation-token'] : undefined,
        installation: { mode: installation, token: options.installationToken },
        installationConnect,
        setFleetEnabled,
        readFleet,
        deleteFleet,
        readConnection,
        connect,
        joinMachine,
        newSetupLine,
        listMachines,
        checkCrewSettings,
        listEnabledModels,
        setModelEnabled,
        guard,
        readMcpConfiguration,
        replaceMcpConfiguration,
        readTokenUsage,
        readUsageValues,
        readSubscriptionWindows,
      }),
    },
  };
  void server.register(fastifyTRPCPlugin, trpc);

  server.addHook('onClose', async () => {
    clearInterval(assigning);
    clearInterval(answering);
    inboxes.close();
    clearInterval(pruning);
    await pluginServer.close();
    await prisma.$disconnect();
  });

  return {
    server,
    pluginServer,
    restoreConnections: async () => {
      const restored: { fleetId: FleetId; ship: string }[] = [];
      for (const crew of await connections.connected()) {
        // A fleet that is off rests: its connection waits, unread, for it to be on again.
        if (!(await isServed(crew.fleetId))) {
          continue;
        }
        const connection = await readConnection(crew.fleetId);
        if (connection.state === 'connected') {
          restored.push({ fleetId: crew.fleetId, ship: connection.ship?.name ?? crew.name });
        }
      }
      return restored;
    },
    assignOnce,
    startAssigning: (intervalMs) => {
      // One pass at a time: a pass that outlasts the interval makes the next one wait.
      let isPassing = false;
      assigning = setInterval(() => {
        if (isPassing) {
          return;
        }
        isPassing = true;
        assignOnce()
          .then((done) => {
            for (const { fleetId, outcome } of done) {
              if (outcome.assigned + outcome.explained + outcome.lost > 0) {
                server.log.info({ fleet: fleetId, ...outcome }, 'assignment pass');
              }
            }
          })
          .catch((error: unknown) => {
            server.log.error({ err: error }, 'assignment pass failed; the next pass tries again');
          })
          .finally(() => {
            isPassing = false;
          });
      }, intervalMs);
    },
    close: () => server.close(),
  };
}
