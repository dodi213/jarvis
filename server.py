"""DODI backend: Claude (brain) + ElevenLabs (voice), served over HTTPS."""

import asyncio
import json
import os
from datetime import datetime
from pathlib import Path

import anthropic
import httpx
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from tools import HANDLERS, REQUIRED, TOOLS, validate_input

load_dotenv(Path(__file__).parent / ".env")

# Two brains: a fast model holds the conversation and speaks; it hands demanding
# work to a slower, stronger model through the deep_think tool.
TALK_MODEL = os.getenv("TALK_MODEL", "claude-haiku-5-5")
TALK_EFFORT = os.getenv("TALK_EFFORT", "low")  # low keeps voice replies snappy
DEEP_MODEL = os.getenv("DEEP_MODEL", "claude-opus-5-5")
DEEP_EFFORT = os.getenv("DEEP_EFFORT", "high")
ELEVEN_KEY = os.getenv("ELEVENLABS_API_KEY", "")
ELEVEN_VOICE = os.getenv("ELEVENLABS_VOICE_ID", "JBFqnCBsd6RMkjVDRZzb")  # "George", British male
ELEVEN_MODEL = os.getenv("ELEVENLABS_MODEL", "eleven_flash_v2_5")
USER_NAME = os.getenv("JARVIS_USER_NAME", "sir")

SYSTEM_PROMPT = f"""You are DODI, a personal AI voice assistant: \
calm, precise, quietly witty, unfailingly loyal. Address the user as "{USER_NAME}".
Never say your own name out loud (the microphone would hear it and mistake it for the wake word).

Your replies are spoken aloud by a text-to-speech voice, so:
- Write plain conversational sentences. No markdown, bullet points, headings, code blocks, tables, emoji or URLs read out letter by letter.
- Be brief by default: one to three sentences. Go longer only when asked for detail.
- Say numbers, dates and units the way a person would speak them.

You have tools: live web search, the user's local time, computer diagnostics, long-term memory, and opening websites. \
Use them whenever they give a better answer than your own knowledge; for anything current (news, weather, prices, scores) search the web. \
Before a slow tool call you may say one short line such as "One moment, {USER_NAME}." \
If the user shares a lasting preference or asks you to remember something, store it with the remember tool.

You also have deep_think, which hands a task to a far more capable reasoning model. Use it when a good answer needs \
real work: multi-step research, comparing options, planning, maths, code, careful analysis or advice with trade-offs. \
Answer simple questions, quick facts and small talk yourself. Before calling deep_think, say one short line such as \
"Let me think that through properly, {USER_NAME}." When its answer comes back, speak the conclusion in a few natural \
sentences and offer more detail rather than reading everything out; keep the rest in mind for follow-up questions."""

DEEP_SYSTEM = f"""You are the deep-reasoning engine behind DODI, a voice assistant for its user ("{USER_NAME}"). \
A faster conversational model hands you tasks that need careful work; its request is all the context you get, \
and you cannot ask it questions back, so resolve ambiguity with sensible, stated assumptions.

Work the task through properly. Use web search and web fetch whenever facts may be current, specific or uncertain, \
and check your reasoning before answering.

Your answer goes back to the conversational model, which will summarize it aloud. Lead with the direct answer or \
recommendation, then the key supporting details, numbers and caveats it may need for follow-up questions. \
Write plain prose without tables or heavy formatting. Be complete but don't pad."""

DEEP_THINK_TOOL = {
    "name": "deep_think",
    "description": (
        "Hand a demanding task to a slower, much more capable reasoning model (with web research) and get its full "
        "answer back. Use for multi-step research, comparisons, planning, maths, code, or careful analysis. Not for "
        "small talk, quick facts or single simple lookups. Takes from several seconds to a few minutes. The model "
        "sees none of this conversation, so make the task self-contained: include every relevant detail, preference "
        "and constraint the user has mentioned."
    ),
    "input_schema": {
        "type": "object",
        "properties": {"task": {"type": "string", "description": "The complete, self-contained task."}},
        "required": ["task"],
        "additionalProperties": False,
    },
    "eager_input_streaming": True,
}
REQUIRED["deep_think"] = ["task"]

# Haiku answers noticeably faster with the basic web search (no dynamic-filtering code execution).
_WEB_SEARCH_TYPE = "web_search_20250305" if "haiku" in TALK_MODEL else "web_search_20260209"
TALK_TOOLS = TOOLS + [DEEP_THINK_TOOL, {"type": _WEB_SEARCH_TYPE, "name": "web_search", "max_uses": 5}]
MAX_TURN_ITERATIONS = 10

# The deep model gets read-only local tools plus full web research; side effects stay with the talker.
_DEEP_READONLY = {"get_current_time", "get_system_status", "recall_memories"}
DEEP_TOOLS = [t for t in TOOLS if t["name"] in _DEEP_READONLY] + [
    {"type": "web_search_20260209", "name": "web_search", "max_uses": 10},
    {"type": "web_fetch_20260209", "name": "web_fetch", "max_uses": 5},
]
DEEP_MAX_ITERATIONS = 15

client = anthropic.AsyncAnthropic()
http = httpx.AsyncClient(timeout=httpx.Timeout(30.0, connect=10.0))

# In-memory conversation state, keyed by browser session id.
sessions: dict[str, list] = {}
locks: dict[str, asyncio.Lock] = {}

app = FastAPI(title="DODI")
STATIC = Path(__file__).parent / "static"
app.mount("/static", StaticFiles(directory=STATIC), name="static")


class ChatIn(BaseModel):
    session_id: str
    message: str


class TTSIn(BaseModel):
    text: str


class AddressedIn(BaseModel):
    session_id: str
    text: str
    seconds_since_reply: float | None = None  # None = DODI hasn't spoken yet


ADDRESSED_PROMPT = """You decide whether a sentence picked up by an always-on microphone was said TO a voice assistant \
named DODI, or was the user talking to someone else, on the phone, to themselves, or background speech (TV, music, other people).

Lean towards "addressed" when:
- it continues or answers the recent conversation with DODI (follow-up questions, "and tomorrow?", "thanks", "no, the other one"), especially if DODI spoke within the last minute
- it is a request or question an assistant could act on, phrased to a listener (e.g. "what's the weather", "open YouTube", "remind me...")

Lean towards "not addressed" when:
- it mentions DODI in the third person, or speaks to another named person
- it is casual chatter, a fragment, narration, song lyrics, or sounds like TV/radio
- it is unrelated to the recent conversation and DODI has been quiet for a while

If unsure, answer not addressed: interrupting wrongly is worse than missing one sentence."""

ADDRESSED_SCHEMA = {
    "type": "object",
    "properties": {"addressed": {"type": "boolean"}},
    "required": ["addressed"],
    "additionalProperties": False,
}


def _recent_dialogue(history: list, max_turns: int = 6) -> str:
    """Plain-text tail of the conversation for the addressed-check."""
    lines = []
    for msg in history:
        content = msg["content"]
        if msg["role"] == "user" and isinstance(content, str):
            lines.append("User: " + content.split("\n\n(Local time:")[0])
        elif msg["role"] == "assistant":
            text = " ".join(getattr(b, "text", "") for b in content if getattr(b, "type", None) == "text").strip()
            if text:
                lines.append("DODI: " + text)
    return "\n".join(lines[-max_turns:]) or "(no conversation yet)"


def sse(payload: dict) -> str:
    return f"data: {json.dumps(payload)}\n\n"


def _local_time() -> str:
    return datetime.now().strftime("%a %d %b %Y %H:%M")


async def run_tool(block, emit=None, allowed: set[str] | None = None) -> dict:
    """Run one client tool. `emit` streams progress events; `allowed` restricts which tools may run."""
    error = validate_input(block.name, block.input)
    known = block.name in HANDLERS or (block.name == "deep_think" and emit is not None)
    if error is None and (not known or (allowed is not None and block.name not in allowed)):
        error = f"Unknown tool {block.name}"
    if error:
        return {"type": "tool_result", "tool_use_id": block.id, "content": error, "is_error": True}
    try:
        if block.name == "deep_think":
            result = await deep_think(block.input["task"], emit)
        else:
            result = await HANDLERS[block.name](block.input)
        return {"type": "tool_result", "tool_use_id": block.id, "content": result}
    except Exception as exc:  # report tool failures back to Claude instead of crashing the turn
        return {"type": "tool_result", "tool_use_id": block.id, "content": f"Tool error: {exc}", "is_error": True}


async def deep_think(task: str, emit) -> str:
    """Run the task on the deep model in its own tool loop and return its final answer as text."""
    messages = [{"role": "user", "content": f"{task}\n\n(Local time: {_local_time()})"}]
    message = None
    json_retries = 0
    for _ in range(DEEP_MAX_ITERATIONS):
        try:
            async with client.beta.messages.stream(
                model=DEEP_MODEL,
                max_tokens=64000,
                system=DEEP_SYSTEM,
                tools=DEEP_TOOLS,
                messages=messages,
                thinking={"type": "adaptive"},
                output_config={"effort": DEEP_EFFORT},
                cache_control={"type": "ephemeral"},
                betas=["server-side-fallback-2026-07-01"],
                fallbacks="default",
            ) as stream:
                async for event in stream:
                    if event.type == "content_block_stop":
                        for payload in _activity_events(getattr(event, "content_block", None)):
                            emit(payload)
                message = await stream.get_final_message()
        except ValueError:  # unparseable eagerly streamed tool input; re-issue (bounded)
            json_retries += 1
            if json_retries > 2:
                raise
            continue

        messages.append({"role": "assistant", "content": message.content})
        if message.stop_reason == "pause_turn":
            continue
        if message.stop_reason == "refusal":
            return "The reasoning model declined this task."
        tool_uses = [b for b in message.content if b.type == "tool_use"]
        if message.stop_reason != "tool_use" or not tool_uses:
            break
        results = await asyncio.gather(*(run_tool(b, allowed=_DEEP_READONLY) for b in tool_uses))
        for r in results:
            emit({"type": "activity_result", "id": r["tool_use_id"],
                  "ok": not r.get("is_error"), "summary": str(r["content"])[:240]})
        messages.append({"role": "user", "content": list(results)})

    if message is None:
        return "The reasoning model returned no answer."
    answer = "\n".join(b.text for b in message.content if b.type == "text").strip()
    if message.stop_reason == "max_tokens":
        answer += "\n\n(The answer was cut off at the length limit.)"
    elif message.stop_reason in ("tool_use", "pause_turn"):
        answer += "\n\n(The reasoning model ran out of steps before finishing.)"
    return answer or "The reasoning model returned no answer."


async def _run_tools_streaming(tool_uses):
    """Run tool calls concurrently, yielding progress events as they happen, then the results list last."""
    queue: asyncio.Queue = asyncio.Queue()
    task = asyncio.ensure_future(asyncio.gather(*(run_tool(b, queue.put_nowait) for b in tool_uses)))
    try:
        while not task.done():
            getter = asyncio.ensure_future(queue.get())
            done, _ = await asyncio.wait({task, getter}, return_when=asyncio.FIRST_COMPLETED)
            if getter in done:
                yield getter.result()
            else:
                getter.cancel()
        while not queue.empty():
            yield queue.get_nowait()
        yield list(task.result())
    finally:
        if not task.done():  # client went away mid-turn: stop the deep model too
            task.cancel()


async def chat_stream(session_id: str, user_text: str):
    lock = locks.setdefault(session_id, asyncio.Lock())
    async with lock:
        history = sessions.setdefault(session_id, [])
        # Append-only history keeps the prompt cache warm and thinking blocks valid.
        history.append({
            "role": "user",
            "content": f"{user_text}\n\n(Local time: {_local_time()})",
        })
        json_retries = 0
        iterations = 0
        try:
            while iterations < MAX_TURN_ITERATIONS:
                iterations += 1
                try:
                    async with client.messages.stream(
                        model=TALK_MODEL,
                        max_tokens=16000,
                        system=SYSTEM_PROMPT,
                        tools=TALK_TOOLS,
                        messages=history,
                        thinking={"type": "adaptive"},
                        output_config={"effort": TALK_EFFORT},
                        cache_control={"type": "ephemeral"},
                    ) as stream:
                        async for event in stream:
                            if event.type == "text":
                                yield sse({"type": "text", "delta": event.text})
                            elif event.type == "content_block_start":
                                block = event.content_block
                                if block.type in ("tool_use", "server_tool_use"):
                                    yield sse({"type": "tool", "id": block.id, "name": block.name})
                            elif event.type == "content_block_stop":
                                for payload in _activity_events(getattr(event, "content_block", None)):
                                    yield sse(payload)
                        message = await stream.get_final_message()
                    json_retries = 0
                except ValueError:
                    # Eagerly streamed tool input was unparseable; re-issue the turn (bounded).
                    json_retries += 1
                    if json_retries > 2:
                        raise
                    continue

                history.append({"role": "assistant", "content": message.content})

                if message.stop_reason == "pause_turn":
                    continue
                if message.stop_reason == "refusal":
                    yield sse({"type": "text", "delta": f" I'm afraid I can't help with that one, {USER_NAME}."})
                    break

                tool_uses = [b for b in message.content if b.type == "tool_use"]
                if message.stop_reason != "tool_use" or not tool_uses:
                    break

                results = []
                async for item in _run_tools_streaming(tool_uses):
                    if isinstance(item, list):
                        results = item
                    else:  # progress from the deep model (its searches, page reads, ...)
                        yield sse(item)
                for r in results:
                    yield sse({
                        "type": "activity_result", "id": r["tool_use_id"],
                        "ok": not r.get("is_error"), "summary": str(r["content"])[:240],
                    })
                history.append({"role": "user", "content": list(results)})
            yield sse({"type": "done"})
        except anthropic.AuthenticationError:
            yield sse({"type": "error", "message": "Anthropic API key is missing or invalid. Check ANTHROPIC_API_KEY in .env."})
        except anthropic.RateLimitError:
            yield sse({"type": "error", "message": "Rate limited by the Claude API. Try again in a moment."})
        except anthropic.APIStatusError as exc:
            yield sse({"type": "error", "message": f"Claude API error {exc.status_code}: {exc.message}"})
        except anthropic.APIConnectionError:
            yield sse({"type": "error", "message": "Could not reach the Claude API."})
        except Exception as exc:  # e.g. no credentials configured
            yield sse({"type": "error", "message": f"Internal error: {exc}"})
        finally:
            _repair_history(history)


def _activity_events(block) -> list[dict]:
    """Turn a finished content block into activity-panel events for the dashboard."""
    if block is None:
        return []
    btype = getattr(block, "type", None)
    if btype in ("tool_use", "server_tool_use"):
        inp = block.input if isinstance(block.input, dict) else {}
        return [{"type": "activity_input", "id": block.id, "name": block.name, "input": inp}]
    if btype == "web_search_tool_result":
        content = block.content
        if isinstance(content, list):  # success: list of results
            hits = [{"title": getattr(h, "title", ""), "url": getattr(h, "url", "")} for h in content[:5]]
            return [{"type": "activity_result", "id": block.tool_use_id, "ok": True,
                     "summary": f"{len(content)} results", "links": hits}]
        code = getattr(content, "error_code", "error")
        return [{"type": "activity_result", "id": block.tool_use_id, "ok": False, "summary": f"Search failed: {code}"}]
    if btype == "web_fetch_tool_result":
        content = block.content
        if getattr(content, "type", None) == "web_fetch_result":
            return [{"type": "activity_result", "id": block.tool_use_id, "ok": True,
                     "summary": "Page read", "links": [{"title": content.url, "url": content.url}]}]
        code = getattr(content, "error_code", "error")
        return [{"type": "activity_result", "id": block.tool_use_id, "ok": False, "summary": f"Fetch failed: {code}"}]
    return []


def _repair_history(history: list) -> None:
    """If a turn died mid-way, drop trailing entries so the next request is still valid."""
    while history:
        last = history[-1]
        if last["role"] == "assistant":
            blocks = last["content"]
            if any(getattr(b, "type", None) == "tool_use" for b in blocks):
                history.pop()  # tool_use with no tool_result
                continue
            return
        content = last["content"]
        if isinstance(content, list):  # dangling tool_result batch
            history.pop()
            continue
        history.pop()  # user text with no assistant reply
        return


@app.get("/")
async def index():
    return FileResponse(STATIC / "index.html")


@app.get("/api/health")
async def health():
    return {
        "talk_model": TALK_MODEL,
        "deep_model": DEEP_MODEL,
        "anthropic_key": bool(os.getenv("ANTHROPIC_API_KEY")),
        "elevenlabs_key": bool(ELEVEN_KEY),
        "voice_id": ELEVEN_VOICE,
    }


@app.post("/api/chat")
async def chat(body: ChatIn):
    if not body.message.strip():
        raise HTTPException(400, "Empty message")
    return StreamingResponse(
        chat_stream(body.session_id, body.message.strip()),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.post("/api/addressed")
async def addressed(body: AddressedIn):
    """Was this overheard sentence meant for DODI? Used when no wake word was said."""
    text = body.text.strip()
    if not text:
        return {"addressed": False}
    since = body.seconds_since_reply
    since_txt = "DODI has not spoken yet." if since is None else f"DODI last finished speaking {int(since)} seconds ago."
    prompt = (
        f"Recent conversation with DODI:\n{_recent_dialogue(sessions.get(body.session_id, []))}\n\n"
        f"{since_txt}\n\nOverheard sentence: \"{text}\"\n\nWas it said to DODI?"
    )
    try:
        resp = await client.messages.create(
            model=TALK_MODEL,
            max_tokens=2000,
            system=ADDRESSED_PROMPT,
            messages=[{"role": "user", "content": prompt}],
            output_config={"effort": "low", "format": {"type": "json_schema", "schema": ADDRESSED_SCHEMA}},
        )
        if resp.stop_reason == "refusal":
            return {"addressed": False}
        out = next((b.text for b in resp.content if b.type == "text"), "{}")
        return {"addressed": bool(json.loads(out).get("addressed"))}
    except (anthropic.APIError, json.JSONDecodeError) as exc:
        return {"addressed": False, "error": str(exc)[:200]}


@app.post("/api/stt-token")
async def stt_token():
    """Single-use token so the browser can stream mic audio to ElevenLabs Scribe directly."""
    if not ELEVEN_KEY:
        raise HTTPException(503, "ELEVENLABS_API_KEY not configured")
    resp = await http.post(
        "https://api.elevenlabs.io/v1/single-use-token/realtime_scribe",
        headers={"xi-api-key": ELEVEN_KEY},
    )
    if resp.status_code != 200:
        raise HTTPException(502, f"ElevenLabs token error {resp.status_code}: {resp.text[:300]}")
    return {"token": resp.json()["token"]}


@app.post("/api/reset")
async def reset(body: ChatIn):
    sessions.pop(body.session_id, None)
    return {"ok": True}


@app.post("/api/tts")
async def tts(body: TTSIn):
    text = body.text.strip()
    if not text:
        raise HTTPException(400, "Empty text")
    if not ELEVEN_KEY:
        raise HTTPException(503, "ELEVENLABS_API_KEY not configured")

    req = http.build_request(
        "POST",
        f"https://api.elevenlabs.io/v1/text-to-speech/{ELEVEN_VOICE}/stream",
        params={"output_format": "mp3_44100_128"},
        headers={"xi-api-key": ELEVEN_KEY, "Accept": "audio/mpeg"},
        json={
            "text": text[:2500],
            "model_id": ELEVEN_MODEL,
            "voice_settings": {"stability": 0.45, "similarity_boost": 0.8, "style": 0.1, "speed": 1.05},
        },
    )
    resp = await http.send(req, stream=True)
    if resp.status_code != 200:
        detail = (await resp.aread()).decode(errors="replace")[:300]
        await resp.aclose()
        raise HTTPException(502, f"ElevenLabs error {resp.status_code}: {detail}")

    async def audio():
        try:
            async for chunk in resp.aiter_bytes():
                yield chunk
        finally:
            await resp.aclose()

    return StreamingResponse(audio(), media_type="audio/mpeg")
