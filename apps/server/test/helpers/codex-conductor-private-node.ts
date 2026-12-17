import { constants } from 'node:fs';
import { chmod, copyFile, realpath } from 'node:fs/promises';

// give sealed-host fixtures their own single-link executable regardless of runner cache permissions
export async function copyCodexConductorFixtureNode(destination: string): Promise<string> {
  await copyFile(await realpath(process.execPath), destination, constants.COPYFILE_EXCL);
  await chmod(destination, 0o500);
  return destination;
}
