import { describe, expect, it } from 'vitest';
import { mcpPermissionGroups } from '../src/integrations/mcp/permission-groups.js';
import { mcpPermissionCapabilities } from '../src/integrations/mcp/permissions.js';

describe('MCP permission groups', () => {
  // require every canonical tool to be assigned once in its supported lane
  it('covers the canonical surface exactly once with matching lanes', () => {
    const canonical = new Map(mcpPermissionCapabilities.map(capability => [capability.name, capability]));
    const groupNames = mcpPermissionGroups.map(group => group.name);
    const memberships = mcpPermissionGroups.flatMap(group => [
      ...group.read.map(name => ({ name, mode: 'read' as const })),
      ...group.write.map(name => ({ name, mode: 'write' as const }))
    ]);
    const memberNames = memberships.map(membership => membership.name);

    expect(mcpPermissionGroups).toHaveLength(12);
    expect(groupNames).toEqual(['notes', 'files', 'agents', 'conversations', 'worktrees', 'stack', 'reviews', 'github', 'actions', 'watches', 'workspace', 'davo']);
    expect(new Set(groupNames).size).toBe(groupNames.length);
    expect(memberships.filter(membership => membership.mode === 'read')).toHaveLength(56);
    expect(memberships.filter(membership => membership.mode === 'write')).toHaveLength(79);
    expect(memberships).toHaveLength(135);
    expect(new Set(memberNames).size).toBe(memberNames.length);
    expect(new Set(memberNames)).toEqual(new Set(canonical.keys()));
    // reject misplaced tools as well as missing future tools
    for (const membership of memberships) expect(canonical.get(membership.name)?.mode).toBe(membership.mode);
  });

  // keep the user-facing Notes controls aligned with note operations
  it('groups note listing and contents under Read and note changes under Write', () => {
    const notes = mcpPermissionGroups.find(group => group.name === 'notes');

    expect(notes?.read).toEqual(['get_note', 'list_note_attachments', 'list_notes', 'list_schedule_targets', 'preview_note_schedule']);
    expect(notes?.write).toEqual([
      'add_note_attachment',
      'create_note',
      'delete_note',
      'delete_note_with_undo',
      'remove_note_attachment',
      'remove_note_schedule',
      'run_note_now',
      'schedule_note',
      'set_note_lock',
      'set_note_schedule',
      'set_note_visibility',
      'undo_note_delete',
      'update_note'
    ]);
  });
});
