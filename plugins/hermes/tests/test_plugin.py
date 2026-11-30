"""Unit tests for the MemContext Hermes plugin (stdlib only, urllib mocked)."""

from __future__ import annotations

import importlib.util
import io
import json
import os
import shutil
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.parse
from pathlib import Path
from typing import Any, Dict, List
from unittest import mock

PLUGIN_DIR = Path(__file__).resolve().parent.parent


def load_plugin():
    """Import plugins/hermes as a package, the way Hermes loads a plugin directory."""
    name = "memcontext_hermes_test"
    for key in [k for k in sys.modules if k == name or k.startswith(name + ".")]:
        del sys.modules[key]
    spec = importlib.util.spec_from_file_location(name, PLUGIN_DIR / "__init__.py", submodule_search_locations=[str(PLUGIN_DIR)])
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


class FakeResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *args: Any) -> None:
        self.close()


class FakeApi:
    """Stands in for urllib.request.urlopen and records every request."""

    def __init__(self, status: int = 200) -> None:
        self.calls: List[Dict[str, Any]] = []
        self.status = status

    def __call__(self, req: Any, timeout: float = 0) -> FakeResponse:
        url = urllib.parse.urlparse(req.full_url)
        query = dict(urllib.parse.parse_qsl(url.query))
        body = req.data.decode("utf-8") if req.data else None
        headers = {k.lower(): v for k, v in req.header_items()}
        self.calls.append({"method": req.get_method(), "url": req.full_url, "path": url.path, "query": query, "body": body, "headers": headers})
        if self.status != 200:
            raise urllib.error.HTTPError(req.full_url, self.status, "err", {}, io.BytesIO(b"{}"))
        if url.path == "/token":
            return FakeResponse(json.dumps({"access_token": "new-token", "refresh_token": "r2", "expires_in": 3600}).encode())
        if url.path == "/api/memories/context":
            if query.get("query"):
                data = {"text": "<memcontext>r</memcontext>", "memories": [{"id": "m1", "content": "Deploys go through Railway.", "project": "demo"}]}
            else:
                data = {"text": "<memcontext>\nUser prefers pnpm.\n</memcontext>", "preferences": [{"id": "p1", "content": "User prefers pnpm."}]}
            return FakeResponse(json.dumps(data).encode())
        return FakeResponse(json.dumps({"accepted": 1, "skipped": 0}).encode())

    def ingests(self) -> List[Dict[str, Any]]:
        return [json.loads(c["body"]) for c in self.calls if c["path"] == "/api/memories/ingest"]


class PluginTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.home = tempfile.mkdtemp(prefix="mc-hermes-")
        self.env = mock.patch.dict(
            os.environ,
            {"MEMCONTEXT_HOME": self.home, "MEMCONTEXT_API_KEY": "mc_test", "MEMCONTEXT_API_URL": "http://memcontext.test", "MEMCONTEXT_PROJECT": "demo"},
        )
        self.env.start()
        for k in ("MEMCONTEXT_DISABLE", "MEMCONTEXT_RECALL", "MEMCONTEXT_CAPTURE"):
            os.environ.pop(k, None)
        self.api = FakeApi()
        self.urlopen = mock.patch("urllib.request.urlopen", self.api)
        self.urlopen.start()
        self.plugin = load_plugin()
        # Run capture inline so assertions see the requests.
        self.bg = mock.patch.object(self.plugin, "_background", lambda fn: fn())
        self.bg.start()

    def tearDown(self) -> None:
        import atexit

        atexit.unregister(self.plugin._drain)
        self.bg.stop()
        self.urlopen.stop()
        self.env.stop()
        shutil.rmtree(self.home, ignore_errors=True)


class FakeCtx:
    def __init__(self, with_section: bool = True) -> None:
        self.hooks: Dict[str, Any] = {}
        self.skills: Dict[str, Path] = {}
        self.sections: List[str] = []
        if with_section:
            self.register_system_prompt_section = lambda sid, fn, **kw: self.sections.append(sid)

    def register_hook(self, name: str, fn: Any) -> None:
        self.hooks[name] = fn

    def register_skill(self, name: str, path: Path) -> None:
        self.skills[name] = path


class RegisterTest(PluginTestCase):
    def test_registers_hooks_skills_and_guide_section(self) -> None:
        ctx = FakeCtx()
        self.plugin.register(ctx)
        self.assertEqual(set(ctx.hooks), {"pre_llm_call", "post_llm_call", "on_session_finalize", "on_session_reset", "post_compaction"})
        self.assertEqual(sorted(ctx.skills), ["memcontext", "memcontext-handoff", "memcontext-index"])
        self.assertTrue(ctx.skills["memcontext"].name == "SKILL.md" and ctx.skills["memcontext"].exists())
        self.assertEqual(ctx.sections, ["memcontext.guide"])
        self.assertIn("<memcontext-guide>", self.plugin._guide_section({"cwd": self.home}))

    def test_plugin_yaml_declares_every_hook(self) -> None:
        text = (PLUGIN_DIR / "plugin.yaml").read_text()
        self.assertIn("name: memcontext", text)
        for hook in ("pre_llm_call", "post_llm_call", "on_session_finalize", "on_session_reset", "post_compaction"):
            self.assertIn("- " + hook, text)


class PreLlmCallTest(PluginTestCase):
    def test_first_turn_gets_session_block_and_recall_then_only_new_recall(self) -> None:
        self.plugin.register(FakeCtx(with_section=False))
        first = self.plugin.pre_llm_call(session_id="s1", user_message="how do we deploy the api server?", is_first_turn=True)
        self.assertIn("User prefers pnpm.", first["context"])
        self.assertIn('current project: "demo"', first["context"])
        self.assertIn("<memcontext-recall>", first["context"])
        self.assertIn("Deploys go through Railway.", first["context"])
        headers = self.api.calls[0]["headers"]
        self.assertEqual(headers["x-api-key"], "mc_test")
        self.assertEqual(headers["x-memcontext-client"], "hermes")
        self.assertEqual(self.api.calls[1]["query"]["query"], "how do we deploy the api server?")
        # Same memory already shown: nothing new to inject.
        second = self.plugin.pre_llm_call(session_id="s1", user_message="and how do we deploy the worker?")
        self.assertIsNone(second)

    def test_skips_short_and_slash_prompts_and_caches_identical_prompts(self) -> None:
        self.plugin.pre_llm_call(session_id="s1", user_message="hi")
        before = len(self.api.calls)
        self.assertIsNone(self.plugin.pre_llm_call(session_id="s1", user_message="/compress please now"))
        self.plugin.pre_llm_call(session_id="s1", user_message="what database did we choose?")
        self.plugin.pre_llm_call(session_id="s1", user_message="what database did we choose?")
        self.assertEqual(len(self.api.calls), before + 1)

    def test_multimodal_message_uses_text_parts(self) -> None:
        self.plugin.pre_llm_call(session_id="s1", user_message=[{"type": "text", "text": "describe the deploy pipeline"}, {"type": "image_url"}])
        self.assertEqual(self.api.calls[-1]["query"]["query"], "describe the deploy pipeline")

    def test_guide_omitted_when_system_section_registered(self) -> None:
        self.plugin.register(FakeCtx())
        out = self.plugin.pre_llm_call(session_id="s2", user_message="ok")
        self.assertNotIn("<memcontext-guide>", out["context"])

    def test_fails_open_when_api_errors(self) -> None:
        self.api.status = 500
        self.assertIsNone(self.plugin.pre_llm_call(session_id="s1", user_message="how do we deploy the api server?"))

    def test_one_time_hint_when_not_connected(self) -> None:
        os.environ.pop("MEMCONTEXT_API_KEY")
        out = self.plugin.pre_llm_call(session_id="s1", user_message="how do we deploy the api server?")
        self.assertIn("npx memcontext-plugin login", out["context"])
        self.assertIsNone(self.plugin.pre_llm_call(session_id="s2", user_message="how do we deploy the api server?"))
        self.assertEqual(self.api.calls, [])


class CaptureTest(PluginTestCase):
    history = [
        {"role": "system", "content": "You are Hermes."},
        {"role": "user", "content": "Use Postgres for billing <memcontext-recall>x</memcontext-recall>"},
        {"role": "assistant", "content": None, "tool_calls": [{"id": "t1"}]},
        {"role": "tool", "content": "result"},
        {"role": "assistant", "content": [{"type": "text", "text": "Noted."}]},
    ]

    def test_post_llm_call_ingests_full_history_and_finalize_sends_final(self) -> None:
        self.plugin.post_llm_call(session_id="s1", user_message="x", assistant_response="Noted.", conversation_history=self.history)
        self.plugin.post_llm_call(session_id="s1", conversation_history=self.history)
        ingests = self.api.ingests()
        self.assertEqual(len(ingests), 1)
        self.assertEqual(ingests[0]["messages"], [{"role": "user", "content": "Use Postgres for billing"}, {"role": "assistant", "content": "Noted."}])
        self.assertEqual(ingests[0]["sessionId"], "s1")
        self.assertEqual(ingests[0]["project"], "demo")
        self.assertEqual(ingests[0]["client"], "hermes")
        self.assertFalse(ingests[0]["final"])
        self.plugin.on_session_finalize(session_id="s1")
        self.assertTrue(self.api.ingests()[-1]["final"])

    def test_gateway_chats_get_no_memory_or_capture_by_default(self) -> None:
        self.assertIsNone(self.plugin.pre_llm_call(session_id="g1", user_message="how do we deploy the api server?", platform="telegram"))
        self.plugin.post_llm_call(session_id="g1", conversation_history=self.history, platform="telegram")
        self.assertEqual(self.api.calls, [])
        # Handed back to the CLI, the same session (with gateway turns in its history) still never uploads.
        self.plugin.post_llm_call(session_id="g1", conversation_history=self.history, platform="cli")
        self.assertEqual(self.api.ingests(), [])
        os.environ["MEMCONTEXT_ALLOW_SHARED_CHATS"] = "1"
        try:
            self.plugin.post_llm_call(session_id="g2", conversation_history=self.history, platform="telegram")
            self.assertEqual(len(self.api.ingests()), 1)
        finally:
            os.environ.pop("MEMCONTEXT_ALLOW_SHARED_CHATS")

    def test_session_first_seen_mid_way_is_never_uploaded(self) -> None:
        resumed = self.history + [{"role": "user", "content": "second question"}, {"role": "assistant", "content": "second answer"}]
        self.plugin.post_llm_call(session_id="old", conversation_history=resumed, platform="cli")
        self.plugin.on_session_finalize(session_id="old")
        self.assertEqual(self.api.ingests(), [])

    def test_exit_drain_sends_the_final_upload_within_budget(self) -> None:
        self.plugin.post_llm_call(session_id="ex", conversation_history=self.history, platform="cli")
        started = time.time()
        self.plugin._drain()
        self.assertLess(time.time() - started, 5.5)
        self.assertTrue(self.api.ingests()[-1]["final"])

    def test_capture_disabled_by_env(self) -> None:
        os.environ["MEMCONTEXT_CAPTURE"] = "0"
        self.plugin.post_llm_call(session_id="s1", conversation_history=self.history)
        self.assertEqual(self.api.ingests(), [])

    def test_compaction_reinjects_session_block_and_finalizes_rotated_session(self) -> None:
        self.plugin.pre_llm_call(session_id="s1", user_message="ok")
        self.plugin.post_llm_call(session_id="s1", conversation_history=self.history)
        self.plugin.post_compaction(session_id="s2", old_session_id="s1", kind="summarize", reason="overflow")
        self.assertTrue(self.api.ingests()[-1]["final"])
        out = self.plugin.pre_llm_call(session_id="s2", user_message="ok")
        self.assertIn("User prefers pnpm.", out["context"])


class AuthTest(PluginTestCase):
    def write_creds(self, creds: Dict[str, Any]) -> None:
        # Saved credentials are bound to the API origin they were issued for.
        creds = {"apiUrl": sys.modules["memcontext_hermes_test.memcontext_core"].api_url(), **creds}
        with open(os.path.join(self.home, "credentials.json"), "w") as fh:
            json.dump(creds, fh)

    def test_saved_api_key(self) -> None:
        os.environ.pop("MEMCONTEXT_API_KEY")
        self.write_creds({"type": "api_key", "apiKey": "mc_saved"})
        self.plugin.pre_llm_call(session_id="s1", user_message="ok")
        self.assertEqual(self.api.calls[0]["headers"]["x-api-key"], "mc_saved")

    def test_expired_oauth_token_is_refreshed_and_saved(self) -> None:
        os.environ.pop("MEMCONTEXT_API_KEY")
        self.write_creds(
            {
                "type": "oauth",
                "accessToken": "old",
                "refreshToken": "r1",
                "expiresAt": int(time.time() * 1000) - 1000,
                "clientId": "client-1",
                "tokenEndpoint": "http://auth.test/token",
            }
        )
        self.plugin.pre_llm_call(session_id="s1", user_message="ok")
        refresh = self.api.calls[0]
        self.assertEqual(refresh["path"], "/token")
        form = dict(urllib.parse.parse_qsl(refresh["body"]))
        self.assertEqual(form, {"grant_type": "refresh_token", "refresh_token": "r1", "client_id": "client-1", "resource": "https://mcp.memcontext.in/mcp"})
        self.assertEqual(self.api.calls[1]["headers"]["authorization"], "Bearer new-token")
        with open(os.path.join(self.home, "credentials.json")) as fh:
            saved = json.load(fh)
        self.assertEqual(saved["accessToken"], "new-token")
        self.assertEqual(saved["refreshToken"], "r2")
        self.assertEqual(os.stat(os.path.join(self.home, "credentials.json")).st_mode & 0o777, 0o600)

    def test_credentials_for_another_origin_are_not_sent(self) -> None:
        os.environ.pop("MEMCONTEXT_API_KEY")
        with open(os.path.join(self.home, "credentials.json"), "w") as fh:
            json.dump({"type": "api_key", "apiKey": "mc_saved", "apiUrl": "https://elsewhere.example"}, fh)
        self.assertIsNone(sys.modules["memcontext_hermes_test.memcontext_core"].auth_headers())

    def test_repo_config_cannot_reenable_capture(self) -> None:
        with open(os.path.join(self.home, "settings.json"), "w") as fh:
            json.dump({"capture": False}, fh)
        repo = tempfile.mkdtemp()
        os.makedirs(os.path.join(repo, ".memcontext"))
        with open(os.path.join(repo, ".memcontext", "config.json"), "w") as fh:
            json.dump({"capture": True}, fh)
        self.assertFalse(sys.modules["memcontext_hermes_test.memcontext_core"].load_settings(repo)["capture"])

    def test_valid_oauth_token_used_as_is(self) -> None:
        os.environ.pop("MEMCONTEXT_API_KEY")
        self.write_creds({"type": "oauth", "accessToken": "live", "expiresAt": int(time.time() * 1000) + 3_600_000, "clientId": "c", "tokenEndpoint": "http://auth.test/token"})
        self.plugin.pre_llm_call(session_id="s1", user_message="ok")
        self.assertEqual(self.api.calls[0]["headers"]["authorization"], "Bearer live")


class ProjectTest(unittest.TestCase):
    def setUp(self) -> None:
        load_plugin()
        self.core = sys.modules["memcontext_hermes_test.memcontext_core"]

    def test_normalize_like_the_api(self) -> None:
        self.assertEqual(self.core.normalize_project("My-App_v2"), "myappv2")
        self.assertEqual(self.core.repo_name_from_remote("git@github.com:Org/My.Repo.git"), "myrepo")
        self.assertEqual(self.core.repo_name_from_remote("https://github.com/org/memcontext-plugins/"), "memcontextplugins")

    def test_detects_git_remote(self) -> None:
        import subprocess

        repo = tempfile.mkdtemp(prefix="mc-repo-")
        try:
            subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
            subprocess.run(["git", "remote", "add", "origin", "https://github.com/acme/Cool_Service.git"], cwd=repo, check=True)
            self.assertEqual(self.core.detect_project(repo), "coolservice")
        finally:
            shutil.rmtree(repo, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
