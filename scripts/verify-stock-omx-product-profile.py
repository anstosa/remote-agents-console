#!/usr/bin/env python3
"""Inspect the exact untrusted stock plugin profile in the isolated RAC harness."""
import argparse
import hashlib
import importlib.util
import json
import os
import re
import stat
import subprocess
import sys
import time
import tomllib
from pathlib import Path

MODEL = "gpt-6.2-sol"
ROOT = Path("/tmp/s-000000000001")
PLUGIN = "oh-my-codex@oh-my-codex-local"
ROLES = tuple("analyst architect code-reviewer code-simplifier critic debugger dependency-expert designer executor explore git-master planner researcher test-engineer verifier vision writer".split())
REQUIRED_SKILLS = {"deep-interview", "ralplan", "ultragoal", "code-review"}
PLUGIN_SKILLS = set("ai-slop-cleaner analyze ask autopilot autoresearch best-practice-research cancel code-review configure-notifications deep-interview design doctor hud omx-setup performance-goal plan ralplan skill ultragoal ultraqa visual-ralph wiki".split())
SYSTEM_SKILLS = set("create-statusline imagegen openai-docs review-agent skill-creator skill-installer".split())
PLUGIN_FINGERPRINT_SOURCE = "https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/hooks/src/engine/plugin_fingerprint.rs"


def normalized_inventory(rows, root=ROOT):
    """Redact only the fixed fixture coordinate while retaining exact native trust hashes."""
    result = []
    for row in rows:
        # the review coordinate is compiled and regeneration is exact, not a variable trust scope
        result.append({key: value.replace(str(root), "<private>") if isinstance(value, str) else value for key, value in row.items()})
    return result


def stopper_hash(command):
    """Bind the exact native canonical stopper declaration including failure policy."""
    value = {"event_name": "session_start", "hooks": [{"async": False, "command": command, "onFailure": "block", "timeout": 10, "type": "command"}], "matcher": "startup|resume|clear"}
    return "sha256:" + hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def plugin_bundle_hash(root):
    """Cross-check the pinned native bundle fingerprint over every actual cache byte."""
    digest = hashlib.sha256(b"codex-plugin-bundle-v1")
    pending = [root]
    entries = 0
    total = 0
    while pending:
        path = pending.pop()
        relative = path.relative_to(root)
        # the stock fingerprint intentionally skips these generated Python artifacts only
        if relative.name in {"__pycache__", ".venv"} or relative.name.endswith((".pyc", ".egg-info")):
            continue
        entries += 1
        require(entries <= 512, "plugin bundle entry bound exceeded")
        name = b"" if path == root else os.fsencode(relative)
        digest.update(len(name).to_bytes(8, "little"))
        digest.update(name)
        before = path.lstat()
        if stat.S_ISDIR(before.st_mode):
            digest.update(b"directory")
            pending.extend(sorted(path.iterdir(), key=lambda entry: os.fsencode(entry.name), reverse=True))
        elif stat.S_ISREG(before.st_mode) and before.st_nlink == 1:
            total += before.st_size
            require(total <= 4 * 1024 * 1024, "plugin bundle size bound exceeded")
            digest.update(b"file")
            digest.update(before.st_size.to_bytes(8, "little"))
            raw = path.read_bytes()
            after = path.lstat()
            require(len(raw) == before.st_size and (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) == (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns), "plugin bundle asset changed")
            digest.update(raw)
        else:
            raise RuntimeError("plugin bundle contains an unsupported entry")
    return "sha256:" + digest.hexdigest()


def portable_hook_review(rows, bundle):
    """Describe the new proposed authorization rule, never a native trust write."""
    result = normalized_inventory(rows)
    for row in result:
        # only a verified native plugin content component varies with stock publication markers
        if row["source"] == "plugin":
            declaration, content = row.pop("currentHash").split("/", 1)
            require(content == bundle, "native plugin bundle fingerprint differs")
            row["declarationHash"] = declaration
            row["contentHashRule"] = "exact-pinned-native-bundle-fingerprint-of-current-stock-generated-cache"
    return result


def require(condition, label):
    """Refuse an incomplete review without retaining raw native diagnostics."""
    if not condition:
        raise RuntimeError(label)


def load_bootstrap():
    """Reuse the existing reviewed scope and exact cleanup implementation."""
    spec = importlib.util.spec_from_file_location("stock_bootstrap", Path(__file__).with_name("verify-stock-omx-bootstrap.py"))
    require(spec is not None and spec.loader is not None, "bootstrap helper unavailable")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


# pure stock generators render private role and guidance bytes without invoking setup
GENERATOR = r'''
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [pkg, home, rolesJson, marketplace] = process.argv.slice(1);
const roles = JSON.parse(rolesJson);
const stock = path => import(pathToFileURL(join(pkg, 'dist', path)).href);
const { AGENT_DEFINITIONS } = await stock('agents/definitions.js');
const { generateAgentToml } = await stock('agents/native-config.js');
const { OMX_PLUGIN_DEVELOPER_INSTRUCTIONS } = await stock('config/generator.js');
const { applyTeamModeToAgentsTemplate } = await stock('cli/setup.js');
const { addGeneratedAgentsMarker } = await stock('utils/agents-md.js');
const { upsertAgentsModelTable, resolveAgentsModelTableContext } = await stock('utils/agents-model-table.js');
const { resolvePackagedOmxMarketplace, materializePackagedOmxPluginCache, hasExpectedOmxPluginCache, omxPluginCacheProvenanceReason, readOmxPluginCacheState, pluginHookCacheMatchesPackaged } = await stock('cli/plugin-marketplace.js');
const definitions = Object.fromEntries(roles.map(name => [name, AGENT_DEFINITIONS[name]]));
const model = 'gpt-6.2-sol';
const config = `model = "${model}"\nmodel_provider = "openai"\nmodel_reasoning_effort = "high"\ncheck_for_update_on_startup = false\ndeveloper_instructions = ${JSON.stringify(OMX_PLUGIN_DEVELOPER_INSTRUCTIONS)}\n\n[analytics]\nenabled = false\n\n[features]\nplugin_hooks = true\ngoals = true\ndefault_mode_request_user_input = true\nmulti_agent_v2 = true\n\n[agents]\nenabled = true\n\n[marketplaces.oh-my-codex-local]\nsource_type = "local"\nsource = ${JSON.stringify(marketplace)}\n\n[plugins."oh-my-codex@oh-my-codex-local"]\nenabled = true\n`;
const options = { codexHomeOverride: home };
// create only the fixed private files from stock source
const write = (name, content) => writeFileSync(join(home, name), content, { mode: 0o600, flag: 'wx' });
write('config.toml', config);
write('.omx-config.json', JSON.stringify({agentModels:Object.fromEntries(roles.map(name => [name, model])),env:{OMX_DEFAULT_FRONTIER_MODEL:model,OMX_DEFAULT_SPARK_MODEL:model,OMX_DEFAULT_STANDARD_MODEL:model},teamMode:'disabled'}) + '\n');
for (const name of roles) {
  const prompt = readFileSync(join(pkg, 'prompts', `${name}.md`), 'utf8');
  write(`agents/${name}.toml`, generateAgentToml(definitions[name], prompt, options));
}
// apply the same plugin wording and non-Team transform used by stock setup
const raw = readFileSync(join(pkg, 'templates', 'AGENTS.md'), 'utf8');
const plugin = raw.replace(/Role prompts under `prompts\/\*\.md` are narrower execution surfaces\. They must follow this file, not override it\.\nWhen OMX is installed, load the installed prompt\/skill\/agent surfaces from [^\n]+active\)\./, 'Registered Codex plugin marketplace surfaces supply OMX workflows and plugin-scoped companion resources when the plugin is installed. Native agent roles are installed as setup-owned Codex agent TOML files in plugin mode so agent_type routing works. They must follow this file, not override it.\nUser-installed skills may still live under `~/.codex/skills`.');
if (plugin === raw) throw Error('stock plugin guidance transform changed');
const guidance = upsertAgentsModelTable(addGeneratedAgentsMarker(applyTeamModeToAgentsTemplate(plugin, 'disabled')), resolveAgentsModelTableContext(config, options), definitions, options);
write('AGENTS.md', guidance);
// materialize only the stock-reviewed private cache; never invoke setup or plugin install
const market = await resolvePackagedOmxMarketplace(pkg);
if (!market || market.pluginRoot !== join(pkg, 'plugins/oh-my-codex')) throw Error('stock marketplace differs');
const result = await materializePackagedOmxPluginCache(home, market, {teamMode:'disabled'});
if (!['materialized','unchanged'].includes(result.status) || result.retiredDirs?.length) throw Error('stock private cache refused');
const cache = join(home, 'plugins/cache/oh-my-codex-local/oh-my-codex', result.version);
if (result.cacheDir !== cache || !await hasExpectedOmxPluginCache(home, market, {teamMode:'disabled'}) || await omxPluginCacheProvenanceReason(cache, market, result.version, {teamMode:'disabled'}) !== null || !await pluginHookCacheMatchesPackaged(cache, market) || !await readOmxPluginCacheState(cache, result.version)) throw Error('stock private cache proof differs');
'''


def hash_files(root):
    """Bind all regular files and reject links in the newly generated profile closure."""
    rows = {}
    for path in sorted(root.rglob("*")):
        info = path.lstat()
        if stat.S_ISDIR(info.st_mode):
            continue
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, "profile asset is not an exclusive regular file")
        # stock validates publication markers separately; their process claim bytes are not portable
        if path.parent == root and path.name in {".omx-managed", ".omx-complete"}:
            continue
        rows[path.relative_to(root).as_posix()] = hashlib.sha256(path.read_bytes()).hexdigest()
    return rows


def stage_profile(scope, paths, wrapper, bootstrap):
    """Materialize only private reviewed stock assets; no installation or trust operation."""
    package = scope.provenance.omx_package_root
    source = package / "plugins/oh-my-codex"
    manifest = package / ".agents/plugins/marketplace.json"
    marketplace = package
    plugin = source
    cache = paths.codex_home / "plugins/cache/oh-my-codex-local/oh-my-codex" / scope.provenance.omx_version
    require(wrapper.path_is_readonly(source) and wrapper.path_is_readonly(manifest), "packaged plugin not read-only")
    require(all(not p.is_symlink() for p in source.rglob("*")), "packaged plugin contains links")
    (paths.codex_home / "agents").mkdir(mode=0o700)
    env = wrapper.fixed_environment(scope, paths)
    env.update({f"OMX_DEFAULT_{tier}_MODEL": MODEL for tier in ("FRONTIER", "STANDARD", "SPARK")})
    output = subprocess.run([str(scope.provenance.node_entrypoint), "--input-type=module", "-e", GENERATOR, str(package), str(paths.codex_home), json.dumps(ROLES), str(marketplace)], env=env, cwd=paths.workspace, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30, check=False)
    require(output.returncode == 0 and not output.stdout, "stock private role/config generation failed")
    require(not (cache / "skills/team").exists() and not (cache / "skills/worker").exists(), "stock Team exclusion failed")
    for role in ROLES:
        value = tomllib.loads((paths.codex_home / "agents" / f"{role}.toml").read_text())
        require(value.get("model") == MODEL and value.get("name") == role, "native role model mismatch")
    # the product stopper path is fixed only within this new isolated mount namespace
    stopper = scope.root / "rac/scripts/stock-omx-bootstrap-stop.py"
    stopper.parent.mkdir(mode=0o700)
    bootstrap.private_write(stopper, bootstrap.STOP_SCRIPT.read_bytes())
    return profile_assets(scope, paths, wrapper, bootstrap, plugin, cache, stopper), plugin, cache, stopper


def profile_assets(scope, paths, wrapper, bootstrap, plugin, cache, stopper):
    """Recompute the complete reviewed execution and generated profile closure."""
    package = scope.provenance.omx_package_root
    return {
        "plugin": hash_files(plugin), "cache": hash_files(cache), "roles": hash_files(paths.codex_home / "agents"),
        "guidance": wrapper.sha256_file(paths.codex_home / "AGENTS.md"),
        "config": wrapper.sha256_file(paths.codex_home / "config.toml"),
        "modelOverrides": wrapper.sha256_file(paths.codex_home / ".omx-config.json"),
        "marketplace": wrapper.sha256_file(package / ".agents/plugins/marketplace.json"),
        "stopper": wrapper.sha256_file(stopper),
        "omxDistribution": bootstrap.distribution_tree_digest(package / "dist", wrapper),
        "omxDependencies": bootstrap.distribution_tree_digest(package / "node_modules", wrapper),
        "stockCodex": scope.provenance.source_digests["codex/native"],
        "stockNode": wrapper.sha256_file(scope.provenance.node_entrypoint),
        "stockPython": wrapper.sha256_file(bootstrap.PYTHON.resolve(strict=True)),
    }


def review(scope, wrapper, bootstrap):
    """Observe the plugin and sessionFlags inventory without starting a native thread."""
    require(scope.root == ROOT and scope.provenance.readonly, "fixed private review scope mismatch")
    home, codex, workspace, state, tmp = [scope.subpaths[k] for k in ("home", "codexHome", "workspace", "omxState", "tmp")]
    paths = wrapper.CandidatePaths("stock-product", home, codex, workspace, state, tmp, None, None, {})
    for name in ("xdg-config", "xdg-cache", "xdg-data"):
        (home / name).mkdir(mode=0o700)
    baseline = bootstrap.private_process_census(wrapper)
    result = {"schema": "rac-stock-omx-product-profile-review/v1", "quarantineCount": 0, "threadStartRequests": 0, "turnStartRequests": 0, "modelRequests": 0, "trustWrites": 0}
    process = birth = stderr = owner = None
    tree = {}
    try:
        assets, plugin, cache, stopper = stage_profile(scope, paths, wrapper, bootstrap)
        command = f'"/usr/bin/python3" "{stopper}"'
        declaration = '{matcher="startup|resume|clear",hooks=[{type="command",command=' + json.dumps(command) + ',async=false,onFailure="block",timeout=10}]}'
        argv = wrapper.build_fixed_argv(scope, paths, "stdio") + ["--enable", "default_mode_request_user_input", "-c", f"hooks.SessionStart=[{declaration}]"]
        process = subprocess.Popen(argv, cwd=workspace, env=wrapper.fixed_environment(scope, paths), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True, close_fds=True)
        stderr = wrapper.BoundedCollector(process.stderr)
        birth = wrapper.wait_for_stable_wrapper(process, scope.provenance, time.monotonic() + wrapper.PROCESS_START_TIMEOUT_SECONDS)
        native, tree = wrapper.wait_for_native_child(birth, scope.provenance, time.monotonic() + wrapper.PROCESS_START_TIMEOUT_SECONDS)
        client = wrapper.StrictJsonlClient(process.stdout.fileno(), wrapper.pipe_writer(process.stdin), "product profile review")
        initialized = wrapper.initialize_client(client)
        require(initialized.get("codexHome") == str(codex), "native profile differs")
        owner = wrapper.prove_wrapper_owner(paths, birth)
        config = client.request("config/read", {"cwd": str(workspace)}).get("config", {})
        require(config.get("model") == MODEL and config.get("model_provider") == "openai", "effective model mismatch")
        features = config.get("features", {})
        require(features.get("plugin_hooks") is True and features.get("goals") is True and features.get("default_mode_request_user_input") is True, "effective feature mismatch")
        plugins = client.request("plugin/list", {"cwds": [str(workspace)], "forceRefetch": False, "marketplaceKinds": ["local"]})
        rows = [(market.get("name"), row.get("name"), row.get("installed"), row.get("enabled")) for market in plugins.get("marketplaces", []) for row in market.get("plugins", [])]
        result["pluginInventory"] = rows
        require(rows == [("oh-my-codex-local", "oh-my-codex", True, True)], "native local plugin not exclusively enabled")
        inventory = client.request("hooks/list", {"cwds": [str(workspace)]}).get("data", [])
        require(len(inventory) == 1 and inventory[0].get("cwd") == str(workspace), "native hooks workspace mismatch")
        entry = inventory[0]
        require(entry.get("errors") == [] and entry.get("warnings") == [], "native hook inventory warnings or errors")
        native_hooks = entry.get("hooks", [])
        # retain only bounded metadata from the exact staged sources; no private raw diagnostics
        observed = [{k: hook.get(k) for k in ("key", "sourcePath", "source", "pluginId", "eventName", "handlerType", "command", "matcher", "async", "timeoutSec", "enabled", "isManaged", "trustStatus", "currentHash", "displayOrder")} for hook in native_hooks]
        result["hookInventory"] = normalized_inventory(observed)
        require(len(observed) == 10 and len({row["key"] for row in observed}) == 10, "native hook count mismatch")
        expected = json.loads((plugin / "hooks/hooks.json").read_text())["hooks"]
        plugin_rows = [row for row in observed if row["source"] == "plugin"]
        require(len(plugin_rows) == len(expected) and {row["eventName"][0].upper() + row["eventName"][1:] for row in plugin_rows} == set(expected), "native plugin hook count mismatch")
        for row in plugin_rows:
            name = row["eventName"][0].upper() + row["eventName"][1:]
            group = expected.get(name, [{}])[0]
            native_command = row["command"]
            declared = group.get("hooks", [{}])[0]
            event_key = re.sub(r"(?<!^)(?=[A-Z])", "_", name).lower()
            # actual native hashes are composite on this stock binary; never replace either component
            require(row["key"] == f"{PLUGIN}:hooks/hooks.json:{event_key}:0:0" and row["pluginId"] == PLUGIN and row["sourcePath"] == str(cache / "hooks/hooks.json") and native_command == declared.get("command", "").replace("${PLUGIN_ROOT}", str(cache)) and row["matcher"] == group.get("matcher") and row["handlerType"] == "command" and row["enabled"] is True and row["async"] is False and row["timeoutSec"] == declared.get("timeout", 600) and re.fullmatch(r"sha256:[a-f0-9]{64}/sha256:[a-f0-9]{64}", row["currentHash"] or "") is not None, "native plugin hook differs from stock declaration")
        stopper_rows = [row for row in observed if row["source"] == "sessionFlags"]
        require(len(stopper_rows) == 1 and stopper_rows[0]["command"] == command and stopper_rows[0]["eventName"] == "sessionStart" and stopper_rows[0]["matcher"] == "startup|resume|clear" and stopper_rows[0]["timeoutSec"] == 10 and stopper_rows[0]["enabled"] is True and stopper_rows[0]["async"] is False and stopper_rows[0]["currentHash"] == stopper_hash(command) and stopper_rows[0]["key"] == "/<session-flags>/config.toml:session_start:0:0", "native sessionFlags stopper mismatch")
        require(all(row["trustStatus"] == "untrusted" and row["isManaged"] is False for row in observed), "unexpected preexisting hook trust")
        bundle = plugin_bundle_hash(cache)
        # all returned composite hashes must bind the exact current on-disk bundle, including both stock markers
        portable_hooks = portable_hook_review(observed, bundle)
        result["nativePluginContentHash"] = bundle
        skills = client.request("skills/list", {"cwds": [str(workspace)], "forceReload": False}).get("data", [])
        require(len(skills) == 1 and skills[0].get("errors") == [], "native skill inventory incomplete")
        names = sorted(row["name"].split(":")[-1] for row in skills[0].get("skills", []) if row.get("enabled") is True)
        result["skills"] = names
        require(len(names) == len(set(names)) and set(names) == PLUGIN_SKILLS | SYSTEM_SKILLS and REQUIRED_SKILLS <= set(names), "native workflow or exclusion mismatch")
        for skill in skills[0].get("skills", []):
            name = skill["name"].split(":")[-1]
            # each OMX workflow must resolve to its actual reviewed cache file
            if name in PLUGIN_SKILLS:
                require(skill.get("path") == str(cache / "skills" / name / "SKILL.md"), "native OMX skill source differs")
        native_question = bootstrap.validate_native_question_capability(client.request("experimentalFeature/list", {}))
        catalog = client.request("model/list", {"limit": 100, "includeHidden": True})
        require(catalog.get("nextCursor") is None and any(row.get("model") == MODEL for row in catalog.get("data", [])), "reviewed model missing from native bundled catalog")
        modes = client.request("collaborationMode/list", {})
        require(any(row.get("mode") == "plan" for row in modes.get("data", [])), "native Plan mode unavailable")
        credentials = bootstrap.validate_review_has_no_credentials(codex)
        policy = bootstrap.real_provider_review_policy(MODEL)
        policy["configSha256"] = assets["config"]
        policy["qualificationScope"] = "stock-product-workflow-role-question-approval-lineage-recovery"
        review_data = {"schema": "rac-stock-omx-product-profile-trust/v2", "fixedRegenerationCoordinateSha256": hashlib.sha256(str(ROOT).encode()).hexdigest(), "scope": "disposable-only", "assets": assets, "model": MODEL, "roles": list(ROLES), "plugin": rows, "hooks": portable_hooks, "skills": names, "nativeQuestion": native_question, "providerPolicy": policy, "nativeBundleFingerprintSource": PLUGIN_FINGERPRINT_SOURCE, "generatedStockPublicationMarkers": [".omx-complete", ".omx-managed"], "nativeTrustRule": "fresh exact unnormalized currentHash with independently verified content component; no trust on a changed declaration or stable asset"}
        result.update({"review": review_data, "reviewDigest": bootstrap.review_digest(review_data), "status": "awaiting-exact-hook-trust", "providerProfile": "stock-plugin-mode", "credentials": credentials})
    except (RuntimeError, wrapper.ProbeFailure) as error:
        result.update({"status": "blocked-on-named-evidence", "reason": str(error)[:256]})
    finally:
        # exact graceful close and complete PID-namespace census precede outer fixture removal
        if process is not None and birth is not None:
            result["shutdown"] = wrapper.stop_owned_process(process, birth, "stdio")
            result["cleanup"] = wrapper.prove_post_launch_cleanup(paths, owner, tree, None)
            result["cleanup"]["remainingPrivatePostBaselineProcesses"] = bootstrap.verify_private_process_cleanup(wrapper, baseline)
        elif process is not None:
            raise RuntimeError("unproved wrapper birth; namespace disposal required")
        if stderr is not None:
            result["diagnostics"] = wrapper.check_diagnostic_collectors(stderr, None)
        # a changed execution asset cannot retain the same approval digest
        if result.get("status") == "awaiting-exact-hook-trust":
            require(profile_assets(scope, paths, wrapper, bootstrap, plugin, cache, stopper) == assets, "review profile closure changed")
            require(plugin_bundle_hash(cache) == bundle, "reviewed native bundle changed")
    wrapper.revalidate_source_digests(scope.provenance)
    return result


def main():
    """Accept only the existing bounded private harness scope."""
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ("fixture-root", "scope-receipt", "omx-bin", "codex-bin"):
        parser.add_argument(f"--{arg}", required=True)
    args = parser.parse_args()
    bootstrap = load_bootstrap()
    wrapper = bootstrap.load_wrapper()
    scope = wrapper.validate_scope(args)
    print(json.dumps(review(scope, wrapper, bootstrap), sort_keys=True))


if __name__ == "__main__":
    main()
