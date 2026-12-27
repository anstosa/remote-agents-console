#!/usr/bin/python3
"""Publish a managed OMX generation without replacing its stable profile."""
import contextlib
import copy
import ctypes
import hashlib
import importlib.util
import json
import os
import re
import stat
import sys
import tomllib
from pathlib import Path

SPEC = importlib.util.spec_from_file_location("rac_managed_omx_prepare", Path(__file__).with_name("rac-managed-omx-update.py"))
PREPARE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PREPARE)
Refused = PREPARE.Refused
SCOPE_SCHEMA = "rac-managed-omx-activation-scope/v1"
RESULT_SCHEMA = "rac-managed-omx-activation/v1"
DIGEST = re.compile(r"[a-f0-9]{64}\Z")
RELEASE = re.compile(r"releases/([a-f0-9]{24})\Z")
ENTRY = Path("lib") / PREPARE.ENTRY
PACKAGE = Path("lib/node_modules/oh-my-codex")
CACHE_BASE = Path("plugins/cache/oh-my-codex-local/oh-my-codex")
INTENT = "activation.json"
TRUST_INTENT = "trust-armed.json"
TRUST_SCHEMA = "rac-managed-omx-trust/v1"
HOOK_HASH = re.compile(r"sha256:[a-f0-9]{64}/sha256:[a-f0-9]{64}\Z")
DIRECT = {"ext4", "xfs", "tmpfs"}
DEVICES = re.compile(r"[0-9]+:[0-9]+\Z")

# render only the selected immutable package cache inside the existing confined stage
RENDER = """
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const root = process.argv[1];
const pkg = join(root, 'lib/node_modules/oh-my-codex');
const home = join(root, 'profile');
const win = await import(pathToFileURL(join(pkg, 'dist/cli/plugin-marketplace.js')).href);
const market = await win.resolvePackagedOmxMarketplace(pkg);
if (!market || market.packageRoot !== pkg || market.pluginRoot !== join(pkg, 'plugins/oh-my-codex')) process.exit(73);
const result = await win.materializePackagedOmxPluginCache(home, market);
if (result.status !== 'materialized' || result.retiredDirs?.length
    || result.cacheDir !== join(home, 'plugins/cache/oh-my-codex-local/oh-my-codex', result.version)
    || !await win.hasExpectedOmxPluginCache(home, market)
    || !await win.pluginHookCacheMatchesPackaged(result.cacheDir, market)) process.exit(73);
"""


# bind small syntax and inode claims without exposing profile bytes
def stamp(info):
    return [str(getattr(info, field)) for field in
            ("st_dev", "st_ino", "st_uid", "st_mode", "st_nlink", "st_size", "st_mtime_ns", "st_ctime_ns")]


# ensure a pinned path still names the selected directory
def current_path(path, fd):
    return path.resolve(strict=True) == path and PREPARE.identity(path.stat()) == PREPARE.identity(os.fstat(fd))


# observe only regular owner files through the already pinned parent
def regular(parent, name, *, private=False, maximum=64 * 1024, read=True):
    flags = os.O_NOFOLLOW | os.O_NONBLOCK | (os.O_RDONLY if read else os.O_PATH)
    fd = os.open(name, flags, dir_fd=parent)
    try:
        info = os.fstat(fd)
        # do not follow or read credentials to observe their generation
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid()
                or info.st_mode & 0o7022 or private and info.st_mode & 0o077
                or info.st_size <= 0 or info.st_size > maximum or PREPARE.mount_id(fd) != PREPARE.mount_id(parent)):
            raise Refused("file_identity_unproved")
        content = os.read(fd, maximum + 1) if read else None
        # reject an exchange during the exact observation
        if ((read and len(content) != info.st_size) or stamp(info) != stamp(os.fstat(fd))
                or stamp(info) != stamp(os.stat(name, dir_fd=parent, follow_symlinks=False))):
            raise Refused("file_identity_changed")
        return content, stamp(info)
    finally:
        os.close(fd)


# express local physical paths independently from bind mount aliases
def direct_coordinates(path, fd):
    mount = PREPARE.mount_id(fd)
    with open("/proc/self/mountinfo", "rb") as stream:
        rows = stream.read(1024 * 1024 + 1)
    # a partial or ambiguous table never authorizes an isolated update
    if len(rows) > 1024 * 1024 or not rows.endswith(b"\n"):
        raise Refused("backing_unproved")
    selected = [(left.split(), right.split()) for left, right in
                (row.split(" - ", 1) for row in rows.decode().splitlines()) if left.split()[0] == mount]
    if len(selected) != 1:
        raise Refused("backing_unproved")
    left, right = selected[0]
    # only directly backed full filesystem views have comparable coordinates
    if left[3] != "/" or right[0] not in DIRECT or DEVICES.fullmatch(left[2]) is None:
        raise Refused("backing_unproved")
    target = Path(re.sub(r"\\([0-7]{3})", lambda found: chr(int(found[1], 8)), left[4]))
    return left[2], Path("/") / path.relative_to(target)


# compare independent roots on both lexical and direct backing coordinates
def disjoint(pins):
    coordinates = [(path, *direct_coordinates(path, fd)) for path, fd in pins]
    for index, (path, device, backing) in enumerate(coordinates):
        # neither ancestor nor descendant may alias an unrelated publication root
        for other, other_device, other_backing in coordinates[index + 1:]:
            if (path == other or path in other.parents or other in path.parents
                    or device == other_device and (backing == other_backing or backing in other_backing.parents or other_backing in backing.parents)):
                raise Refused("scope_overlap")


# pin existing setup-owned directory components without creating or following names
def child_directory(parent, name, stack):
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    stack.callback(os.close, fd)
    info = os.fstat(fd)
    # profile cache ancestors may be readable but not writable by other users
    if info.st_uid != os.getuid() or info.st_mode & 0o7022 or PREPARE.mount_id(fd) != PREPARE.mount_id(parent):
        raise Refused("cache_identity_unproved")
    return fd


# read the opt-in stable selector and strictly validate its generation path
def selector(managed):
    value = os.readlink("current", dir_fd=managed)
    # no absent or non-managed live selector implies enrollment
    if RELEASE.fullmatch(value) is None:
        raise Refused("managed_enrollment_unproved")
    return value


# hash bounded canonical input facts without retaining private bytes
def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).hexdigest()


# require an explicitly enrolled profile without rewriting its config or account
def selected_profile(profile, managed_root):
    raw, config = regular(profile, "config.toml", private=True, maximum=256 * 1024)
    settings = tomllib.loads(raw.decode())
    market = settings.get("marketplaces", {}).get("oh-my-codex-local", {})
    plugin = settings.get("plugins", {}).get("oh-my-codex@oh-my-codex-local", {})
    # only the exact stable local marketplace and enabled native hooks are supported
    if (market.get("source_type") != "local" or market.get("source") != str(managed_root / "current" / PACKAGE)
            or plugin.get("enabled") is not True or settings.get("features", {}).get("plugin_hooks") is not True):
        raise Refused("managed_enrollment_unproved")
    _, auth = regular(profile, "auth.json", private=True, maximum=1024 * 1024, read=False)
    return config, auth, settings


# verify the exact launched node inode without executing it
def selected_node(node):
    if not node.is_absolute() or node.resolve(strict=True) != node:
        raise Refused("node_image_unproved")
    fd = os.open(node, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        # reject symlinks, aliases and writable foreign runtime executables
        if (not stat.S_ISREG(info.st_mode) or info.st_uid not in {0, os.getuid()} or info.st_nlink != 1
                or info.st_mode & 0o7022 or not info.st_mode & stat.S_IXUSR or os.read(fd, 4) != b"\x7fELF"
                or stamp(info) != stamp(node.lstat())):
            raise Refused("node_image_unproved")
        return stamp(info)
    finally:
        os.close(fd)


# prove package metadata against its exact canonical launcher
def release_selection(release):
    pkg = release / PACKAGE
    manifest = pkg / "package.json"
    pinned = PREPARE.named_directory(release)
    try:
        # validate the complete managed package and runtime cache before normal metadata use
        package_digest = PREPARE.bounded_tree(release / "lib", expected_backing=PREPARE.mount_id(pinned))
        cache_digest = PREPARE.bounded_tree(release / "cache", expected_backing=PREPARE.mount_id(pinned))
        raw = json.loads(manifest.read_text(encoding="utf-8")) if manifest.stat().st_size <= 64 * 1024 else {}
        cli = release / ENTRY
        if (raw.get("name") != "oh-my-codex" or raw.get("bin") != {"omx": "dist/cli/omx.js"}
                or not cli.is_file() or not cli.stat().st_mode & stat.S_IXUSR):
            raise Refused("candidate_package_unavailable")
        PREPARE.version(raw.get("version"))
        return raw["version"], package_digest, cache_digest
    finally:
        os.close(pinned)


# build private current selection facts without writing any profile or package state
@contextlib.contextmanager
def activation_scope(prepared_root, managed_root, profile, node, job, manifest, version, *, observe=False):
    if PREPARE.JOB.fullmatch(job) is None or DIGEST.fullmatch(manifest) is None:
        raise Refused("activation_request_unproved")
    floor = PREPARE.version(version)
    with contextlib.ExitStack() as stack:
        pins = []
        # close each pin on any refusal even when opening a later root fails
        for path in (prepared_root, managed_root, profile):
            pin = PREPARE.named_directory(path, direct=True)
            stack.callback(os.close, pin)
            pins.append(pin)
        prepared_fd, managed_fd, profile_fd = pins
        disjoint(list(zip((prepared_root, managed_root, profile), pins)))
        if any(root == node or root in node.parents for root in (prepared_root, managed_root, profile)):
            raise Refused("scope_overlap")
        generation_fd = child_directory(prepared_fd, "generations", stack)
        stage_fd = child_directory(generation_fd, job, stack)
        releases_fd = child_directory(managed_fd, "releases", stack)
        previous = selector(managed_fd)
        target = f"releases/{job}"
        if previous == target and not observe:
            raise Refused("activation_already_selected")
        if os.readlink("prepared", dir_fd=prepared_fd) != f"generations/{job}" and not observe:
            raise Refused("prepared_selection_changed")
        stage = prepared_root / "generations" / job
        receipt = PREPARE.read_prepared(stage, job)
        if receipt["manifestSha256"] != manifest or receipt["version"] != version:
            raise Refused("prepared_selection_changed")
        current_generation = RELEASE.fullmatch(previous)[1]
        incumbent = managed_root / previous
        incumbent_fd = child_directory(releases_fd, current_generation, stack)
        previous_version, previous_package, previous_cache = release_selection(incumbent)
        if not observe and PREPARE.version(previous_version) >= floor:
            raise Refused("candidate_version_unavailable")
        config, auth, settings = selected_profile(profile_fd, managed_root)
        cache_fd = profile_fd
        for name in CACHE_BASE.parts:
            # use only pre-enrolled setup-owned cache ancestors
            cache_fd = child_directory(cache_fd, name, stack)
        # an existing hook must stay pinned to its immutable release after the stable selector moves
        current_plugin_fd = child_directory(cache_fd, previous_version, stack)
        current_plugin = profile / CACHE_BASE / previous_version
        previous_plugin = plugin_cache_digest(current_plugin, incumbent, node, previous_version)
        node_stamp = selected_node(node)
        profile_stamp = [digest(str(profile)), PREPARE.identity(os.fstat(profile_fd)), config, auth]
        bindings = [(prepared_root, prepared_fd), (managed_root, managed_fd), (profile, profile_fd),
                    (stage, stage_fd), (managed_root / "releases", releases_fd),
                    (incumbent, incumbent_fd), (profile / CACHE_BASE, cache_fd), (current_plugin, current_plugin_fd)]
        if any(not current_path(path, fd) for path, fd in bindings):
            raise Refused("scope_changed")
        release = managed_root / target
        scope = {"schema": SCOPE_SCHEMA, "job": job, "version": version, "manifestSha256": manifest,
                 "currentVersion": previous_version, "currentGeneration": current_generation,
                 "program": str(release / ENTRY), "profile": str(profile), "cache": str(release / "cache")}
        scope["scopeSha256"] = digest([scope, [(str(path), PREPARE.identity(os.fstat(fd)), PREPARE.mount_id(fd))
                                               for path, fd in bindings], str(node), node_stamp, profile_stamp,
                                     previous_package, previous_cache, previous_plugin])
        yield scope, managed_fd, releases_fd, cache_fd, profile_stamp, bindings, settings


# inspect a candidate without execution or publication
def inspect_candidate(prepared_root, managed_root, profile, node, job, manifest, version):
    with activation_scope(prepared_root, managed_root, profile, node, job, manifest, version) as facts:
        return facts[0]


# discover one prepared selector from its bounded private receipt before running full scope proof
def discover(prepared_root, managed_root, profile, node):
    with contextlib.ExitStack() as stack:
        root = PREPARE.named_directory(prepared_root, direct=True)
        stack.callback(os.close, root)
        selected = os.readlink("prepared", dir_fd=root)
        match = PREPARE.CURRENT.fullmatch(selected)
        if match is None:
            raise Refused("prepared_selection_changed")
        generation_fd = child_directory(root, "generations", stack)
        stage_fd = child_directory(generation_fd, match[1], stack)
        raw, _ = regular(stage_fd, PREPARE.MANIFEST, private=True, maximum=4096)
        receipt = json.loads(raw)
        if receipt.get("job") != match[1]:
            raise Refused("prepared_selection_changed")
        return inspect_candidate(prepared_root, managed_root, profile, node, match[1],
                                 receipt["manifestSha256"], receipt["version"])


# refuse cache or selector publication over a newly claimed path
def publish_new_directory(fd, source, target):
    renameat2 = ctypes.CDLL(None, use_errno=True).renameat2
    renameat2.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    # linux rename noreplace makes the absence check atomic
    if renameat2(fd, os.fsencode(source), fd, os.fsencode(target), 1) != 0:
        raise Refused("plugin_publication_changed")


# ensure every transferred file/directory is durable before making its generation visible
def flush_dirs(root):
    for parent, _, _ in os.walk(root, topdown=False, followlinks=False):
        # do not flush through substituted directory links
        fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


# independently verify the cache's executable assets and exact reviewed launcher
def plugin_cache_digest(cache, release, node, version, *, logical_release=None):
    result = PREPARE.bounded_tree(cache)
    package_plugin = release / PACKAGE / "plugins/oh-my-codex"
    for asset, maximum in ((".codex-plugin/plugin.json", 32 * 1024), ("hooks/hooks.json", 32 * 1024),
                           ("hooks/codex-native-hook.mjs", 2 * 1024 * 1024)):
        # executable hook paths only qualify when bytes equal the exact copied package
        left, right = cache / asset, package_plugin / asset
        if left.stat().st_size > maximum or right.stat().st_size > maximum or left.read_bytes() != right.read_bytes():
            raise Refused("plugin_cache_unproved")
    plugin = json.loads((cache / ".codex-plugin/plugin.json").read_text(encoding="utf-8"))
    launcher = cache / "hooks/omx-command.json"
    if (plugin.get("name") != "oh-my-codex" or plugin.get("version") != version or plugin.get("hooks") != "./hooks/hooks.json"
            or launcher.stat().st_size > 8192
            or json.loads(launcher.read_text(encoding="utf-8")) != {"command": str(node), "argsPrefix": [str((logical_release or release) / ENTRY)]}):
        raise Refused("plugin_cache_unproved")
    return result


# publish only an exact previously enrolled package scope under the installer lock
def activate(prepared_root, managed_root, profile, node, job, manifest, version, expected_scope, deadline, lock, lock_id, lock_fd=9):
    PREPARE.hold_lock(lock, lock_id, lock_fd)
    PREPARE.remaining(deadline)
    with activation_scope(prepared_root, managed_root, profile, node, job, manifest, version) as facts:
        scope, managed_fd, releases_fd, cache_fd, profile_stamp, bindings, _ = facts
        if scope["scopeSha256"] != expected_scope:
            raise Refused("activation_scope_changed")
        release = managed_root / "releases" / job
        cache = profile / CACHE_BASE / version
        if cache.exists() or cache.is_symlink() or len(os.listdir(releases_fd)) >= 16:
            raise Refused("plugin_publication_unavailable")
        temporary_release = f".activating-{job}"
        stage = managed_root / "releases" / temporary_release
        # an interrupted temporary stage cannot be adopted by a second renderer
        os.mkdir(temporary_release, mode=0o700, dir_fd=releases_fd)
        release_fd = PREPARE.named_directory(stage)
        release_name = temporary_release
        publication_started = False
        cache_stage_fd = None
        try:
            (stage / "lib").mkdir(mode=0o700)
            for name in ("home", "profile", "tmp"):
                # staged render writes only the job private managed release
                (stage / name).mkdir(mode=0o700)
            source = prepared_root / "generations" / job
            # hash the exact bytes transferred rather than trusting an earlier read of the same path
            if PREPARE.bounded_tree(source, skip_manifest=True, copy_subtrees={
                "node_modules": stage / "lib/node_modules", "cache": stage / "cache"
            }) != manifest:
                raise Refused("prepared_selection_changed")
            package_digest = PREPARE.bounded_tree(stage / "lib/node_modules")
            cache_digest = PREPARE.bounded_tree(stage / "cache")
            PREPARE.execute_stage(stage, release, node, deadline, "runtime", renderer=RENDER)
            if (PREPARE.bounded_tree(stage / "lib/node_modules") != package_digest
                    or PREPARE.bounded_tree(stage / "cache") != cache_digest
                    or release_selection(stage)[0] != version):
                raise Refused("candidate_changed")
            rendered = stage / "profile" / CACHE_BASE / version
            cache_hash = plugin_cache_digest(rendered, stage, node, version, logical_release=release)
            result = {"schema": RESULT_SCHEMA, "state": "activation_pending", "job": job, "version": version,
                      "manifestSha256": manifest, "scopeSha256": expected_scope}
            record = {"result": result, "previous": f"releases/{scope['currentGeneration']}", "profile": profile_stamp,
                      "cacheSha256": cache_hash, "packageSha256": package_digest, "runtimeCacheSha256": cache_digest,
                      "managedIdentity": PREPARE.identity(os.fstat(managed_fd)), "releaseIdentity": PREPARE.identity(os.fstat(release_fd)),
                      "node": [digest(str(node)), selected_node(node)]}
            PREPARE.persist(stage / INTENT, record)
            flush_dirs(stage)
            publish_new_directory(releases_fd, temporary_release, job)
            release_name = job
            os.fsync(releases_fd)
            rendered = release / "profile" / CACHE_BASE / version
            # rerun the exact preimages before the first live profile write
            if (inspect_candidate(prepared_root, managed_root, profile, node, job, manifest, version) != scope
                    or not current_path(release, release_fd)):
                raise Refused("activation_scope_changed")
            PREPARE.hold_lock(lock, lock_id, lock_fd)
            PREPARE.remaining(deadline)
            temporary = f".rac-managed-{job}"
            os.mkdir(temporary, mode=0o700, dir_fd=cache_fd)
            pinned_cache_stage = Path(f"/proc/self/fd/{cache_fd}") / temporary
            cache_stage_fd = os.open(temporary, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=cache_fd)
            if PREPARE.bounded_tree(rendered, pinned_cache_stage) != cache_hash:
                raise Refused("plugin_publication_changed")
            flush_dirs(pinned_cache_stage)
            # a lost append-only publication reply must preserve its referenced release
            publication_started = True
            publish_new_directory(cache_fd, temporary, version)
            os.fsync(cache_fd)
            # the exact old selector and retained profile must still authorize the switch
            if (inspect_candidate(prepared_root, managed_root, profile, node, job, manifest, version) != scope
                    or plugin_cache_digest(cache, release, node, version) != cache_hash
                    or PREPARE.bounded_tree(release / "lib/node_modules") != package_digest
                    or PREPARE.bounded_tree(release / "cache") != cache_digest
                    or not current_path(release, release_fd)):
                raise Refused("activation_scope_changed")
            PREPARE.hold_lock(lock, lock_id, lock_fd)
            PREPARE.remaining(deadline)
            temporary = f".current-{job}"
            os.symlink(f"releases/{job}", temporary, dir_fd=managed_fd)
            if selector(managed_fd) != record["previous"]:
                raise Refused("activation_scope_changed")
            os.rename(temporary, "current", src_dir_fd=managed_fd, dst_dir_fd=managed_fd)
            os.fsync(managed_fd)
            if (selector(managed_fd) != f"releases/{job}"
                    or any(not current_path(path, fd) for path, fd in bindings)):
                raise Refused("activation_unconfirmed")
            return result
        except Exception as error:
            # unconfirmed resource retirement or any live cache write preserves recovery evidence
            if not publication_started and not getattr(error, "unsettled", False):
                # remove only the private cache stage created by this transaction
                if cache_stage_fd is not None:
                    PREPARE.remove_unpublished(cache_fd, f".rac-managed-{job}", cache_stage_fd)
                PREPARE.remove_unpublished(releases_fd, release_name, release_fd)
                error.not_dispatched = True
            raise
        finally:
            # close only this transaction's optional cache-stage pin
            if cache_stage_fd is not None:
                os.close(cache_stage_fd)
            os.close(release_fd)


# compute the exact full native trust postimage without authorizing unrelated normalization
def trust_postimage(settings, selection):
    # reject empty or oversized selections
    if not isinstance(selection, dict) or not 0 < len(selection) <= 64:
        raise Refused("trust_selection_unproved")
    expected = copy.deepcopy(settings)
    hooks = expected.setdefault("hooks", {})
    # do not reshape unrelated hook configuration
    if not isinstance(hooks, dict):
        raise Refused("trust_selection_unproved")
    entries = hooks.setdefault("state", {})
    # only literal per-hook state tables support these edits
    if not isinstance(entries, dict):
        raise Refused("trust_selection_unproved")
    # reject any implicit write outside the selection
    for key, row in entries.items():
        # the native writer otherwise normalizes all legacy compound rows
        if (not isinstance(row, dict) or key not in selection and isinstance(row.get("trusted_hash"), str)
                and "/" in row["trusted_hash"]):
            raise Refused("trust_selection_unproved")
    # preserve existing per-hook fields
    for key, pair in selection.items():
        # select only literal bounded keys and the exact two reviewed digest leaves
        if (not isinstance(key, str) or not 0 < len(key.encode()) <= 2048 or re.search(r"[\x00-\x1f\x7f]", key)
                or not isinstance(pair, str) or HOOK_HASH.fullmatch(pair) is None):
            raise Refused("trust_selection_unproved")
        row = entries.setdefault(key, {})
        row["trusted_hash"], row["trusted_content_hash"] = pair.split("/", 1)
    return digest(expected)


# accept a changed config inode only for the exact full semantic postimage previously armed
def trusted_postimage(release_fd, intent, profile_stamp, settings):
    old = intent.get("profile")
    # only the old config inode may differ
    if (not isinstance(old, list) or len(old) != 4 or old[:2] != profile_stamp[:2] or old[3] != profile_stamp[3]):
        return False
    try:
        raw, _ = regular(release_fd, TRUST_INTENT, private=True, maximum=4096)
    except FileNotFoundError:
        return False
    return json.loads(raw) == {"schema": TRUST_SCHEMA, "state": "trust_armed", "activation": intent["result"],
                              "profileSha256": digest(old), "postimageSha256": digest(settings)}


# hold selected publication pins through exact arm or observation without granting worker authority
@contextlib.contextmanager
def published_activation(prepared_root, managed_root, profile, node, job, manifest, version, expected_scope, *, accept_trust=False):
    with activation_scope(prepared_root, managed_root, profile, node, job, manifest, version, observe=True) as facts:
        scope, managed_fd, _, _, profile_stamp, bindings, settings = facts
        release = managed_root / "releases" / job
        if scope["currentGeneration"] != job or scope["currentVersion"] != version:
            raise Refused("activation_unconfirmed")
        release_fd = PREPARE.named_directory(release)
        try:
            raw, _ = regular(release_fd, INTENT, private=True, maximum=4096)
            release_identity = PREPARE.identity(os.fstat(release_fd))
            expected = {"schema": RESULT_SCHEMA, "state": "activation_pending", "job": job, "version": version,
                        "manifestSha256": manifest, "scopeSha256": expected_scope}
            intent = json.loads(raw)
            # both selected package bytes and the setup-owned cache must match the original publication
            if (intent.get("result") != expected
                    or intent.get("profile") != profile_stamp and not (accept_trust and trusted_postimage(release_fd, intent, profile_stamp, settings))
                    or intent.get("managedIdentity") != PREPARE.identity(os.fstat(managed_fd))
                    or intent.get("releaseIdentity") != release_identity or intent.get("node") != [digest(str(node)), selected_node(node)]
                    or intent.get("cacheSha256") != plugin_cache_digest(profile / CACHE_BASE / version, release, node, version)
                    or intent.get("packageSha256") != PREPARE.bounded_tree(release / "lib/node_modules")
                    or intent.get("runtimeCacheSha256") != PREPARE.bounded_tree(release / "cache")
                    or selector(managed_fd) != f"releases/{job}" or not current_path(release, release_fd)
                    or any(not current_path(path, fd) for path, fd in bindings)):
                raise Refused("activation_unconfirmed")
            profile_fd = bindings[2][1]
            # prevent a profile rewrite during the bounded filesystem verification
            config_again, auth_again, _ = selected_profile(profile_fd, managed_root)
            if profile_stamp[2:] != [config_again, auth_again]:
                raise Refused("activation_unconfirmed")
            yield expected, release_fd, profile_stamp, settings
        finally:
            os.close(release_fd)


# reserve exactly one reviewed config postimage before native CAS dispatch
def arm_trust(prepared_root, managed_root, profile, node, job, manifest, version, expected_scope, selection, lock, lock_id, lock_fd=None):
    fd = os.open(lock, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK) if lock_fd is None else lock_fd
    try:
        PREPARE.hold_lock(lock, lock_id, fd)
        common = (prepared_root, managed_root, profile, node, job, manifest, version, expected_scope)
        with published_activation(*common) as facts:
            expected, release_fd, profile_stamp, settings = facts
            postimage = trust_postimage(settings, selection)
            PREPARE.hold_lock(lock, lock_id, fd)
            # persist exclusive ownership and never issue another arm after a lost receipt
            record = {"schema": TRUST_SCHEMA, "state": "trust_armed", "activation": expected,
                      "profileSha256": digest(profile_stamp), "postimageSha256": postimage}
            try:
                PREPARE.persist(Path(f"/proc/self/fd/{release_fd}") / TRUST_INTENT, record)
            except FileExistsError as error:
                raise Refused("trust_already_armed") from error
            os.fsync(release_fd)
            return record
    finally:
        # release only the lock opened for this command
        if lock_fd is None:
            os.close(fd)


# recover only a verifiably published selection without replaying any host effects
def observe_activation(prepared_root, managed_root, profile, node, job, manifest, version, expected_scope):
    with published_activation(prepared_root, managed_root, profile, node, job, manifest, version,
                              expected_scope, accept_trust=True) as facts:
        return facts[0]


# expose only bounded machine receipts, never private profile contents
def main(args):
    try:
        action, prepared, managed, profile, node, *selection = args
        roots = (Path(prepared), Path(managed), Path(profile), Path(node))
        if action == "discover" and not selection:
            result = discover(*roots)
        else:
            job, manifest, version, *rest = selection
            common = (*roots, job, manifest, version)
            if action == "inspect" and not rest:
                result = inspect_candidate(*common)
            elif action == "activate" and len(rest) == 4:
                scope, deadline, lock, identity = rest
                result = activate(*common, scope, int(deadline), Path(lock), identity)
            elif action == "observe" and len(rest) == 1:
                result = observe_activation(*common, rest[0])
            elif action == "arm-trust" and len(rest) == 4:
                scope, hooks, lock, identity = rest
                if len(hooks.encode()) > 24 * 1024:
                    raise Refused("trust_selection_unproved")
                result = arm_trust(*common, scope, json.loads(hooks), Path(lock), identity)
            else:
                raise Refused("activation_request_unproved")
        print(json.dumps(result, separators=(",", ":")))
        return 0
    except (Refused, AttributeError, OSError, ValueError, TypeError, KeyError, RuntimeError) as error:
        # only verified unpublished cleanup releases the original controller's durable fence
        if getattr(error, "not_dispatched", False):
            print(json.dumps({"schema": RESULT_SCHEMA, "state": "not_dispatched", "job": job,
                              "version": version, "manifestSha256": manifest, "scopeSha256": scope}, separators=(",", ":")))
        else:
            print("managed_activation_unavailable", file=sys.stderr)
    return 75


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
