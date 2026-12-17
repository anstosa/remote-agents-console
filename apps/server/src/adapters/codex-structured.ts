import { codexHome, codexConversationName, codexConversationSummaries, latestCodexThread, locateCodexThread, validCodexThreadId } from './codex-conversations.js';
import { codexAgentClient } from '../transports/codex-agent.js';
import type { StructuredAdapter } from './types.js';

// the adapters share one rollout family but retain separate kind identity
const conversations = { stateDirectory: codexHome, validId: validCodexThreadId, list: codexConversationSummaries, readName: codexConversationName, locate: locateCodexThread, latest: latestCodexThread };

// registration is gated separately; the host launcher owns the actual app-server arguments and proof
const structured = (kind: 'codex' | 'omx'): StructuredAdapter => ({
  kind,
  launch: () => ({ args: ['app-server', '--listen', 'stdio://'], env: {} }),
  client: codexAgentClient,
  efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'],
  conversations,
  steers: false,
  attachments: true,
  pinned: () => undefined,
  launchSetsModel: true
});

// protected Conductor launches use the dedicated verified host runtime, never the ordinary client
export const codexStructuredAdapter = { ...structured('codex'), kind: 'codex', hostsConductor: true, conductsUnderBridge: true } satisfies StructuredAdapter;
export const omxStructuredAdapter = structured('omx');
