import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

// failed host builds must not replace the last compiled executable helpers
it('preserves existing output when the server compiler reports an error', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rac-build-no-emit-'));
  const compiler = createRequire(import.meta.url).resolve('typescript/bin/tsc');
  const config = join(root, 'tsconfig.json');
  try {
    await mkdir(join(root, 'src'));
    await writeFile(config, JSON.stringify({
      extends: fileURLToPath(new URL('../tsconfig.json', import.meta.url)),
      compilerOptions: { rootDir: 'src', outDir: 'dist', types: [] },
      include: ['src']
    }));
    const source = join(root, 'src/helper.ts');
    await writeFile(source, 'export const value: number = 1;\n');
    expect(spawnSync(process.execPath, [compiler, '-p', config], { encoding: 'utf8' }).status).toBe(0);
    const before = await readFile(join(root, 'dist/helper.js'), 'utf8');
    await writeFile(source, 'export const value: number = "invalid";\n');
    const failed = spawnSync(process.execPath, [compiler, '-p', config], { encoding: 'utf8' });
    expect(failed.status).not.toBe(0);
    expect(failed.stdout).toContain('TS2322');
    expect(await readFile(join(root, 'dist/helper.js'), 'utf8')).toBe(before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
