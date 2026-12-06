"""Local tools JARVIS can call. Each tool = schema + async handler."""

import json
import os
import platform
import shutil
import time
import webbrowser
from datetime import datetime
from pathlib import Path

MEMORY_FILE = Path(__file__).parent / "data" / "memory.json"


def _load_memories() -> list[dict]:
    try:
        return json.loads(MEMORY_FILE.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return []


def _save_memories(memories: list[dict]) -> None:
    MEMORY_FILE.parent.mkdir(parents=True, exist_ok=True)
    MEMORY_FILE.write_text(json.dumps(memories, indent=2))


async def get_current_time(_: dict) -> str:
    now = datetime.now().astimezone()
    return now.strftime("%A, %d %B %Y, %H:%M:%S %Z")


async def get_system_status(_: dict) -> str:
    status = {"host": platform.node(), "os": f"{platform.system()} {platform.release()}"}
    try:
        load1, load5, load15 = os.getloadavg()
        status["load_avg"] = [round(load1, 2), round(load5, 2), round(load15, 2)]
        status["cpu_count"] = os.cpu_count()
    except OSError:
        pass
    try:
        meminfo = {}
        for line in Path("/proc/meminfo").read_text().splitlines():
            key, val = line.split(":", 1)
            meminfo[key] = int(val.split()[0])  # kB
        total, avail = meminfo["MemTotal"], meminfo["MemAvailable"]
        status["memory_used_pct"] = round(100 * (total - avail) / total, 1)
        status["memory_total_gb"] = round(total / 1024 / 1024, 1)
    except (OSError, KeyError, ValueError):
        pass
    try:
        uptime_s = float(Path("/proc/uptime").read_text().split()[0])
        status["uptime_hours"] = round(uptime_s / 3600, 1)
    except (OSError, ValueError):
        pass
    disk = shutil.disk_usage("/")
    status["disk_used_pct"] = round(100 * disk.used / disk.total, 1)
    status["disk_free_gb"] = round(disk.free / 1024**3, 1)
    return json.dumps(status)


async def remember(args: dict) -> str:
    fact = str(args.get("fact", "")).strip()
    if not fact:
        return "Nothing to remember."
    memories = _load_memories()
    memories.append({"fact": fact, "saved_at": time.strftime("%Y-%m-%d %H:%M")})
    _save_memories(memories)
    return f"Stored. {len(memories)} memories total."


async def recall_memories(_: dict) -> str:
    memories = _load_memories()
    if not memories:
        return "No stored memories."
    return "\n".join(f"- {m['fact']} (saved {m['saved_at']})" for m in memories)


async def open_website(args: dict) -> str:
    url = str(args.get("url", "")).strip()
    if not url.startswith(("http://", "https://")):
        return "Refused: only http(s) URLs can be opened."
    ok = webbrowser.open_new_tab(url)
    return f"Opened {url}" if ok else f"Could not open a browser for {url}"


TOOLS = [
    {
        "name": "get_current_time",
        "description": "Get the current local date and time on the user's machine.",
        "input_schema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "get_system_status",
        "description": "Get diagnostics for the user's computer: CPU load, memory use, disk use, uptime.",
        "input_schema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "remember",
        "description": "Save a fact about the user or their preferences to long-term memory, so it persists across sessions. Use when the user asks you to remember something or shares a lasting preference.",
        "input_schema": {
            "type": "object",
            "properties": {"fact": {"type": "string", "description": "The fact to store, phrased as a standalone sentence."}},
            "required": ["fact"],
            "additionalProperties": False,
        },
    },
    {
        "name": "recall_memories",
        "description": "Read everything stored in long-term memory about the user. Use when personal context would help answer.",
        "input_schema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "open_website",
        "description": "Open a URL in a new browser tab on the user's computer.",
        "input_schema": {
            "type": "object",
            "properties": {"url": {"type": "string", "description": "Full http(s) URL."}},
            "required": ["url"],
            "additionalProperties": False,
        },
    },
]

# Small inputs, but the stream is per-token, so let tool inputs stream too.
for _tool in TOOLS:
    _tool["eager_input_streaming"] = True

HANDLERS = {
    "get_current_time": get_current_time,
    "get_system_status": get_system_status,
    "remember": remember,
    "recall_memories": recall_memories,
    "open_website": open_website,
}

REQUIRED = {t["name"]: t["input_schema"].get("required", []) for t in TOOLS}


def validate_input(name: str, args) -> str | None:
    """Return an error string if the (eagerly streamed) input is unusable."""
    if not isinstance(args, dict):
        return "Tool input was not a JSON object."
    missing = [k for k in REQUIRED.get(name, []) if not isinstance(args.get(k), str) or not args[k].strip()]
    return f"Missing required field(s): {', '.join(missing)}" if missing else None
