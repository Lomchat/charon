# Automation API

A program on your side — a script, a bot — can drive sessions with
`Authorization: Bearer $CHARON_API_TOKEN` ([configuration](./server.md)). The
token only opens the routes below; treat it like an SSH key to every machine.

| Route | |
| --- | --- |
| `GET /api/sessions` · `POST /api/sessions` | list, create |
| `GET /api/sessions/<id>` | a session and its messages |
| `POST /api/sessions/<id>/input` | send a message (`{content}`), or `{type: "interrupt"}` |
| `POST /api/sessions/<id>/ask` | send a message **and stream its answer** |
| `POST /api/sessions/<id>/sleep` · `effort` · `endpoint` · `archive` · `hidden` · `force-stop` | |
| `GET /api/sessions/<id>/endpoint` | the session's custom connection |
| `GET /api/accounts` · `GET /api/custom-endpoints` | accounts, custom connections |
| `GET /api/<claude\|codex\|antigravity\|cursor>/models` | a provider's models |

Any other route, a missing or a wrong token answers `401`.

## Streaming an answer: `POST /api/sessions/<id>/ask`

Body: `{"content": "…", "clientMessageId": "optional-id"}`. The answer comes
back as [Server-Sent Events](https://html.spec.whatwg.org/multipage/server-sent-events.html):

```
event: accepted
data: {"clientMessageId":"…","rowId":812}

event: text
data: {"delta":"TCP is a"}

event: text
data: {"delta":" reliable transport protocol…"}

event: done
data: {"status":"completed","text":"TCP is a reliable…","final":"TCP is a reliable…"}
```

- **`text`**: append `delta`. That is all a client has to do.
- **`reset`** `{text}`: rare — replace everything you hold with `text` (Claude
  abandoned the start of an answer: a retried request, an interrupt).
- **`done`**: the end; the stream closes. `text` is the whole answer of the
  turn (its messages joined by a blank line), `final` its last message — the
  answer proper. Both match what the session stores. `status` is `completed`,
  `interrupted`, `error`, `ended` (the session stopped mid-turn) or `timeout`
  (after an hour; the turn goes on).
- A `: ping` comment every 15 s keeps proxies from closing a quiet stream.

Claude's text arrives as it is written (word by word with agent ≥ 0.185.0,
or message by message when **Settings → Claude → Live text** is off); Codex,
Grok Build and Antigravity stream as they always do. Thinking and tool calls are
not sent.

Errors before the stream starts are plain HTTP:

- `400` — invalid JSON, `content` missing or not a string, bad `clientMessageId`;
- `401` — missing or wrong token;
- `404` — no such session;
- `409 {"error":"busy"}` — the session is working, compacting, has messages
  waiting or another `ask` open: this message would not get a turn of its own.
  Retry later;
- `409 {"error":"already sent"}` — this `clientMessageId` was just sent;
- `500 {"error":"…"}` — the message could not be delivered (machine
  unreachable…).

Leaving the stream early does not stop the session. A stream that ends
without `done` lost its connection (a restart, the network): read the answer
in `GET /api/sessions/<id>` rather than asking again, which would send the
message twice.

```bash
curl -N -H "Authorization: Bearer $CHARON_API_TOKEN" -H 'content-type: application/json' \
  -d '{"content":"Summarise the README"}' "$CHARON_URL/api/sessions/$SESSION/ask"
```

```python
import json, os, sys, requests

r = requests.post(f"{os.environ['CHARON_URL']}/api/sessions/{sys.argv[1]}/ask",
                  headers={"Authorization": f"Bearer {os.environ['CHARON_API_TOKEN']}"},
                  json={"content": sys.argv[2]}, stream=True)
r.raise_for_status()
event, text = None, ""
for line in r.iter_lines(decode_unicode=True):
    if line.startswith("event: "):
        event = line[7:]
    elif line.startswith("data: "):
        data = json.loads(line[6:])
        if event == "text":
            text += data["delta"]; print(data["delta"], end="", flush=True)
        elif event == "reset":
            text = data["text"]; print("\n[revised]\n" + text, end="", flush=True)
        elif event == "done":
            print(); break
else:   # no `done`: the connection was lost — the answer is in GET /api/sessions/<id>
    print("\n[connection lost]", file=sys.stderr)
```
