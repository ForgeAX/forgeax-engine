import { ok, type Result } from '@forgeax/engine-types';
import { type createRhiDebugError, invalidTape } from '../errors';
import { createdHandles, eventKinds, handleAccess, retiredHandles } from './event-semantics';
import { isResourceKind, TAPE_FORMAT_VERSION, type TapeStructure } from './types';

type TapeValidation = ReturnType<typeof createRhiDebugError<'tape-invalid'>>;

/** Structural validation; blob payload bytes are not read, so a streamed index validates too. */
export function validateTape<T extends TapeStructure>(tape: T): Result<T, TapeValidation> {
  if (tape.header.formatVersion !== TAPE_FORMAT_VERSION)
    return invalidTape('format version is not 7');
  if (tape.header.eventCount !== tape.events.length || tape.header.blobCount !== tape.blobs.length)
    return invalidTape('header counts do not match payload counts');
  const declared = new Set<string>();
  for (const resource of tape.bootstrap) {
    if (declared.has(resource.handleId))
      return invalidTape(`duplicate bootstrap handle ${resource.handleId}`);
    if (!isResourceKind(resource.kind))
      return invalidTape(`unknown resource kind ${resource.kind}`);
    if (
      resource.seed !== undefined &&
      (resource.seed !== 'omitted' || resource.initialData.length > 0)
    )
      return invalidTape(
        `bootstrap ${resource.handleId} seed must be 'omitted' with no initialData`,
      );
    declared.add(resource.handleId);
  }
  const hashes = new Set<string>();
  for (const blob of tape.blobs) {
    if (hashes.has(blob.hash)) return invalidTape(`duplicate blob hash ${blob.hash}`);
    hashes.add(blob.hash);
  }
  for (let eventIndex = 0; eventIndex < tape.events.length; eventIndex++) {
    const event = tape.events[eventIndex];
    if (!event || !eventKinds.includes(event.kind))
      return invalidTape(`unknown event kind at ${eventIndex}`);

    for (const created of createdHandles(event)) {
      if (declared.has(created)) return invalidTape(`duplicate handle ${created}`);
      declared.add(created);
    }
    for (const read of handleAccess(event).read) {
      if (!declared.has(read))
        return invalidTape(`create-before-use violated for ${read} at ${eventIndex}`);
    }
    for (const destroyed of retiredHandles(event)) {
      if (!declared.has(destroyed))
        return invalidTape(`destroy-before-use violated for ${destroyed} at ${eventIndex}`);
      declared.delete(destroyed);
    }
  }
  return ok(tape);
}
