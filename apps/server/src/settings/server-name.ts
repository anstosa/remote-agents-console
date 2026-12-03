export const serverNameMaxLength = 80;
export const invalidServerNameMessage = 'Server name must be between 1 and 80 visible characters.';

// validate and normalize the structured server-name edit
export function normalizeSettingsServerName(value: unknown): string | undefined {
  // reject invisible control characters before trimming
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) return undefined;
  const name = value.trim();
  return name.length > 0 && name.length <= serverNameMaxLength ? name : undefined;
}
