import { agentKinds, type AgentKind } from './adapters/types.js';

export type SystemUpdateSlot = 'rac' | `agent:${AgentKind}`;
export type SystemUpdateNotification = {
  kind: 'update';
  schemaVersion: 1;
  updateSlot: SystemUpdateSlot;
  updateEpoch: string;
  updateRevision: number;
  updateTarget: string;
  title: string;
  body: string;
  tag: string;
  url: '/#server-update' | '/#launch';
};
export type SystemUpdateSnapshot = {
  schemaVersion: 1;
  epoch: string;
  slots: { slot: SystemUpdateSlot; revision: number; targetId?: string }[];
};

// keep the versioned slots tied to the registered kinds
export const systemUpdateSlots = ['rac', ...agentKinds.map((kind): `agent:${AgentKind}` => `agent:${kind}`)] as const;

// isolate versioned tags from the old page-created notifications
export function systemUpdateTag(slot: SystemUpdateSlot): string {
  return `rac-update-v1-${slot.replace(':', '-')}`;
}

// select the existing update page for each slot
export function systemUpdateRoute(slot: SystemUpdateSlot): SystemUpdateNotification['url'] {
  return slot === 'rac' ? '/#server-update' : '/#launch';
}
