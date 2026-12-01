import { TRIERARCH_GUARD_RULES_CONTENT_TYPE, trierarchReportDetailsSchema, type FleetId, type ShipId } from '@aeolus-fleet/common';

import type { ConnectionStore, FleetDoor, FleetRefusal } from '../connection/ports.js';
import { TRIERARCH_TYPE } from '../machines/join-machine.js';
import type { IdempotencyKeys } from '../machines/ports.js';
import { isSilent } from '../machines/silent.js';
import type { Clock } from '../shared/clock.js';
import { refuse, type DomainError } from '../shared/errors.js';
import { ok, type Result } from '../shared/result.js';
import type { GuardAssignments, ReadAssignmentGuard } from './ports.js';

export type ResendGuardRules = (fleetId: FleetId) => Promise<Result<{ resent: number }, DomainError<'NOT_CONNECTED' | 'FLEET_UNAVAILABLE'>>>;

/** The refusal that means no answer came: the pass stops, and the next one tries again. */
const UNAVAILABLE = 'UNAVAILABLE';

/**
 * Use case: one pass of sending each ship's pinned guard rules again, with
 * the fleet's oversight grace period, to the trierarch its request is
 * assigned to (guard design 7.6, #125). A trierarch keeping rules without a
 * grace period refuses their ship's guarded calls until rules with one
 * arrive; it takes the same settings version and sets again to add it.
 * `resent` remembers, per trierarch, the version this process last sent it
 * the rules at: a trierarch reporting another version gets them again, and so
 * does one back after this process saw it silent, as a silent one is
 * forgotten; a restart sends them to every trierarch once. Each send has a
 * new idempotency key. A trierarch is remembered only once every send to it
 * is taken, so one the fleet refuses or does not answer is tried again on
 * the next pass.
 */
export function createResendGuardRules(deps: {
  door: FleetDoor;
  connections: ConnectionStore;
  guardAssignments: Pick<GuardAssignments, 'readPinnedFor'>;
  readGuard: ReadAssignmentGuard;
  keys: IdempotencyKeys;
  clock: Clock;
  silentAfterMs: number;
  resent: Map<ShipId, string>;
}): ResendGuardRules {
  const unavailable = (refusal: FleetRefusal) => refuse('FLEET_UNAVAILABLE', `The fleet did not answer sending the guard rules again: ${refusal.message}`);
  return async (fleetId) => {
    const crew = await deps.connections.find(fleetId);
    if (!crew) {
      return refuse('NOT_CONNECTED', 'The trierarch plugin is not connected to this fleet: connect it in the console');
    }
    const listed = await deps.door.listShips(crew.crewToken);
    if (!listed.isOk) {
      return unavailable(listed.error);
    }
    const now = deps.clock.now();
    const trierarchs = listed.value.filter((ship) => ship.type === TRIERARCH_TYPE && ship.status !== 'retired');
    const isSilentNow = (lastSeenAt: Date | null) => isSilent(lastSeenAt, { now, silentAfterMs: deps.silentAfterMs });
    // Forget every silent trierarch first: a pass that stops early must not leave one remembered.
    for (const trierarch of trierarchs) {
      if (isSilentNow(trierarch.lastSeenAt)) {
        deps.resent.delete(trierarch.shipId);
      }
    }
    let grace: number | undefined;
    let resent = 0;
    for (const trierarch of trierarchs) {
      if (isSilentNow(trierarch.lastSeenAt)) {
        continue;
      }
      const read = await deps.door.getShip(crew.crewToken, { shipId: trierarch.shipId });
      if (!read.isOk) {
        return unavailable(read.error);
      }
      const details = trierarchReportDetailsSchema.safeParse(read.value.report?.details);
      if (!details.success || deps.resent.get(trierarch.shipId) === details.data.version) {
        continue;
      }
      const assigned = listed.value.flatMap(({ shipId, crewRequest }) =>
        crewRequest?.assignedTo === trierarch.shipId ? [{ shipId, settingsVersion: crewRequest.settingsVersion }] : []);
      const pinned = await deps.guardAssignments.readPinnedFor(fleetId, assigned);
      let isEverySendTaken = true;
      for (const { shipId, settingsVersion } of assigned) {
        const sets = pinned.get(shipId);
        if (sets === undefined) {
          continue;
        }
        grace ??= (await deps.readGuard(fleetId)).oversightGraceSeconds;
        const sent = await deps.door.send(crew.crewToken, {
          shipId: trierarch.shipId,
          contentType: TRIERARCH_GUARD_RULES_CONTENT_TYPE,
          payload: JSON.stringify({ fleetId, pluginShipId: crew.shipId, shipId, settingsVersion, sets, oversightGraceSeconds: grace }),
          idempotencyKey: deps.keys.next(),
        });
        if (!sent.isOk && sent.error.code === UNAVAILABLE) {
          return unavailable(sent.error);
        }
        isEverySendTaken &&= sent.isOk;
        resent += sent.isOk ? 1 : 0;
      }
      if (isEverySendTaken) {
        deps.resent.set(trierarch.shipId, details.data.version);
      }
    }
    return ok({ resent });
  };
}
