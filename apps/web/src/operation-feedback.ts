import { createContext } from 'react';

// share the active operation toast with modal-owned controls
export type OperationFeedback = {
  id: number;
  tone: 'pending' | 'success' | 'error';
  message: string;
  detail: string;
  worktreeId?: string;
  workspaceKey?: string;
  expires?: number;
};

export const OperationFeedbackContext = createContext<{
  feedback?: OperationFeedback;
  dismiss: (id: number) => void;
} | undefined>(undefined);
