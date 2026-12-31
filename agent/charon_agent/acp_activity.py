"""A sub-agent's recorded work → AgentActivity entries, for the ACP backends."""
from __future__ import annotations

from typing import Any


def project_item(n: int, item: dict[str, Any]) -> list[dict[str, Any]]:
    """One child item → AgentActivity entries (lib/subagentActivity.ts)."""
    if item.get("type") == "text":
        return [{"id": f"{n}:0", "kind": "text", "at": item.get("at"), "content": item.get("content", "")}]
    name, inp = item.get("name") or "tool", item.get("input") or {}
    entry: dict[str, Any] = {"id": f"{n}:0", "kind": "tool", "at": item.get("at"), "name": name,
                             "toolId": item.get("toolId")}
    path = inp.get("file_path") or inp.get("path")
    if name == "Bash":
        entry.update(target=inp.get("description") or inp.get("command"), detail=inp.get("command"))
    elif name in ("Read", "Write", "Edit"):
        entry.update(target=path, file=path, operation="read" if name == "Read" else "write")
    elif name in ("Grep", "Glob", "LS"):
        entry.update(target=inp.get("pattern") or path, operation="search")
    elif name in ("WebFetch", "WebSearch"):
        entry.update(target=inp.get("url") or inp.get("query"))
    else:
        target = next((inp.get(k) for k in ("description", "command", "file_path", "path", "query", "url")
                       if isinstance(inp.get(k), str)), None)
        if target:
            entry["target"] = target
    out = [{k: v for k, v in entry.items() if v is not None}]
    if item.get("done"):
        out.append({"id": f"{n}:1", "kind": "tool_result", "at": item.get("finished_at"),
                    "toolId": item.get("toolId"), "content": item.get("result", ""),
                    "error": bool(item.get("error"))})
    return out
