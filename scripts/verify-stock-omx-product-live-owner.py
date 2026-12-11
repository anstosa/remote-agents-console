#!/usr/bin/env python3
"""Prove the actual stopped owner while its private product holder is live."""
from __future__ import annotations

import json
import os
import threading
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
SCHEMA = "rac-stock-omx-live-owner-checkpoint/v1"


def publish_proof(path, value):
    """Publish one complete private machine acknowledgement without replacement."""
    temporary = path.with_suffix(".json.tmp")
    raw = json.dumps(value, separators=(",", ":")).encode()
    with temporary.open("xb") as handle:
        os.fchmod(handle.fileno(), 0o600)
        handle.write(raw)
        handle.flush()
        os.fsync(handle.fileno())
    try:
        os.link(temporary, path)
    finally:
        temporary.unlink()


def verify_candidate(scope, wrapper, h1, activation, candidate):
    """Bind the visible agent, active owner and durable native holder proof."""
    h1.private_file(candidate)
    report = wrapper.read_limited_json(candidate, 16 * 1024)
    h1.require(report.get("schema") == activation.BROWSER_SCHEMA and report.get("approvedReviewDigest") == activation.APPROVED_REVIEW_DIGEST and report.get("deviceNamed") is True and report.get("trustWrites") == 10 and report.get("ordinaryPromptWrites") == 0 and report.get("bootstrapTranscriptItems") == 1 and isinstance(report.get("bootstrapTurnId"), str) and report.get("liveAgent") == {"kind": "omx", "transport": "structured", "lifecycle": "live"} and report.get("renderedAgentPanel") is True and report.get("browserParked") is True, "live-owner-browser-candidate")
    proof = activation.verify_live_owner_proof(scope, wrapper, h1, report)
    h1.require(proof.get("contained") is True and proof.get("threadId") == report.get("conversationId"), "live-owner-contained-proof")
    # the fixed read-only functions use the same exact holder selectors as the later real gate
    real = activation.load_script("product_live_real_helpers", "verify-stock-omx-product-real-provider.py")
    record = real.owner_record(scope, wrapper, h1, retired=False)
    owner = record["owner"]
    real.retained_native_proof(scope, h1, record, report)
    h1.require(proof.get("ownerReceiptSha256") == h1.digest_json(owner), "live-owner-receipt-digest")
    return {"schema": SCHEMA, "status": "verified", "conversationId": proof["threadId"], "ownerReceiptSha256": proof["ownerReceiptSha256"]}


def run_live_checkpoint(scope, paths, wrapper, h1, activation, boot, expected):
    """Run the fixed browser and independently verify the paused live-owner candidate."""
    candidate = scope.subpaths["evidence"] / "product-live-owner-candidate.json"
    proof_path = scope.subpaths["evidence"] / "product-live-owner-proof.json"
    driver = REPO / "apps/web/e2e/stock-omx-product-live-owner-browser.mjs"
    h1.require(scope.root == activation.FIXED_ROOT and wrapper.path_is_readonly(driver) and wrapper.path_is_readonly(Path(__file__)) and wrapper.path_is_readonly(REPO / "scripts/verify-stock-omx-product-real-provider.py") and not candidate.exists() and not proof_path.exists(), "live-owner-checkpoint-scope")
    stop = threading.Event()
    result = []
    failures = []

    def verify():
        """Wait for the complete machine candidate and prove it without model authority."""
        while not stop.is_set():
            if candidate.exists():
                try:
                    receipt = verify_candidate(scope, wrapper, h1, activation, candidate)
                    publish_proof(proof_path, receipt)
                    result.append(receipt)
                except Exception as error:
                    failures.append(error if isinstance(error, h1.ProductHarnessFailure) else h1.ProductHarnessFailure("live-owner-checkpoint-proof"))
                return
            stop.wait(0.1)

    verifier = threading.Thread(target=verify, name="private-live-owner-checkpoint")
    verifier.start()
    try:
        output = h1.run_bounded([str(scope.provenance.node_entrypoint), str(driver), "--base-url", boot["baseUrl"], "--password-file", str(boot["credential"]), "--profile-path", str(scope.subpaths["browser"]), "--expected-hooks-file", str(expected)], cwd=scope.root, env=h1.browser_environment(scope, paths), timeout=240.0, gate="browser-activation-check")
    except Exception:
        if failures:
            raise failures[0]
        raise
    finally:
        stop.set()
        verifier.join()
    h1.require(len(result) == 1 and not failures, "live-owner-checkpoint-proof")
    return output
