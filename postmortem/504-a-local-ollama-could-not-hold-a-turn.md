# 504: A local Ollama model could not hold an Alma turn

2026-12-25 · X: @FreedomAIG · providers, turns

## What happened

Alma on Linux with a local Ollama, no graphics card. The first message
failed: the request had 17,545 tokens and Ollama gave 4,096. With a second
Ollama started by hand with 32k, the turn was cut off six times: four times
after 60 s without output, twice waiting for the first answer. The reply took
10 min 21 s in the end.

## Cause

Ollama loads a model with a context of 4,096 tokens on a computer with less
than 24 GB of graphics memory. An Alma turn is about 17,500 tokens before the
user has said much: the system prompt and the tools. Alma asks Ollama at its
OpenAI-compatible address, which takes no context size.

Ollama has two such addresses and they fail differently (0.40.26, measured
with qwen3:0.6b). `/v1/responses`, which an "OpenAI" provider uses, refuses:
"request (18419 tokens) exceeds the available context size (4096 tokens)".
`/v1/chat/completions`, which the "Ollama" provider uses, answers with status
200:

- a system prompt of about 9,500 tokens: 2,050 were read;
- a conversation of 9,064 tokens: 38 were read, the last message alone.

Both answers were wrong, and nothing said why.

The time limits were made for services on the internet, which send something
within seconds. A model on the user's own computer says nothing until it has
read the whole prompt.

## Fix

- Alma finds out whether an address on the user's own network is Ollama,
  llama.cpp, vLLM or LM Studio, by what the server says of itself.
- For Ollama it looks at the context the model is loaded with. A request that
  fits goes out as before. One that doesn't goes to Ollama's own /api/chat
  with a context that holds it, up to the model's limit, and with
  `truncate: false`, so nothing can be dropped quietly. The answer comes back
  in the shape the rest of Alma expects.
- An Ollama entered as an "OpenAI" provider, or as a custom one in the
  Responses format, is asked in chat form too.
- A request past the model's own limit is an error the turn knows: it
  compacts and tries again.
- The size asked for is kept while the model stays loaded, so a small request
  (a title) doesn't load the small context back.
- If the computer has no memory for the larger context, the request goes out
  as before.
- For any of the four servers the wait for the first answer is an hour, and
  the automatic silence limit no longer ends the turn. A limit the user set
  holds.

Checked against the real Ollama: the same kind of conversation is read whole
(9,567 tokens) and answered right, streamed and not, with a tool call, and a
request past the limit is refused by name. Then a whole Alma server, sent a
first message as the app does: 40,960 tokens of context and a right answer,
with either kind of provider.

## Lesson

A 200 is no proof that the model saw the request. The answer's own
`prompt_tokens` told it, and nothing compared that with what had been sent.

The first version of this fix passed every test and still failed the reporter's
way: the tests only knew the chat address. The first run of the whole server
showed it in four seconds. Run the whole thing the way the reporter did, before
calling it fixed.

## Not covered

- llama.cpp, vLLM and LM Studio get the time, not the context: their size is
  set when they start. They refuse a request that is too long, and that
  refusal is now recognised.
- A larger context needs more memory. A computer that can't hold it still
  gets the old behaviour, and only the log says so.
- Tried with one small model on one Mac, not on Windows or Linux.
