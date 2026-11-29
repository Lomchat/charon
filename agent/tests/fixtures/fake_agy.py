"""A fake `agy acp` for tests: the ACP shapes measured against agy 1.5.

Script per prompt text:
  "tool"  → one `run_command` that asks permission, then text, end_turn
  "slow"  → streams, waits up to 3 s for a second prompt (a steer); when one
            arrives the FIRST prompt answers end_turn at once without usage
            and the run continues under the newest one, as agy does
  other   → echoes the text back, end_turn
"""
import json
import sys
import threading

lock = threading.Lock()
state = {"id": 1000, "waiting": {}, "steer": threading.Event(), "open": []}


def send(obj):
    with lock:
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()


def update(sid, u):
    send({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": u}})


def text(sid, t):
    update(sid, {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": t}})


def ask(method, params):
    with lock:
        state["id"] += 1
        rid = state["id"]
    ev = threading.Event()
    state["waiting"][rid] = [ev, None]
    send({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})
    ev.wait(10)
    return state["waiting"].pop(rid)[1]


USAGE = {"inputTokens": 10, "outputTokens": 5, "cachedReadTokens": 2, "cachedWriteTokens": 0}
CONFIG = [{"id": "model", "type": "select", "currentValue": "m-one",
           "options": [{"value": "m-one", "name": "M One"}, {"value": "m-two", "name": "M Two"}]},
          {"id": "thought_level", "type": "select", "currentValue": "high",
           "options": [{"value": "low", "name": "Low"}, {"value": "high", "name": "High"}]},
          {"id": "mode", "type": "select", "currentValue": "default",
           "options": [{"value": "default"}, {"value": "accept-edits"}, {"value": "plan"}]}]


def prompt(rid, sid, words):
    if words == "tool":
        call = {"toolCallId": "call_1", "name": "run_command", "kind": "execute", "title": "ls",
                "args": {"CommandLine": "ls"}, "status": "pending"}
        update(sid, {"sessionUpdate": "tool_call", **call})
        out = ask("session/request_permission", {"sessionId": sid, "toolCall": call, "options": [
            {"optionId": "allow", "name": "Allow", "kind": "allow_once"},
            {"optionId": "deny", "name": "Deny", "kind": "reject_once"}]})
        allowed = (out or {}).get("outcome", {}).get("optionId") == "allow"
        update(sid, {"sessionUpdate": "tool_call_update", **call, "status": "completed" if allowed else "failed",
                     "rawOutput": {"output": "Created At: x\nCompleted At: y\nCommand exited with code 0.\n\n"
                                             "Command output:\nfile.txt\r\n" if allowed else ""}})
        text(sid, "allowed" if allowed else "denied")
    elif words == "slow":
        text(sid, "working")
        state["open"].append(rid)
        if state["steer"].wait(3):
            send({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": "end_turn"}})
            return
        text(sid, " done")
    else:
        if state["open"]:
            # agy answers the steered prompt FIRST, then runs on.
            state["steer"].set()
            threading.Event().wait(0.3)
            text(sid, " steered:" + words)
            send({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": "end_turn", "usage": USAGE}})
            return
        text(sid, "echo:" + words)
    send({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": "end_turn", "usage": USAGE}})


for line in sys.stdin:
    msg = json.loads(line)
    method, rid, p = msg.get("method"), msg.get("id"), msg.get("params") or {}
    if method is None:
        entry = state["waiting"].get(rid)
        if entry:
            entry[1] = msg.get("result")
            entry[0].set()
        continue
    if method == "initialize":
        send({"jsonrpc": "2.0", "id": rid, "result": {"protocolVersion": 1, "agentCapabilities": {}}})
    elif method == "authenticate":
        send({"jsonrpc": "2.0", "id": rid, "result": {}})
    elif method in ("session/new", "session/resume"):
        send({"jsonrpc": "2.0", "id": rid, "result": {"sessionId": p.get("sessionId") or "native-1",
                                                     "configOptions": CONFIG, "models": {"availableModels": []}}})
    elif method == "session/set_config_option":
        for opt in CONFIG:
            if opt["id"] == p.get("configId"):
                opt["currentValue"] = p.get("value")
        send({"jsonrpc": "2.0", "id": rid, "result": {"configOptions": CONFIG}})
    elif method == "session/prompt":
        words = p["prompt"][0]["text"]
        threading.Thread(target=prompt, args=(rid, p["sessionId"], words), daemon=True).start()
    elif rid is not None:
        send({"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": "unsupported"}})
