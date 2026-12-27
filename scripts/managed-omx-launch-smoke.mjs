import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentUpdateInstaller, managedOmxPreparationReceipt } from '../apps/server/src/agent-updates/installer.ts';

const helper = `import importlib.util,json,os,sys
from pathlib import Path
root,candidate,node,job,minimum,deadline,lock,expected=sys.argv[1:]
opened=os.fstat(9)
assert expected==f"{opened.st_dev}:{opened.st_ino}"
spec=importlib.util.spec_from_file_location("resources",Path(__file__).with_name("rac-managed-omx-resources.py"))
resources=importlib.util.module_from_spec(spec)
spec.loader.exec_module(resources)
scope=resources.create_managed_resource_scope()
try:
    pid=os.fork()
    # exercise the real candidate placement without running acquired package code
    if pid==0:
        try:
            resources.enter_managed_resource_scope(scope,10)
            facts={"cgroup":Path("/proc/self/cgroup").read_text().strip().removeprefix("0::")}
            # observe only independently enforced kernel limits
            for key in ("cpu.max","memory.max","pids.max"):
                with os.fdopen(os.open(key,os.O_RDONLY,dir_fd=scope[1]),"r") as value:
                    facts[key]=value.read().strip()
            Path(__file__).parent.parent.joinpath(job+".json").write_text(json.dumps(facts))
            os._exit(0)
        except BaseException:
            os._exit(1)
    assert os.waitpid(pid,0)[1]==0
finally:
    resources.settle_managed_resource_scope(scope)
print(json.dumps({"schema":"rac-managed-omx-prepared/v1","state":"activation_pending","job":job,"version":minimum,"manifestSha256":"a"*64}))
`;

// exercise real production systemd and installed tmux routing in an isolated ci checkout
async function main() {
  assert.ok(process.env.INVOCATION_ID, 'run this smoke inside a systemd user service');
  assert.ok(process.env.RAC_MANAGED_SMOKE_TMUX_DIR, 'provide an isolated installed host bridge');
  const root = await mkdtemp(join(tmpdir(), 'rac-managed-launch-smoke-'));
  await mkdir(join(root, 'scripts'));
  await copyFile(fileURLToPath(new URL('./rac-managed-omx-resources.py', import.meta.url)), join(root, 'scripts/rac-managed-omx-resources.py'));
  await writeFile(join(root, 'scripts/rac-managed-omx-update.py'), helper, { mode: 0o600 });
  const common = { checkout: root, home: root, tmuxBinary: '/usr/bin/tmux', path: process.env.PATH };
  const routes = [common, { ...common, hostCheckout: root, socket: join(process.env.RAC_MANAGED_SMOKE_TMUX_DIR, 'default') }];
  // both real supervisors must produce a stopped receipt from the required resource ancestry
  for (const location of routes) {
    const installer = new AgentUpdateInstaller(location);
    const job = randomBytes(12).toString('hex');
    await installer.prepareManagedOmx(job, { root: join(root, 'prepared'), candidateDirectory: join(root, 'candidate'),
      node: process.execPath, minimumVersion: '1000000000.0.0' }, 30_000);
    const deadline = Date.now() + 40_000;
    let result;
    // observe the original host job without dispatching another helper
    while (Date.now() < deadline) {
      result = await installer.observe(job);
      // only the exact stopped supervisor can authorize smoke completion
      if (result?.confirmed === true) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(managedOmxPreparationReceipt(job, result), 'managed production supervisor did not confirm its receipt');
    const facts = JSON.parse(await readFile(join(root, job + '.json'), 'utf8'));
    assert.ok(facts.cgroup.includes('/rac-managed-omx.slice/'));
    assert.equal(facts['cpu.max'], '100000 100000');
    assert.equal(facts['memory.max'], String(1280 * 1024 * 1024));
    assert.equal(facts['pids.max'], '64');
    await assert.rejects(stat(join('/sys/fs/cgroup', facts.cgroup)), { code: 'ENOENT' });
  }
  // retain evidence on uncertain failure and remove only fully confirmed smoke output
  await rm(root, { recursive: true });
  process.stdout.write('native systemd and installed host-tmux managed resource routing passed\n');
}

await main();
