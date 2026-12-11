#!/usr/bin/env python3
"""Qualify the explicit stock OMX initialization-turn boundary in a private fixture.

The evidence evaluator does not claim lifecycle authority. Only exact native
observations collected by the disposable runtime can satisfy it.
"""
import argparse
import hashlib
import http.server
import importlib.util
import json
import os
import re
import select
import stat
import subprocess
import sys
import threading
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any


class BootstrapFailure(RuntimeError):
    """A required initialization-stage observation failed closed."""

    def __init__(self, gate: str, reason: str) -> None:
        """Retain the failed evidence gate without reporting private inputs."""
        super().__init__(reason)
        self.gate = gate
        self.reason = reason


@dataclass(frozen=True)
class BootstrapExpectation:
    """Bind the expected initialization to its exact owner, thread and turn."""
    owner_id: str
    thread_id: str
    turn_id: str
    native_pid: int
    native_start_ticks: int


@dataclass(frozen=True)
class BootstrapVerdict:
    """A stopped bootstrap is eligible for further qualification, not admission."""
    state: str
    owner_proved: bool
    model_requests: int
    prompt_admissions: int


def validate_activation_notifications(
    notifications: Sequence[Mapping[str, Any]], expected: BootstrapExpectation,
    review: Mapping[str, Any], trusted_rows: Sequence[Mapping[str, Any]], profile: Path,
) -> None:
    """Bind real native run IDs to the reviewed exact hook inventory and turn."""
    validate_trusted_readback(review, trusted_rows)
    # native hook receipts expose source/display order but not declaration hash
    session_rows = [row for row in trusted_rows if row.get("eventName") == "sessionStart"]
    stock_key = "<private-profile>/hooks.json:session_start:0:0"
    stop_key = "<private-profile>/hooks.json:session_start:1:0"
    roles = {stock_key: "completed", stop_key: "stopped"}
    if len(session_rows) != 2 or {row.get("key") for row in session_rows} != set(roles):
        raise BootstrapFailure("bootstrap-stop", "exact reviewed SessionStart inventory missing")
    by_order = {row.get("displayOrder"): roles[row["key"]] for row in session_rows}
    if len(by_order) != 2 or any(type(order) is not int for order in by_order):
        raise BootstrapFailure("bootstrap-stop", "SessionStart run identity is ambiguous")
    starts = {}
    finished = set()
    completed_turn = False
    # accept only the native startup hook runs and exact stopped turn settlement
    for notification in notifications:
        method = notification.get("method")
        params = notification.get("params")
        if completed_turn or not isinstance(params, Mapping) or params.get("threadId") != expected.thread_id:
            raise BootstrapFailure("activation-thread", "foreign or post-terminal native notification")
        if "id" in notification:
            raise BootstrapFailure("unexpected-callback", "activation received an operator callback")
        if method == "turn/completed":
            turn = params.get("turn")
            if (
                len(finished) != 2 or not isinstance(turn, Mapping)
                or turn.get("id") != expected.turn_id or turn.get("status") != "completed"
                or turn.get("items") != [] or turn.get("error") is not None
            ):
                raise BootstrapFailure("bootstrap-stop", "native completed turn did not prove stopped empty activation")
            completed_turn = True
            continue
        if method not in {"hook/started", "hook/completed"}:
            raise BootstrapFailure("unexpected-event", "activation produced an unreviewed native notification")
        run = params.get("run")
        if not isinstance(run, Mapping) or params.get("turnId") != expected.turn_id:
            raise BootstrapFailure("activation-turn", "native hook belongs to another turn")
        order = run.get("displayOrder")
        run_id = run.get("id")
        # mapping to an exact trusted declaration is source path + native display order
        if (
            type(order) is not int or order not in by_order
            or run_id != f"session-start:{order}:{profile / 'hooks.json'}"
            or run.get("eventName") != "sessionStart" or run.get("source") != "user"
            or run.get("sourcePath") != str(profile / "hooks.json")
            or run.get("handlerType") != "command" or run.get("executionMode") != "sync"
            or run.get("scope") != "thread"
        ):
            raise BootstrapFailure("bootstrap-stop", "native hook run is not an exact reviewed SessionStart handler")
        if method == "hook/started":
            if order in starts or run_id in starts.values() or run.get("status") != "running":
                raise BootstrapFailure("bootstrap-stop", "duplicate or invalid native hook start")
            starts[order] = run_id
        else:
            # the actual native status, not an echoed continue flag, is decisive
            if starts.get(order) != run_id or order in finished or run.get("status") != by_order[order]:
                raise BootstrapFailure("bootstrap-stop", "native hook completion is foreign, failed or not stopped")
            if by_order[order] == "stopped" and {
                "kind": "stop", "text": "RAC visible no-model initialization complete",
            } not in run.get("entries", []):
                raise BootstrapFailure("bootstrap-stop", "reviewed stop effect was not reported")
            finished.add(order)
    if len(starts) != 2 or len(finished) != 2 or not completed_turn:
        raise BootstrapFailure("bootstrap-stop", "missing exact native hook or terminal turn evidence")


def evaluate_bootstrap(
    events: Sequence[Mapping[str, Any]], expected: BootstrapExpectation, *,
    notifications: Sequence[Mapping[str, Any]], review: Mapping[str, Any],
    trusted_rows: Sequence[Mapping[str, Any]], profile: Path, model_attempts: int,
) -> BootstrapVerdict:
    """Require independently measured no-model activation and exact native reconciliation."""
    prefix = ("initialized", "thread_selected", "bootstrap_turn_started", "native_session_start")
    kinds = [event.get("kind") for event in events]
    # a separately measured provider fence is required, not merely missing model output
    if type(model_attempts) is not int or model_attempts != 0:
        raise BootstrapFailure("no-model", "activation attempted inference or lacks a measured fence")
    for kind in kinds:
        if kind == "model_request":
            raise BootstrapFailure("no-model", "activation attempted inference")
        if kind in {"request_user_input", "command_approval", "file_approval"}:
            raise BootstrapFailure("unexpected-callback", "activation requested operator input")
        if kind in {"user_prompt_submit", "prompt_admitted"}:
            raise BootstrapFailure("prompt-admission", "activation admitted a normal prompt")
        if kind not in prefix:
            raise BootstrapFailure("unexpected-event", "activation received an unknown event")
    # require exactly one selected thread and genuine reconciliation
    if kinds.count("thread_selected") != 1:
        raise BootstrapFailure("selected-thread", "activation must select exactly one thread")
    if kinds.count("native_session_start") == 0:
        raise BootstrapFailure("native-session-start", "native owner proof is missing")
    if kinds.count("native_session_start") > 1:
        raise BootstrapFailure("duplicate-owner-proof", "native owner proof is ambiguous")
    if kinds != list(prefix) or events[2].get("visible") is not True:
        raise BootstrapFailure("event-order", "activation sequence is missing, hidden or out of order")
    for event in events[1:]:
        if event.get("thread_id") != expected.thread_id:
            raise BootstrapFailure("activation-thread", "activation evidence refers to another thread")
    for event in events[2:]:
        if event.get("turn_id") != expected.turn_id:
            raise BootstrapFailure("activation-turn", "activation evidence refers to another turn")
    native = events[-1]
    if (
        native.get("owner_id") != expected.owner_id
        or type(native.get("native_pid")) is not int or native["native_pid"] != expected.native_pid
        or type(native.get("native_start_ticks")) is not int or native["native_start_ticks"] != expected.native_start_ticks
    ):
        raise BootstrapFailure("native-session-start", "foreign or missing native SessionStart proof")
    validate_activation_notifications(notifications, expected, review, trusted_rows, profile)
    return BootstrapVerdict("owner-proved", True, 0, 0)


def load_wrapper():
    """Reuse the prior reviewed bounded stock-wrapper process and scope helpers."""
    spec = importlib.util.spec_from_file_location("rac_stock_omx_wrapper", Path(__file__).with_name("verify-stock-omx-wrapper.py"))
    if spec is None or spec.loader is None:
        raise BootstrapFailure("probe-loader", "stock wrapper probe unavailable")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


STOCK_EVENTS = (
    "SessionStart", "PreToolUse", "PostToolUse", "UserPromptSubmit",
    "PreCompact", "PostCompact", "SubagentStart", "SubagentStop", "Stop",
)
STOP_SCRIPT = Path(__file__).with_name("stock-omx-bootstrap-stop.py").resolve()
PYTHON = Path("/usr/bin/python3")
FIXTURE_MODEL = "gpt-5.1-codex-mini"
REAL_PROVIDER_MODEL = "gpt-5.5"
FIXTURE_FALLBACK_WARNING = (
    f"Model metadata for `{FIXTURE_MODEL}` not found. Defaulting to fallback metadata; "
    "this can degrade performance and cause issues."
)
REAL_PROVIDER_CONFIG = (
    f'model = "{REAL_PROVIDER_MODEL}"\nmodel_provider = "openai"\n'
    '\n[analytics]\nenabled = false\n\n[features]\nhooks = true\n'
    'default_mode_request_user_input = true\n'
)
REVIEW_PROFILE_POLICY = {
    "private": True, "hooksEnabled": True,
    "providerFence": "loopback-only-reject-all-no-auth-no-websockets-no-retries",
    "noTrustPreseed": True, "stopFailurePolicy": "block", "stopTimeoutSeconds": 10,
}
REAL_PROVIDER_REVIEW_POLICY = {
    "private": True, "hooksEnabled": True,
    "provider": "stock-openai", "model": REAL_PROVIDER_MODEL,
    "configSha256": hashlib.sha256(REAL_PROVIDER_CONFIG.encode("utf-8")).hexdigest(),
    "credentials": "fresh-private-device-login-no-live-import",
    "egress": {
        "transport": "bounded-isolated-https-connect-relay",
        "allowlist": ["auth.openai.com:443", "chatgpt.com:443"],
        "authenticationEndpointGate": "device-authentication-only",
        "modelEndpointGate": "closed-until-exact-owner-receipt",
        "aggregateTransferLimitBytes": 64 * 1024 * 1024,
        "maxSimultaneousConnections": 8,
        "tlsInspection": False, "payloadLogging": False,
        "directNetwork": "denied", "otherHosts": "denied",
        "api.openai.com:443": "denied-unless-stock-runtime-proves-required",
    },
    "ownerGate": "fresh-new-stopped-initialization-before-real-inference",
    "turnsAfterOwnerProof": "real-model-and-interactive-turns-allowed",
    "compactionAfterOwnerProof": "normal-restored-compaction-after-prior-owner-lineage",
    "nativeQuestionFeature": {"name": "default_mode_request_user_input", "enabled": True},
    "noTrustPreseed": True, "stopFailurePolicy": "block", "stopTimeoutSeconds": 10,
}
# the replacement model is limited to the actual authenticated native default receipt
SOL_REAL_PROVIDER_MODEL = "gpt-6.2-sol"
AUTHENTICATED_CATALOG_RECEIPT = Path(__file__).resolve().parents[1] / "docs/native-omx-stock-real-model-catalog-receipt.json"
AUTHENTICATED_CATALOG_RECEIPT_SHA256 = "d3c0541b02046a70682840c186068a367cea1d3f3c156333b23f6ccb32c3318c"


def real_provider_config(model: str = REAL_PROVIDER_MODEL) -> str:
    """Render only one of the two exact reviewed stock profiles."""
    if model == REAL_PROVIDER_MODEL:
        return REAL_PROVIDER_CONFIG
    if model != SOL_REAL_PROVIDER_MODEL:
        raise BootstrapFailure("real-provider-model", "unreviewed real-provider selector")
    return REAL_PROVIDER_CONFIG.replace(f'model = "{REAL_PROVIDER_MODEL}"', f'model = "{model}"', 1)


def real_provider_review_policy(model: str = REAL_PROVIDER_MODEL) -> dict[str, Any]:
    """Bind an exact replacement to the prior actual authenticated catalog evidence."""
    if model == REAL_PROVIDER_MODEL:
        return REAL_PROVIDER_REVIEW_POLICY
    config = real_provider_config(model)
    raw = AUTHENTICATED_CATALOG_RECEIPT.read_bytes()
    if hashlib.sha256(raw).hexdigest() != AUTHENTICATED_CATALOG_RECEIPT_SHA256:
        raise BootstrapFailure("real-provider-model", "authenticated catalog receipt changed")
    evidence = json.loads(raw)
    catalog = evidence.get("authenticatedModelCatalog", {})
    candidates = [row for row in catalog.get("models", []) if isinstance(row, Mapping) and row.get("model") == model and row.get("isDefault") is True and row.get("hidden") is False]
    if evidence.get("schema") != "rac-stock-omx-authenticated-model-catalog-receipt/v1" or catalog.get("complete") is not True or len(candidates) != 1:
        raise BootstrapFailure("real-provider-model", "replacement selector is not the exact observed authenticated default")
    return {**REAL_PROVIDER_REVIEW_POLICY, "model": model,
            "configSha256": hashlib.sha256(config.encode("utf-8")).hexdigest(),
            "authenticatedCatalogEvidenceSha256": AUTHENTICATED_CATALOG_RECEIPT_SHA256,
            "modelSelectionBasis": "visible-authenticated-native-default",
            "allowProviderModelFallback": False,
            "interactiveQualificationMode": "stock-advertised-plan-blocking-no-auto-resolution",
            "unauthenticatedModelMetadataFallback": "exact-source-rendered-approved-selector-warning-only-if-audited-binary-and-bundled-prefix-absent"}


OWNER_HOST_SCRIPT = Path(__file__).with_name("verify-stock-omx-owner-host.ts").resolve()
OWNER_SOURCE = Path(__file__).resolve().parents[1] / "apps/server/src/transports/stock-omx-owner.ts"
TSX_ENTRYPOINT = Path(__file__).resolve().parents[1] / "apps/server/node_modules/tsx/dist/cli.mjs"


def stock_declarations(stock_node: Path, stock_hook: Path) -> dict[str, Any]:
    """Reproduce the stock documented legacy hook declarations, plus one stop hook."""
    # no hand-authored substitute for the stock OMX lifecycle executable
    stock_command = f'"{stock_node}" "{stock_hook}"'
    declarations = {}
    for event in STOCK_EVENTS:
        handler = {"type": "command", "command": stock_command}
        # match the stock renderer's exact bounded Stop behavior
        if event == "Stop":
            handler["timeout"] = 30
        group = {"hooks": [handler]}
        # the documented SessionStart matcher covers all three stock sources
        if event == "SessionStart":
            group["matcher"] = "startup|resume|clear"
        declarations[event] = [group]
    # this separately reviewed hook stops only SessionStart in the private profile
    declarations["SessionStart"].append({
        "matcher": "startup|resume|clear",
        "hooks": [{"type": "command", "command": f'"{PYTHON}" "{STOP_SCRIPT}"', "async": False, "onFailure": "block", "timeout": 10}],
    })
    return {"hooks": declarations}


def private_write(path: Path, raw: bytes) -> None:
    """Write an exact new fixture file and never overwrite an existing profile."""
    with path.open("xb") as output:
        os.fchmod(output.fileno(), 0o600)
        output.write(raw)


def json_bytes(value: Any) -> bytes:
    """Canonicalize only reviewed public metadata for an exact digest."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode("ascii")


class ModelFence:
    """A private provider endpoint that counts but never serves inference."""

    def __init__(self) -> None:
        """Bind only within the disposable loopback namespace."""
        self.attempts = 0
        fence = self

        class Handler(http.server.BaseHTTPRequestHandler):
            """Reject every provider request without retaining payloads."""

            def log_message(self, *_args) -> None:
                """Never log a private model request."""

            def reject(self) -> None:
                """Count even an unintended request and return no model response."""
                fence.attempts += 1
                self.send_response(503)
                self.send_header("Content-Length", "0")
                self.send_header("Connection", "close")
                self.end_headers()
                self.close_connection = True

            do_GET = do_POST = do_HEAD = reject

        self.server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        self.worker = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.worker.start()

    @property
    def port(self) -> int:
        """Return the exact private listener selected by the kernel."""
        return self.server.server_address[1]

    def close(self) -> None:
        """Settle only this private listener and its thread."""
        self.server.shutdown()
        self.server.server_close()
        self.worker.join()


class StockOwnerSourceProbe:
    """Run the RAC source owner verifier against one live wrapper generation."""

    def __init__(self, scope, wrapper, paths, wrapper_pid: int, native, owner_id: str) -> None:
        """Capture the source verifier's exact pre-activation host baseline."""
        for path in (OWNER_HOST_SCRIPT, OWNER_SOURCE, TSX_ENTRYPOINT):
            # qualification code must be the read-only source mounted into this fixture
            if not path.is_file() or not wrapper.path_is_readonly(path):
                raise BootstrapFailure("source-owner-crosscheck", "source owner verifier asset is not read-only")
        self.wrapper = wrapper
        self.wrapper_pid = wrapper_pid
        self.native = native
        self.owner_id = owner_id
        self.closed = False
        self.process = subprocess.Popen(
            [
                str(scope.provenance.node_entrypoint), str(TSX_ENTRYPOINT),
                str(OWNER_HOST_SCRIPT), str(wrapper.pointer_path(paths).parent),
                str(paths.workspace), str(wrapper_pid), str(native.pid),
            ],
            cwd=paths.workspace, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        try:
            baseline = self._read_message()
            # no source receipt may exist until post-activation observation
            if baseline != {"status": "baseline-captured"}:
                raise BootstrapFailure("source-owner-crosscheck", "source owner baseline was not captured")
        except BaseException:
            self.abort()
            raise

    def _read_message(self) -> Mapping[str, Any]:
        """Read one bounded verifier line without retaining diagnostics."""
        if self.process.stdout is None:
            raise BootstrapFailure("source-owner-crosscheck", "source owner verifier stdout is missing")
        readable, _, _ = select.select([self.process.stdout.fileno()], [], [], 15)
        # timeout or early exit cannot become owner evidence
        if not readable:
            raise BootstrapFailure("source-owner-crosscheck", "source owner verifier timed out")
        raw = self.process.stdout.readline(65537)
        # one complete bounded JSON object is the only accepted wire shape
        if not raw.endswith(b"\n") or len(raw) > 65536:
            raise BootstrapFailure("source-owner-crosscheck", "source owner verifier response is incomplete")
        try:
            message = json.loads(raw)
        except json.JSONDecodeError as error:
            raise BootstrapFailure("source-owner-crosscheck", "source owner verifier response is not JSON") from error
        if not isinstance(message, Mapping):
            raise BootstrapFailure("source-owner-crosscheck", "source owner verifier response is malformed")
        return message

    def verify(self, thread_id: str, turn_id: str, *, restored: bool) -> dict[str, Any]:
        """Capture post-activation host evidence and require a successful source verdict."""
        if self.process.stdin is None:
            raise BootstrapFailure("source-owner-crosscheck", "source owner verifier stdin is missing")
        request = json_bytes({"threadId": thread_id, "turnId": turn_id, "restored": restored}) + b"\n"
        try:
            self.process.stdin.write(request)
            self.process.stdin.flush()
            message = self._read_message()
            receipt = message.get("receipt")
            wrapper_row = receipt.get("wrapper") if isinstance(receipt, Mapping) else None
            child_row = receipt.get("child") if isinstance(receipt, Mapping) else None
            history = receipt.get("history") if isinstance(receipt, Mapping) else None
            # require the exact source verifier receipt for this owner, turn, and process pair
            if (
                message.get("status") != "verified" or not isinstance(receipt, Mapping)
                or receipt.get("schema") != "rac-stock-omx-owner-evidence/v1"
                or receipt.get("ownerId") != self.owner_id or receipt.get("threadId") != thread_id
                or receipt.get("turnId") != turn_id or not isinstance(receipt.get("lineageToken"), str)
                or not isinstance(wrapper_row, Mapping) or wrapper_row.get("pid") != self.wrapper_pid
                or not isinstance(child_row, Mapping) or child_row.get("pid") != self.native.pid
                or not isinstance(history, Mapping) or type(history.get("startIndex")) is not int
                or type(history.get("reconciledIndex")) is not int
                or history["startIndex"] >= history["reconciledIndex"]
            ):
                raise BootstrapFailure("source-owner-crosscheck", "source owner verifier refused exact activation")
            self._settle()
            return {
                "verified": True,
                "wrapperBirthMatched": True,
                "nativeBirthMatched": True,
                "ownerSourceSha256": self.wrapper.sha256_file(OWNER_SOURCE),
                "hostProbeSha256": self.wrapper.sha256_file(OWNER_HOST_SCRIPT),
            }
        finally:
            # every single-use verifier must be settled even when its verdict fails
            if not self.closed:
                self.abort()

    def _settle(self) -> None:
        """Require clean source-verifier exit without publishing stderr."""
        if self.process.stdin is not None:
            self.process.stdin.close()
        try:
            return_code = self.process.wait(timeout=10)
        except subprocess.TimeoutExpired as error:
            raise BootstrapFailure("source-owner-crosscheck", "source owner verifier did not exit") from error
        self.closed = True
        stderr = self.process.stderr.read(4097) if self.process.stderr is not None else b""
        # nonzero status, oversized output, or any diagnostic invalidates source parity
        if return_code != 0 or len(stderr) > 4096 or stderr:
            raise BootstrapFailure("source-owner-crosscheck", "source owner verifier emitted diagnostics")

    def abort(self) -> None:
        """Stop only this exact disposable source verifier."""
        if self.closed:
            return
        # EOF is the graceful single-use cancellation path
        if self.process.stdin is not None and not self.process.stdin.closed:
            self.process.stdin.close()
        try:
            self.process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()
        self.closed = True


def prepare_review_profile(scope, paths, wrapper, fence, *, real_provider=False, model=REAL_PROVIDER_MODEL):
    """Create the documented private legacy hooks profile without any trust data."""
    stock_hook = scope.provenance.omx_package_root / "dist/scripts/codex-native-hook.js"
    stock_node = scope.provenance.node_entrypoint
    for path in (stock_hook, stock_node, STOP_SCRIPT, PYTHON.resolve(strict=True)):
        # the actual isolation harness prevents fixture children changing these bytes
        if not path.is_file() or not wrapper.path_is_readonly(path):
            raise BootstrapFailure("review-closure", "expected hook execution asset is not read-only")
    declarations = stock_declarations(stock_node, stock_hook)
    private_write(paths.codex_home / "hooks.json", json_bytes(declarations))
    # the real-provider variant is review-only inside an empty, no-egress profile
    if real_provider:
        config = real_provider_config(model)
    else:
        # a failed reviewed hook cannot reach inference through the reject-only fixture
        config = (
            f'model = "{FIXTURE_MODEL}"\nmodel_provider = "rac_activation_fence"\n'
            '\n[analytics]\nenabled = false\n\n[features]\nhooks = true\n'
            '\n[model_providers.rac_activation_fence]\nname = "RAC no-model activation fence"\n'
            f'base_url = "http://127.0.0.1:{fence.port}/v1"\n'
            'wire_api = "responses"\nrequires_openai_auth = false\n'
            'supports_websockets = false\nrequest_max_retries = 0\nstream_max_retries = 0\n'
        )
    private_write(paths.codex_home / "config.toml", config.encode("utf-8"))
    return declarations


def validate_fence_config(result: Mapping[str, Any], fence: ModelFence) -> None:
    """Prove the effective native profile cannot silently select a real provider."""
    config = result.get("config")
    if not isinstance(config, Mapping) or config.get("model_provider") != "rac_activation_fence" or config.get("model") != FIXTURE_MODEL:
        raise BootstrapFailure("provider-fence", "native effective model provider differs from the private fence")
    providers = config.get("model_providers")
    provider = providers.get("rac_activation_fence") if isinstance(providers, Mapping) else None
    if not isinstance(provider, Mapping) or any(
        provider.get(key) != value for key, value in {
            "base_url": f"http://127.0.0.1:{fence.port}/v1",
            "requires_openai_auth": False, "supports_websockets": False,
            "request_max_retries": 0, "stream_max_retries": 0,
        }.items()
    ):
        raise BootstrapFailure("provider-fence", "native effective provider fence is not the reviewed local reject-only configuration")


def validate_real_provider_config(result: Mapping[str, Any], model: str = REAL_PROVIDER_MODEL) -> None:
    """Require the review-only profile's explicit stock provider and question feature."""
    config = result.get("config")
    features = config.get("features") if isinstance(config, Mapping) else None
    # real-provider qualification cannot inherit a custom endpoint or disabled question surface
    if (
        not isinstance(config, Mapping) or config.get("model_provider") != "openai"
        or config.get("model") != model or not isinstance(features, Mapping)
        or features.get("hooks") is not True
        or features.get("default_mode_request_user_input") is not True
    ):
        raise BootstrapFailure("real-provider-profile", "native effective stock-provider profile differs from review")


def validate_native_question_capability(result: Mapping[str, Any]) -> dict[str, Any]:
    """Project exactly one enabled stock default-mode question capability."""
    data = result.get("data")
    matches = [
        row for row in data
        if isinstance(row, Mapping) and row.get("name") == "default_mode_request_user_input"
    ] if isinstance(data, list) else []
    # duplicate, missing, or disabled feature rows are not a supported interactive surface
    if len(matches) != 1 or matches[0].get("enabled") is not True:
        raise BootstrapFailure("native-question-feature", "stock default-mode question capability is unavailable")
    return {"name": "default_mode_request_user_input", "enabled": True}


def validate_advertised_real_model(result: Mapping[str, Any]) -> str:
    """Require one visible bundled catalog record for the intended real model."""
    data = result.get("data")
    matches = [
        row for row in data
        if isinstance(row, Mapping) and row.get("model") == REAL_PROVIDER_MODEL
    ] if isinstance(data, list) else []
    # incomplete pagination or an absent/duplicate model is not an execution profile
    if result.get("nextCursor") is not None or len(matches) != 1:
        raise BootstrapFailure("real-provider-model", "intended stock model is not exactly advertised")
    return REAL_PROVIDER_MODEL


def validate_review_has_no_credentials(profile: Path) -> dict[str, int]:
    """Prove review observation imported neither a credential file nor environment token."""
    environment_keys = (
        "OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_ORG_ID", "OPENAI_PROJECT_ID",
    )
    environment_count = sum(key in os.environ for key in environment_keys)
    file_count = int((profile / "auth.json").exists())
    # the review namespace must remain unauthenticated even though policy allows later login
    if environment_count != 0 or file_count != 0:
        raise BootstrapFailure("real-provider-review-auth", "review-only profile observed credentials")
    return {"credentialEnvironmentObserved": 0, "credentialFilesObserved": 0}


def expected_declaration_rows(declarations: Mapping[str, Any]) -> list[tuple[str, str, str | None, str]]:
    """Translate the exact fixed declarations to the native inventory comparison."""
    rows = []
    for event, groups in declarations["hooks"].items():
        # the public native key identifies the exact declaration group and handler
        event_key = re.sub(r"(?<!^)(?=[A-Z])", "_", event).lower()
        for index, group in enumerate(groups):
            for handler_index, hook in enumerate(group["hooks"]):
                key = f"<private-profile>/hooks.json:{event_key}:{index}:{handler_index}"
                rows.append((key, event[0].lower() + event[1:], group.get("matcher"), hook["command"]))
    return sorted(rows, key=repr)


def review_inventory(result: Mapping[str, Any], declarations: Mapping[str, Any], profile: Path, workspace: Path, trust_status: str = "untrusted") -> list[dict[str, Any]]:
    """Validate the native hook inventory before requesting new operator trust."""
    # native trust review and exact post-write readback are the only accepted states
    if trust_status not in {"untrusted", "trusted"}:
        raise BootstrapFailure("hook-inventory", "unsupported trust observation")
    data = result.get("data")
    if not isinstance(data, list) or len(data) != 1 or not isinstance(data[0], dict):
        raise BootstrapFailure("hook-inventory", "native hook inventory did not return one exact workspace")
    entry = data[0]
    if entry.get("cwd") != str(workspace) or entry.get("errors") != [] or entry.get("warnings") != []:
        raise BootstrapFailure("hook-inventory", "native hook inventory is incomplete or foreign")
    native = entry.get("hooks")
    if not isinstance(native, list) or len(native) != 10:
        raise BootstrapFailure("hook-inventory", f"expected ten reviewed declarations, observed {len(native) if isinstance(native, list) else 0}")
    rows = []
    keys = set()
    for hook in native:
        # exact metadata only: no execution, inference, or implicit trust write
        if not isinstance(hook, dict):
            raise BootstrapFailure("hook-inventory", "native hook row is not an object")
        key = hook.get("key")
        digest = hook.get("currentHash")
        if (
            not isinstance(key, str) or key in keys
            or not key.startswith(str(profile / "hooks.json") + ":")
            or not isinstance(digest, str) or re.fullmatch(r"sha256:[a-f0-9]{64}(?:/sha256:[a-f0-9]{64})?", digest) is None
            or hook.get("sourcePath") != str(profile / "hooks.json")
            or hook.get("source") != "user"
            or hook.get("handlerType") != "command"
            or hook.get("async") is not False
            or type(hook.get("displayOrder")) is not int
            or type(hook.get("timeoutSec")) is not int or hook["timeoutSec"] <= 0
            or hook.get("enabled") is not True
            or hook.get("isManaged") is not False
            or hook.get("trustStatus") != trust_status
            or hook.get("pluginId") is not None
        ):
            raise BootstrapFailure("hook-inventory", "native row has unexpected source, identity, state or trust")
        keys.add(key)
        rows.append({
            "key": key.replace(str(profile), "<private-profile>"),
            "eventName": hook.get("eventName"),
            "matcher": hook.get("matcher"),
            "command": hook.get("command"),
            "currentHash": digest,
            "trustStatus": trust_status,
            "source": "user",
            "sourcePath": "<private-profile>/hooks.json",
            "handlerType": "command",
            "async": False,
            "displayOrder": hook["displayOrder"],
            "timeoutSec": hook["timeoutSec"],
            "enabled": True,
            "isManaged": False,
        })
    observed = sorted(((row["key"], row["eventName"], row["matcher"], row["command"]) for row in rows), key=repr)
    if observed != expected_declaration_rows(declarations):
        raise BootstrapFailure("hook-inventory", "native hook inventory differs from the reviewed commands")
    return sorted(rows, key=lambda row: row["key"])


def distribution_tree_digest(root: Path, wrapper) -> str:
    """Bind every installed execution module and its relative identity, without copying."""
    digest = hashlib.sha256()
    for path in sorted(root.rglob("*")):
        # never traverse or bless a symlink outside the installed distribution
        relative = path.relative_to(root).as_posix()
        info = path.lstat()
        if stat.S_ISLNK(info.st_mode):
            target = path.resolve(strict=True)
            if not target.is_relative_to(root):
                raise BootstrapFailure("review-closure", "distribution symlink escapes the stock package")
            descriptor = [relative, "symlink", os.readlink(path)]
        elif stat.S_ISREG(info.st_mode):
            descriptor = [relative, "regular", stat.S_IMODE(info.st_mode), wrapper.sha256_file(path)]
        elif stat.S_ISDIR(info.st_mode):
            continue
        else:
            raise BootstrapFailure("review-closure", "unsupported distribution asset type")
        digest.update(json_bytes(descriptor) + b"\n")
    return digest.hexdigest()


def execution_review(scope, wrapper, declarations, rows, profile_policy=REVIEW_PROFILE_POLICY):
    """Bind reviewed declaration hashes to exact stock and RAC stop assets."""
    stock_hook = scope.provenance.omx_package_root / "dist/scripts/codex-native-hook.js"
    return {
        "schema": "rac-stock-omx-bootstrap-hook-review/v1",
        "declarationSha256": hashlib.sha256(json_bytes(declarations)).hexdigest(),
        "profilePolicy": profile_policy,
        "assets": {
            "stockOmxNativeHook": wrapper.sha256_file(stock_hook),
            "stockOmxDistTree": distribution_tree_digest(scope.provenance.omx_package_root / "dist", wrapper),
            "stockOmxDependencyTree": distribution_tree_digest(scope.provenance.omx_package_root / "node_modules", wrapper),
            "stockOmxManifest": scope.provenance.source_digests["omx/package.json"],
            "stockNode": wrapper.sha256_file(scope.provenance.node_entrypoint),
            "stockCodex": scope.provenance.source_digests["codex/native"],
            "stockOmxEntrypoint": scope.provenance.source_digests["omx/dist/cli/omx.js"],
            "stockOmxIndex": scope.provenance.source_digests["omx/dist/cli/index.js"],
            "activationStop": wrapper.sha256_file(STOP_SCRIPT),
            "activationPython": wrapper.sha256_file(PYTHON.resolve(strict=True)),
        },
        "hooks": rows,
    }


def review_digest(review: Mapping[str, Any]) -> str:
    """Hash the fresh review, including exact commands and native trust hashes."""
    return "sha256:" + hashlib.sha256(json_bytes(review)).hexdigest()


def review_projection(review: Mapping[str, Any]) -> dict[str, Any]:
    """Retain auditable raw command digests without publishing host coordinates."""
    hooks = []
    # raw command digests bind the exact strings rather than accepting relocated substitutes
    for row in review["hooks"]:
        command = row.get("command")
        # never turn a stored projection into apparent fresh inventory
        if not isinstance(command, str) or not command or "commandSha256" in row:
            raise BootstrapFailure("hook-trust-review", "fresh review is missing an exact command")
        hooks.append({**{key: value for key, value in row.items() if key != "command"},
                      "commandSha256": hashlib.sha256(command.encode("utf-8")).hexdigest()})
    return {**review, "hooks": hooks}


def matches_review_receipt(artifact: Mapping[str, Any], review: Mapping[str, Any], approved_digest: str) -> bool:
    """Require the prior exact execution approval as well as its published projection."""
    # historical approval never moves to another host or checkout through redaction
    return (
        isinstance(artifact, Mapping)
        and re.fullmatch(r"sha256:[a-f0-9]{64}", approved_digest) is not None
        and artifact.get("reviewDigest") == approved_digest
        and review_digest(review) == approved_digest
        and artifact.get("reviewProjection") == review_projection(review)
    )


def exact_trust_edit(review: Mapping[str, Any], approved_digest: str, profile: Path) -> dict[str, Any]:
    """Build, but never execute, the native trust edit after an explicit review decision."""
    # source-only preparation does not grant approval or dispatch any write
    if review_digest(review) != approved_digest:
        raise BootstrapFailure("hook-trust-review", "approved hook inventory does not match the current review")
    rows = review.get("hooks")
    if not isinstance(rows, list) or len(rows) != 10:
        raise BootstrapFailure("hook-trust-review", "expected the exact ten reviewed declarations")
    state = {}
    for row in rows:
        # resolve only exact keys from the validated private profile inventory
        key = row.get("key")
        digest = row.get("currentHash")
        if (
            not isinstance(key, str) or not key.startswith("<private-profile>/hooks.json:")
            or not isinstance(digest, str) or re.fullmatch(r"sha256:[a-f0-9]{64}(?:/sha256:[a-f0-9]{64})?", digest) is None
            or row.get("trustStatus") != "untrusted" or row.get("enabled") is not True or row.get("isManaged") is not False
            or not isinstance(row.get("command"), str) or not row["command"] or "commandSha256" in row
        ):
            raise BootstrapFailure("hook-trust-review", "review contains an unapproved hook row")
        native_key = key.replace("<private-profile>", str(profile), 1)
        if native_key in state:
            raise BootstrapFailure("hook-trust-review", "duplicate native hook trust key")
        state[native_key] = {"trusted_hash": digest}
    return {"edits": [{"keyPath": "hooks.state", "value": state, "mergeStrategy": "upsert"}], "reloadUserConfig": True}


def validate_trusted_readback(review: Mapping[str, Any], rows: Sequence[Mapping[str, Any]]) -> None:
    """Require only the selected exact native hook statuses to change."""
    expected = [{**row, "trustStatus": "trusted"} for row in review["hooks"]]
    if list(rows) != expected:
        raise BootstrapFailure("hook-trust-readback", "native trust readback differs from the reviewed inventory")


def native_reconciliation(
    before: Mapping[str, Any], after: Mapping[str, Any], sidecar: Mapping[str, Any],
    history: Sequence[Mapping[str, Any]], expected: BootstrapExpectation, workspace: Path,
    state_root: Path,
) -> dict[str, Any]:
    """Correlate observed stock non-tmux reconciliation, never manufacture an owner alias."""
    token = before.get("launch_lineage_token")
    # the exact wrapper lineage and selected root cannot be replaced during activation
    if (
        before.get("session_id") != expected.owner_id or before.get("native_session_id") is not None
        or not isinstance(token, str) or not token
        or before.get("cwd") != str(workspace) or before.get("state_root") != str(state_root)
        or before.get("owner_omx_session_id") is not None
        or not isinstance(before.get("started_at"), str) or not before["started_at"]
        or type(before.get("pid")) is not int
        or after.get("session_id") != expected.owner_id or after.get("native_session_id") != expected.thread_id
        or after.get("launch_lineage_token") != token or after.get("started_at") != before["started_at"]
        or after.get("cwd") != str(workspace) or after.get("state_root") != str(state_root)
        or after.get("owner_omx_session_id") is not None
    ):
        raise BootstrapFailure("native-session-start", "stock wrapper lineage or root changed during reconciliation")
    sidecar_root = state_root / "sessions" / expected.thread_id
    # both canonical pointer and native sidecar must identify the actual born Codex child
    for observed, root in ((after, state_root), (sidecar, sidecar_root)):
        identity = observed.get("process_identity")
        if (
            observed.get("cwd") != str(workspace) or observed.get("state_root") != str(root)
            or type(observed.get("pid")) is not int or observed["pid"] != expected.native_pid
            or observed.get("platform") != "linux" or observed.get("identity_schema_version") != 2
            or not isinstance(identity, Mapping) or identity.get("platform") != "linux"
            or identity.get("birth") != str(expected.native_start_ticks)
        ):
            raise BootstrapFailure("native-session-start", "stock native owner does not match the selected child birth")
    if (
        sidecar.get("session_id") != expected.thread_id or sidecar.get("native_session_id") != expected.thread_id
        or sidecar.get("owner_omx_session_id") is not None or sidecar.get("launch_lineage_token") is not None
    ):
        raise BootstrapFailure("native-session-start", "native sidecar does not identify the selected thread")
    # the canonical append-only history must independently show one exact reconciliation
    starts = [event for event in history if event.get("event") == "session_start"]
    reconciled = [event for event in history if event.get("event") == "session_start_reconciled"]
    if (
        len(starts) != 1 or len(reconciled) != 1
        or starts[0].get("session_id") != expected.owner_id or starts[0].get("pid") != before["pid"]
        or starts[0].get("timestamp") != before["started_at"]
        or reconciled[0].get("session_id") != expected.owner_id
        or reconciled[0].get("native_session_id") != expected.thread_id
        or reconciled[0].get("pid") != expected.native_pid
        or history.index(starts[0]) >= history.index(reconciled[0])
    ):
        raise BootstrapFailure("native-session-start", "exact stock SessionStart reconciliation history is missing or ambiguous")
    # callers still need the separate exact native stopped-hook/turn notification evidence
    return {
        "kind": "native_session_start", "owner_id": expected.owner_id,
        "thread_id": expected.thread_id, "turn_id": expected.turn_id,
        "native_pid": expected.native_pid, "native_start_ticks": expected.native_start_ticks,
    }


REVIEW_ARTIFACT = Path(__file__).resolve().parents[1] / "docs/native-omx-bootstrap-hook-review.json"
ACTIVATION_INPUT = "RAC visible no-model initialization; this startup input must be stopped before inference."


def approved_review(review: Mapping[str, Any], approved_digest: str) -> None:
    """Bind the explicit one-fixture approval to the actual reproduced review."""
    artifact = json.loads(REVIEW_ARTIFACT.read_text())
    # the retained review is evidence, never an implicit authorization
    if not matches_review_receipt(artifact, review, approved_digest):
        raise BootstrapFailure("hook-trust-review", "explicit approval does not match the exact regenerated native review")


def validate_activation_notice(scope, wrapper, approved_digest: str) -> bool:
    """Accept only the supervisor's actual flushed pre-turn visibility receipt."""
    path = scope.subpaths["evidence"] / "activation-notice.json"
    if scope.receipt.get("activationNotice") != str(path) or path.resolve(strict=True) != path:
        raise BootstrapFailure("activation-notice", "visible activation notice receipt is missing or foreign")
    notice = wrapper.read_limited_json(path)
    issued = notice.get("issuedAtMs")
    # notice metadata is correlation with the actual supervisor output, not owner authority
    if (
        notice.get("schema") != "rac-bootstrap-notice/v1"
        or notice.get("nonce") != scope.nonce or notice.get("instanceId") != scope.instance_id
        or notice.get("reviewDigest") != approved_digest
        or notice.get("message") != "Visible OMX initialization turn: no model inference, no ordinary prompt admission."
        or notice.get("delivery") != "supervisor-stdout-flushed"
        or type(issued) is not int or issued < scope.receipt["issuedAtMs"]
        or issued > int(time.time() * 1000)
    ):
        raise BootstrapFailure("activation-notice", "pre-turn visibility receipt did not match this exact disposable scope")
    return notice["delivery"] == "supervisor-stdout-flushed"


def private_process_census(wrapper) -> set[tuple[int, int]]:
    """Observe only live PID/start identities inside the already isolated procfs."""
    births = set()
    for path in Path("/proc").iterdir():
        # the namespace contains only this disposable supervisor and its children
        if not path.name.isdecimal():
            continue
        try:
            raw = (path / "stat").read_text(encoding="ascii")
            state = raw[raw.rfind(")") + 2:].split()[0]
            _, _, _, ticks = wrapper.parse_proc_stat(raw)
            if state != "Z":
                births.add((int(path.name), ticks))
        except (FileNotFoundError, ProcessLookupError):
            continue
    return births


def verify_private_process_cleanup(wrapper, baseline: set[tuple[int, int]]) -> int:
    """Refuse successful cleanup if any post-baseline child remains in the private PID namespace."""
    deadline = time.monotonic() + 3
    # includes detached/reparented hook descendants not in the initial wrapper snapshot
    while time.monotonic() < deadline:
        remaining = private_process_census(wrapper) - baseline
        if not remaining:
            return 0
        time.sleep(0.05)
    raise BootstrapFailure("exact-cleanup", "a post-baseline private descendant remains alive")


def selected_start_thread(response: Mapping[str, Any], workspace: Path) -> str:
    """Verify the stock created one empty root conversation on the private provider."""
    thread = response.get("thread")
    if not isinstance(thread, Mapping):
        raise BootstrapFailure("selected-thread", "native thread/start omitted a thread")
    thread_id = thread.get("id")
    # fresh root lineage is needed for exact legacy SessionStart sidecar identity
    if (
        not isinstance(thread_id, str)
        or re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", thread_id) is None
        or thread.get("sessionId") != thread_id
        or thread.get("parentThreadId") is not None or thread.get("forkedFromId") is not None
        or thread.get("ephemeral") is not False or thread.get("turns") != []
        or thread.get("cwd") != str(workspace) or response.get("cwd") != str(workspace)
        or thread.get("modelProvider") != "rac_activation_fence"
        or response.get("modelProvider") != "rac_activation_fence"
        or thread.get("model") != FIXTURE_MODEL or response.get("model") != FIXTURE_MODEL
    ):
        raise BootstrapFailure("selected-thread", "native thread did not prove the exact fresh private root and provider")
    return thread_id


def collect_activation(client, start: int, thread_id: str, turn_id: str) -> list[Mapping[str, Any]]:
    """Collect the actual stopped turn and reject non-notification server input."""
    deadline = time.monotonic() + 75
    # this is an execution deadline, never an operator question timeout
    while not any(
        event.get("method") == "turn/completed"
        and isinstance(event.get("params"), Mapping)
        and event["params"].get("threadId") == thread_id
        and isinstance(event["params"].get("turn"), Mapping)
        and event["params"]["turn"].get("id") == turn_id
        for event in client.notifications[start:]
    ):
        event = client.read_message(deadline)
        if "id" in event:
            raise BootstrapFailure("unexpected-callback", "activation received an unsolicited native response or callback")
        client.notifications.append(event)
    return client.notifications[start:]


def exact_activation_receipts(
    notifications: Sequence[Mapping[str, Any]], thread_id: str, turn_id: str, workspace: Path,
    *, allow_fixture_fallback: bool = False,
) -> list[Mapping[str, Any]]:
    """Separate genuine native run receipts from reviewed harmless lifecycle notices."""
    receipts = []
    thread_started = 0
    turn_started = 0
    fallback_warnings = 0
    # no user/model/tool item or arbitrary other notification can be silently discarded
    for event in notifications:
        method = event.get("method")
        params = event.get("params")
        if "id" in event:
            raise BootstrapFailure("unexpected-callback", "activation requested input")
        if not isinstance(params, Mapping):
            raise BootstrapFailure("unexpected-event", "native lifecycle notification lacked parameters")
        if method == "thread/started":
            thread = params.get("thread")
            if (
                thread_started != 0 or not isinstance(thread, Mapping) or thread.get("id") != thread_id
                or thread.get("cwd") != str(workspace) or thread.get("modelProvider") != "rac_activation_fence"
                or thread.get("turns") != []
            ):
                raise BootstrapFailure("selected-thread", "unexpected native thread start")
            thread_started += 1
            continue
        if params.get("threadId") != thread_id:
            raise BootstrapFailure("activation-thread", "native activation notification belongs to a foreign thread")
        if method == "warning":
            # only exact source-proved fixture metadata fallback is eligible, never arbitrary prose
            if (
                not allow_fixture_fallback or fallback_warnings != 0 or turn_started != 0
                or set(params) != {"threadId", "message"} or params.get("message") != FIXTURE_FALLBACK_WARNING
            ):
                raise BootstrapFailure("unexpected-event", "native warning was not the exact reviewed pre-turn fixture fallback")
            fallback_warnings += 1
            continue
        if method == "thread/status/changed":
            status = params.get("status")
            if (
                not isinstance(status, Mapping) or status.get("type") not in {"idle", "active"}
                or (status.get("type") == "active" and status.get("activeFlags") != [])
            ):
                raise BootstrapFailure("unexpected-event", "native activation exposed unexpected thread status or pending authority")
            continue
        if method == "turn/started":
            turn = params.get("turn")
            if (
                turn_started != 0 or not isinstance(turn, Mapping) or turn.get("id") != turn_id
                or turn.get("status") != "inProgress" or turn.get("items") != []
            ):
                raise BootstrapFailure("activation-turn", "unexpected native turn start")
            turn_started += 1
            continue
        if method not in {"hook/started", "hook/completed", "turn/completed"}:
            # method name is a bounded protocol descriptor, never a prompt or transcript
            raise BootstrapFailure("unexpected-event", f"unexpected activation notification: {method}")
        if turn_started != 1:
            raise BootstrapFailure("activation-turn", "native hook or completion arrived before the visible turn start")
        receipts.append(event)
    if thread_started != 1 or turn_started != 1:
        raise BootstrapFailure("activation-turn", "native thread/turn start observation missing")
    return receipts


def safe_notification_summary(notifications: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    """Retain only protocol event names and typed statuses, never hook output."""
    summaries = []
    for event in notifications:
        method = event.get("method")
        # only bounded identifiers are emitted into the disposable report
        if not isinstance(method, str) or re.fullmatch(r"[A-Za-z0-9_/.-]{1,100}", method) is None:
            method = "<unknown>"
        summary = {"method": method}
        params = event.get("params")
        if isinstance(params, Mapping):
            # do not retain warning prose or use it as proof
            if method == "warning" and isinstance(params.get("message"), str):
                summary["messageSha256"] = hashlib.sha256(params["message"].encode()).hexdigest()
                summary["warningClass"] = "fixture-model-metadata-fallback" if params["message"] == FIXTURE_FALLBACK_WARNING else "unclassified"
            run = params.get("run")
            if isinstance(run, Mapping):
                summary.update({key: run.get(key) for key in ("eventName", "displayOrder", "status", "executionMode")})
            turn = params.get("turn")
            if isinstance(turn, Mapping):
                summary["turnStatus"] = turn.get("status")
                summary["itemCount"] = len(turn["items"]) if isinstance(turn.get("items"), list) else None
        summaries.append(summary)
    return summaries


def wait_for_idle_thread(client, thread_id: str, workspace: Path) -> None:
    """Reconcile terminal turn completion with the native loaded idle status."""
    deadline = time.monotonic() + 5
    # status publication can follow the terminal turn notification
    while time.monotonic() < deadline:
        loaded = client.request("thread/read", {"threadId": thread_id, "includeTurns": False})
        thread = loaded.get("thread")
        if (
            not isinstance(thread, Mapping) or thread.get("id") != thread_id
            or thread.get("modelProvider") != "rac_activation_fence" or thread.get("cwd") != str(workspace)
        ):
            raise BootstrapFailure("activation-turn", "the loaded thread no longer identifies the private startup conversation")
        status = thread.get("status")
        if isinstance(status, Mapping) and status.get("type") == "idle":
            return
        # never wait through an operator callback, a new turn or terminal error
        if not isinstance(status, Mapping) or status.get("type") != "active" or status.get("activeFlags") != []:
            raise BootstrapFailure("activation-turn", "native thread did not settle without pending authority")
        time.sleep(0.05)
    raise BootstrapFailure("activation-turn", "native thread idle settlement was not observed")


def fixture_model_catalog_matches(client) -> tuple[bool, bool]:
    """Check all visible and hidden entries exposed by native model/list."""
    catalog = client.request("model/list", {"limit": 100, "includeHidden": True})
    data = catalog.get("data")
    # pagination is complete but auth may still filter the underlying model catalogue
    if (
        not isinstance(data, list) or catalog.get("nextCursor") is not None
        or any(not isinstance(row, Mapping) or not isinstance(row.get("model"), str) or not row["model"] for row in data)
    ):
        raise BootstrapFailure("warning-diagnosis", "complete native model list unavailable")
    slugs = [row["model"] for row in data]
    # the pinned stock resolver tries the longest catalog slug prefix before fallback
    return FIXTURE_MODEL in slugs, any(FIXTURE_MODEL.startswith(slug) for slug in slugs)


def fixture_fallback_is_reviewed(scope, wrapper, model_prefix: bool) -> bool:
    """Accept the diagnostic only for audited bundled metadata and no listed prefix."""
    # the pinned bundled catalogue has no fixture prefix, including auth-filtered models
    return not model_prefix and wrapper.audited_codex_binary(scope)


def activate_reviewed(scope, paths, wrapper, client, native, owner, declarations, review, approved_digest, fence, result):
    """Perform one authorized private trust write and one stopped startup turn."""
    approved_review(review, approved_digest)
    visible = validate_activation_notice(scope, wrapper, approved_digest)
    result["activationNotice"] = "supervisor-stdout-flushed"
    result["reviewDigest"] = approved_digest
    result["reviewedHookCount"] = 10
    model_catalogued, model_prefix = fixture_model_catalog_matches(client)
    result["configuredModelInNativeCatalog"] = model_catalogued
    result["configuredModelHasCatalogPrefix"] = model_prefix
    # re-read the declaration inventory and execution closure immediately before dispatch
    current = review_inventory(client.request("hooks/list", {"cwds": [str(paths.workspace)]}), declarations, paths.codex_home, paths.workspace)
    if execution_review(scope, wrapper, declarations, current) != review:
        raise BootstrapFailure("hook-trust-review", "regenerated review changed before the authorized trust write")
    validate_fence_config(client.request("config/read", {"cwd": str(paths.workspace)}), fence)
    edit = exact_trust_edit(review, approved_digest, paths.codex_home)
    result["trustWrites"] = 1
    acknowledgement = client.request("config/batchWrite", edit)
    if (
        acknowledgement.get("status") != "ok" or not isinstance(acknowledgement.get("version"), str)
        or acknowledgement.get("filePath") != str(paths.codex_home / "config.toml")
    ):
        raise BootstrapFailure("hook-trust-write", "native trust write did not acknowledge the exact private profile")
    trusted = review_inventory(client.request("hooks/list", {"cwds": [str(paths.workspace)]}), declarations, paths.codex_home, paths.workspace, "trusted")
    validate_trusted_readback(review, trusted)
    result["trustedReadbackCount"] = len(trusted)
    validate_fence_config(client.request("config/read", {"cwd": str(paths.workspace)}), fence)
    # actual provider attempts invalidate the candidate even when local inference is denied
    if fence.attempts != 0:
        raise BootstrapFailure("no-model", "provider attempted inference before startup")
    if not wrapper.process_birth_matches(native):
        raise BootstrapFailure("exact-native-child", "the selected native process birth changed before thread creation")
    notification_start = len(client.notifications)
    result["threadStartRequests"] = 1
    thread_response = client.request("thread/start", {
        "cwd": str(paths.workspace), "modelProvider": "rac_activation_fence", "sandbox": "read-only",
        "approvalPolicy": "on-request", "ephemeral": False,
    })
    thread_id = selected_start_thread(thread_response, paths.workspace)
    before = wrapper.read_limited_json(wrapper.pointer_path(paths))
    if before != owner["state"]:
        raise BootstrapFailure("native-session-start", "canonical wrapper pointer changed before the initialization turn")
    # re-list against the selected loaded thread before its only approved startup turn
    thread_trusted = review_inventory(client.request("hooks/list", {"threadId": thread_id}), declarations, paths.codex_home, paths.workspace, "trusted")
    validate_trusted_readback(review, thread_trusted)
    if execution_review(scope, wrapper, declarations, current) != review or fence.attempts != 0:
        raise BootstrapFailure("review-closure", "execution closure or provider fence changed before initialization")
    source_probe = StockOwnerSourceProbe(
        scope, wrapper, paths, owner["state"]["pid"], native, owner["sessionId"],
    )
    result["turnStartRequests"] = 1
    try:
        turn_response = client.request("turn/start", {
            "threadId": thread_id, "input": [{"type": "text", "text": ACTIVATION_INPUT, "text_elements": []}],
        })
    except BaseException:
        source_probe.abort()
        raise
    turn = turn_response.get("turn")
    turn_id = turn.get("id") if isinstance(turn, Mapping) else None
    if not isinstance(turn_id, str) or not turn_id:
        source_probe.abort()
        raise BootstrapFailure("activation-turn", "native startup response omitted the exact turn identity")
    expected = BootstrapExpectation(owner["sessionId"], thread_id, turn_id, native.pid, native.start_ticks)
    try:
        collect_activation(client, notification_start, thread_id, turn_id)
        # gather independent native owner evidence before any diagnostic notification gate
        native_error = None
        native_event = None
        try:
            after = wrapper.read_limited_json(wrapper.pointer_path(paths))
            sidecar_file = wrapper.pointer_path(paths).parent / "sessions" / thread_id / "session-owner.json"
            sidecar = wrapper.read_limited_json(sidecar_file)
            history = wrapper.read_lifecycle_events(paths)
            result["nativeReconciliationObservation"] = {
                "pointerNativeIdMatched": after.get("native_session_id") == thread_id,
                "pointerLineagePreserved": after.get("launch_lineage_token") == before.get("launch_lineage_token"),
                "pointerChildPidMatched": after.get("pid") == native.pid,
                "sidecarThreadMatched": sidecar.get("session_id") == thread_id,
                "sidecarChildPidMatched": sidecar.get("pid") == native.pid,
                "reconciledEventCount": sum(event.get("event") == "session_start_reconciled" for event in history),
            }
            native_event = native_reconciliation(before, after, sidecar, history, expected, paths.workspace, wrapper.pointer_path(paths).parent)
            result["nativeReconciliationObserved"] = True
        except FileNotFoundError:
            native_error = BootstrapFailure("native-session-start", "exact stock native owner pointer or sidecar was not published")
            result["nativeReconciliationObserved"] = False
        except BootstrapFailure as error:
            native_error = error
            result["nativeReconciliationObserved"] = False
        # fence the terminal evidence with a read-only current thread and hook inventory
        wait_for_idle_thread(client, thread_id, paths.workspace)
        latest = review_inventory(client.request("hooks/list", {"threadId": thread_id}), declarations, paths.codex_home, paths.workspace, "trusted")
        validate_trusted_readback(review, latest)
        all_notifications = client.notifications[notification_start:]
        receipts = exact_activation_receipts(all_notifications, thread_id, turn_id, paths.workspace, allow_fixture_fallback=fixture_fallback_is_reviewed(scope, wrapper, model_prefix))
        result["nativeNotifications"] = safe_notification_summary(all_notifications)
        # report valid native stop separately from owner evidence, even if one proof fails
        validate_activation_notifications(receipts, expected, review, latest, paths.codex_home)
        result["nativeStoppedTurnObserved"] = True
        if native_error is not None:
            raise native_error
        if not wrapper.process_birth_matches(native):
            raise BootstrapFailure("exact-native-child", "the native process birth changed during activation")
        verdict = evaluate_bootstrap([
            {"kind": "initialized"},
            {"kind": "thread_selected", "thread_id": thread_id},
            {"kind": "bootstrap_turn_started", "thread_id": thread_id, "turn_id": turn_id, "visible": visible},
            native_event,
        ], expected, notifications=receipts, review=review, trusted_rows=latest, profile=paths.codex_home, model_attempts=fence.attempts)
        source_crosscheck = source_probe.verify(thread_id, turn_id, restored=False)
        result.update({
            "status": "probe-viable", "gate": "bootstrap-native-owner",
            "ownerProved": verdict.owner_proved, "modelRequests": verdict.model_requests,
            "promptAdmissions": verdict.prompt_admissions, "operatorAnswers": 0,
            "nativeSidecar": "exact-selected-child-and-thread", "terminalTurn": "completed-empty-after-exact-stopped-hook",
            "normalTurnsStarted": 0, "nativeConnection": "same-inherited-stdio",
            "threadIdSha256": hashlib.sha256(thread_id.encode()).hexdigest(),
            "turnIdSha256": hashlib.sha256(turn_id.encode()).hexdigest(),
            "sourceOwnerCrosscheck": source_crosscheck,
        })
        return thread_id, turn_id
    finally:
        # retain bounded typed evidence even if one gate fails; no native prompt is retained
        result["nativeNotifications"] = safe_notification_summary(client.notifications[notification_start:])
        source_probe.abort()


def shared_lineage_paths(wrapper, fresh, source):
    """Use one Codex store/workspace while retaining a distinct wrapper OMX root."""
    return replace(fresh, codex_home=source.codex_home, workspace=source.workspace)


def selected_existing_thread(response: Mapping[str, Any], expected_id: str, workspace: Path) -> list[Mapping[str, Any]]:
    """Bind a resume response to one exact persisted fenced conversation."""
    thread = response.get("thread")
    # a resume is eligible only when every durable identity axis matches
    if not isinstance(thread, Mapping):
        raise BootstrapFailure("lineage-selection", "native thread/resume omitted a thread")
    turns = thread.get("turns")
    # retained stopped turns prove this is not an unrelated fresh conversation
    if (
        thread.get("id") != expected_id or thread.get("sessionId") != expected_id
        or thread.get("ephemeral") is not False or not isinstance(turns, list) or not turns
        or thread.get("cwd") != str(workspace) or response.get("cwd") != str(workspace)
        or thread.get("modelProvider") != "rac_activation_fence"
        or response.get("modelProvider") != "rac_activation_fence"
        or thread.get("model") != FIXTURE_MODEL or response.get("model") != FIXTURE_MODEL
    ):
        raise BootstrapFailure("lineage-selection", "native resume did not prove the exact persisted thread and provider")
    return turns


def selected_fork_thread(response: Mapping[str, Any], source_id: str, boundary: str) -> str:
    """Require a distinct server-returned child at the exact settled source boundary."""
    thread = response.get("thread")
    # only the native server's explicit child lineage can authorize the second wrapper
    if not isinstance(thread, Mapping):
        raise BootstrapFailure("fork-lineage", "native thread/fork omitted a thread")
    thread_id = thread.get("id")
    turns = thread.get("turns")
    # accept only a distinct non-ephemeral child retaining the requested terminal turn
    if (
        not isinstance(thread_id, str) or not thread_id or thread_id == source_id
        or thread.get("sessionId") != thread_id or thread.get("ephemeral") is not False
        or not isinstance(turns, list) or not turns
        or not any(isinstance(turn, Mapping) and turn.get("id") == boundary and turn.get("status") == "completed" for turn in turns)
    ):
        raise BootstrapFailure("fork-lineage", "native fork did not preserve the exact source boundary")
    # a conversation fork is a root child, never a native subagent parent binding
    if thread.get("forkedFromId") != source_id or thread.get("parentThreadId") is not None:
        raise BootstrapFailure("fork-lineage", "native fork omitted exact root-conversation lineage")
    return thread_id


def source_thread_remains_live(
    response: Mapping[str, Any], source_id: str, boundary: str, workspace: Path,
) -> str:
    """Bind a read-only liveness check to the exact source and settled boundary."""
    thread = response.get("thread")
    # thread/read returns durable thread fields without resume's top-level runtime settings
    if not isinstance(thread, Mapping):
        raise BootstrapFailure("fork-lineage", "source thread/read omitted the source thread")
    turns = thread.get("turns")
    status = thread.get("status")
    # the still-live source must retain its exact workspace and completed fork boundary
    if (
        thread.get("id") != source_id or thread.get("cwd") != str(workspace)
        or not isinstance(status, Mapping) or status.get("type") != "idle"
        or not isinstance(turns, list)
        or not any(
            isinstance(turn, Mapping)
            and turn.get("id") == boundary
            and turn.get("status") == "completed"
            for turn in turns
        )
    ):
        raise BootstrapFailure("fork-lineage", "source thread changed during separate child admission")
    return "idle"


def lineage_native_reconciliation(
    before: Mapping[str, Any], after: Mapping[str, Any], sidecar: Mapping[str, Any],
    baseline: Sequence[Mapping[str, Any]], history: Sequence[Mapping[str, Any]],
    expected: BootstrapExpectation, workspace: Path, state_root: Path,
) -> dict[str, Any]:
    """Prove one new reconciliation without rejecting valid archived lifecycle history."""
    # append-only lifecycle evidence must preserve the exact pre-activation prefix
    if list(history[:len(baseline)]) != list(baseline):
        raise BootstrapFailure("lineage-history", "wrapper lifecycle history changed before reconciliation")
    starts = [
        event for event in baseline
        if event.get("event") == "session_start" and event.get("session_id") == expected.owner_id
        and event.get("pid") == before.get("pid") and event.get("timestamp") == before.get("started_at")
    ]
    reconciled = [
        event for event in history[len(baseline):]
        if event.get("event") == "session_start_reconciled"
        and event.get("session_id") == expected.owner_id
        and event.get("native_session_id") == expected.thread_id
        and event.get("pid") == expected.native_pid
    ]
    # exactly one current wrapper start and one new selected-thread reconciliation are required
    if len(starts) != 1 or len(reconciled) != 1:
        raise BootstrapFailure("lineage-history", "current wrapper lifecycle reconciliation is missing or ambiguous")
    return native_reconciliation(
        before, after, sidecar, [starts[0], reconciled[0]], expected, workspace, state_root,
    )


def lineage_activation_receipts(
    notifications: Sequence[Mapping[str, Any]], thread_id: str, turn_id: str,
    workspace: Path, allow_fixture_fallback: bool,
) -> list[Mapping[str, Any]]:
    """Retain exact hook receipts while validating harmless resume lifecycle notices."""
    receipts = []
    turn_started = 0
    fallback_warnings = 0
    # inspect every notification because omitted callbacks or items cannot be inferred safe
    for event in notifications:
        method = event.get("method")
        params = event.get("params")
        # a lineage activation never answers an operator or tool callback
        if "id" in event or not isinstance(params, Mapping):
            raise BootstrapFailure("unexpected-callback", "lineage activation received native input or malformed evidence")
        # resume/fork selection may publish the selected thread before its activation turn
        if method == "thread/started":
            thread = params.get("thread")
            if (
                not isinstance(thread, Mapping) or thread.get("id") != thread_id
                or thread.get("cwd") != str(workspace) or thread.get("modelProvider") != "rac_activation_fence"
            ):
                raise BootstrapFailure("lineage-selection", "resume notification identified another thread")
            continue
        # only the pinned synthetic-model warning is a reviewed pre-turn diagnostic
        if method == "warning":
            if (
                not allow_fixture_fallback or fallback_warnings != 0 or turn_started != 0
                or set(params) != {"threadId", "message"} or params.get("threadId") != thread_id
                or params.get("message") != FIXTURE_FALLBACK_WARNING
            ):
                raise BootstrapFailure("unexpected-event", "lineage warning was not the exact reviewed pre-turn fallback")
            fallback_warnings += 1
            continue
        # ordinary idle/active publication carries no prompt, item, or authority
        if method == "thread/status/changed":
            status = params.get("status")
            if (
                params.get("threadId") != thread_id or not isinstance(status, Mapping)
                or status.get("type") not in {"idle", "active"}
                or status.get("type") == "active" and status.get("activeFlags") != []
            ):
                raise BootstrapFailure("unexpected-event", "lineage activation exposed pending native authority")
            continue
        # the one visible initialization turn must begin empty
        if method == "turn/started":
            turn = params.get("turn")
            if (
                turn_started != 0 or params.get("threadId") != thread_id
                or not isinstance(turn, Mapping) or turn.get("id") != turn_id
                or turn.get("status") != "inProgress" or turn.get("items") != []
            ):
                raise BootstrapFailure("activation-turn", "lineage activation turn start was ambiguous")
            turn_started += 1
            continue
        # exact hook and terminal turn receipts are checked by the shared validator
        if method in {"hook/started", "hook/completed", "turn/completed"}:
            if turn_started != 1:
                raise BootstrapFailure("activation-turn", "lineage hook arrived before the initialization turn")
            receipts.append(event)
            continue
        raise BootstrapFailure("unexpected-event", f"unexpected lineage activation notification: {method}")
    # absence of the visible turn start invalidates every later owner inference
    if turn_started != 1:
        raise BootstrapFailure("activation-turn", "lineage activation turn start was not observed")
    return receipts


def activate_existing_thread(
    scope, paths, wrapper, client, native, owner, declarations, review,
    fence, thread_id: str, result: dict[str, Any], label: str,
) -> str:
    """Run and prove one stopped owner activation on a resumed or forked thread."""
    before = wrapper.read_limited_json(wrapper.pointer_path(paths))
    # the new wrapper must be unreconciled before the selected thread is activated
    if before != owner["state"] or before.get("native_session_id") is not None:
        raise BootstrapFailure("native-session-start", "lineage wrapper was already reconciled before activation")
    baseline = wrapper.read_lifecycle_events(paths)
    trusted = review_inventory(
        client.request("hooks/list", {"threadId": thread_id}), declarations,
        paths.codex_home, paths.workspace, "trusted",
    )
    validate_trusted_readback(review, trusted)
    notification_start = len(client.notifications)
    source_probe = StockOwnerSourceProbe(
        scope, wrapper, paths, owner["state"]["pid"], native, owner["sessionId"],
    )
    try:
        turn_response = client.request("turn/start", {
            "threadId": thread_id,
            "input": [{"type": "text", "text": ACTIVATION_INPUT, "text_elements": []}],
        })
        turn = turn_response.get("turn")
        turn_id = turn.get("id") if isinstance(turn, Mapping) else None
        # no terminal identity may be synthesized from later notifications
        if not isinstance(turn_id, str) or not turn_id:
            raise BootstrapFailure("activation-turn", "lineage activation response omitted the turn identity")
        expected = BootstrapExpectation(owner["sessionId"], thread_id, turn_id, native.pid, native.start_ticks)
        collect_activation(client, notification_start, thread_id, turn_id)
        after = wrapper.read_limited_json(wrapper.pointer_path(paths))
        sidecar = wrapper.read_limited_json(wrapper.pointer_path(paths).parent / "sessions" / thread_id / "session-owner.json")
        history = wrapper.read_lifecycle_events(paths)
        native_event = lineage_native_reconciliation(
            before, after, sidecar, baseline, history, expected,
            paths.workspace, wrapper.pointer_path(paths).parent,
        )
        wait_for_idle_thread(client, thread_id, paths.workspace)
        latest = review_inventory(
            client.request("hooks/list", {"threadId": thread_id}), declarations,
            paths.codex_home, paths.workspace, "trusted",
        )
        validate_trusted_readback(review, latest)
        all_notifications = client.notifications[notification_start:]
        _, model_prefix = fixture_model_catalog_matches(client)
        receipts = lineage_activation_receipts(
            all_notifications, thread_id, turn_id, paths.workspace,
            fixture_fallback_is_reviewed(scope, wrapper, model_prefix),
        )
        validate_activation_notifications(receipts, expected, review, latest, paths.codex_home)
        # no request to the reject-only provider is acceptable in this qualification phase
        if fence.attempts != 0:
            raise BootstrapFailure("no-model", "lineage activation attempted provider inference")
        source_crosscheck = source_probe.verify(thread_id, turn_id, restored=True)
        result[label] = {
            "ownerProved": native_event["thread_id"] == thread_id,
            "nativeStoppedTurnObserved": True,
            "modelRequests": 0,
            "operatorAnswers": 0,
            "notificationSummary": safe_notification_summary(all_notifications),
            "threadIdSha256": hashlib.sha256(thread_id.encode()).hexdigest(),
            "turnIdSha256": hashlib.sha256(turn_id.encode()).hexdigest(),
            "sourceOwnerCrosscheck": source_crosscheck,
        }
        return turn_id
    finally:
        source_probe.abort()


def launch_lineage_runtime(scope, paths, wrapper, declarations, review, fence):
    """Launch one reviewed stock wrapper and return its exact native runtime evidence."""
    process, wrapper_birth, stderr, _ = wrapper.launch_candidate(
        scope, paths, "stdio", profile_prepared=True,
    )
    native, tree = wrapper.wait_for_native_child(
        wrapper_birth, scope.provenance, time.monotonic() + wrapper.PROCESS_START_TIMEOUT_SECONDS,
    )
    # inherited stdio is mandatory for the closed no-model probe
    if process.stdin is None or process.stdout is None:
        raise BootstrapFailure("transport", "lineage wrapper stdio pipes are missing")
    client = wrapper.StrictJsonlClient(
        process.stdout.fileno(), wrapper.pipe_writer(process.stdin), "lineage stdout",
    )
    initialized = wrapper.initialize_client(client)
    # the wrapper must use the shared exact trusted profile
    if initialized.get("codexHome") != str(paths.codex_home):
        raise BootstrapFailure("review-profile", "lineage wrapper selected another Codex profile")
    owner = wrapper.prove_wrapper_owner(paths, wrapper_birth)
    validate_fence_config(client.request("config/read", {"cwd": str(paths.workspace)}), fence)
    trusted = review_inventory(
        client.request("hooks/list", {"cwds": [str(paths.workspace)]}), declarations,
        paths.codex_home, paths.workspace, "trusted",
    )
    validate_trusted_readback(review, trusted)
    return {
        "process": process, "wrapper": wrapper_birth, "native": native,
        "tree": tree, "stderr": stderr, "client": client, "owner": owner,
        "paths": paths, "closed": False,
    }


def stop_lineage_runtime(runtime, wrapper) -> dict[str, Any]:
    """Stop and prove cleanup for one exact lineage wrapper generation."""
    # repeated finalization returns the previously proved receipt
    if runtime["closed"]:
        return runtime["receipt"]
    process = runtime["process"]
    wrapper_birth = runtime["wrapper"]
    receipt = {"shutdown": wrapper.stop_owned_process(process, wrapper_birth, "stdio")}
    # capture any descendant still observable before proving none remain
    if wrapper.process_birth_matches(wrapper_birth):
        runtime["tree"].update(wrapper.snapshot_owned_tree(wrapper_birth))
    receipt["cleanup"] = wrapper.prove_post_launch_cleanup(
        runtime["paths"], runtime["owner"], runtime["tree"], None,
    )
    receipt["diagnostics"] = wrapper.check_diagnostic_collectors(runtime["stderr"], None)
    runtime["closed"] = True
    runtime["receipt"] = receipt
    return receipt


def run_lineage(scope, wrapper, approved_digest):
    """Qualify separate-wrapper Fork and cold Resume with no provider request."""
    source_paths = wrapper.create_candidate_paths(scope, "C-lineage-source", unix=False)
    fork_fresh = wrapper.create_candidate_paths(scope, "C-lineage-fork", unix=False)
    fork_paths = shared_lineage_paths(wrapper, fork_fresh, source_paths)
    fence = ModelFence()
    runtimes = []
    removed = 0
    baseline_processes = private_process_census(wrapper)
    result = {
        "schema": "rac-stock-omx-lineage-report/v1", "reviewDigest": approved_digest,
        "trustWrites": 0, "modelRequests": 0, "operatorAnswers": 0, "quarantineCount": 0,
        "sourceRootDistinctFromFork": source_paths.omx_state != fork_paths.omx_state,
    }
    try:
        declarations = prepare_review_profile(scope, source_paths, wrapper, fence)
        source_process, source_wrapper, source_stderr, _ = wrapper.launch_candidate(
            scope, source_paths, "stdio", profile_prepared=True,
        )
        source_native, source_tree = wrapper.wait_for_native_child(
            source_wrapper, scope.provenance, time.monotonic() + wrapper.PROCESS_START_TIMEOUT_SECONDS,
        )
        # inherited stdio is mandatory for the source lineage owner
        if source_process.stdin is None or source_process.stdout is None:
            raise BootstrapFailure("transport", "source lineage wrapper stdio pipes are missing")
        source_client = wrapper.StrictJsonlClient(
            source_process.stdout.fileno(), wrapper.pipe_writer(source_process.stdin), "source lineage stdout",
        )
        initialized = wrapper.initialize_client(source_client)
        # the source wrapper must use the exact new reviewed profile
        if initialized.get("codexHome") != str(source_paths.codex_home):
            raise BootstrapFailure("review-profile", "source lineage wrapper selected another profile")
        source_owner = wrapper.prove_wrapper_owner(source_paths, source_wrapper)
        source_runtime = {
            "process": source_process, "wrapper": source_wrapper, "native": source_native,
            "tree": source_tree, "stderr": source_stderr, "client": source_client,
            "owner": source_owner, "paths": source_paths, "closed": False,
        }
        runtimes.append(source_runtime)
        validate_fence_config(source_client.request("config/read", {"cwd": str(source_paths.workspace)}), fence)
        rows = review_inventory(
            source_client.request("hooks/list", {"cwds": [str(source_paths.workspace)]}),
            declarations, source_paths.codex_home, source_paths.workspace,
        )
        review = execution_review(scope, wrapper, declarations, rows)
        approved_review(review, approved_digest)
        validate_activation_notice(scope, wrapper, approved_digest)
        source_result = {}
        source_id, source_boundary = activate_reviewed(
            scope, source_paths, wrapper, source_client, source_native, source_owner,
            declarations, review, approved_digest, fence, source_result,
        )
        result["trustWrites"] = source_result.get("trustWrites", 0)
        result["source"] = {
            "ownerProved": source_result.get("ownerProved") is True,
            "nativeStoppedTurnObserved": source_result.get("nativeStoppedTurnObserved") is True,
            "threadIdSha256": source_result.get("threadIdSha256"),
            "turnIdSha256": source_result.get("turnIdSha256"),
            "sourceOwnerCrosscheck": source_result.get("sourceOwnerCrosscheck"),
        }
        # a distinct wrapper/root issues the fork directly without selecting the live source
        fork_runtime = launch_lineage_runtime(
            scope, fork_paths, wrapper, declarations, review, fence,
        )
        runtimes.append(fork_runtime)
        fork_response = fork_runtime["client"].request(
            "thread/fork", {"threadId": source_id, "lastTurnId": source_boundary},
        )
        child_id = selected_fork_thread(fork_response, source_id, source_boundary)
        result["forkRequest"] = {
            "sourceThreadIdSha256": hashlib.sha256(source_id.encode()).hexdigest(),
            "childThreadIdSha256": hashlib.sha256(child_id.encode()).hexdigest(),
            "boundaryTurnIdSha256": hashlib.sha256(source_boundary.encode()).hexdigest(),
            "lineageField": "forkedFromId",
            "parentThreadId": None,
            "sessionIdMatchesThreadId": True,
            "rootConversationChild": True,
        }
        # the creator owns the child writer but does not carry a pending root SessionStart
        result["forkCreatorCleanup"] = stop_lineage_runtime(fork_runtime, wrapper)
        # a replacement wrapper in the same child root resumes the exact child for owner activation
        fork_owner_runtime = launch_lineage_runtime(
            scope, fork_paths, wrapper, declarations, review, fence,
        )
        runtimes.append(fork_owner_runtime)
        fork_resume = fork_owner_runtime["client"].request(
            "thread/resume", {"threadId": child_id},
        )
        selected_existing_thread(fork_resume, child_id, source_paths.workspace)
        activate_existing_thread(
            scope, fork_paths, wrapper, fork_owner_runtime["client"], fork_owner_runtime["native"],
            fork_owner_runtime["owner"], declarations, review, fence, child_id, result, "forkOwner",
        )
        # the source wrapper and thread must remain independently alive after child admission
        if not wrapper.process_birth_matches(source_wrapper):
            raise BootstrapFailure("fork-lineage", "source wrapper exited during separate child admission")
        source_snapshot = source_client.request(
            "thread/read", {"threadId": source_id, "includeTurns": True},
        )
        source_status = source_thread_remains_live(
            source_snapshot, source_id, source_boundary, source_paths.workspace,
        )
        result["sourceRemainedLive"] = {
            "retainedBoundary": True, "status": source_status,
        }
        result["forkCleanup"] = stop_lineage_runtime(fork_owner_runtime, wrapper)
        result["sourceFirstCleanup"] = stop_lineage_runtime(source_runtime, wrapper)
        # a new wrapper generation in the same source root exercises cold resume
        resumed_runtime = launch_lineage_runtime(
            scope, source_paths, wrapper, declarations, review, fence,
        )
        runtimes.append(resumed_runtime)
        resume_response = resumed_runtime["client"].request(
            "thread/resume", {"threadId": source_id},
        )
        selected_existing_thread(resume_response, source_id, source_paths.workspace)
        activate_existing_thread(
            scope, source_paths, wrapper, resumed_runtime["client"], resumed_runtime["native"],
            resumed_runtime["owner"], declarations, review, fence, source_id, result, "coldResumeOwner",
        )
        result["coldResumeCleanup"] = stop_lineage_runtime(resumed_runtime, wrapper)
        result.update({
            "status": "probe-viable", "gate": "stock-lineage-owner",
            "modelRequests": fence.attempts, "promptAdmissions": 0,
            "normalTurnsStarted": 0, "operatorAnswers": 0,
        })
    except BootstrapFailure as error:
        result.update({"status": "blocked-on-named-evidence", "gate": error.gate, "reason": error.reason})
    except wrapper.ProbeFailure as error:
        result.update({"status": error.disposition, "gate": error.gate, "reason": error.reason})
    except Exception as error:  # noqa: BLE001 -- report only the bounded internal error class
        # retain a diagnostic class without exposing private paths, prompts, or runtime payloads
        result.update({
            "status": "blocked-on-named-evidence", "gate": "lineage-harness",
            "reason": f"internal lineage harness error: {type(error).__name__}",
        })
    finally:
        # stop every exact runtime generation even when an intermediate gate fails
        for runtime in reversed(runtimes):
            if not runtime["closed"]:
                try:
                    stop_lineage_runtime(runtime, wrapper)
                except (BootstrapFailure, wrapper.ProbeFailure) as error:
                    result.update({"status": "blocked-on-named-evidence", "gate": getattr(error, "gate", "exact-cleanup"), "reason": str(error)})
        # no provider request is ever converted into a partial lineage success
        if fence.attempts != 0:
            result.update({"status": "invalidated", "gate": "no-model", "modelRequests": fence.attempts})
        fence.close()
        # both exact private candidate allocations are removed only after all wrappers settle
        removed += wrapper.remove_candidate_paths(fork_fresh)
        removed += wrapper.remove_candidate_paths(source_paths)
        result["removedBytes"] = removed
        result["remainingPrivatePostBaselineProcesses"] = verify_private_process_cleanup(wrapper, baseline_processes)
    return result


def diagnose_startup_warning(client, paths, fence, result):
    """Read stock catalog and create an untrusted empty thread, never a startup turn."""
    # inspect every exposed entry for the exact configured fixture model
    catalogued, prefix = fixture_model_catalog_matches(client)
    result["configuredModelInNativeCatalog"] = catalogued
    result["configuredModelHasCatalogPrefix"] = prefix
    start = len(client.notifications)
    result["threadStartRequests"] = 1
    thread_response = client.request("thread/start", {
        "cwd": str(paths.workspace), "modelProvider": "rac_activation_fence", "sandbox": "read-only",
        "approvalPolicy": "on-request", "ephemeral": False,
    })
    thread_id = selected_start_thread(thread_response, paths.workspace)
    # an exact passive read drains startup notification publication without starting a turn
    client.request("thread/read", {"threadId": thread_id, "includeTurns": False})
    deadline = time.monotonic() + 1
    while time.monotonic() < deadline:
        readable, _, _ = select.select([client.reader_fd], [], [], 0.1)
        if not readable and b"\n" not in client.buffer:
            break
        event = client.read_message(deadline)
        if "id" in event:
            raise BootstrapFailure("unexpected-callback", "untrusted diagnostic requested operator input")
        client.notifications.append(event)
    warnings = []
    for event in client.notifications[start:]:
        method = event.get("method")
        params = event.get("params")
        if method == "warning" and isinstance(params, Mapping) and params.get("threadId") == thread_id and isinstance(params.get("message"), str):
            message = params["message"]
            # retain only exact known source class and digest, never warning prose
            warnings.append({"messageSha256": hashlib.sha256(message.encode()).hexdigest(),
                             "warningClass": "fixture-model-metadata-fallback" if message == FIXTURE_FALLBACK_WARNING else "unclassified"})
        elif method != "thread/started" and method != "thread/status/changed":
            raise BootstrapFailure("warning-diagnosis", "untrusted empty thread emitted an unexpected event")
    result["startupWarningDiagnostics"] = warnings
    result["modelRequests"] = fence.attempts
    result["status"] = "untrusted-startup-diagnosis"


def run_review(scope, wrapper, approved_digest=None, diagnose_warning=False, real_provider=False, model=REAL_PROVIDER_MODEL):
    """Inspect actual untrusted stock hooks without creating a thread or turn."""
    paths = wrapper.create_candidate_paths(scope, "C-bootstrap-review", unix=False)
    fence = ModelFence()
    process = None
    owner = None
    wrapper_birth = None
    tree = {}
    stderr = None
    declarations = None
    rows = None
    review = None
    result = {"schema": "rac-stock-omx-bootstrap-review-report/v1", "quarantineCount": 0,
              "trustWrites": 0, "threadStartRequests": 0, "turnStartRequests": 0, "modelRequests": 0}
    baseline = private_process_census(wrapper)
    try:
        declarations = prepare_review_profile(
            scope, paths, wrapper, fence, real_provider=real_provider, model=model,
        )
        # read-only review of the exact execution closure used by the hook declarations
        process, wrapper_birth, stderr, _ = wrapper.launch_candidate(scope, paths, "stdio", profile_prepared=True)
        native, tree = wrapper.wait_for_native_child(wrapper_birth, scope.provenance, time.monotonic() + wrapper.PROCESS_START_TIMEOUT_SECONDS)
        if process.stdin is None or process.stdout is None:
            raise BootstrapFailure("transport", "native stdio pipes missing")
        client = wrapper.StrictJsonlClient(process.stdout.fileno(), wrapper.pipe_writer(process.stdin), "bootstrap review stdout")
        initialized = wrapper.initialize_client(client)
        # the stock wrapper must use the reviewed profile, not an unrelated runtime clone
        if initialized.get("codexHome") != str(paths.codex_home):
            raise BootstrapFailure("review-profile", "stock wrapper selected a different Codex profile")
        owner = wrapper.prove_wrapper_owner(paths, wrapper_birth)
        config = client.request("config/read", {"cwd": str(paths.workspace)})
        # the alternate review proves stock-provider metadata without creating a thread or turn
        if real_provider:
            validate_real_provider_config(config, model=model)
            native_question = validate_native_question_capability(
                client.request("experimentalFeature/list", {}),
            )
            if model == REAL_PROVIDER_MODEL:
                advertised_model = validate_advertised_real_model(
                    client.request("model/list", {"limit": 100, "includeHidden": False}),
                )
            else:
                # an unauthenticated bundled catalog does not supersede the actual authenticated receipt
                bundled = client.request("model/list", {"limit": 100, "includeHidden": True})
                data = bundled.get("data")
                if not isinstance(data, list) or bundled.get("nextCursor") is not None or any(not isinstance(row, Mapping) or not isinstance(row.get("model"), str) for row in data):
                    raise BootstrapFailure("real-provider-model", "replacement bundled catalog is incomplete")
                advertised_model = model if any(row["model"] == model for row in data) else None
                result["unauthenticatedModelPrefixAdvertised"] = any(model.startswith(row["model"]) for row in data)
                result["authenticatedCatalogEvidenceSha256"] = AUTHENTICATED_CATALOG_RECEIPT_SHA256
            credential_observation = validate_review_has_no_credentials(paths.codex_home)
        else:
            validate_fence_config(config, fence)
            native_question = None
            advertised_model = None
            credential_observation = None
        inventory = client.request("hooks/list", {"cwds": [str(paths.workspace)]})
        rows = review_inventory(inventory, declarations, paths.codex_home, paths.workspace)
        policy = real_provider_review_policy(model) if real_provider else REVIEW_PROFILE_POLICY
        review = execution_review(scope, wrapper, declarations, rows, policy)
        # changed provider policy must preserve the exact ten previously reviewed hook bytes
        if real_provider:
            retained = json.loads(REVIEW_ARTIFACT.read_text())
            prior = retained.get("reviewProjection") if isinstance(retained, Mapping) else None
            projected = review_projection(review)
            # the alternate profile cannot replace the exact approved hook declarations or hashes
            if (not isinstance(prior, Mapping) or prior.get("hooks") != projected["hooks"]
                    or prior.get("declarationSha256") != projected["declarationSha256"]):
                raise BootstrapFailure("real-provider-hook-bytes", "stock-provider review changed reviewed hook bytes")
        result.update({
            "status": "awaiting-exact-hook-trust",
            "reviewDigest": review_digest(review),
            "review": review,
            "nativeChild": wrapper.summarize_birth(native, scope.root),
            "transport": "initialized",
            "threadStartRequests": 0,
            "turnStartRequests": 0,
            "modelRequests": fence.attempts,
            "trustWrites": 0,
        })
        # the changed digest is review data only and never authorizes a trust mutation
        if real_provider:
            result.update({
                "providerProfile": "stock-openai",
                "advertisedModel": advertised_model,
                "nativeQuestion": native_question,
                "hookBytesMatchPreviouslyReviewed": True,
                "reviewObservation": {
                    **credential_observation,
                    "networkEgress": "disabled-by-private-network-namespace",
                    "threadStartRequests": 0, "turnStartRequests": 0,
                    "modelRequests": 0, "trustWrites": 0,
                },
            })
        # only an explicit matching operator approval enables the next action
        if approved_digest is not None:
            activate_reviewed(scope, paths, wrapper, client, native, owner, declarations, review, approved_digest, fence, result)
        elif diagnose_warning:
            diagnose_startup_warning(client, paths, fence, result)
    except BootstrapFailure as error:
        result.update({"status": "blocked-on-named-evidence", "gate": error.gate, "reason": error.reason})
    except wrapper.ProbeFailure as error:
        result.update({"status": error.disposition, "gate": error.gate, "reason": error.reason})
    finally:
        # exact child cleanup is required even for a refused read-only review
        if process is not None and wrapper_birth is not None:
            result["shutdown"] = wrapper.stop_owned_process(process, wrapper_birth, "stdio")
            if wrapper.process_birth_matches(wrapper_birth):
                tree.update(wrapper.snapshot_owned_tree(wrapper_birth))
            result["cleanup"] = wrapper.prove_post_launch_cleanup(paths, owner, tree, None)
            result["cleanup"]["remainingPrivatePostBaselineProcesses"] = verify_private_process_cleanup(wrapper, baseline)
        if stderr is not None:
            result["diagnostics"] = wrapper.check_diagnostic_collectors(stderr, None)
        # a changed execution asset cannot share the reviewed digest
        policy = real_provider_review_policy(model) if real_provider else REVIEW_PROFILE_POLICY
        # closure revalidation is meaningful only after a complete successful inventory review
        if result.get("status") in {"awaiting-exact-hook-trust", "probe-viable", "untrusted-startup-diagnosis"}:
            # success cannot be retained when any review component was never bound
            if declarations is None or rows is None or review is None:
                raise BootstrapFailure("review-closure", "successful review omitted execution closure evidence")
            # repeat every digest input after the native process has settled
            if execution_review(scope, wrapper, declarations, rows, policy) != review:
                raise BootstrapFailure("review-closure", "reviewed execution closure changed before cleanup")
        fence.close()
        # any attempted provider request invalidates even read-only review
        if fence.attempts != 0:
            result.update({"status": "invalidated", "gate": "no-model", "modelRequests": fence.attempts, "ownerProved": False})
        result["removedBytes"] = wrapper.remove_candidate_paths(paths)
    return result


def main():
    """Expose exact disposable review or explicitly approved one-turn activation."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fixture-root", required=True)
    parser.add_argument("--scope-receipt", required=True)
    parser.add_argument("--omx-bin", required=True)
    parser.add_argument("--codex-bin", required=True)
    modes = parser.add_mutually_exclusive_group(required=True)
    modes.add_argument("--review-hooks", action="store_true")
    modes.add_argument("--review-real-provider-hooks", action="store_true")
    modes.add_argument("--review-real-provider-sol-hooks", action="store_true")
    modes.add_argument("--diagnose-startup-warning", action="store_true")
    modes.add_argument("--activate-approved-bootstrap", metavar="REVIEW_DIGEST")
    modes.add_argument("--qualify-approved-lineage", metavar="REVIEW_DIGEST")
    args = parser.parse_args()
    wrapper = load_wrapper()
    scope = wrapper.validate_scope(args)
    if not scope.provenance.readonly:
        raise BootstrapFailure("review-closure", "stock executable mounts are not read-only")
    # lineage uses multiple exact wrapper generations; other modes retain the single-wrapper review
    if args.qualify_approved_lineage is not None:
        report = run_lineage(scope, wrapper, args.qualify_approved_lineage)
    else:
        report = run_review(
            scope, wrapper, args.activate_approved_bootstrap,
            args.diagnose_startup_warning, args.review_real_provider_hooks or args.review_real_provider_sol_hooks,
            SOL_REAL_PROVIDER_MODEL if args.review_real_provider_sol_hooks else REAL_PROVIDER_MODEL,
        )
    wrapper.revalidate_source_digests(scope.provenance)
    print(json.dumps(report, sort_keys=True))


if __name__ == "__main__":
    main()
