import { createContext } from 'react';

// share the active operation toast with modal-owned controls
export type OperationFeedback = {
  id: number;
  tone: 'pending' | 'success' | 'error';
  message: string;
  detail: string;
  worktreeId?: string;
  workspaceKey?: string;
  composerId?: string;
  source?: 'composer';
  expires?: number;
};

export const OperationFeedbackContext = createContext<{
  feedback?: OperationFeedback;
  dismiss: (id: number) => void;
  publish: (feedback: Omit<OperationFeedback, 'id'>) => number;
  clearComposer: (workspaceKey: string, composerId: string) => void;
} | undefined>(undefined);
