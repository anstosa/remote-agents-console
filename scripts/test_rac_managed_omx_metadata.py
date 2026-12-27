"""Exercise the managed metadata boundary using real kernel enforcement."""
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from managed_omx_test_scope import managed_test_scope


SHIM = pathlib.Path(__file__).with_name("rac-managed-omx-metadata.py")
NODE = shutil.which("node")


# exercise metadata confinement in an exact test-only kernel delegation
def setUpModule():
    unittest.enterModuleContext(managed_test_scope())


class ManagedOmxMetadataTests(unittest.TestCase):
    # exercise actual node after fixed shim exec with no real profile data
    def test_confines_writes_and_network_and_preserves_exec_identity(self):
        with tempfile.TemporaryDirectory() as parent:
            root = pathlib.Path(parent)
            stage, profile = root / "metadata", root / "profile"
            stage.mkdir(mode=0o700)
            profile.mkdir(mode=0o700)
            transient = profile / ".tmp"
            transient.mkdir(mode=0o700)
            (transient / "incumbent").write_text("original lock", encoding="utf8")
            identity = "11111111-2222-4333-8444-555555555555\n"
            (profile / "installation_id").write_text(identity, encoding="utf8")
            protected = [profile / name for name in ("auth.json", "config.toml", "history.jsonl", "plugin.json")]
            for path in protected:
                path.write_text("synthetic profile data", encoding="utf8")
            alias = root / "borrowed-profile"
            alias.symlink_to(profile, target_is_directory=True)
            command = r"""
const fs = require('node:fs');
const net = require('node:net');
const dgram = require('node:dgram');
const assert = require('node:assert/strict');
process.on("uncaughtException", error => { console.log(error); process.exitCode = 1; });
const [root, alias, ...protectedFiles] = process.argv.slice(1);
const denied = error => ['EACCES', 'EPERM', 'EROFS', 'EXDEV'].includes(error.code);
for (const file of protectedFiles) {
  assert.equal(fs.readFileSync(file, 'utf8'), 'synthetic profile data');
  assert.throws(() => fs.writeFileSync(file, 'changed'), denied);
  assert.throws(() => fs.truncateSync(file, 0), denied);
  assert.throws(() => fs.unlinkSync(file), denied);
  assert.throws(() => fs.chmodSync(file, 0o777), denied);
  assert.throws(() => fs.utimesSync(file, 0, 0), denied);
  assert.throws(() => fs.linkSync(file, root + '/link'), denied);
  assert.throws(() => fs.renameSync(file, root + '/rename'), denied);
}
assert.throws(() => fs.writeFileSync(alias + '/auth.json', 'changed'), denied);
assert.throws(() => fs.writeFileSync(alias + '/created', 'changed'), denied);
assert.equal(process.env.TMPDIR, root);
assert.equal(process.env.CODEX_SQLITE_HOME, root);
const scratch = fs.statfsSync(root);
assert.equal(scratch.type, 0x01021994);
assert(scratch.bsize * scratch.blocks <= 64 * 1024 * 1024);
assert(scratch.files <= 4096);
const cgroup = fs.readFileSync('/proc/self/cgroup', 'utf8').trim().split('::')[1];
const controls = '/sys/fs/cgroup' + cgroup + '/';
assert(cgroup.includes('/rac-managed-omx.slice/rac-managed-candidate-'));
assert.equal(fs.readFileSync(controls + 'memory.max', 'utf8').trim(), String(1280 * 1024 * 1024));
assert.equal(fs.readFileSync(controls + 'pids.max', 'utf8').trim(), '64');
assert.equal(fs.readFileSync(controls + 'cpu.max', 'utf8').trim(), '100000 100000');
assert.deepEqual(fs.readdirSync(process.env.CODEX_HOME + '/.tmp'), []);
fs.writeFileSync(process.env.CODEX_HOME + '/.tmp/probe-lock', 'disposable');
const identityPath = process.env.CODEX_HOME + '/installation_id';
assert.equal(fs.readFileSync(identityPath, 'utf8'), '11111111-2222-4333-8444-555555555555\n');
fs.writeFileSync(identityPath, 'disposable installation id change');
fs.mkdirSync(root + '/inside');
fs.writeFileSync(root + '/inside/input', 'ok');
fs.chmodSync(root + '/inside/input', 0o700);
fs.renameSync(root + '/inside/input', root + '/final');
const checkDenied = (emitter, start) => new Promise((resolve, reject) => {
  emitter.once('error', error => denied(error) ? resolve() : reject(error));
  start(() => reject(new Error('unexpected socket')));
});
(async () => {
  const tcp = net.createServer(), udp = dgram.createSocket('udp4'), unix = net.createServer();
  await Promise.all([
    checkDenied(tcp, done => tcp.listen(0, '127.0.0.1', done)),
    checkDenied(udp, done => udp.bind(0, '127.0.0.1', done)),
    checkDenied(unix, done => unix.listen(root + '/forbidden.sock', done))
  ]);
  const stat = fs.readFileSync('/proc/self/stat', 'utf8');
  const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  console.log(JSON.stringify({ pid: process.pid, start, node: fs.realpathSync('/proc/self/exe') }));
})().catch(error => { console.log(error); process.exitCode = 1; });
"""
            # use the exact concatenated source shape emitted by the trusted holder launcher
            resources = SHIM.with_name("rac-managed-omx-resources.py").read_text(encoding="utf-8")
            source = resources + "\n" + SHIM.read_text(encoding="utf-8")
            argv = [sys.executable, "-I", "-S", "-B", "-c", source, str(stage), str(NODE), "-e", command,
                    str(stage), str(alias), *map(str, protected)]
            proc = subprocess.Popen(argv, env={**os.environ, "CODEX_HOME": str(profile)},
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            stat = pathlib.Path(f"/proc/{proc.pid}/stat").read_text(encoding="utf8")
            start = stat.rsplit(")", 1)[1].split()[19]
            out, err = proc.communicate(timeout=15)
            self.assertEqual(proc.returncode, 0, (out + err).decode())
            self.assertEqual(json.loads(out), {"pid": proc.pid, "start": start, "node": os.path.realpath(NODE)})
            self.assertEqual(list(stage.iterdir()), [])
            self.assertEqual((profile / "installation_id").read_text(encoding="utf8"), identity)
            self.assertEqual(list(transient.iterdir()), [transient / "incumbent"])
            for path in protected:
                self.assertEqual(path.read_text(encoding="utf8"), "synthetic profile data")

    # reject unsafe scope before node can run a sentinel
    def test_refuses_aliased_shared_and_nonempty_roots(self):
        with tempfile.TemporaryDirectory() as parent:
            root = pathlib.Path(parent)
            private = root / "private"
            private.mkdir(mode=0o700)
            alias = root / "alias"
            alias.symlink_to(private, target_is_directory=True)
            shared = root / "shared"
            shared.mkdir(mode=0o755)
            (private / "existing").write_text("leave intact", encoding="utf8")
            for path in (alias, shared, private):
                with self.subTest(path=path.name):
                    refused = subprocess.run(
                        [sys.executable, "-I", "-S", "-B", str(SHIM), str(path), str(NODE), "-p", "'escaped'"],
                        capture_output=True, check=False, timeout=10
                    )
                    self.assertEqual(refused.returncode, 125)
                    self.assertEqual(refused.stdout, b"")
                    self.assertEqual(refused.stderr, b"rac: managed OMX metadata scope unavailable\n")


if __name__ == "__main__":
    unittest.main()
