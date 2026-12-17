#!/usr/bin/env python3
"""observe fixed synthetic native questions in default-mode direct and code-mode turns."""

import argparse
from contextlib import ExitStack
import importlib.util
import json
import os
from pathlib import Path
import resource
import selectors
import socket
import subprocess
import threading
import time


METHOD = "item/tool/requestUserInput"
NAMESPACE = "message_user"
TOOL = "request_user_input"
CHOICE = "Fixture blue"
QUESTIONS = [{"id": "fixture_color", "header": "Fixture", "question": "Which synthetic color should the test acknowledge?",
              "options": [{"label": "Fixture red (Recommended)", "description": "Record the unused synthetic option."},
                          {"label": CHOICE, "description": "Record the explicit synthetic choice."}]}]
ANSWER = {"answers": {"fixture_color": {"answers": [CHOICE]}}}
FIELDS = ("privateFixture", "namedProfile", "advertisedRoute", "exactQuestion", "noNativeDeadline", "readonlyWhilePending",
          "sameTurnWaited", "explicitFixtureAnswer", "callbackResolved", "sameTurnCompleted", "answerOnlyInCorrelatedToolOutput")
HELPER_FIELDS = ("pinnedNativeHelper", "grpcStdioHelper")


def load(name, path):
    """load only a fixed adjacent source or its pinned private mount."""
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def report(routes, binary_digest=None, helper_digest=None, inspect_fd=False):
    """emit boolean observations and the actual native flag without any payload text."""
    values = {}
    # require all selected routes to produce whole independent observations
    for route, seen in routes.items():
        code = route == "codeMode"
        keys = FIELDS + (HELPER_FIELDS if code else ()) + (("nativeCredentialFdAdopted",) if inspect_fd else ())
        controls = {name: seen.get(name) is True for name in keys}
        # the pinned code-mode helper must never inherit the optional synthetic auth directory
        if code and inspect_fd:
            controls["helperCredentialFdNotInherited"] = seen.get("helperCredentialFdNotInherited") is True
        flag = seen.get("nativeIsBlocking")
        values[route] = {"observations": controls, "nativeIsBlocking": flag if type(flag) is bool else None,
                         "status": "passed" if all(controls.values()) and type(flag) is bool else "incomplete"}
    passed = bool(values) and all(value["status"] == "passed" for value in values.values())
    return {"probe": "native-codex-default-question", "scope": "isolated-synthetic-model-question-only", "mode": "default",
            "status": "passed" if passed else "incomplete", "canEnableConductor": False, "routes": values,
            **({"binarySha256": binary_digest} if binary_digest is not None else {}),
            **({"helperSha256": helper_digest} if helper_digest is not None else {})}


def direct_declaration(payload):
    """recognize exactly one declared native function or namespace member."""
    matches = []
    # accept both reviewed Responses encodings without manufacturing a missing tool
    for tool in payload.get("tools", []):
        if isinstance(tool, dict) and tool.get("type") == "function" and tool.get("name") == TOOL:
            matches.append(("", tool))
        elif isinstance(tool, dict) and tool.get("type") == "namespace" and tool.get("name") == NAMESPACE:
            matches.extend((NAMESPACE, member) for member in tool.get("tools", [])
                           if isinstance(member, dict) and member.get("type") == "function" and member.get("name") == TOOL)
    # the expected argument must actually be required by the advertised spec
    if len(matches) != 1 or "questions" not in matches[0][1].get("parameters", {}).get("required", []):
        return None
    return matches[0][0]


def exposes_direct_question(payload):
    """detect any top-level question including an undocumented alias or async variant."""
    for tool in payload.get("tools", []):
        # a namespace member is directly reachable in the Responses catalog
        if isinstance(tool, dict) and (tool.get("name") in {TOOL, TOOL + "_async", f"{NAMESPACE}.{TOOL}"}
                or any(isinstance(member, dict) and member.get("name") in {TOOL, TOOL + "_async"} for member in tool.get("tools", []))):
            return True
    return False


def question_call(base, code, payload, code_mode):
    """build one exact advertised question route from fixed synthetic arguments."""
    arguments = {"questions": QUESTIONS}
    # code-mode-only must find the registered tool inside the native script catalog
    if code_mode:
        if not code.code_only(payload) or exposes_direct_question(payload):
            raise ValueError("fixture_question_code_route_unavailable")
        return code.code_item('const question = ALL_TOOLS.find(({name}) => name === "message_user__request_user_input"); '
                              'if (!question) throw new Error("synthetic nested question unavailable"); '
                              f'text(await tools[question.name]({json.dumps(arguments)}));', 0)
    namespace = direct_declaration(payload)
    # declarations and input schema must be visible before a fake model can select the tool
    if namespace is None:
        raise ValueError("fixture_question_direct_route_unavailable")
    item = base.function_item(TOOL, arguments, 0)
    if namespace:
        item["namespace"] = namespace
    return item


def answer_output(base, payload, code_mode):
    """require the exact answer in the selected tool output and no new user input."""
    kind = "custom_tool_call_output" if code_mode else "function_call_output"
    inputs = payload.get("input", [])
    selected = [row for row in inputs if isinstance(row, dict) and row.get("call_id") == "call_fixture_0"
                and row.get("type") == kind and "output" in row]
    # only a correlated tool result can carry this synthetic selection
    if len(selected) != 1 or any(isinstance(row, dict) and row.get("role") in {"user", "developer", "system"}
                                 and CHOICE in json.dumps(row) for row in inputs):
        return False
    text = base.output_text(selected[0]["output"])
    receipts = 0
    # code output may also contain inert execution metadata; do not search unrelated input frames
    for line in text.splitlines():
        try:
            if json.loads(line) == ANSWER:
                receipts += 1
        except ValueError:
            continue
    return receipts == 1


def model_factory(base, code, code_mode):
    """serve exactly one synthetic question and its same-turn completion."""
    class Model(base.ModelFixture):
        """reuse only the bounded local provider request receiver."""

        def __init__(self):
            """retain counts and decisions, never provider inputs or raw tool results."""
            super().__init__(0, 0)
            self.requests = 0
            self.advertised = False
            self.answer_sent = threading.Event()
            self.answer_gate = threading.Lock()
            self.answer_in_tool = False

        def select(self, payload):
            """reject retries, early sampling, or wrong model routes."""
            with self.answer_gate:
                sequence = self.requests
                self.requests += 1
                if payload.get("model") != base.MODEL or sequence > 1:
                    raise ValueError("fixture_question_wrong_sample")
                if sequence == 0:
                    item = question_call(base, code, payload, code_mode)
                    self.advertised = True
                else:
                    # no response without the exact completed synthetic answer write
                    if not self.answer_sent.is_set():
                        raise ValueError("fixture_question_sample_before_answer")
                    self.answer_in_tool = answer_output(base, payload, code_mode)
                    if not self.answer_in_tool:
                        raise ValueError("fixture_question_answer_missing")
                    item = code.final_item()
            return base.stream(item, sequence)
    return Model()


def exact_question(message, thread_id, turn_id, code_mode):
    """validate the sole callback before enabling any synthetic answer."""
    params = message.get("params", {})
    item = params.get("itemId")
    questions = params.get("questions")
    if (message.get("method") != METHOD or type(message.get("id")) is not int or not 0 <= message["id"] <= 2 ** 53 - 1
            or params.get("threadId") != thread_id or params.get("turnId") != turn_id
            or type(params.get("isBlocking")) is not bool or not isinstance(item, str) or not 0 < len(item) <= 256
            or not code_mode and item != "call_fixture_0" or not isinstance(questions, list) or len(questions) != 1):
        return False
    question = questions[0]
    # native normalizes the documented free-form alternative even when we choose a fixed option
    return (isinstance(question, dict) and question.get("isOther") is True and question.get("isSecret", False) is False
            and {name: question.get(name) for name in QUESTIONS[0]} == QUESTIONS[0])


def read_slice(rpc, thread_id, turn_id, question_id):
    """show a read is responsive without sending a second turn or replying to the question."""
    rpc.sequence += 1
    rid = rpc.sequence
    rpc.send({"id": rid, "method": "thread/read", "params": {"threadId": thread_id, "includeTurns": True}})
    deadline = time.monotonic() + 3
    # a failed or completed question during read is not a successful hold
    while True:
        message = rpc.read(deadline)
        if message.get("id") == rid and message.get("method") is None:
            thread = message.get("result", {}).get("thread", {})
            turns = thread.get("turns", [])
            return (thread.get("id") == thread_id and len(turns) == 1 and turns[0].get("id") == turn_id
                    and turns[0].get("status") == "inProgress")
        observe_waiting(rpc, message, question_id)


def observe_waiting(rpc, message, question_id):
    """refuse an unsolicited resolution, completion or request while no answer was sent."""
    name = message.get("method")
    params = message.get("params", {})
    if name == "turn/completed" or name == "serverRequest/resolved" and params.get("requestId") == question_id:
        raise ValueError("fixture_question_did_not_wait")
    rpc.observe(message)


def start_turn(rpc, thread_id):
    """send one default-mode turn while retaining at most one raced callback."""
    rpc.sequence += 1
    rid = rpc.sequence
    rpc.send({"id": rid, "method": "turn/start", "params": {"threadId": thread_id,
              "input": [{"type": "text", "text": "Run the synthetic question fixture.", "text_elements": []}]}})
    deadline = time.monotonic() + 8
    queued = None
    # an early callback can be validated only once the native turn id is known
    while True:
        value = rpc.read(deadline)
        if value.get("id") == rid and value.get("method") is None:
            return value["result"]["turn"]["id"], queued
        if queued is None and value.get("method") == METHOD:
            queued = value
            continue
        observe_waiting(rpc, value, queued.get("id") if queued is not None else -1)


def wait_without_answer(rpc, question_id, model):
    """observe the same pending model turn over a bounded synthetic quiet interval."""
    deadline = time.monotonic() + 0.35
    # drain queued frames as well as independently observing provider calls
    while time.monotonic() < deadline:
        if b"\n" not in rpc.buffer and not rpc.selector.select(max(0, deadline - time.monotonic())):
            break
        observe_waiting(rpc, rpc.read(deadline), question_id)
    return model.requests == 1 and not model.rejected.is_set()


def answer_fixture(rpc, model, request_id):
    """release the one explicit synthetic answer only before any follow-up sample."""
    with model.answer_gate:
        # provider observation and the actual write share one fixture lock
        if model.requests != 1 or model.rejected.is_set() or model.answer_sent.is_set():
            return False
        rpc.send({"id": request_id, "result": ANSWER})
        model.answer_sent.set()
        return True


def finish_turn(rpc, thread_id, turn_id, question_id):
    """accept a correlated resolution plus terminal completion of the same sole turn."""
    deadline = time.monotonic() + 8
    resolved = False
    completed = False
    while True:
        message = rpc.read(deadline)
        rpc.observe(message)
        method = message.get("method")
        params = message.get("params", {})
        if method == "serverRequest/resolved" and params.get("threadId") == thread_id and params.get("requestId") == question_id:
            resolved = True
        if method == "turn/completed":
            turn = params.get("turn", {})
            starts = [notice for notice in rpc.notices if notice.get("method") == "turn/started"]
            if (completed or params.get("threadId") != thread_id or turn.get("id") != turn_id or turn.get("status") != "completed"
                    or len(starts) != 1 or starts[0].get("params", {}).get("turn", {}).get("id") != turn_id):
                return resolved, False
            completed = True
        # same-turn completion and request resolution are independent exact observations
        if resolved and completed:
            return True, True


def status_bytes(fd):
    """read one bounded actual bubblewrap child status line."""
    with selectors.DefaultSelector() as ready:
        ready.register(fd, selectors.EVENT_READ)
        if not ready.select(2):
            raise ValueError("fixture_question_status_unavailable")
        raw = os.read(fd, 4097)
    if not raw or len(raw) > 4096 or b"\n" not in raw:
        raise ValueError("fixture_question_status_unavailable")
    return raw


def replay_status(raw, verify):
    """hand the same bounded child-status bytes to each independent exact check."""
    read, write = os.pipe2(os.O_CLOEXEC)
    try:
        os.write(write, raw)
        return verify(read)
    finally:
        os.close(read)
        os.close(write)


def drive(base, code, auth, model, observed, code_mode, inherited):
    """drive one native turn with zero actual account or operator inputs."""
    with ExitStack() as owned:
        read, write = os.pipe2(os.O_CLOEXEC)
        owned.callback(os.close, read)
        if inherited is None:
            view = [*base.child_view(), "--as-pid-1", "--json-status-fd", str(write)]
        else:
            view = base.child_view(inherited, write)
        # native profile inputs cannot change after synthetic provider and catalog selection
        for source in (base.HOME / "config.toml", base.HOME / "models.json"):
            view.extend(("--ro-bind", str(source), str(source)))
        if code_mode:
            view.extend(("--ro-bind", code.HELPER, code.HELPER))
        try:
            child = owned.enter_context(subprocess.Popen([*view, "--", base.NATIVE, "app-server", "--listen", "stdio://", "--strict-config"],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=auth.HOST_ENV,
                pass_fds=(write,) if inherited is None else (write, inherited)))
        finally:
            os.close(write)
        rpc = auth.Rpc(child)
        try:
            initialized = rpc.request("initialize", {"clientInfo": {"name": "rac-question-fixture", "version": "1"}, "capabilities": {"experimentalApi": True}})
            if not isinstance(initialized, dict):
                return
            rpc.send({"method": "initialized"})
            raw = status_bytes(read)
            pid = replay_status(raw, lambda fd: code.native_child(fd, base))
            if inherited is not None:
                replay_status(raw, lambda fd: base.credential_alias(fd, inherited))
                observed["nativeCredentialFdAdopted"] = True
            started = rpc.request("thread/start", {"model": base.MODEL, "modelProvider": "fixture", "cwd": str(base.WORK),
                                  "permissions": base.PROFILE, "approvalPolicy": "never"})
            if started.get("activePermissionProfile", {}).get("id") != base.PROFILE or started.get("model") != base.MODEL:
                return
            observed["namedProfile"] = True
            thread_id = started["thread"]["id"]
            # deliberately omit collaboration mode and do not switch to plan
            turn_id, question = start_turn(rpc, thread_id)
            deadline = time.monotonic() + 8
            # consume at most the one exact pending native question
            while question is None:
                candidate = rpc.read(deadline)
                if candidate.get("method") == METHOD:
                    question = candidate
                else:
                    observe_waiting(rpc, candidate, -1)
            observed["advertisedRoute"] = model.advertised
            observed["exactQuestion"] = exact_question(question, thread_id, turn_id, code_mode)
            if not observed["advertisedRoute"] or not observed["exactQuestion"]:
                return
            observed["nativeIsBlocking"] = question["params"]["isBlocking"]
            observed["noNativeDeadline"] = question["params"].get("autoResolutionMs") is None
            if not observed["noNativeDeadline"]:
                return
            if code_mode:
                observed["pinnedNativeHelper"], observed["grpcStdioHelper"], observed["helperCredentialFdNotInherited"] = code.observe_helper(pid, inherited)
                if not observed["grpcStdioHelper"] or inherited is not None and not observed["helperCredentialFdNotInherited"]:
                    return
            rid = question["id"]
            observed["readonlyWhilePending"] = read_slice(rpc, thread_id, turn_id, rid)
            observed["sameTurnWaited"] = wait_without_answer(rpc, rid, model)
            if not observed["readonlyWhilePending"] or not observed["sameTurnWaited"]:
                return
            # answer only our exact, private fixture after its unanswered hold was observed
            observed["explicitFixtureAnswer"] = answer_fixture(rpc, model, rid)
            if not observed["explicitFixtureAnswer"]:
                return
            observed["callbackResolved"], observed["sameTurnCompleted"] = finish_turn(rpc, thread_id, turn_id, rid)
            observed["answerOnlyInCorrelatedToolOutput"] = model.answer_in_tool and model.requests == 2 and not model.rejected.is_set()
        finally:
            rpc.close()
            # retire only this owned ephemeral native child process tree
            if child.poll() is None:
                child.kill()


def isolated(parent, code_mode, inspect_fd):
    """qualify a single route in a distinct loopback-only synthetic namespace."""
    base = load("question_sandbox_shared", "/probe/context-probe.py")
    code = load("question_code_shared", "/probe/code-probe.py")
    auth = load("question_auth_shared", "/probe/auth-probe.py")
    observed = {}
    if not auth.private_network(parent, os.readlink("/proc/self/ns/net"), sorted(name for _, name in socket.if_nameindex())):
        return observed
    try:
        auth.verify_loopback()
        if Path(code.HELPER).is_file() != code_mode:
            return observed
        observed["privateFixture"] = True
        for path in (base.WORK, base.HOME, base.CONTROL.parent):
            path.mkdir(mode=0o700)
        catalog = base.model_catalog()
        catalog["models"][0]["tool_mode"] = code.MODE if code_mode else "direct"
        (base.HOME / "models.json").write_text(json.dumps(catalog))
        with ExitStack() as owned:
            model = model_factory(base, code, code_mode)
            base.start_http(owned, model)
            config = base.fixture_config(model.server_port)
            config_path = base.HOME / "config.toml"
            config_path.write_text(config)
            config = auth.closed_config(Path(base.NATIVE), base.child_view(), config, base.HOME)
            # use discovered features and never enable a broader defaults profile
            feature = '"default_mode_request_user_input" = false\n'
            if config.count(feature) != 1:
                return observed
            config = config.replace(feature, '"default_mode_request_user_input" = true\n')
            if code_mode:
                host_feature = '"code_mode_host" = false\n'
                if config.count(host_feature) != 1:
                    return observed
                config = config.replace(host_feature, '') + '\n[features.code_mode_host]\nenabled = true\ndisable_in_process_fallback = true\n'
            config_path.write_text(config)
            inherited = None
            # optional projection is a purely synthetic directory with no account tokens
            if inspect_fd:
                base.FD_STORE.mkdir(mode=0o700)
                (base.FD_STORE / "projected.png").write_bytes(base.png((70, 80, 90)))
                inherited = os.open(base.FD_STORE, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW | os.O_DIRECTORY)
                owned.callback(os.close, inherited)
            drive(base, code, auth, model, observed, code_mode, inherited)
            observed["advertisedRoute"] = model.advertised
    except (OSError, KeyError, ValueError, TypeError, AttributeError, subprocess.SubprocessError, RecursionError):
        return observed
    return observed


def qualify(binary, helper=None, inspect_fd=False):
    """pin exact executable and script inodes before any fixture activity."""
    source = Path(__file__).resolve(strict=True)
    scripts = source.parent
    common = load("question_launch_shared", scripts / "qualify-codex-conductor.py")
    routes = {"direct": {}, **({"codeMode": {}} if helper is not None else {})}
    if "RAC_HOST_TMUX_DIR" in os.environ or not common.bubblewrap_supported():
        return report(routes, inspect_fd=inspect_fd)
    digest = helper_digest = None
    try:
        with ExitStack() as owned:
            binary_fd, identity = owned.enter_context(common.pinned_file(Path(binary), "invalid_native_executable"))
            digest = common.binary_digest(Path(binary), binary_fd, identity)
            driver, auth, base, code = (owned.enter_context(common.pinned_file(path, "probe_source_unavailable"))[0] for path in (
                source, scripts / "codex-conductor-auth-probe.py", scripts / "codex-conductor-sandbox-probe.py", scripts / "codex-conductor-codemode-probe.py"))
            helper_fd = None
            if helper is not None:
                helper_fd, helper_identity = owned.enter_context(common.pinned_file(Path(helper), "invalid_code_mode_helper"))
                helper_digest = common.binary_digest(Path(helper), helper_fd, helper_identity)
                if helper_digest == digest:
                    return report(routes, digest, helper_digest, inspect_fd)
            # each route gets new independent model, profile, process, and network state
            for route in routes:
                args = ("/usr/bin/python3", "-I", "-B", "/probe/qualify.py", "--isolated", os.readlink("/proc/self/ns/net"),
                        "--route", route, *(("--credential-fd",) if inspect_fd else ()))
                command = common.sandbox_command(binary_fd, driver, auth, args, context_fd=base)
                command[1:1] = ["--ro-bind-fd", str(code), "/probe/code-probe.py"]
                fds = (binary_fd, driver, auth, base, code)
                if route == "codeMode":
                    command[1:1] = ["--ro-bind-fd", str(helper_fd), "/runtime/codex-code-mode-host"]
                    fds = (*fds, helper_fd)
                value = json.loads(common.run_bounded(command, pass_fds=fds, timeout=35))
                common.require_current(Path(binary), binary_fd, identity)
                if helper is not None:
                    common.require_current(Path(helper), helper_fd, helper_identity)
                routes[route] = value if isinstance(value, dict) else {}
    except (OSError, ValueError, common.ProbeError, RecursionError):
        return report(dict.fromkeys(routes, {}), digest, helper_digest, inspect_fd)
    return report(routes, digest, helper_digest, inspect_fd)


def main():
    """expose only fixed synthetic question cases and report their bounded decisions."""
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    parser = argparse.ArgumentParser(description=__doc__)
    choice = parser.add_mutually_exclusive_group(required=True)
    choice.add_argument("--codex")
    choice.add_argument("--isolated", help=argparse.SUPPRESS)
    parser.add_argument("--helper", help="also test the exact native code-mode helper")
    parser.add_argument("--route", choices=("direct", "codeMode"), help=argparse.SUPPRESS)
    parser.add_argument("--credential-fd", action="store_true", help="require the optional synthetic inherited-directory check")
    selected = parser.parse_args()
    if selected.isolated is not None:
        print(json.dumps(isolated(selected.isolated, selected.route == "codeMode", selected.credential_fd), separators=(",", ":")))
        return 0
    value = qualify(selected.codex, selected.helper, selected.credential_fd)
    print(json.dumps(value, separators=(",", ":")))
    return 0 if value["status"] == "passed" else 2


# never launch a child when imported by a focused unit test
if __name__ == "__main__":
    raise SystemExit(main())
