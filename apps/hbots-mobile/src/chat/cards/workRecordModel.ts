import type { PersonalTaskWorkRecord } from "@t3tools/contracts";
import { maskedWorkRecord } from "@hbots/personal-client/conversation/taskPresentation";

/**
 * The record as a chat's delegation card shows it: commands and credentials a bot wrote into
 * it masked, as on the task screen (1.67.73).
 */
export function cardWorkRecord(record: PersonalTaskWorkRecord): PersonalTaskWorkRecord {
  return maskedWorkRecord(record);
}

/** Whether the record holds anything the bot or the server added beyond the objective. */
export function workRecordIsEmpty(record: PersonalTaskWorkRecord): boolean {
  return (
    (record.done ?? []).length === 0 &&
    record.decisions.length === 0 &&
    record.evidence.length === 0 &&
    record.outstanding.length === 0 &&
    record.nextStep.length === 0 &&
    record.lastResult.length === 0 &&
    record.updates.length === 0
  );
}
