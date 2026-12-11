#!/usr/bin/env python3
"""Recover only a previously admitted disposable RAC controller, retaining its native owner."""
from __future__ import annotations

import hashlib
import http.client
import json
import os
import re
import select
import shutil
import signal
import stat
from pathlib import Path
from unittest.mock import patch

REPO = Path(__file__).resolve().parents[1]
FIXED_ROOT = Path("/tmp/s-000000000001")
APPROVED_DIGEST = "sha256:af5135649d9abd5567204b8e58d64df370ceec815578bac8939d80fde95a1a5f"
MAX_PROC_BYTES = 64 * 1024
# the reviewed controller-only change must not alter the retained holder or capture closures
PRESERVED_MODULES = (
    "transports/holder.js",
    "transports/stock-omx-containment.js",
    "transports/stock-omx-launch-attempt.js",
    "transports/stock-omx-holder-control.js",
    "transports/stock-omx-owner.js",
)
CHANGED_MODULES = frozenset({
    "transports/structured-agents.js",
    "transports/structured-agents.js.map",
    "transports/structured-agents.d.ts",
})


def require_scope(scope, wrapper, h1):
    """Confirm this function is running within the already admitted exact private scope."""
    h1.require(scope.root == FIXED_ROOT and scope.provenance.readonly
               and scope.receipt.get("namespaces") == wrapper.current_namespaces()
               and scope.receipt.get("uid") == os.getuid()
               and scope.receipt.get("bootId") == wrapper.current_boot_id(), "retained-recovery-scope")
    h1.require(wrapper.canonical_existing_directory(scope.root, "retained root") == scope.root
               and wrapper.path_is_readonly(Path(__file__)), "retained-recovery-scope")
    h1.require_readonly_sources(wrapper)
    wrapper.revalidate_source_digests(scope.provenance)
    h1.fixture_bytes(scope.root)


def proc_stat(pid, h1):
    """Read a bounded stat identity for one already selected namespace-local birth."""
    h1.require(type(pid) is int and pid > 1, "retained-recovery-controller-pid")
    raw = Path(f"/proc/{pid}/stat").read_text()
    fields = raw[raw.rfind(")") + 2:].split()
    h1.require(len(fields) >= 20 and fields[1].isdigit() and fields[19].isdigit()
               and fields[0] not in {"Z", "X"}, "retained-recovery-controller-birth")
    return {"birth": fields[19], "parent": int(fields[1])}


def proc_bytes(pid, name, h1):
    """Read only bounded proc metadata for one selected process."""
    with Path(f"/proc/{pid}/{name}").open("rb") as handle:
        raw = handle.read(MAX_PROC_BYTES + 1)
    h1.require(len(raw) <= MAX_PROC_BYTES, "retained-recovery-proc-bound")
    return raw


def proc_argv(pid, h1):
    """Decode one bounded argument vector without publishing it."""
    raw = proc_bytes(pid, "cmdline", h1)
    h1.require(raw.endswith(b"\0"), "retained-recovery-controller-argv")
    return tuple(value.decode() for value in raw[:-1].split(b"\0"))


def proc_coordinates(pid, keys, h1):
    """Select only fixed fixture environment coordinates, never inherit credentials."""
    result = {}
    allowed = {name.encode(): name for name in keys}
    # ignore every unrequested environment value entirely
    for item in proc_bytes(pid, "environ", h1).split(b"\0"):
        name, _, value = item.partition(b"=")
        if name in allowed:
            key = allowed[name]
            h1.require(key not in result, "retained-recovery-controller-env")
            result[key] = value.decode()
    h1.require(set(result) == set(keys), "retained-recovery-controller-env")
    return result


def verify_proc_scope(pid, scope, h1):
    """Bind process UID, namespaces and cwd to the same private fixture."""
    process = Path(f"/proc/{pid}")
    h1.require(process.stat().st_uid == os.getuid()
               and Path(os.readlink(process / "cwd")) == scope.root, "retained-recovery-controller-scope")
    h1.require({name: os.readlink(process / "ns" / name) for name in ("pid", "net", "mnt", "ipc")}
               == scope.receipt["namespaces"], "retained-recovery-controller-scope")


def verify_supervisor(pid, scope, h1, proxy):
    """Require the original fixed retained-session qualification runner as controller parent."""
    verify_proc_scope(pid, scope, h1)
    argv = proc_argv(pid, h1)
    expected_prefix = ("/usr/bin/python3", "-B", str(REPO / "scripts/verify-stock-omx-product-real-provider.py"))
    h1.require(argv[:3] == expected_prefix and argv[-1:] == ("--session-qualification",)
               and len(argv[3:-1]) == 16, "retained-recovery-supervisor-argv")
    keys = argv[3:-1:2]
    h1.require(len(set(keys)) == 8, "retained-recovery-supervisor-argv")
    arguments = dict(zip(keys, argv[4:-1:2]))
    secret_path = arguments.get("--egress-phase-secret-file", "")
    expected = {
        "--fixture-root": str(scope.root),
        "--scope-receipt": str(scope.receipt_path),
        "--omx-bin": str(scope.provenance.omx_entrypoint),
        "--codex-bin": str(scope.provenance.codex_entrypoint),
        "--approved-review-digest": APPROVED_DIGEST,
        "--egress-control-socket": "/run/rac-real-provider-egress/control.sock",
        "--egress-proxy-url": proxy,
        "--egress-phase-secret-file": secret_path,
    }
    # prove the coordinate without opening or copying the phase secret
    h1.require(arguments == expected
               and Path(secret_path).parent == scope.subpaths["answers"]
               and re.fullmatch(r"phase-[a-f0-9]{24}", Path(secret_path).name) is not None
               and Path(os.readlink(f"/proc/{pid}/exe")) == Path("/usr/bin/python3").resolve(strict=True),
               "retained-recovery-supervisor-argv")


def listener_open(base_url):
    """Prove the exact private loopback RAC health endpoint is open without proxies or redirects."""
    match = re.fullmatch(r"http://127[.]0[.]0[.]1:([1-9][0-9]{0,4})", base_url)
    # refuse any other host, path or port before making a connection
    if match is None or int(match[1]) > 65535:
        return False
    connection = http.client.HTTPConnection("127.0.0.1", int(match[1]), timeout=1)
    try:
        connection.request("GET", "/healthz")
        response = connection.getresponse()
        # require a bounded successful health response, never follow redirects
        if response.status != 200:
            return False
        raw = response.read(129)
        if len(raw) > 128:
            return False
        value = json.loads(raw)
        return isinstance(value, dict) and set(value) == {"ok"} and value["ok"] is True
    except (OSError, http.client.HTTPException, ValueError):
        return False
    finally:
        connection.close()


def controller_environment(scope, paths, h1, controller_pid, controller_birth, *, recovered=False):
    """Prove one exact controller process and reconstruct its closed environment."""
    h1.require(isinstance(controller_birth, str) and controller_birth.isdecimal(), "retained-recovery-controller-birth")
    observed = proc_stat(controller_pid, h1)
    h1.require(observed["birth"] == controller_birth, "retained-recovery-controller-birth")
    verify_proc_scope(controller_pid, scope, h1)
    argv = (
        str(scope.provenance.node_entrypoint),
        str(REPO / "apps/server/node_modules/tsx/dist/cli.mjs"),
        str(REPO / "apps/server/test/helpers/stock-omx-product-rac.ts"),
    )
    h1.require(proc_argv(controller_pid, h1) == argv
               and Path(os.readlink(f"/proc/{controller_pid}/exe")) == scope.provenance.node_entrypoint.resolve(strict=True),
               "retained-recovery-controller-argv")
    keys = ("RAC_PROBE_OUTER_NS", "RAC_STOCK_PRODUCT_PROXY", "RAC_STOCK_PRODUCT_CONTAINED",
            "RAC_STOCK_FIXTURE_ROOT", "RAC_STOCK_FIXTURE_NONCE", "RAC_SERVER_CHECKOUT",
            "RAC_HOST_REPOSITORY", "HOME", "CODEX_HOME")
    # recovered controllers must prove that they were booted in recovery mode
    if recovered:
        keys += ("RAC_STOCK_PRODUCT_BOOT_MODE",)
    coordinates = proc_coordinates(controller_pid, keys, h1)
    h1.require(coordinates["RAC_STOCK_PRODUCT_CONTAINED"] == "1", "retained-recovery-controller-env")
    outer = json.loads(coordinates["RAC_PROBE_OUTER_NS"])
    h1.require(isinstance(outer, dict) and set(outer) == set(scope.receipt["namespaces"])
               and all(isinstance(value, str) and value != scope.receipt["namespaces"][key]
                       for key, value in outer.items()), "retained-recovery-controller-namespace")
    # construct a closed environment from the standard product helper, never copy process environs
    values = {key: coordinates[key] for key in keys[:3]}
    with patch.dict(os.environ, values, clear=True):
        env = h1.product_environment(scope, paths)
    if recovered:
        env["RAC_STOCK_PRODUCT_BOOT_MODE"] = "recover"
    h1.require(all(env.get(key) == coordinates[key] for key in keys), "retained-recovery-controller-env")
    return observed, env


def read_target(path, base_url, wrapper, h1):
    """Read only one canonical retained target and bind it to the exact native identity."""
    h1.private_file(path)
    target = wrapper.read_limited_json(path, 16 * 1024)
    h1.require(set(target) == {"schema", "baseUrl", "agentId", "conversationId"}
               and target.get("schema") == "rac-stock-omx-product-session-target/v1"
               and target.get("baseUrl") == base_url
               and all(isinstance(target.get(key), str) and re.fullmatch(r"[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}", target[key]) is not None
                       for key in ("agentId", "conversationId")), "retained-recovery-target")
    return target


def capture_controller(scope, paths, wrapper, h1, controller_pid, controller_birth):
    """Freeze exactly one original controller and its closed build/recovery environment."""
    require_scope(scope, wrapper, h1)
    observed, env = controller_environment(scope, paths, h1, controller_pid, controller_birth)
    parent_pid = observed["parent"]
    verify_supervisor(parent_pid, scope, h1, env["RAC_STOCK_PRODUCT_PROXY"])
    parent_birth = proc_stat(parent_pid, h1)["birth"]
    ready_path = scope.subpaths["evidence"] / "product-ready-initial.json"
    target_path = scope.subpaths["evidence"] / "product-session-target.json"
    h1.private_file(ready_path)
    ready = wrapper.read_limited_json(ready_path)
    base_url, credential = h1.validate_ready(scope, ready)
    target = read_target(target_path, base_url, wrapper, h1)
    h1.require(proc_stat(controller_pid, h1) == observed and proc_stat(parent_pid, h1)["birth"] == parent_birth
               and listener_open(base_url), "retained-recovery-controller-live")
    # require all recovery artefacts absent before any mutation
    for path in (scope.subpaths["evidence"] / "product-closed-initial.json",
                 scope.subpaths["evidence"] / "product-ready-recover.json",
                 scope.subpaths["evidence"] / "product-closed-recover.json",
                 scope.subpaths["evidence"] / "product-lifecycle-recover.jsonl",
                 scope.subpaths["logs"] / "product-harness-initial.log",
                 scope.root / "rac/apps/server/dist-retained-rebuild"):
        h1.require(not path.exists() and not path.is_symlink(), "retained-recovery-fresh")
    return {"pid": controller_pid, "birth": controller_birth, "controllerParentPid": parent_pid,
            "controllerParentBirth": parent_birth, "ready": ready, "baseUrl": base_url,
            "credential": credential, "target": target, "env": env}


def validate_cancellation(capture, verified_cancel, h1):
    """Require an independently verified, exact, settled native cancellation."""
    target = capture["target"]
    h1.require(isinstance(verified_cancel, dict)
               and set(verified_cancel) == {"agentId", "conversationId", "turnId", "verified", "settled", "outcome"}
               and all(verified_cancel.get(key) == target[key] for key in ("agentId", "conversationId"))
               and isinstance(verified_cancel.get("turnId"), str)
               and re.fullmatch(r"[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}", verified_cancel["turnId"]) is not None
               and verified_cancel.get("verified") is True and verified_cancel.get("settled") is True
               and verified_cancel.get("outcome") == "cancelled", "retained-recovery-cancellation")


def stop_controller(scope, wrapper, h1, capture, verified_cancel, verify_owner):
    """Gracefully stop the exact frozen controller using only a pidfd, with no kill fallback."""
    require_scope(scope, wrapper, h1)
    validate_cancellation(capture, verified_cancel, h1)
    before = verify_owner()
    h1.require(bool(before), "retained-recovery-owner")
    pid = capture["pid"]
    # pidfd pins the exact birth across the signal and shutdown wait
    fd = os.pidfd_open(pid)
    try:
        h1.require(proc_stat(pid, h1) == {"birth": capture["birth"], "parent": capture["controllerParentPid"]}
                   and proc_stat(capture["controllerParentPid"], h1)["birth"] == capture["controllerParentBirth"],
                   "retained-recovery-controller-birth")
        verify_proc_scope(pid, scope, h1)
        receipt = scope.subpaths["evidence"] / "product-closed-initial.json"
        h1.require(not receipt.exists() and not receipt.is_symlink(), "retained-recovery-fresh")
        signal.pidfd_send_signal(fd, signal.SIGTERM)
        poll = select.poll()
        poll.register(fd, select.POLLIN)
        h1.require(bool(poll.poll(int(h1.PRODUCT_STOP_SECONDS * 1000))), "retained-recovery-controller-stop")
    finally:
        os.close(fd)
    h1.private_file(receipt)
    closed = wrapper.read_limited_json(receipt)
    h1.require(closed.get("schema") == h1.CLOSED_SCHEMA and closed.get("closed") is True
               and closed.get("remainingAgentRecords") == 1 and closed.get("qualificationCleanupComplete") is False
               and all(closed.get(key) == capture["ready"].get(key) for key in ("instanceId", "bootId", "nonce"))
               and h1.listener_closed(capture["baseUrl"]), "retained-recovery-controller-closed")
    h1.require(verify_owner() == before, "retained-recovery-owner-changed")
    log = scope.subpaths["logs"] / "product-harness.log"
    former = scope.subpaths["logs"] / "product-harness-initial.log"
    h1.private_file(log)
    h1.require(not former.exists() and not former.is_symlink(), "retained-recovery-log")
    log.rename(former)
    capture["closed"] = closed
    capture["ownerBefore"] = before
    return closed


def compiled_inventory(directory, h1):
    """Fingerprint only bounded regular compiled files under the exact private staging directory."""
    h1.require(directory.is_dir() and directory.resolve(strict=True) == directory, "retained-recovery-build-root")
    result = {}
    entries = 0
    # do not traverse dependency links or other writable roots
    for current, directories, files in os.walk(directory, followlinks=False):
        base = Path(current)
        for name in directories + files:
            entries += 1
            h1.require(entries <= 20_000, "retained-recovery-build-bound")
            path = base / name
            metadata = path.lstat()
            h1.require(metadata.st_uid == os.getuid() and not stat.S_ISLNK(metadata.st_mode)
                       and metadata.st_mode & 0o022 == 0, "retained-recovery-build-file")
            if name in files:
                h1.require(stat.S_ISREG(metadata.st_mode) and metadata.st_nlink == 1
                           and metadata.st_size <= 8 * 1024 * 1024, "retained-recovery-build-file")
                result[path.relative_to(directory).as_posix()] = hashlib.sha256(path.read_bytes()).hexdigest()
            else:
                h1.require(stat.S_ISDIR(metadata.st_mode), "retained-recovery-build-file")
    return result


def validate_compiled_change(before, after, h1):
    """Only the reviewed structured-agent dispatch may differ from the retained build."""
    h1.require(set(before) == set(after) and CHANGED_MODULES <= before.keys()
               and set(PRESERVED_MODULES) <= before.keys(), "retained-recovery-build-inventory")
    changed = {name for name in before if before[name] != after[name]}
    h1.require("transports/structured-agents.js" in changed and changed <= CHANGED_MODULES,
               "retained-recovery-build-drift")
    return changed


def rebuild_server(scope, paths, wrapper, h1, capture):
    """Compile to a private sibling, compare every emitted file, promote only the reviewed dispatch."""
    require_scope(scope, wrapper, h1)
    h1.require(capture.get("closed", {}).get("closed") is True and h1.listener_closed(capture["baseUrl"]),
               "retained-recovery-build-before-stop")
    dist = scope.root / "rac/apps/server/dist"
    stage = dist.with_name("dist-retained-rebuild")
    before = compiled_inventory(dist, h1)
    h1.require(not stage.exists() and not stage.is_symlink(), "retained-recovery-build-fresh")
    stage.mkdir(mode=0o700)
    try:
        h1.run_bounded([str(scope.provenance.node_entrypoint),
                        str(REPO / "apps/server/node_modules/typescript/bin/tsc"),
                        "-p", str(REPO / "apps/server/tsconfig.json"),
                        "--outDir", str(stage)],
                       cwd=paths.workspace, env=h1.fixed_environment(scope, paths),
                       timeout=120.0, gate="retained-recovery-server-compile")
        h1.fixture_bytes(scope.root)
        after = compiled_inventory(stage, h1)
        changed = validate_compiled_change(before, after, h1)
        h1.require(compiled_inventory(dist, h1) == before, "retained-recovery-build-drift")
        # recheck the complete staged closure before any original file is replaced
        for name in sorted(changed):
            os.replace(stage / name, dist / name)
        h1.require(compiled_inventory(dist, h1) == after, "retained-recovery-build-promotion")
        capture["build"] = {"server": h1.digest_json({"app": after["app.js"]}),
                            "structuredAgentsSha256": after["transports/structured-agents.js"],
                            "preservedModules": list(PRESERVED_MODULES)}
        return capture["build"]
    finally:
        # remove only this newly created staging directory; original runtime modules remain in place
        shutil.rmtree(stage)


def validate_recovered_ready(initial, ready, h1):
    """Match immutable fixture coordinates and prove the distinct recovered controller."""
    stable = ("schema", "nonce", "bindHost", "provider", "providerSelected", "compiledCheckout", "tmuxSocket",
              "workspace", "home", "codexHome", "credentialFile", "trustCommittedByHarness",
              "modelRequestIssuedByHarness", "operatorRoutes", "qualification", "namespaces")
    h1.require(all(ready.get(key) == initial.get(key) for key in stable)
               and ready.get("bootMode") == "recover" and ready.get("persistedAgentCount") == 1,
               "retained-recovery-boot-ready")
    h1.require(isinstance(ready.get("instanceId"), str) and re.fullmatch(r"[a-f0-9-]{36}", ready["instanceId"]) is not None
               and ready["instanceId"] != initial["instanceId"]
               and isinstance(ready.get("bootId"), str) and re.fullmatch(r"[a-f0-9]{32}", ready["bootId"]) is not None
               and ready["bootId"] != initial["bootId"], "retained-recovery-boot-identity")
    origin = ready.get("baseUrl")
    h1.require(type(ready.get("port")) is int and 0 < ready["port"] <= 65535
               and origin == f"http://127.0.0.1:{ready['port']}" and origin != initial["baseUrl"]
               and listener_open(origin), "retained-recovery-boot-origin")
    return origin


def boot_recovered(scope, paths, wrapper, h1, capture, verify_owner):
    """Start the standard recovery boot on the original private profile, with no new owner or login."""
    require_scope(scope, wrapper, h1)
    h1.require(capture.get("closed", {}).get("closed") is True and "build" in capture
               and verify_owner() == capture["ownerBefore"], "retained-recovery-boot-owner")
    initial = capture["ready"]
    ready_path = scope.subpaths["evidence"] / "product-ready-recover.json"
    h1.require(not ready_path.exists() and not ready_path.is_symlink()
               and h1.listener_closed(capture["baseUrl"]), "retained-recovery-boot-fresh")
    env = {**capture["env"], "RAC_STOCK_PRODUCT_BOOT_MODE": "recover"}
    process, log = h1.start_product(scope, env)
    boot = {"product": process, "productLog": log, "closed": None, "credential": capture["credential"],
            "tmuxClosed": False}
    # preserve the process handle for bounded parent-owned cleanup even if readiness is refused
    capture["recoveredBoot"] = boot
    ready = h1.wait_receipt(ready_path, process, wrapper, h1.PRODUCT_START_SECONDS)
    h1.private_file(ready_path)
    origin = validate_recovered_ready(initial, ready, h1)
    h1.require(verify_owner() == capture["ownerBefore"], "retained-recovery-boot-owner-changed")
    h1.fixture_bytes(scope.root)
    boot.update({"ready": ready, "baseUrl": origin})
    return boot


def capture_recovered(scope, paths, wrapper, h1, controller_pid, birth):
    """Rebind only the qualification coordinator to an already recovered live controller."""
    require_scope(scope, wrapper, h1)
    observed, env = controller_environment(scope, paths, h1, controller_pid, birth, recovered=True)
    evidence = scope.subpaths["evidence"]
    # initial and recovered receipts must remain in the same canonical private fixture
    for name in ("product-ready-initial.json", "product-closed-initial.json",
                 "product-ready-recover.json", "product-retained-recovery.json"):
        h1.private_file(evidence / name)
    initial = wrapper.read_limited_json(evidence / "product-ready-initial.json")
    initial_url, credential = h1.validate_ready(scope, initial)
    closed = wrapper.read_limited_json(evidence / "product-closed-initial.json")
    h1.require(closed.get("schema") == h1.CLOSED_SCHEMA and closed.get("closed") is True
               and closed.get("remainingAgentRecords") == 1 and closed.get("qualificationCleanupComplete") is False
               and all(closed.get(key) == initial.get(key) for key in ("instanceId", "bootId", "nonce"))
               and h1.listener_closed(initial_url), "retained-recovery-resume-initial-closed")
    ready = wrapper.read_limited_json(evidence / "product-ready-recover.json")
    origin = validate_recovered_ready(initial, ready, h1)
    target = read_target(evidence / "product-session-target.json", origin, wrapper, h1)
    former = read_target(evidence / "product-session-target-initial.json", initial_url, wrapper, h1)
    h1.require(all(target[key] == former[key] for key in ("agentId", "conversationId")),
               "retained-recovery-resume-target")
    receipt = wrapper.read_limited_json(evidence / "product-retained-recovery.json")
    h1.require(set(receipt) == {"schema", "cancelled", "sameNativeOwner", "sameLoginInPlace",
                                "credentialsCopied", "build", "originalFailureNotReclassified"}
               and receipt.get("schema") == "rac-stock-omx-product-retained-controller-recovery/v1"
               and receipt.get("sameNativeOwner") is True and receipt.get("sameLoginInPlace") is True
               and receipt.get("credentialsCopied") is False and receipt.get("originalFailureNotReclassified") is True,
               "retained-recovery-resume-receipt")
    validate_cancellation({"target": target}, receipt["cancelled"], h1)
    # prove the currently loaded private build against the existing controller-recovery receipt
    installed = compiled_inventory(scope.root / "rac/apps/server/dist", h1)
    expected = {"server": h1.digest_json({"app": installed.get("app.js")}),
                "structuredAgentsSha256": installed.get("transports/structured-agents.js"),
                "preservedModules": list(PRESERVED_MODULES)}
    h1.require(set(PRESERVED_MODULES) <= installed.keys()
               and "app.js" in installed and "transports/structured-agents.js" in installed
               and receipt["build"] == expected, "retained-recovery-resume-build")
    closed_path = evidence / "product-closed-recover.json"
    h1.require(not closed_path.exists() and not closed_path.is_symlink()
               and proc_stat(controller_pid, h1)["birth"] == observed["birth"]
               and listener_open(origin), "retained-recovery-resume-live")
    # the former coordinator may have exited, so no parent-process relationship is inferred
    return {"pid": controller_pid, "birth": birth, "ready": ready, "baseUrl": origin,
            "credential": credential, "target": target, "env": env,
            "recoveryReceipt": receipt, "initialReady": initial}


def stop_recovered(scope, wrapper, h1, capture, verify_final):
    """Retire only the recovered controller after independently verified native owner retirement."""
    require_scope(scope, wrapper, h1)
    h1.require(capture["ready"].get("bootMode") == "recover", "retained-recovery-final-controller")
    before = verify_final()
    h1.require(bool(before), "retained-recovery-final-owner")
    pid = capture["pid"]
    evidence = scope.subpaths["evidence"]
    ready_path = evidence / "product-ready-recover.json"
    closed_path = evidence / "product-closed-recover.json"
    # pin the already-proved controller birth and never signal its former parent or holder
    fd = os.pidfd_open(pid)
    try:
        h1.require(proc_stat(pid, h1)["birth"] == capture["birth"], "retained-recovery-controller-birth")
        verify_proc_scope(pid, scope, h1)
        h1.private_file(ready_path)
        h1.require(wrapper.read_limited_json(ready_path) == capture["ready"]
                   and not closed_path.exists() and not closed_path.is_symlink(),
                   "retained-recovery-final-receipt")
        h1.require(verify_final() == before, "retained-recovery-final-owner")
        signal.pidfd_send_signal(fd, signal.SIGTERM)
        poll = select.poll()
        poll.register(fd, select.POLLIN)
        h1.require(bool(poll.poll(int(h1.PRODUCT_STOP_SECONDS * 1000))), "retained-recovery-controller-stop")
    finally:
        os.close(fd)
    h1.private_file(closed_path)
    closed = wrapper.read_limited_json(closed_path)
    h1.require(closed.get("schema") == h1.CLOSED_SCHEMA and closed.get("closed") is True
               and type(closed.get("remainingAgentRecords")) is int and closed["remainingAgentRecords"] == 0
               and closed.get("qualificationCleanupComplete") is True
               and all(closed.get(key) == capture["ready"].get(key) for key in ("instanceId", "bootId", "nonce"))
               and h1.listener_closed(capture["baseUrl"]), "retained-recovery-final-closed")
    h1.require(verify_final() == before, "retained-recovery-final-owner-changed")
    return closed
