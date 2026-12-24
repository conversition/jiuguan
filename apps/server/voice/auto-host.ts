import type { CommittedVoiceEvent, VoiceAutoBaseline, VoiceAutoHost } from './auto.ts';
import type { Partition, VoiceService } from './service.ts';

/** The owner must read outbox entries in order and return accepted:false only
 * after proving that an entry has been superseded. Transient lookup failures
 * must throw, so the cursor cannot silently skip a still-valid message. */
export function createVoiceAutoHost(ports: {
  read(sessionId: string, partition: Partition, after: number, limit: number): Promise<CommittedVoiceEvent[]> | CommittedVoiceEvent[];
  admissionOpen(sessionId: string, partition: Partition): boolean;
  /** Must synchronously cover every bounded Session audit page, failing closed
   * on epoch changes, missing intents, limit exhaustion or admission closure. */
  auditComplete(sessionId: string, partition: Partition, baseline: VoiceAutoBaseline): boolean;
  service: Pick<VoiceService, 'submit'>;
  /** Optional trusted resolver may probe the worker; admission is rechecked
   * after it resolves so a stale or deleted turn is never dispatched. */
  renderVersion?(input:{sessionId:string;partition:Partition;voiceId:string}):Promise<8|10|undefined>;
}): VoiceAutoHost {
  return {
    auditComplete(sessionId, partition, baseline) {
      return ports.admissionOpen(sessionId,partition) && ports.auditComplete(sessionId,partition,baseline);
    },
    async read(sessionId, partition, after, limit) {
      if (!ports.admissionOpen(sessionId,partition)) throw new Error('voice-auto-source-unavailable');
      return ports.read(sessionId,partition,after,limit);
    },
    async submit(input) {
      const isCurrent = () => input.isCurrent() && ports.admissionOpen(input.sessionId,input.partition);
      if (!isCurrent()) throw new Error('voice-auto-source-unavailable');
      const renderVersion=await ports.renderVersion?.({sessionId:input.sessionId,partition:input.partition,voiceId:input.voiceId});
      if (!isCurrent()) throw new Error('voice-auto-source-unavailable');
      await ports.service.submit({sessionId:input.sessionId,partition:input.partition,messageId:input.messageId,voiceId:input.voiceId,...(renderVersion?{renderVersion}:{})},
        {position:input.position,isCurrent});
    },
  };
}
