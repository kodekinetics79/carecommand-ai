import { env } from '../../config/env';

export type AutopilotDispatchCapability = {
  available: boolean;
  mode: 'background_queue' | 'manual_retry_required';
  reason: string | null;
};

export function getAutopilotDispatchCapability(): AutopilotDispatchCapability {
  return env.QUEUES_ENABLED
    ? { available: true, mode: 'background_queue', reason: null }
    : {
        available: false,
        mode: 'manual_retry_required',
        reason: 'Background execution is disabled. The approved action is retained for later dispatch.',
      };
}
