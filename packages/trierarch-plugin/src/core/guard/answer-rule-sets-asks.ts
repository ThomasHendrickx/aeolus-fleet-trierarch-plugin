import type { ReadAssignmentGuard } from '../assignment/ports.js';
import type { AnswerAsk } from '../connection/answer-pings.js';
import type { FleetDoor } from '../connection/ports.js';
import type { IsServed } from '../installation/served.js';

export const RULE_SETS_ASK_CONTENT_TYPE = 'application/vnd.aeolus.trierarch.rule-sets-ask+json';
export const RULE_SETS_CONTENT_TYPE = 'application/vnd.aeolus.trierarch.rule-sets+json';

const ALREADY_ANSWERED = 'CONFLICT';

/**
 * Use case: any ship asks the plugin's ship for the names of the rule sets the
 * fleet's catalogue offers, never the rules (#131). The reply is sent inReplyTo
 * the ask with the names as they are now, sorted; a catalogue that could not be
 * read says so with no names, apart from one that offers none. The key, the
 * lost ack, the unserved fleet and the failing store go as for the enabled
 * models ask.
 */
export function createAnswerRuleSetsAsks(deps: { door: FleetDoor; readGuard: ReadAssignmentGuard; isServed: IsServed }): AnswerAsk {
  return async (crew, delivery) => {
    if (delivery.contentType !== RULE_SETS_ASK_CONTENT_TYPE) {
      return { kind: 'notAsk' };
    }
    if (!(await deps.isServed(crew.fleetId))) {
      return { kind: 'left' };
    }
    const { definitions, isReadFailed } = await deps.readGuard(crew.fleetId);
    const sets = isReadFailed ? [] : definitions.map(({ name }) => name).toSorted();
    const sent = await deps.door.send(crew.crewToken, {
      shipId: delivery.senderShipId,
      contentType: RULE_SETS_CONTENT_TYPE,
      payload: JSON.stringify({ sets, readFailed: isReadFailed }),
      idempotencyKey: `trierarch-plugin:rule-sets:${delivery.messageId}`,
      inReplyTo: delivery.messageId,
    });
    // CONFLICT: the fleet holds a reply under this key already, sent before a crash or a lost ack, when the catalogue was another; it is answered.
    return { kind: sent.isOk || sent.error.code === ALREADY_ANSWERED ? 'answered' : 'refused' };
  };
}
