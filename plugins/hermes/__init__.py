"""MemContext plugin for Hermes Agent.

Hooks (https://hermes-agent.nousresearch.com/docs/user-guide/features/hooks):
- pre_llm_call -> {"context": ...}: session memory on the first turn, then prompt-relevant recall (deduped)
- post_llm_call -> ingest the conversation history in the background
- on_session_finalize / on_session_reset -> final ingest
- post_compaction -> re-show the session block on the next turn
Skills are registered with ctx.register_skill; the MCP server is configured in config.yaml (see mcp-servers.yaml).
"""

from __future__ import annotations

import atexit
import logging
import os
import queue
import threading
import time
from pathlib import Path
from typing import Any, Callable, Optional

from . import memcontext_core as core
from .memcontext_core import Runtime, session_guide, text_of, transcript_from_history

logger = logging.getLogger(__name__)

SKILLS_DIR = Path(__file__).parent / "skills"


def _resolve_cwd() -> Optional[str]:
    # Sessions run in the gateway; the session's directory comes from Hermes, not os.getcwd().
    try:
        from agent.runtime_cwd import resolve_agent_cwd  # type: ignore[import-not-found]
    except ImportError:
        # Older/standalone Hermes without the resolver: the process directory is the session directory.
        import os

        return os.getcwd()
    try:
        value = resolve_agent_cwd()
        return str(value) if value else None
    except Exception:
        # The resolver refused: the workspace can't be verified, so nothing is captured for it.
        return None


runtime = Runtime(cwd_resolver=_resolve_cwd)


_workers: "set[threading.Thread]" = set()
_workers_lock = threading.Lock()

# Hermes front-ends that run on the operator's own machine. Messaging gateways (Telegram, Discord, Slack…)
# can carry other people, so they get no personal memory and no capture unless explicitly allowed.
_LOCAL_PLATFORMS = {"", "cli", "local", "tui", "desktop", "acp"}


def _allowed_platform(platform: Any) -> bool:
    if os.environ.get("MEMCONTEXT_ALLOW_SHARED_CHATS", "").lower() in ("1", "true", "yes", "on"):
        return True
    return str(platform or "").lower() in _LOCAL_PLATFORMS


def _background(fn: Callable[[], None]) -> None:
    """Never block the agent loop on capture; workers are drained (bounded) at exit."""

    def run() -> None:
        try:
            fn()
        finally:
            with _workers_lock:
                _workers.discard(threading.current_thread())

    t = threading.Thread(target=run, name="memcontext-capture", daemon=True)
    with _workers_lock:
        _workers.add(t)
    t.start()


# Final uploads at exit run on a worker started during normal operation (Python refuses new threads at
# shutdown), so a slow response can never hold the process past the exit budget.
_finals: "queue.Queue[str]" = queue.Queue()
_final_worker: Optional[threading.Thread] = None


def _finals_loop() -> None:
    while True:
        sid = _finals.get()
        try:
            runtime.finalize(sid, deadline=time.time() + 4.5)
        except Exception:
            pass
        finally:
            _finals.task_done()


def _ensure_final_worker() -> None:
    global _final_worker
    if _final_worker is None or not _final_worker.is_alive():
        _final_worker = threading.Thread(target=_finals_loop, name="memcontext-finals", daemon=True)
        _final_worker.start()


@atexit.register
def _drain() -> None:
    """One absolute 5 s budget (wall clock): in-flight captures, then final uploads on the finals worker."""
    deadline = time.time() + 5.0
    with _workers_lock:
        pending = list(_workers)
    for t in pending:
        t.join(max(0.0, deadline - time.time()))
    if _final_worker is None or not _final_worker.is_alive():
        return
    # Requests on the finals worker can't start helper threads any more; they run inline, bounded by the
    # socket timeout, while this thread only waits until the deadline.
    core.SHUTDOWN.set()
    for sid in list(runtime.sessions.keys()):
        _finals.put(sid)
    while _finals.unfinished_tasks and time.time() < deadline:
        time.sleep(0.05)


def _deny_shared(session_id: str) -> None:
    # The session's history now holds a gateway turn: never upload it, even if it moves back to the CLI.
    if session_id:
        try:
            runtime.deny(session_id)
        except Exception:
            logger.debug("memcontext deny failed", exc_info=True)


def pre_llm_call(session_id: str = "", user_message: Any = "", **kwargs: Any) -> Optional[dict]:
    if not _allowed_platform(kwargs.get("platform")):
        _deny_shared(session_id)
        return None
    try:
        text = runtime.turn_context(session_id or "default", text_of(user_message))
        return {"context": text} if text else None
    except Exception:
        logger.debug("memcontext pre_llm_call failed", exc_info=True)
        return None


def post_llm_call(session_id: str = "", conversation_history: Any = None, **kwargs: Any) -> None:
    if not _allowed_platform(kwargs.get("platform")):
        _deny_shared(session_id)
        return
    try:
        messages = transcript_from_history(conversation_history)
        sid = session_id or "default"
        cwd = _resolve_cwd()  # resolved here: the worker thread can't see the session-local cwd
        if not cwd:
            # Unverifiable workspace: this turn's policy is unknown, so the session never uploads again.
            runtime.deny(sid)
            return
        runtime.remember(sid, messages)
        _ensure_final_worker()
        _background(lambda: runtime.capture(sid, messages, final=False, cwd=cwd))
    except Exception:
        logger.debug("memcontext post_llm_call failed", exc_info=True)


def on_session_finalize(session_id: Optional[str] = None, **kwargs: Any) -> None:
    if session_id:
        _background(lambda: runtime.finalize(session_id))


def on_session_reset(session_id: Optional[str] = None, old_session_id: Optional[str] = None, **kwargs: Any) -> None:
    if old_session_id and old_session_id != session_id:
        _background(lambda: runtime.finalize(old_session_id))


def post_compaction(session_id: str = "", old_session_id: str = "", **kwargs: Any) -> None:
    try:
        if old_session_id and old_session_id != session_id:
            # Compaction rotated the session: the old transcript is complete.
            _background(lambda: runtime.finalize(old_session_id))
        runtime.compacted(session_id or "default")
    except Exception:
        logger.debug("memcontext post_compaction failed", exc_info=True)


def _guide_section(session_info: Any) -> str:
    cwd = session_info.get("cwd") if hasattr(session_info, "get") else None
    from .memcontext_core import detect_project, load_settings

    settings = load_settings(cwd)
    return session_guide(detect_project(cwd, settings.get("project") or None))


def register(ctx: Any) -> None:
    ctx.register_hook("pre_llm_call", pre_llm_call)
    ctx.register_hook("post_llm_call", post_llm_call)
    ctx.register_hook("on_session_finalize", on_session_finalize)
    ctx.register_hook("on_session_reset", on_session_reset)
    ctx.register_hook("post_compaction", post_compaction)

    # Cache-safe system prompt section for the always-on rules, when this Hermes has it.
    if hasattr(ctx, "register_system_prompt_section"):
        try:
            ctx.register_system_prompt_section("memcontext.guide", _guide_section, position="after_memory", max_chars=2000)
            runtime.include_guide = False
        except Exception:
            runtime.include_guide = True

    if hasattr(ctx, "register_skill") and SKILLS_DIR.is_dir():
        for child in sorted(SKILLS_DIR.iterdir()):
            skill_md = child / "SKILL.md"
            if child.is_dir() and skill_md.exists():
                try:
                    ctx.register_skill(child.name, skill_md)
                except Exception:
                    logger.debug("memcontext skill %s not registered", child.name, exc_info=True)
