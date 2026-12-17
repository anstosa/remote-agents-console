import { join } from 'node:path';
import { buildApp, type CodexConductorQualificationPorts } from '../../src/app.js';
import { testAuthService } from './auth.js';
import { testConfig, testProject } from './config.js';

// project the real finalized gateway without a listener, native runner or account access
export async function codexConductorAppCatalogFixture(root: string, cwd: string) {
  const isolated = { RAC_SERVER_CHECKOUT: root, RAC_CODEX_CONDUCTOR_INSTALLATION_FILE: join(root, 'unopened-installation.json'),
    RAC_WATCHES_FILE: join(root, 'watches.json'), RAC_QUEUED_PROMPTS_FILE: join(root, 'queue.json') };
  const previous = Object.keys(isolated).map(name => [name, process.env[name]] as const);
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  let ports: CodexConductorQualificationPorts | undefined;
  try {
    Object.assign(process.env, isolated);
    app = await buildApp(testConfig({ projects: [testProject({ path: cwd, identity: cwd, mode: 'directory', id: 'trial' })],
      conductor: { kind: 'pi', projectId: 'trial', model: 'synthetic/fixture', spawnKinds: ['pi'], maxWorkers: 1,
        maxSelfStartedTurnsPerHour: 1, scriptDeadlineMinutes: 1 } }),
    { auth: await testAuthService(), codexConductorQualification(finalized) { ports = finalized; } });
    const options = ports?.options;
    if (options === undefined || app.server.listening) throw new Error('fixture catalog unavailable');
    return options.gateway.codexConductorCatalog(options.principal('fixture-conductor'));
  } finally {
    try { await app?.close(); }
    finally {
      // restore only variables replaced by this isolated fixture
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }
}
