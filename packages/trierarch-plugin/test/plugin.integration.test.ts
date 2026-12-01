import { CREW_REQUEST_REASON_CONTENT_TYPE, isInReadReach, TRIERARCH_USAGE_CONTENT_TYPE } from '@aeolus-fleet/common';
import type { ShipId } from '@aeolus-fleet/common';
import type { FastifyInstance } from 'fastify';
import sodium from 'libsodium-wrappers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { createApp, createMigratedDatabase, createPrismaClient, createUseCases, FLEET_URL, newKey, operatorCaller, secretOf, unwrap, type PrismaClient } from '@aeolus-fleet/core/testing';

import { createPrismaGuardStore } from '../src/adapters/prisma/guard-store.js';
import { createPrismaClient as createPluginPrismaClient } from '../src/adapters/prisma/client.js';
import { createRestFleetDoor } from '../src/adapters/fleet/rest-fleet-door.js';
import { machineOutputSchema } from '../src/adapters/trpc/router.js';
import { createTrierarchPluginApp, type TrierarchPluginApp } from '../src/app.js';
import { connectPlugin, mutate, query, signIn } from './support/connection.js';
import { createPluginDatabase } from '../src/testing/database.js';
import { readTrustedRepositories } from '../src/core/repositories/trusted-repositories.js';
import { crewAsTrierarch, receiveAsTrierarch, reportAsTrierarch, trierarchDetails } from './support/trierarch.js';

// The trierarch plugin against a real fleet: it starts not connected, with no
// secret anywhere; the operator connects it as its ship (fleet:read,
// fleet:manage, crew:assign, crew:run, labels:define, labels:assign), keeps the crew token in its own database and is
// connected again after a restart. Machines join through it.

let fleetDatabaseUrl: string;
let fleetDatabase: PrismaClient;
let fleet: FastifyInstance;
let fleetUrl: string;
let pluginDatabaseUrl: string;
let useCases: ReturnType<typeof createUseCases>;
let argo: ReturnType<typeof operatorCaller>;
let shipId: ShipId;
let secret: string;
let cookie: string;
const apps: TrierarchPluginApp[] = [];

beforeEach(async () => {
  fleetDatabaseUrl = await createMigratedDatabase();
  fleetDatabase = createPrismaClient(fleetDatabaseUrl);
  useCases = createUseCases({ prisma: fleetDatabase });
  argo = operatorCaller(unwrap(await useCases.initialiseFleet({ name: 'home fleet' })));
  const commissioned = unwrap(
    await useCases.commissionShip(argo, {
      idempotencyKey: newKey(),
      name: 'trierarch-plugin',
      type: 'trierarch-plugin',
      kind: 'plugin',
      scopes: ['fleet:read', 'fleet:commission', 'crew:assign', 'crew:run', 'labels:define', 'labels:assign', 'scopes:declare'],
    }),
  );
  shipId = commissioned.shipId;
  secret = secretOf(commissioned.secret);
  fleet = createApp({ databaseUrl: fleetDatabaseUrl, publicUrl: FLEET_URL, logger: false });
  fleetUrl = await fleet.listen({ host: '127.0.0.1', port: 0 });
  cookie = await signIn(fleetUrl, unwrap(await useCases.issueSignInLink({ fleetId: argo.fleetId })).ticket);
  pluginDatabaseUrl = await createPluginDatabase();
});

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await fleet.close();
  await fleetDatabase.$disconnect();
});

/** A trierarch plugin process on the test's database, serving on a free port; with an installation token, a fleet is served once switched on. */
async function started(installationToken?: string): Promise<{ app: TrierarchPluginApp; address: string }> {
  const app = createTrierarchPluginApp({ databaseUrl: pluginDatabaseUrl, fleetUrl, logger: false, ...(installationToken === undefined ? {} : { installationToken }) });
  apps.push(app);
  await app.restoreConnections();
  return { app, address: await app.server.listen({ host: '127.0.0.1', port: 0 }) };
}

/** A trierarch plugin process, connected to the fleet. */
async function connected(): Promise<string> {
  const { address } = await started();
  const answer = await connectPlugin(address, { cookie, shipId, secret });
  expect(answer.status, await answer.clone().text()).toBe(200);
  return address;
}

const statusSchema = z.object({
  result: z.object({ data: z.object({ state: z.string(), ship: z.object({ shipId: z.string(), name: z.string() }).nullable(), lastShipId: z.string().nullable() }) }),
});

async function status(address: string) {
  return statusSchema.parse(await (await query(address, { procedure: 'connection.status', cookie })).json()).result.data;
}

const joinedSchema = z.object({
  result: z.object({ data: z.object({ shipId: z.string(), name: z.string(), prompt: z.string(), crewLines: z.array(z.object({ harness: z.string(), line: z.string() })), secret: z.string(), setupLine: z.string() }) }),
});

describe('a trierarch plugin process that was never connected', () => {
  it('starts not connected, its health saying only up and its version only the version it runs', async () => {
    const { address } = await started();

    await expect(status(address)).resolves.toEqual({ state: 'not-connected', ship: null, lastShipId: null });
    const health = await fetch(`${address}/api/health`);
    expect(health.status).toBe(200);
    await expect(health.json()).resolves.toEqual({ status: 'ok' });
    const version = z.record(z.string(), z.string()).parse(await (await fetch(`${address}/api/version`)).json());
    expect(Object.keys(version)).toEqual(['trierarchPlugin']);
    expect(version.trierarchPlugin).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('refuses a join and the machines until it is connected', async () => {
    const { address } = await started();

    await expect(mutate(address, { procedure: 'machines.join', cookie, body: { name: 'mac-studio' } }).then((response) => response.status)).resolves.toBe(412);
    await expect(query(address, { procedure: 'machines.list', cookie }).then((response) => response.status)).resolves.toBe(412);
  });
});

describe('connecting the trierarch plugin', () => {
  it('registers its ship with the secret, as a server in the aeolus-trierarch-plugin harness, and is connected as it', async () => {
    const address = await connected();

    await expect(status(address)).resolves.toEqual({ state: 'connected', ship: { shipId, name: 'trierarch-plugin' }, lastShipId: shipId });
    await expect(fleetDatabase.lease.findFirstOrThrow({ where: { shipId, endedAt: null } })).resolves.toMatchObject({ location: 'SERVER', harness: 'aeolus-trierarch-plugin' });
  });

  it('is refused for a ship without crew:assign', async () => {
    const manager = unwrap(await useCases.commissionShip(argo, { idempotencyKey: newKey(), name: 'manager', type: 'trierarch-plugin', scopes: ['fleet:read', 'fleet:commission', 'fleet:manage'] }));
    const { address } = await started();

    const refused = await connectPlugin(address, { cookie, shipId: manager.shipId, secret: secretOf(manager.secret) });

    expect(refused.status).toBe(400);
    await expect(status(address)).resolves.toMatchObject({ state: 'not-connected' });
  });

  it('is connected again after a restart with the kept crew token, without a new lease', async () => {
    await connected();
    await apps.splice(0)[0]?.close();

    const { address } = await started();

    await expect(status(address)).resolves.toMatchObject({ state: 'connected' });
    await expect(fleetDatabase.lease.count({ where: { shipId } })).resolves.toBe(1);
  });
});

describe('a machine joining', () => {
  it('commissions a ship of kind and type trierarch with exactly send, receive and crew:run, and answers its starting prompt and setup line', async () => {
    const address = await connected();

    const answer = await mutate(address, { procedure: 'machines.join', cookie, body: { name: 'mac-studio' } });

    expect(answer.status, await answer.clone().text()).toBe(200);
    const joined = joinedSchema.parse(await answer.json()).result.data;
    const ship = await fleetDatabase.ship.findUniqueOrThrow({ where: { id: joined.shipId } });
    expect({ name: ship.name, kind: ship.kind, type: ship.type, scopes: [...ship.scopes].sort() }).toEqual({ name: 'mac-studio', kind: 'trierarch', type: 'trierarch', scopes: ['crew:run', 'messages:receive', 'messages:send'] });
    expect(joined.prompt).toContain(joined.secret);
    expect(joined.crewLines.map((line) => line.harness)).toContain('claude-code');
    expect(joined.setupLine).toBe(`bash <(curl -fsSL https://raw.githubusercontent.com/ThomasHendrickx/aeolus-fleet-trierarch/main/install.sh) --fleet-url ${fleetUrl} --ship-id ${joined.shipId} --plugin-ship-id ${shipId} --secret-stdin <<< '${joined.secret}'`);
  });

  it('is refused for a name an active ship holds', async () => {
    const address = await connected();

    await expect(mutate(address, { procedure: 'machines.join', cookie, body: { name: 'trierarch-plugin' } }).then((response) => response.status)).resolves.toBe(409);
  });

  it('is refused without a console session of the fleet', async () => {
    const address = await connected();

    await expect(mutate(address, { procedure: 'machines.join', cookie: 'aeolus_session=forged', body: { name: 'mac-studio' } }).then((response) => response.status)).resolves.toBe(401);
  });
});

const newSetupLineSchema = z.object({ result: z.object({ data: z.object({ shipId: z.string(), setupLine: z.string() }) }) });

/** The console's origin in these tests: the fleet's own, as when no other one is configured. */
const CONSOLE_ORIGIN = new URL(FLEET_URL).origin;

/** The secret a setup line carries, its last flag. */
function secretInLine(setupLine: string): string {
  return z.string().parse(setupLine.split("<<< '")[1]?.slice(0, -1));
}

describe('a new setup line for a machine (aeolus-fleet#1239)', () => {
  it("releases a crewed machine as the operator and answers a line with a new secret, which crews it while the old secret no longer does", async () => {
    const address = await connected();
    const joined = joinedSchema.parse(await (await mutate(address, { procedure: 'machines.join', cookie, body: { name: 'mac-studio' } })).json()).result.data;
    const machineId = z.templateLiteral(['shp_', z.string()]).parse(joined.shipId);
    await crewAsTrierarch(fleetUrl, { shipId: machineId, secret: joined.secret });

    const answer = await mutate(address, { procedure: 'machines.newSetupLine', cookie, origin: CONSOLE_ORIGIN, body: { shipId: machineId } });

    expect(answer.status, await answer.clone().text()).toBe(200);
    const { setupLine } = newSetupLineSchema.parse(await answer.json()).result.data;
    const newSecret = secretInLine(setupLine);
    expect(setupLine).toBe(`bash <(curl -fsSL https://raw.githubusercontent.com/ThomasHendrickx/aeolus-fleet-trierarch/main/install.sh) --fleet-url ${fleetUrl} --ship-id ${machineId} --plugin-ship-id ${shipId} --secret-stdin <<< '${newSecret}'`);
    await expect(crewAsTrierarch(fleetUrl, { shipId: machineId, secret: joined.secret })).rejects.toThrow();
    await expect(crewAsTrierarch(fleetUrl, { shipId: machineId, secret: newSecret })).resolves.toBeDefined();
  });

  it("is refused without the console's Origin, and the machine keeps its crew", async () => {
    const address = await connected();
    const joined = joinedSchema.parse(await (await mutate(address, { procedure: 'machines.join', cookie, body: { name: 'mac-studio' } })).json()).result.data;
    const machineId = z.templateLiteral(['shp_', z.string()]).parse(joined.shipId);
    await crewAsTrierarch(fleetUrl, { shipId: machineId, secret: joined.secret });

    const answer = await mutate(address, { procedure: 'machines.newSetupLine', cookie, origin: 'https://elsewhere.example.com', body: { shipId: machineId } });

    expect(answer.status).toBe(403);
    expect((await fleetDatabase.lease.findMany({ where: { shipId: machineId, endedAt: null } })).length).toBe(1);
  });

  it('is refused for a ship that is not a machine', async () => {
    const address = await connected();

    const answer = await mutate(address, { procedure: 'machines.newSetupLine', cookie, origin: CONSOLE_ORIGIN, body: { shipId } });

    expect(answer.status).toBe(404);
  });
});

describe('a joined machine reporting', () => {
  it("reaches the trierarch plugin: the machines list shows its trierarch's report and details", async () => {
    const address = await connected();
    const joined = joinedSchema.parse(await (await mutate(address, { procedure: 'machines.join', cookie, body: { name: 'mac-studio' } })).json()).result.data;
    const machineShipId = z.templateLiteral(['shp_', z.string()]).parse(joined.shipId);
    // The machine's trierarch, as init and run make it: registered with the secret the join answered, then reporting as its own ship.
    await reportAsTrierarch(fleetUrl, { shipId: machineShipId, secret: joined.secret, setup: { caps: { ships: 6, running: 3 }, flags: ['--remote-control'], version: '0.19.0' } });

    const listed = z.object({ result: z.object({ data: z.array(machineOutputSchema) }) }).parse(await (await query(address, { procedure: 'machines.list', cookie })).json()).result.data;
    // When it was last seen and reported is the fleet's clock: present, not compared.
    expect(listed.map((machine) => ({ ...machine, lastSeenAt: machine.lastSeenAt !== null, report: machine.report && { ...machine.report, reportedAt: null } }))).toEqual([
      {
        shipId: joined.shipId,
        name: 'mac-studio',
        status: 'crewed',
        lastSeenAt: true,
        isSilent: false,
        report: { state: 'idle', note: '0 of 6 running', reportedAt: null },
        details: {
          harnesses: [{ harness: 'claude-code', options: { type: 'object', properties: {}, additionalProperties: false }, flags: ['--remote-control'], riskyFlags: [] }],
          workspaces: { repositories: ['aeolus-fleet'], folders: [] },
          caps: { ships: 6, running: 3 },
          kept: [],
          orphans: [],
          runtime: 'host',
          version: '0.19.0',
        },
      },
    ]);
  });
});

describe('assignment against a real fleet', () => {
  it('two trierarch plugin passes race for one request, and exactly one assignment is stored', async () => {
    const address = await connected();
    const joined = joinedSchema.parse(await (await mutate(address, { procedure: 'machines.join', cookie, body: { name: 'mac-studio' } })).json()).result.data;
    const machineShipId = z.templateLiteral(['shp_', z.string()]).parse(joined.shipId);
    await reportAsTrierarch(fleetUrl, { shipId: machineShipId, secret: joined.secret, setup: { caps: { ships: 4, running: 2 }, flags: [], version: '0.19.0' } });
    const scout = unwrap(await useCases.commissionShip(argo, { idempotencyKey: newKey(), name: 'scout', type: 'implementer' }));
    unwrap(await useCases.requestCrew(argo, { shipId: scout.shipId, settings: { harness: 'claude-code', workspace: { kind: 'repositories', main: { repository: 'aeolus-fleet' }, subRepositories: [] }, options: {} } }));
    // A second process on the same database, crewing the same ship with the kept crew token.
    const second = await started();

    const [first, other] = await Promise.all([apps[0]?.assignOnce() ?? Promise.resolve([]), second.app.assignOnce()]);

    const assigned = [...first, ...other].reduce((sum, { outcome }) => sum + outcome.assigned, 0);
    expect(assigned).toBe(1);
    await expect(fleetDatabase.crewRequest.findUniqueOrThrow({ where: { shipId: scout.shipId } })).resolves.toMatchObject({ assignedTo: joined.shipId, reason: null });
    await expect(fleetDatabase.event.count({ where: { type: 'CrewAssigned', shipId: scout.shipId } })).resolves.toBe(1);
  });

  it('writes the reason on a request no trierarch can take', async () => {
    await connected();
    const scout = unwrap(await useCases.commissionShip(argo, { idempotencyKey: newKey(), name: 'scout', type: 'implementer' }));
    unwrap(await useCases.requestCrew(argo, { shipId: scout.shipId, settings: { harness: 'codex', workspace: { kind: 'folder', name: 'notes' }, options: {} } }));

    await apps[0]?.assignOnce();

    await expect(fleetDatabase.crewRequest.findUniqueOrThrow({ where: { shipId: scout.shipId } })).resolves.toMatchObject({ assignedTo: null, reason: 'no trierarch reports yet' });
  });
});

describe("the fleet's enabled models against a real fleet (model governance)", () => {
  it("an operator enables a model, and the next pass leaves a request naming another waiting with model not available; disabling the last places it", async () => {
    const address = await connected();
    const joined = joinedSchema.parse(await (await mutate(address, { procedure: 'machines.join', cookie, body: { name: 'mac-studio' } })).json()).result.data;
    const machineShipId = z.templateLiteral(['shp_', z.string()]).parse(joined.shipId);
    await reportAsTrierarch(fleetUrl, { shipId: machineShipId, secret: joined.secret, setup: { caps: { ships: 4, running: 2 }, flags: [], version: '0.19.0' } });
    const scout = unwrap(await useCases.commissionShip(argo, { idempotencyKey: newKey(), name: 'scout', type: 'implementer' }));
    unwrap(await useCases.requestCrew(argo, { shipId: scout.shipId, settings: { harness: 'claude-code', workspace: { kind: 'repositories', main: { repository: 'aeolus-fleet' }, subRepositories: [] }, options: { model: 'claude-opus-5-5' } } }));

    const enabled = await mutate(address, { procedure: 'models.enable', cookie, body: { model: 'claude-sonnet-5-5' } });
    expect(await enabled.json()).toEqual({ result: { data: ['claude-sonnet-5-5'] } });
    await apps[0]?.assignOnce();

    await expect(fleetDatabase.crewRequest.findUniqueOrThrow({ where: { shipId: scout.shipId } })).resolves.toMatchObject({ assignedTo: null, reason: 'model not available: claude-opus-5-5' });

    await mutate(address, { procedure: 'models.disable', cookie, body: { model: 'claude-sonnet-5-5' } });
    await apps[0]?.assignOnce();

    await expect(fleetDatabase.crewRequest.findUniqueOrThrow({ where: { shipId: scout.shipId } })).resolves.toMatchObject({ assignedTo: joined.shipId });
  });
});

describe('telling the requester why its crew request waits, against a real fleet', () => {
  it('tells the ship that made a request naming a model not available, once, as the trierarch plugin\'s ship', async () => {
    const address = await connected();
    const joined = joinedSchema.parse(await (await mutate(address, { procedure: 'machines.join', cookie, body: { name: 'mac-studio' } })).json()).result.data;
    const machineShipId = z.templateLiteral(['shp_', z.string()]).parse(joined.shipId);
    await reportAsTrierarch(fleetUrl, { shipId: machineShipId, secret: joined.secret, setup: { caps: { ships: 4, running: 2 }, flags: [], version: '0.19.0' } });
    const scout = unwrap(await useCases.commissionShip(argo, { idempotencyKey: newKey(), name: 'scout', type: 'implementer' }));
    unwrap(await useCases.requestCrew(argo, { shipId: scout.shipId, settings: { harness: 'claude-code', workspace: { kind: 'repositories', main: { repository: 'aeolus-fleet' }, subRepositories: [] }, options: { model: 'claude-opus-5-5' } } }));
    await mutate(address, { procedure: 'models.enable', cookie, body: { model: 'claude-sonnet-5-5' } });

    await apps[0]?.assignOnce();
    await apps[0]?.assignOnce();

    const inbox = await useCases.readInbox(argo, { filter: 'all' });
    const items = inbox.isOk ? inbox.value.items : [];
    const reasons = items.filter((entry) => entry.message.contentType === CREW_REQUEST_REASON_CONTENT_TYPE);
    expect(reasons.map((entry) => ({ payload: z.string().transform((text): unknown => JSON.parse(text)).parse(entry.message.payload), sender: entry.message.sender.name }))).toEqual([
      { payload: { shipId: scout.shipId, shipName: 'scout', settingsVersion: 1, reason: 'model not available: claude-opus-5-5' }, sender: 'trierarch-plugin' },
    ]);
  });

  it('tells argo, naming the requester, when the ship that made the request is retired', async () => {
    const address = await connected();
    const joined = joinedSchema.parse(await (await mutate(address, { procedure: 'machines.join', cookie, body: { name: 'mac-studio' } })).json()).result.data;
    const machineShipId = z.templateLiteral(['shp_', z.string()]).parse(joined.shipId);
    await reportAsTrierarch(fleetUrl, { shipId: machineShipId, secret: joined.secret, setup: { caps: { ships: 4, running: 2 }, flags: [], version: '0.19.0' } });
    const orchestrator = unwrap(await useCases.commissionShip(argo, { idempotencyKey: newKey(), name: 'orchestrator', type: 'orchestrator', scopes: ['fleet:manage'] }));
    const scout = unwrap(await useCases.commissionShip(argo, { idempotencyKey: newKey(), name: 'scout', type: 'implementer' }));
    const asOrchestrator = { shipId: orchestrator.shipId, fleetId: argo.fleetId, kind: 'agent' as const, scopes: ['fleet:manage' as const] };
    unwrap(await useCases.requestCrew(asOrchestrator, { shipId: scout.shipId, settings: { harness: 'claude-code', workspace: { kind: 'repositories', main: { repository: 'aeolus-fleet' }, subRepositories: [] }, options: { model: 'claude-opus-5-5' } } }));
    unwrap(await useCases.retireShip(argo, { shipId: orchestrator.shipId }));
    await mutate(address, { procedure: 'models.enable', cookie, body: { model: 'claude-sonnet-5-5' } });

    await apps[0]?.assignOnce();
    await apps[0]?.assignOnce();

    const inbox = await useCases.readInbox(argo, { filter: 'all' });
    const items = inbox.isOk ? inbox.value.items : [];
    const fromPlugin = items.filter((entry) => entry.message.sender.name === 'trierarch-plugin').map((entry) => entry.message.payload);
    expect(fromPlugin).toEqual([
      "Ship scout waits: model not available: claude-opus-5-5\n\nShip scout's crew request (settings version 1) waits: model not available: claude-opus-5-5. Ship orchestrator made it and is retired, so the trierarch plugin tells argo.",
    ]);
  });
});

describe('machine labels against a real fleet (#102)', () => {
  it('labels a machine from the machine its trierarch reports, and places a request only on a machine that carries its labels', async () => {
    const address = await connected();
    const joined = joinedSchema.parse(await (await mutate(address, { procedure: 'machines.join', cookie, body: { name: 'mac-studio' } })).json()).result.data;
    const machineShipId = z.templateLiteral(['shp_', z.string()]).parse(joined.shipId);
    await reportAsTrierarch(fleetUrl, { shipId: machineShipId, secret: joined.secret, setup: { caps: { ships: 4, running: 2 }, flags: [], version: '0.20.0', machine: { os: 'macos', arch: 'arm64' } } });

    await apps[0]?.assignOnce();

    const labels = await useCases.listLabels(argo);
    expect(labels.map((label) => ({ key: label.key, values: label.values.map((value) => value.value), owner: label.owner.kind === 'ship' ? label.owner.name : label.owner.kind }))).toEqual([
      { key: 'arch', values: ['arm64', 'amd64'], owner: 'trierarch-plugin' },
      { key: 'os', values: ['macos', 'linux', 'windows'], owner: 'trierarch-plugin' },
      { key: 'trierarch', values: ['machine', 'plugin'], owner: 'trierarch-plugin' },
    ]);
    const machine = (await useCases.listFleet(argo)).ships.filter(isInReadReach).find((ship) => ship.id === machineShipId);
    expect(machine?.labels.map((label) => `${label.key}=${label.value}`)).toEqual(['arch=arm64', 'os=macos', 'trierarch=machine']);

    const valueOf = async (key: string, value: string) => unwrap(await useCases.findLabelValue(argo, { key, value })).valueId;
    const settings = { harness: 'claude-code', workspace: { kind: 'repositories', main: { repository: 'aeolus-fleet' }, subRepositories: [] }, options: {} };
    const scout = unwrap(await useCases.commissionShip(argo, { idempotencyKey: newKey(), name: 'scout', type: 'implementer' }));
    unwrap(await useCases.requestCrew(argo, { shipId: scout.shipId, settings: { ...settings, machineLabels: [await valueOf('os', 'linux')] } }));
    const lookout = unwrap(await useCases.commissionShip(argo, { idempotencyKey: newKey(), name: 'lookout', type: 'implementer' }));
    unwrap(await useCases.requestCrew(argo, { shipId: lookout.shipId, settings: { ...settings, machineLabels: [await valueOf('os', 'macos'), await valueOf('arch', 'arm64')] } }));

    await apps[0]?.assignOnce();

    await expect(fleetDatabase.crewRequest.findUniqueOrThrow({ where: { shipId: scout.shipId } })).resolves.toMatchObject({ assignedTo: null, reason: 'no machine matches its labels' });
    await expect(fleetDatabase.crewRequest.findUniqueOrThrow({ where: { shipId: lookout.shipId } })).resolves.toMatchObject({ assignedTo: joined.shipId, reason: null });
  });
});

describe('checking crew settings before a request (#245)', () => {
  const checkSchema = z.object({ result: z.object({ data: z.object({ kind: z.string(), field: z.string().optional() }) }) });

  it("answers from the fleet's trierarchs: settings a reporting trierarch offers fit, a harness none offers is refused by field", async () => {
    const address = await connected();
    const joined = joinedSchema.parse(await (await mutate(address, { procedure: 'machines.join', cookie, body: { name: 'mac-studio' } })).json()).result.data;
    const machineShipId = z.templateLiteral(['shp_', z.string()]).parse(joined.shipId);
    await reportAsTrierarch(fleetUrl, { shipId: machineShipId, secret: joined.secret, setup: { caps: { ships: 4, running: 2 }, flags: [], version: '0.19.0' } });
    const settings = { harness: 'claude-code', workspace: { kind: 'repositories', main: { repository: 'aeolus-fleet' }, subRepositories: [] }, options: {} };

    const fits = checkSchema.parse(await (await query(address, { procedure: 'requests.check', cookie, input: { settings } })).json()).result.data;
    const refused = checkSchema.parse(await (await query(address, { procedure: 'requests.check', cookie, input: { settings: { ...settings, harness: 'codex' } } })).json()).result.data;

    expect(fits).toEqual({ kind: 'fits' });
    expect(refused).toMatchObject({ kind: 'refused', field: 'harness' });
  });
});

describe('telling argo (#365)', () => {
  it('tells argo once per idempotency key, as its own ship stating no model', async () => {
    const door = createRestFleetDoor(fleetUrl);
    const registered = await door.register({ shipId, secret });
    const crewToken = registered.isOk ? registered.value.crewToken : '';
    const notice = { text: 'Ship scout runs claude-sonnet-5-5, but its crew request asks for claude-opus-5-5.', idempotencyKey: 'trierarch-plugin:test' };

    await expect(door.tellArgo(crewToken, notice)).resolves.toEqual({ isOk: true, value: undefined });
    await expect(door.tellArgo(crewToken, notice)).resolves.toEqual({ isOk: true, value: undefined });

    const inbox = await useCases.readInbox(argo, { filter: 'all' });
    const items = inbox.isOk ? inbox.value.items : [];
    expect(items.map((entry) => ({ payload: entry.message.payload, sender: entry.message.sender.name }))).toEqual([{ payload: notice.text, sender: 'trierarch-plugin' }]);
    const listed = await door.listShips(crewToken);
    const self = listed.isOk ? listed.value.find((ship) => ship.shipId === shipId) : undefined;
    expect(self?.model).toBeNull();
  });
});

describe('a request given back (#382)', () => {
  it("lists the trierarchs that gave it back, so placement leaves them out", async () => {
    const door = createRestFleetDoor(fleetUrl);
    const registered = await door.register({ shipId, secret });
    const crewToken = registered.isOk ? registered.value.crewToken : '';
    const machine = unwrap(await useCases.commissionShip(argo, { idempotencyKey: newKey(), name: 'mac-studio', type: 'trierarch', scopes: ['crew:run'] }));
    const scout = unwrap(await useCases.commissionShip(argo, { idempotencyKey: newKey(), name: 'scout', type: 'implementer' }));
    unwrap(await useCases.requestCrew(argo, { shipId: scout.shipId, settings: { workspace: { kind: 'repositories', main: { repository: 'aeolus-fleet' }, subRepositories: [] }, options: {} } }));
    await door.assignCrew(crewToken, { shipId: scout.shipId, trierarchShipId: machine.shipId, settingsVersion: 1 });
    const machineCaller = { fleetId: argo.fleetId, shipId: machine.shipId, kind: 'agent' as const, scopes: ['messages:send' as const, 'messages:receive' as const, 'crew:run' as const] };
    unwrap(await useCases.giveBackCrewRequest(machineCaller, { shipId: scout.shipId, settingsVersion: 1, reason: 'mac-studio: claude-code 2.1.293 refused claude-opus-5-5' }));

    const listed = await door.listShips(crewToken);

    const request = listed.isOk ? listed.value.find((ship) => ship.shipId === scout.shipId)?.crewRequest : undefined;
    expect(request).toMatchObject({ assignedTo: null, givenBack: [{ trierarchShipId: machine.shipId, reason: 'mac-studio: claude-code 2.1.293 refused claude-opus-5-5' }] });
  });
});

/** The fleet's trierarch label, as the trierarch plugin defined it. */
async function trierarchLabelId(): Promise<string> {
  const label = (await useCases.listLabels(argo)).find((each) => each.key === 'trierarch');
  return z.string().parse(label?.id);
}

/** Every rule the fleet holds declared, by the ship that declared it. */
async function declared(): Promise<{ shipId: string; rules: unknown[] }[]> {
  return (await useCases.readDeclaredNetworkRules(argo)).map(({ declarer, rules }) => ({ shipId: declarer.kind === 'ship' ? declarer.shipId : declarer.kind, rules: [...rules] })).filter((each) => each.rules.length > 0);
}

/** The fleet down and up again on the same address: the trierarch plugin's calls meanwhile get no answer. */
async function fleetDown(): Promise<() => Promise<void>> {
  const { port } = new URL(fleetUrl);
  await fleet.close();
  return async () => {
    fleet = createApp({ databaseUrl: fleetDatabaseUrl, publicUrl: FLEET_URL, logger: false });
    await fleet.listen({ host: '127.0.0.1', port: Number(port) });
  };
}

describe('the trierarch reach against a real fleet (#573, decision 0037)', () => {
  it('a pass labels every trierarch ship trierarch=machine and its own ship trierarch=plugin, and declares trierarch=* to trierarch=*, once', async () => {
    const address = await connected();
    const joined = joinedSchema.parse(await (await mutate(address, { procedure: 'machines.join', cookie, body: { name: 'mac-studio' } })).json()).result.data;

    await apps[0]?.assignOnce();
    await apps[0]?.assignOnce();

    const machine = (await useCases.listFleet(argo)).ships.filter(isInReadReach).find((ship) => ship.id === joined.shipId);
    expect(machine?.labels.map((label) => `${label.key}=${label.value}`)).toEqual(['trierarch=machine']);
    const own = (await useCases.listFleet(argo)).ships.filter(isInReadReach).find((ship) => ship.id === shipId);
    expect(own?.labels.map((label) => `${label.key}=${label.value}`)).toEqual(['trierarch=plugin']);
    const term = { labelId: await trierarchLabelId(), value: '*' };
    await expect(declared()).resolves.toEqual([{ shipId, rules: [{ verb: 'send', from: [term], to: [term] }] }]);
    await expect(fleetDatabase.event.count({ where: { type: 'NetworkRulesDeclared' } })).resolves.toBe(1);
  });
});

describe('the trusted repositories against a real fleet (aeolus-fleet#384)', () => {
  it('a pass sends a joined trierarch the trusted repositories once, as the trierarch plugin\'s ship', async () => {
    const listed = readTrustedRepositories({ hemma: 'git@github.com:ThomasHendrickx/hemma.git' });
    const trustedRepositories = listed.isOk ? listed.value : { repositories: [] };
    const app = createTrierarchPluginApp({ databaseUrl: pluginDatabaseUrl, fleetUrl, logger: false, trustedRepositories });
    apps.push(app);
    const address = await app.server.listen({ host: '127.0.0.1', port: 0 });
    expect((await connectPlugin(address, { cookie, shipId, secret })).status).toBe(200);
    const joined = joinedSchema.parse(await (await mutate(address, { procedure: 'machines.join', cookie, body: { name: 'mac-studio' } })).json()).result.data;

    await app.assignOnce();
    await app.assignOnce();

    const machine = { shipId: z.templateLiteral(['shp_', z.string()]).parse(joined.shipId), secret: joined.secret };
    const received = await receiveAsTrierarch(fleetUrl, machine);
    expect(received.filter((each) => each.contentType.includes('trusted-repositories'))).toEqual([
      {
        senderShipId: shipId,
        contentType: 'application/vnd.aeolus.trierarch.trusted-repositories+json',
        payload: '{"repositories":[{"name":"hemma","url":"git@github.com:ThomasHendrickx/hemma.git"}]}',
      },
    ]);
  });
});

describe('a trierarch asking for the trusted repositories again (aeolus-fleet#384)', () => {
  it('a machine set up before, which dropped the list, asks once it knows the plugin\'s ship and gets the list on the next pass', async () => {
    const listed = readTrustedRepositories({ hemma: 'git@github.com:ThomasHendrickx/hemma.git' });
    const trustedRepositories = listed.isOk ? listed.value : { repositories: [] };
    const app = createTrierarchPluginApp({ databaseUrl: pluginDatabaseUrl, fleetUrl, logger: false, trustedRepositories });
    apps.push(app);
    const address = await app.server.listen({ host: '127.0.0.1', port: 0 });
    expect((await connectPlugin(address, { cookie, shipId, secret })).status).toBe(200);
    const joined = joinedSchema.parse(await (await mutate(address, { procedure: 'machines.join', cookie, body: { name: 'mac-studio' } })).json()).result.data;
    const machine = await crewAsTrierarch(fleetUrl, { shipId: z.templateLiteral(['shp_', z.string()]).parse(joined.shipId), secret: joined.secret });
    await app.assignOnce();
    // The trusted repositories alone: a trierarch that states no sealing key is sent no MCP configuration.
    await expect(machine.receive()).resolves.toHaveLength(1);

    await machine.send({ shipId, contentType: 'application/vnd.aeolus.trierarch.trusted-repositories-request+json', payload: '{}' });
    await expect
      .poll(
        async () => {
          await app.assignOnce();
          return (await machine.receive()).map((delivery) => delivery.contentType);
        },
        { timeout: 15_000, interval: 500 },
      )
      .toEqual(['application/vnd.aeolus.trierarch.trusted-repositories+json']);
  });
});

describe("a fleet's MCP configuration against a real fleet (the fleet crew MCP design)", () => {
  const CONFIGURATION_TYPE = 'application/vnd.aeolus.trierarch.mcp-configuration+json';
  const APPLIED_TYPE = 'application/vnd.aeolus.trierarch.mcp-configuration-applied+json';
  const REQUEST_TYPE = 'application/vnd.aeolus.trierarch.mcp-configuration-request+json';
  /** A value no real credential looks like, searched for wherever the fleet and the log keep anything. */
  const VALUE = 'Bearer test-value-only-sealed-7f3c';
  const GRAPH = { name: 'company-graph', url: 'https://graph.example.invalid/mcp', tools: ['read_neo4j_cypher'], credential: { secret: 'graph-token', header: 'Authorization' } };
  const configurationSchema = z.object({
    fleetId: z.string(),
    pluginShipId: z.string(),
    version: z.number(),
    publicKey: z.string(),
    servers: z.array(z.unknown()),
    secrets: z.array(z.object({ name: z.string(), sealed: z.string() })),
  });

  /** A trierarch plugin process with a log to search, connected, with a joined machine. */
  async function aMachine(): Promise<{ app: TrierarchPluginApp; address: string; machine: { shipId: ShipId; secret: string }; logged: string[] }> {
    const logged: string[] = [];
    const stream = { write: (line: string) => logged.push(line) };
    const app = createTrierarchPluginApp({ databaseUrl: pluginDatabaseUrl, fleetUrl, logger: { level: 'trace', stream } });
    apps.push(app);
    const address = await app.server.listen({ host: '127.0.0.1', port: 0 });
    expect((await connectPlugin(address, { cookie, shipId, secret })).status).toBe(200);
    const joined = joinedSchema.parse(await (await mutate(address, { procedure: 'machines.join', cookie, body: { name: 'mac-studio' } })).json()).result.data;
    return { app, address, machine: { shipId: z.templateLiteral(['shp_', z.string()]).parse(joined.shipId), secret: joined.secret }, logged };
  }

  /** Replaces the fleet's set through the API as the console's server would, with the console's Origin. */
  async function replace(address: string, body: unknown): Promise<Response> {
    return mutate(address, { procedure: 'mcp.replace', cookie, body, origin: new URL(fleetUrl).origin });
  }

  /** A key pair as `aeolus-trierarch init` makes one, and the report details that state its public key and offer company-graph on Claude Code. */
  async function aSealingKey() {
    await sodium.ready;
    const pair = sodium.crypto_box_keypair();
    const publicKey = sodium.to_base64(pair.publicKey, sodium.base64_variants.ORIGINAL);
    const open = (sealed: string) => sodium.to_string(sodium.crypto_box_seal_open(sodium.from_base64(sealed, sodium.base64_variants.ORIGINAL), pair.publicKey, pair.privateKey));
    const offered = trierarchDetails({ caps: { ships: 4, running: 2 }, flags: [], version: '0.30.0' });
    const details = { ...offered, harnesses: offered.harnesses.map((harness) => ({ ...harness, mcpServers: ['company-graph'] })), sealingKey: { scheme: 'nacl-sealed-box', publicKey } };
    return { publicKey, open, details };
  }

  /** Every row of every table of a database, as text. */
  async function everythingStored(database: PrismaClient, tables?: readonly string[]): Promise<string> {
    const named = tables ?? (await database.$queryRawUnsafe<{ table_name: string }[]>("SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'")).map((each) => each.table_name);
    const rows = await Promise.all(named.map((table) => database.$queryRawUnsafe<{ row: string }[]>(`SELECT row_to_json(t)::text AS row FROM "${table}" t`)));
    return rows.flat().map((each) => each.row).join('\n');
  }

  const WITH_GRAPH = { expectedVersion: 0, servers: [GRAPH], secrets: ['graph-token'], secretValues: { 'graph-token': VALUE } };

  it("a manager's replacement reaches a crewed trierarch whole, sealed to its key, which opens it", async () => {
    const { app, address, machine } = await aMachine();
    const trierarch = await crewAsTrierarch(fleetUrl, machine);
    const key = await aSealingKey();
    await trierarch.report(key.details);

    const replaced = await replace(address, WITH_GRAPH);
    expect(replaced.status, await replaced.clone().text()).toBe(200);
    await app.assignOnce();

    const sent = (await trierarch.receive()).filter((each) => each.contentType === CONFIGURATION_TYPE).map((each) => configurationSchema.parse(JSON.parse(each.payload)));
    expect(sent.map(({ secrets, ...rest }) => ({ ...rest, secrets: secrets.map(({ name, sealed }) => ({ name, value: key.open(sealed) })) }))).toEqual([
      {
        fleetId: argo.fleetId,
        pluginShipId: shipId,
        version: 1,
        publicKey: key.publicKey,
        servers: [{ name: 'company-graph', url: GRAPH.url, transport: 'streamable-http', tools: GRAPH.tools, credential: GRAPH.credential }],
        secrets: [{ name: 'graph-token', value: VALUE }],
      },
    ]);
  });

  it('the fleet stores the set only sealed, and neither the log nor the metadata the plugin keeps holds a value', async () => {
    const { app, address, machine, logged } = await aMachine();
    const trierarch = await crewAsTrierarch(fleetUrl, machine);
    await trierarch.report((await aSealingKey()).details);
    await replace(address, WITH_GRAPH);

    await app.assignOnce();

    expect((await trierarch.receive()).map((each) => each.contentType)).toContain(CONFIGURATION_TYPE);
    expect(await everythingStored(fleetDatabase)).not.toContain('test-value-only-sealed');
    expect(logged.join('')).not.toContain('test-value-only-sealed');
    const pluginDatabase = createPrismaClient(pluginDatabaseUrl);
    try {
      expect(await everythingStored(pluginDatabase, ['mcp_configurations', 'mcp_configuration_events', 'mcp_deliveries'])).not.toContain('test-value-only-sealed');
    } finally {
      await pluginDatabase.$disconnect();
    }
  });

  it('places a request naming company-graph only once the trierarch confirmed the version for its key', async () => {
    const { app, address, machine } = await aMachine();
    const trierarch = await crewAsTrierarch(fleetUrl, machine);
    const key = await aSealingKey();
    await trierarch.report(key.details);
    await replace(address, WITH_GRAPH);
    const scout = unwrap(await useCases.commissionShip(argo, { idempotencyKey: newKey(), name: 'scout', type: 'implementer' }));
    unwrap(await useCases.requestCrew(argo, { shipId: scout.shipId, settings: { harness: 'claude-code', workspace: { kind: 'repositories', main: { repository: 'aeolus-fleet' }, subRepositories: [] }, options: {}, mcpServers: ['company-graph'] } }));

    await app.assignOnce();
    await expect(fleetDatabase.crewRequest.findUniqueOrThrow({ where: { shipId: scout.shipId } })).resolves.toMatchObject({ assignedTo: null, reason: 'no trierarch offering claude-code offers MCP server company-graph' });

    await trierarch.send({ shipId, contentType: APPLIED_TYPE, payload: JSON.stringify({ fleetId: argo.fleetId, pluginShipId: shipId, version: 1, publicKey: key.publicKey }) });
    await expect
      .poll(
        async () => {
          await app.assignOnce();
          return (await fleetDatabase.crewRequest.findUniqueOrThrow({ where: { shipId: scout.shipId } })).assignedTo;
        },
        { timeout: 15_000, interval: 500 },
      )
      .toBe(machine.shipId);
  });

  it('a trierarch that asks gets a new copy on the next pass', async () => {
    const { app, machine } = await aMachine();
    const trierarch = await crewAsTrierarch(fleetUrl, machine);
    await trierarch.report((await aSealingKey()).details);
    await app.assignOnce();
    await trierarch.receive();

    await trierarch.send({ shipId, contentType: REQUEST_TYPE, payload: JSON.stringify({ fleetId: argo.fleetId, pluginShipId: shipId }) });
    await expect
      .poll(
        async () => {
          await app.assignOnce();
          return (await trierarch.receive()).map((delivery) => delivery.contentType);
        },
        { timeout: 15_000, interval: 500 },
      )
      .toEqual([CONFIGURATION_TYPE]);
  });

  it('a plugin restart after a write loses nothing: the next process sends the saved set', async () => {
    const { app, address, machine } = await aMachine();
    const trierarch = await crewAsTrierarch(fleetUrl, machine);
    await trierarch.report((await aSealingKey()).details);
    await replace(address, WITH_GRAPH);
    await app.close();

    const { app: restarted } = await started();
    await restarted.assignOnce();

    expect((await trierarch.receive()).filter((each) => each.contentType === CONFIGURATION_TYPE).map((each) => configurationSchema.parse(JSON.parse(each.payload)).version)).toEqual([1]);
  });

  it('a trierarch without a key is sent nothing', async () => {
    const { app, address, machine } = await aMachine();
    const trierarch = await crewAsTrierarch(fleetUrl, machine);
    await replace(address, WITH_GRAPH);

    await app.assignOnce();

    expect((await trierarch.receive()).map((each) => each.contentType)).not.toContain(CONFIGURATION_TYPE);
  });

  it('sends no message of the old contracts', async () => {
    const { app, machine } = await aMachine();
    const trierarch = await crewAsTrierarch(fleetUrl, machine);
    await trierarch.report((await aSealingKey()).details);

    await app.assignOnce();

    expect((await trierarch.receive()).map((each) => each.contentType).filter((type) => type.includes('mcp-servers') || type.includes('secrets'))).toEqual([]);
  });
});

describe('the trierarch plugin\'s scopes against a real fleet (decision 0055)', () => {
  it('a pass declares the namespace trierarch with join, repositories and guard, once', async () => {
    await connected();

    await apps[0]?.assignOnce();
    await apps[0]?.assignOnce();

    const namespace = (await useCases.listScopes(argo)).find((each) => each.namespace === 'trierarch');
    expect(namespace).toEqual({
      kind: 'plugin',
      namespace: 'trierarch',
      declaredBy: { id: shipId, name: 'trierarch-plugin' },
      scopes: [
        { scope: 'trierarch:join', description: 'Add a computer: join its trierarch to the fleet' },
        { scope: 'trierarch:repositories', description: 'Manage trusted repositories' },
        { scope: 'trierarch:guard', description: 'Manage guard repositories and floor' },
      ],
    });
    await expect(fleetDatabase.event.count({ where: { type: 'ScopesDeclared' } })).resolves.toBe(1);
  });
});

describe('the installation (decision 0021)', () => {
  const TOKEN = 'an-installation-token-of-at-least-32-characters';

  function installation(address: string, request: { procedure: string; body: unknown }): Promise<Response> {
    const headers = { 'content-type': 'application/json', 'x-aeolus-installation-token': TOKEN };
    return request.procedure === 'installation.get'
      ? fetch(`${address}/trpc/installation.get?input=${encodeURIComponent(JSON.stringify(request.body))}`, { headers })
      : fetch(`${address}/trpc/${request.procedure}`, { method: 'POST', headers, body: JSON.stringify(request.body) });
  }

  it.each([undefined, 'wrong'])('rejects a missing or wrong installation token: %s', async (sent) => {
    const { address } = await started(TOKEN);
    const response = await fetch(`${address}/trpc/installation.connect`, { method: 'POST', headers: { 'content-type': 'application/json', ...(sent === undefined ? {} : { 'x-aeolus-installation-token': sent }) }, body: JSON.stringify({ requestId: newKey(), fleetId: argo.fleetId, shipId, secret }) });
    expect(response.status).toBe(401);
  });

  it('hides installation connect without an installation token', async () => {
    const { address } = await started();
    expect((await installation(address, { procedure: 'installation.connect', body: { requestId: newKey(), fleetId: argo.fleetId, shipId, secret } })).status).toBe(404);
  });

  it.each([{ secret: '' }, { extra: true }, { fleetId: 'invalid' }, { shipId: 'invalid' }, { requestId: '' }])('requires the strict installation connect envelope: %j', async (change) => {
    const { address } = await started(TOKEN);
    expect((await installation(address, { procedure: 'installation.connect', body: { requestId: newKey(), fleetId: argo.fleetId, shipId, secret, ...change } })).status).toBe(400);
  });

  it('persists success across a process restart, checks off before replay, and keeps the connection over off/on', async () => {
    const { app, address } = await started(TOKEN);
    const fleetId = argo.fleetId;
    const body = { requestId: newKey(), fleetId, shipId, secret };
    expect((await installation(address, { procedure: 'installation.connect', body })).status).toBe(403);
    await installation(address, { procedure: 'installation.setEnabled', body: { requestId: newKey(), fleetId, enabled: true } });
    await expect(installation(address, { procedure: 'installation.connect', body }).then((response) => response.json())).resolves.toEqual({ result: { data: { enabled: true, connected: true } } });
    const crewed = await fleetDatabase.lease.findMany({ where: { shipId }, select: { id: true, endedAt: true } });
    await app.close();
    apps.splice(apps.indexOf(app), 1);
    const restarted = await started(TOKEN);
    const replay = { ...body, secret: 'a-different-secret' };
    await expect(installation(restarted.address, { procedure: 'installation.connect', body: replay }).then((response) => response.json())).resolves.toEqual({ result: { data: { enabled: true, connected: true } } });
    expect(await fleetDatabase.lease.findMany({ where: { shipId }, select: { id: true, endedAt: true } })).toEqual(crewed);
    await installation(restarted.address, { procedure: 'installation.setEnabled', body: { requestId: newKey(), fleetId, enabled: false } });
    expect((await installation(restarted.address, { procedure: 'installation.connect', body: replay })).status).toBe(403);
    await expect(installation(restarted.address, { procedure: 'installation.get', body: { fleetId } }).then((response) => response.json())).resolves.toEqual({ result: { data: { enabled: false, connected: true } } });
    await installation(restarted.address, { procedure: 'installation.setEnabled', body: { requestId: newKey(), fleetId, enabled: true } });
    expect((await installation(restarted.address, { procedure: 'installation.connect', body: replay })).status).toBe(200);
    expect((await installation(restarted.address, { procedure: 'installation.connect', body: { ...body, requestId: newKey() } })).status).toBe(409);
    expect((await installation(restarted.address, { procedure: 'installation.setEnabled', body: { requestId: body.requestId, fleetId, enabled: true } })).status).toBe(409);
  });

  it('retains one connection when installation hand-overs race', async () => {
    const { address } = await started(TOKEN);
    const fleetId = argo.fleetId;
    await installation(address, { procedure: 'installation.setEnabled', body: { requestId: newKey(), fleetId, enabled: true } });
    const responses = await Promise.all([newKey(), newKey()].map((requestId) => installation(address, { procedure: 'installation.connect', body: { requestId, fleetId, shipId, secret } })));
    expect(responses.filter((response) => response.status === 200)).toHaveLength(1);
    expect(responses.filter((response) => response.status === 400 || response.status === 409)).toHaveLength(1);
    expect(await fleetDatabase.lease.count({ where: { shipId, endedAt: null } })).toBe(1);
    await expect(installation(address, { procedure: 'installation.get', body: { fleetId } }).then((response) => response.json())).resolves.toEqual({ result: { data: { enabled: true, connected: true } } });
  });

  it('allows a refused hand-over to retry the same request id with a fresh secret', async () => {
    const { address } = await started(TOKEN);
    const fleetId = argo.fleetId;
    await installation(address, { procedure: 'installation.setEnabled', body: { requestId: newKey(), fleetId, enabled: true } });
    const body = { requestId: newKey(), fleetId, shipId, secret };
    expect((await installation(address, { procedure: 'installation.connect', body: { ...body, secret: 'wrong' } })).status).toBe(400);
    expect((await installation(address, { procedure: 'installation.connect', body })).status).toBe(200);
  });

  it('serves a fleet only once switched on: until then connect and join are refused', async () => {
    const { address } = await started(TOKEN);
    const fleetId = argo.fleetId;

    await expect(installation(address, { procedure: 'installation.connect', body: { requestId: newKey(), fleetId, shipId, secret } }).then((response) => response.status)).resolves.toBe(403);
    expect((await installation(address, { procedure: 'installation.setEnabled', body: { requestId: newKey(), fleetId, enabled: true } })).status).toBe(200);
    expect((await installation(address, { procedure: 'installation.connect', body: { requestId: newKey(), fleetId, shipId, secret } })).status).toBe(200);
    expect((await installation(address, { procedure: 'installation.setEnabled', body: { requestId: newKey(), fleetId, enabled: false } })).status).toBe(200);

    await expect(mutate(address, { procedure: 'machines.join', cookie, body: { name: 'mac-studio' } }).then((response) => response.status)).resolves.toBe(403);
    await expect(installation(address, { procedure: 'installation.get', body: { fleetId } }).then((response) => response.json())).resolves.toEqual({ result: { data: { enabled: false, connected: true } } });
  });

  it("forgets the fleet's connection and switch when the fleet is deleted", async () => {
    const { address } = await started(TOKEN);
    const fleetId = argo.fleetId;
    await installation(address, { procedure: 'installation.setEnabled', body: { requestId: newKey(), fleetId, enabled: true } });
    expect((await installation(address, { procedure: 'installation.connect', body: { requestId: newKey(), fleetId, shipId, secret } })).status).toBe(200);

    expect((await installation(address, { procedure: 'installation.delete', body: { requestId: newKey(), fleetId } })).status).toBe(200);

    await expect(installation(address, { procedure: 'installation.get', body: { fleetId } }).then((response) => response.json())).resolves.toEqual({ result: { data: { enabled: false, connected: false } } });
  });

  it('withdraws the declared rules when switched off, and declares them again on the first pass once on (#573)', async () => {
    const { app, address } = await started(TOKEN);
    const fleetId = argo.fleetId;
    await installation(address, { procedure: 'installation.setEnabled', body: { requestId: newKey(), fleetId, enabled: true } });
    expect((await installation(address, { procedure: 'installation.connect', body: { requestId: newKey(), fleetId, shipId, secret } })).status).toBe(200);
    await app.assignOnce();
    await expect(declared()).resolves.toHaveLength(1);

    expect((await installation(address, { procedure: 'installation.setEnabled', body: { requestId: newKey(), fleetId, enabled: false } })).status).toBe(200);
    await expect(declared()).resolves.toEqual([]);

    await installation(address, { procedure: 'installation.setEnabled', body: { requestId: newKey(), fleetId, enabled: true } });
    await app.assignOnce();
    await expect(declared()).resolves.toHaveLength(1);
  });

  it('withdraws on the next pass what a switch off could not, while the fleet did not answer', async () => {
    const { app, address } = await started(TOKEN);
    const fleetId = argo.fleetId;
    await installation(address, { procedure: 'installation.setEnabled', body: { requestId: newKey(), fleetId, enabled: true } });
    expect((await installation(address, { procedure: 'installation.connect', body: { requestId: newKey(), fleetId, shipId, secret } })).status).toBe(200);
    await app.assignOnce();
    const fleetUp = await fleetDown();

    expect((await installation(address, { procedure: 'installation.setEnabled', body: { requestId: newKey(), fleetId, enabled: false } })).status).toBe(200);
    await fleetUp();
    await expect(declared()).resolves.toHaveLength(1);

    await app.assignOnce();
    await expect(declared()).resolves.toEqual([]);
  });

  it('withdraws the declared rules before it forgets a deleted fleet, and refuses the delete while the fleet does not answer (#573)', async () => {
    const { app, address } = await started(TOKEN);
    const fleetId = argo.fleetId;
    await installation(address, { procedure: 'installation.setEnabled', body: { requestId: newKey(), fleetId, enabled: true } });
    expect((await installation(address, { procedure: 'installation.connect', body: { requestId: newKey(), fleetId, shipId, secret } })).status).toBe(200);
    await app.assignOnce();
    const fleetUp = await fleetDown();

    expect((await installation(address, { procedure: 'installation.delete', body: { requestId: newKey(), fleetId } })).status).toBe(502);
    await fleetUp();
    await expect(installation(address, { procedure: 'installation.get', body: { fleetId } }).then((response) => response.json())).resolves.toEqual({ result: { data: { enabled: true, connected: true } } });

    expect((await installation(address, { procedure: 'installation.delete', body: { requestId: newKey(), fleetId } })).status).toBe(200);
    await expect(declared()).resolves.toEqual([]);
  });
});

describe("argo pings the trierarch plugin's ship (blueprint, Ping; aeolus-fleet#1113)", () => {
  it('answers with pong, so the ship shows the ping answered', async () => {
    await connected();

    const pinged = await fetch(`${fleetUrl}/trpc/fleet.ping`, { method: 'POST', headers: { 'content-type': 'application/json', origin: FLEET_URL, cookie }, body: JSON.stringify({ shipId }) });
    expect(pinged.status, await pinged.clone().text()).toBe(200);

    await expect.poll(async () => pingStateOf(shipId), { timeout: 15_000, interval: 500 }).toBe('answered');
  });
});

/** How the ship's last ping stands, as argo reads the ship. */
async function pingStateOf(ship: ShipId): Promise<string | undefined> {
  const answer = await fetch(`${fleetUrl}/trpc/fleet.ship?input=${encodeURIComponent(JSON.stringify({ shipId: ship }))}`, { headers: { cookie } });
  const read = z.object({ result: z.object({ data: z.object({ ping: z.object({ state: z.string() }).nullable() }) }) }).safeParse(await answer.json());
  return read.success ? read.data.result.data.ping?.state : undefined;
}

describe("a trierarch's usage, sent to the trierarch plugin's ship (the usage design)", () => {
  const HOUR = '2026-10-28T09:00:00.000Z';
  const RANGE = { from: HOUR, to: '2026-10-28T10:00:00.000Z', splitBy: null, measure: 'tokens', filters: {} };
  const tokensSchema = z.object({ result: z.object({ data: z.object({ totals: z.object({ tokens: z.object({ input: z.number(), output: z.number(), cacheRead: z.number(), cacheWrite: z.number() }) }) }) }) });

  /** A trierarch's usage of one ship in one hour, as common's message. */
  function aUsageMessage(ship: ShipId): string {
    return JSON.stringify({
      hours: [
        {
          hour: HOUR,
          ships: [{ shipId: ship, harness: 'claude-code', folderMadeAt: '2026-10-27T14:02:11Z', login: null, models: [{ model: 'claude-opus-5-5', tokens: { input: 1200, output: 300, cacheRead: 40_000, cacheWrite: 2000 }, estimatedCostUsd: null }] }],
        },
      ],
      subscriptions: [],
      readAt: '2026-10-28T10:00:40Z',
    });
  }

  async function tokensIn(address: string) {
    return tokensSchema.parse(await (await query(address, { procedure: 'usage.tokens', cookie, input: RANGE })).json()).result.data.totals.tokens;
  }

  /** Whether nothing waits for the plugin's ship any more: every delivery to it acked. */
  async function isInboxEmpty(): Promise<boolean> {
    return (await fleetDatabase.delivery.count({ where: { recipientShipId: shipId, state: { in: ['pending', 'received', 'handed'] } } })) === 0;
  }

  it("keeps a machine's usage once, however often the same hour reaches it", async () => {
    const address = await connected();
    const joined = joinedSchema.parse(await (await mutate(address, { procedure: 'machines.join', cookie, body: { name: 'mac-studio' } })).json()).result.data;
    const machineId = z.templateLiteral(['shp_', z.string()]).parse(joined.shipId);
    const trierarch = await crewAsTrierarch(fleetUrl, { shipId: machineId, secret: joined.secret });
    const scout = unwrap(await useCases.commissionShip(argo, { idempotencyKey: newKey(), name: 'scout', type: 'agent' }));

    await trierarch.send({ shipId, contentType: TRIERARCH_USAGE_CONTENT_TYPE, payload: aUsageMessage(scout.shipId) });
    await trierarch.send({ shipId, contentType: TRIERARCH_USAGE_CONTENT_TYPE, payload: aUsageMessage(scout.shipId) });

    await expect.poll(isInboxEmpty, { timeout: 15_000, interval: 500 }).toBe(true);
    await expect(tokensIn(address)).resolves.toEqual({ input: 1200, output: 300, cacheRead: 40_000, cacheWrite: 2000 });
  });

  it('acks usage from a ship that is not a trierarch and keeps none of it', async () => {
    const address = await connected();
    const scout = unwrap(await useCases.commissionShip(argo, { idempotencyKey: newKey(), name: 'scout', type: 'agent' }));
    const agent = await crewAsTrierarch(fleetUrl, { shipId: scout.shipId, secret: secretOf(scout.secret), model: 'claude-opus-5-5' });

    await agent.send({ shipId, contentType: TRIERARCH_USAGE_CONTENT_TYPE, payload: aUsageMessage(scout.shipId) });

    await expect.poll(isInboxEmpty, { timeout: 15_000, interval: 500 }).toBe(true);
    await expect(tokensIn(address)).resolves.toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });
});

describe("the fleet's retention, read as the trierarch plugin prunes usage by it (the usage design, decision 0066)", () => {
  it('reads the days the fleet keeps its finished history, and none while it keeps it for good', async () => {
    const door = createRestFleetDoor(fleetUrl);
    const registered = await door.register({ shipId, secret });
    const crewToken = registered.isOk ? registered.value.crewToken : '';

    await expect(door.limits(crewToken)).resolves.toEqual({ isOk: true, value: { retentionDays: null } });
    await fleetDatabase.fleet.update({ where: { id: argo.fleetId }, data: { retentionSet: true, retentionDays: 30 } });
    await expect(door.limits(crewToken)).resolves.toEqual({ isOk: true, value: { retentionDays: 30 } });
  });
});


it('onClose aborts the fleet wake stream and prevents reopening', async () => {
  const originalFetch = globalThis.fetch;
  const signals: (AbortSignal | null | undefined)[] = [];
  vi.stubGlobal('fetch', ((input, init) => {
    if ((input instanceof Request ? input.url : input.toString()).endsWith('/api/v1/ship/wakeups')) {
      signals.push(init?.signal);
      return Promise.resolve(new Response(new ReadableStream<Uint8Array>()));
    }
    return originalFetch(input, init);
  }) satisfies typeof fetch);
  try {
    await connected();
    await expect.poll(() => signals.length).toBe(1);
    expect(signals[0]?.aborted).toBe(false);
    const app = apps.at(-1);
    expect(app).toBeDefined();
    // Closing the server directly exercises the registered hook, rather than the app wrapper.
    await app?.server.close();
    expect(signals[0]?.aborted).toBe(true);
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(signals).toHaveLength(1);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('does not update stored guard snapshots on the five-minute timer', async () => {
  const repository = { repository: 'org/policy', folder: 'rules', access: 'public' as const };
  const db = createPluginPrismaClient(pluginDatabaseUrl);
  const guard = createPrismaGuardStore(db);
  const originalFetch = globalThis.fetch;
  let sourceReads = 0;
  vi.stubGlobal('fetch', ((input, init) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (!url.startsWith('https://api.github.com/repos/org/policy/')) { return originalFetch(input, init); }
    sourceReads++;
    return Promise.resolve(Response.json([{ sha: 'second' }]));
  }) satisfies typeof fetch);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  try {
    const { address } = await started();
    await guard.replace(argo.fleetId, {
      expectedVersion: 0,
      configuration: { version: 1, repositories: [repository], floor: [], oversightGraceSeconds: 900, secrets: [] },
    });
    await guard.save(argo.fleetId, { repository: repository.repository, folder: repository.folder, commit: 'first', files: [] });
    const answer = await connectPlugin(address, { cookie, shipId, secret });
    expect(answer.status).toBe(200);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await new Promise<void>((resolve) => { setTimeout(resolve, 100); });
    expect(sourceReads).toBe(0);
    await expect(guard.read(argo.fleetId, repository)).resolves.toMatchObject({ commit: 'first' });
  } finally {
    await apps.at(-1)?.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    await db.$disconnect();
  }
});


it('keeps stored guard rules when an operator update cannot read GitHub', async () => {
  const originalFetch = globalThis.fetch;
  let isUnavailable = false;
  let commit = 'first';
  vi.stubGlobal('fetch', (async (input, init) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (url.endsWith('/trpc/console.session')) {
      const response = await originalFetch(input, init);
      const session = z.looseObject({ result: z.looseObject({ data: z.looseObject({ scopes: z.array(z.string()) }) }) }).parse(await response.json());
      return Response.json({ ...session, result: { ...session.result, data: { ...session.result.data, scopes: [...session.result.data.scopes, 'trierarch:guard'] } } });
    }
    if (!url.startsWith('https://api.github.com/repos/org/policy/')) { return originalFetch(input, init); }
    if (isUnavailable) { return Promise.resolve(new Response('', { status: 503 })); }
    if (url.endsWith('/commits?per_page=1')) { return Promise.resolve(Response.json([{ sha: commit }])); }
    if (url.endsWith(`/git/trees/${commit}`)) { return Promise.resolve(Response.json({ truncated: false, tree: [{ type: 'tree', path: 'rules', sha: 'rules-tree' }] })); }
    if (url.endsWith('/git/trees/rules-tree')) { return Promise.resolve(Response.json({ truncated: false, tree: [{ type: 'blob', path: 'base.yaml', sha: 'base-blob' }] })); }
    return Promise.resolve(Response.json({ encoding: 'base64', content: Buffer.from('name: base').toString('base64') }));
  }) satisfies typeof fetch);
  try {
    const address = await connected();
    const origin = new URL(fleetUrl).origin;
    const replacement = { expectedVersion: 0, repositories: [{ repository: 'org/policy', folder: 'rules', access: 'public' }], floor: ['base'], oversightGraceSeconds: 900, secrets: [], secretValues: {} };
    const replaced = await mutate(address, { procedure: 'guard.replace', cookie, origin, body: replacement });
    expect(replaced.status, await replaced.clone().text()).toBe(200);
    commit = 'second';
    isUnavailable = true;
    const update = await mutate(address, { procedure: 'guard.update', cookie, origin, body: { repository: 'org/policy' } });
    expect(update.status).toBe(200);
    expect(await update.json()).toMatchObject({ result: { data: { repositories: [{ readCommit: 'first' }], sets: [{ name: 'base', commit: 'first' }], errors: [{ repository: 'org/policy', reason: 'repository unavailable' }] } } });
    const read = await query(address, { procedure: 'guard.get', cookie });
    expect(await read.json()).toMatchObject({ result: { data: { repositories: [{ readCommit: 'first' }], sets: [{ name: 'base', commit: 'first' }] } } });
  } finally {
    vi.unstubAllGlobals();
  }
});
