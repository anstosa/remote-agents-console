// compare directory requests without their optional trailing slash
export const filesDirectoryKey = (path: string): string => path.replace(/\/+$/u, '') || '/';

// separate an exact absolute directory prefix from its unfinished name
export function filesPathQuery(value: string) {
  // relative drafts remain editable without issuing host requests
  if (!value.startsWith('/')) return undefined;
  const slash = value.lastIndexOf('/');
  return { directory: filesDirectoryKey(value.slice(0, slash + 1)), query: value.slice(slash + 1) };
}

// match name characters in order without changing the active sort
export function matchesFilesQuery(name: string, query: string): boolean {
  const candidate = name.toLocaleLowerCase();
  let offset = 0;
  // advance through each query character while allowing gaps
  for (const character of query.toLocaleLowerCase()) {
    const index = candidate.indexOf(character, offset);
    // every query character must have a later match
    if (index === -1) return false;
    offset = index + character.length;
  }
  return true;
}
