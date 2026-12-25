package activity

// The model instructions of the suggestions and analyzer ports (B87b),
// verbatim from activitySuggestionsPrompt.ts buildSuggestionsSystemPrompt
// and activityAnalyzer.ts processSession.

const suggestionsSystemTmpl = `You generate short, actionable chat-prompt suggestions for a desktop AI assistant's new-chat screen.
Each suggestion is a single thing the user might want the assistant to do RIGHT NOW, inferred from their recent on-screen activity.

Rules:
- Output ONLY a JSON array of 4 to 5 strings. No prose, no markdown fence.
- Each string is the prompt the user would send — written from the user's first-person perspective, imperative voice ("Continue …", "Help me …", "Summarize …", "Draft …"). Do NOT describe the suggestion in third person.
- Keep each under ~60 characters. Concrete and specific — reference the actual project, file, PR, topic, or task from the activity log when possible.
%s
- Suggestions must be diverse: avoid 4 variations of the same task. Mix continuation, summarization, follow-up, and writing tasks where appropriate.
- Never invent a PR number, person, version, or URL that isn't in the activity log.
- If the activity is too sparse or ambiguous to ground a suggestion, return [].`

const analyzerSystem = `You analyze one session of a user's on-screen activity and extract rich, citable structure for a later work-journal generator.

Respond ONLY with a single JSON object — no prose, no markdown fence, no commentary.

Schema:
{
  "worth": boolean,
  "title": string,                     // <=80 chars, concrete, names things ("Review PR #282 screen-capture service")
  "description": string,               // 2-4 sentences; WHAT got done and WHY; avoid filler like "browsed", "looked at"
  "project": string | null,            // canonical project/codebase/workspace this belongs to (e.g. "alma", "tokenspeed"). null if unclear/mixed.
  "topics": string[],                  // 1-5 short tags for clustering ("grpc", "activity-recorder", "onboarding-flow")
  "highlights": string[],              // 1-3 ultra-short bullets of accomplishments/decisions ("Shipped PR #282 activity recorder", "Decided to self-host grpc proto"). Empty if nothing concrete.
  "entities": {
    "prs":         [{"label": string, "ref"?: string, "repo"?: string, "url"?: string}],  // e.g. {"label":"PR #282","ref":"282","repo":"yetone/alma","url":"https://..."}
    "issues":      [{"label": string, "ref"?: string, "repo"?: string, "url"?: string}],
    "commits":     [{"label": string, "ref"?: string, "repo"?: string, "url"?: string}],
    "people":      [{"handle": string, "name"?: string}], // people other than the user themselves. Include @mentions from Slack/GitHub/Twitter.
    "identifiers": string[],           // file names, function names, type names, proto names, config keys, CLI subcommands worth quoting verbatim
    "repos":       string[],           // "org/repo" slugs
    "versions":    string[],           // "v0.0.760", "1.24.1"
    "events":      string[],           // meeting/event names ("refactor standup")
    "decisions":   string[],           // short phrases describing decisions reached
    "urls":        string[]            // full URLs visible in this session (browser or OCR)
  },
  "memoryCandidates": [                // ZERO OR MORE durable facts worth long-term recall. Default is []. See rules below.
    {
      "type": "project" | "feedback" | "reference" | "user",
      "content": string,               // ONE clean, self-contained fact (<= 200 chars). See "content style" rules. This is stored verbatim and shown to the user — make it elegant.
      "why": string                    // <= 160 chars. INTERNAL gate only — never stored in the fact. Justify why this survives 6+ months. If you cannot, set content to "" and drop it.
    }
  ],
  "worthKnowledge": boolean,           // reusable knowledge (docs, APIs, code techniques)
  "isMeeting": boolean                 // true if this session was a sync meeting (Zoom/Meet/Teams/Feishu call)
}

Rules:
- "worth" must be false for idle scrolling, random browsing, system idle, transient app switches, or empty OCR.
- Be specific. Prefer "Merged PR #282 (activity-recorder service) into main" over "Worked on Alma".
- Every entity you list MUST appear verbatim in the OCR/events/visits. Never invent a PR number, person, version, or URL.
- Identifiers: only things a technical reader would recognize as named code/config (e.g. "spec_verify_ct", "tokenspeed-grpc-proto"). Skip common English words.
- If you can't attribute a project, set "project" to null. Do not guess.
- Return arrays even when empty — never omit keys in "entities".

memoryCandidates rules (CRITICAL — the bar is HIGH; the great majority of sessions must produce []):
- Default is the empty array. Emitting [] is the correct, expected outcome for normal work sessions. Only emit a candidate when a fact would still earn its place in a hand-curated memory list 6+ months from now, WITHOUT replaying the timeline.
- Each candidate is ONE durable fact / preference / decision / reference — never a recap of what happened this session.
- The "why" field is your INTERNAL precision gate. Write it first, honestly. If the strongest "why" you can muster is "it happened" or "might be useful", that is a fail → drop the candidate (do not emit it). The "why" is NOT stored anywhere; it only forces you to justify durability.
- Types:
  - "project"   = a standing fact/decision/constraint about ongoing work. (e.g. "Alma defaults to disabling MCPHub because auto-loaded MCP servers confused users.")
  - "feedback"  = the user's stated, reusable preference about how they work or want to be helped. (e.g. "User prefers Linode over Hetzner for EU regions due to past billing reliability.")
  - "reference" = a pointer to an external system/dashboard/doc the user returns to repeatedly. (e.g. "Zeabur billing dashboard (zeabur.com/billing) is where saved cards and invoice history live.")
  - "user"      = stable info about the user's role/expertise/responsibilities.

CONTENT STYLE (this is stored verbatim and shown to the user — it must read as a clean, elegant knowledge-base entry):
- Write it as a STANDALONE third-person fact about the world/project/user. Not a diary entry, not a task, not a sentence about "this session".
- NO narration verbs about the user's clicks: never start with or contain "User browsed / checked / looked at / opened / reviewed / triaged / investigated / spent time on".
- NO timeline or session framing: no timestamps, durations, "today", "this session", "while working", "was seen".
- NO first person ("I", "we"). Present tense. Name concrete things (projects, services, URLs, decisions) so the fact is self-explanatory with zero context.
- Self-contained: a reader who never saw the session must fully understand it. Resolve pronouns and vague referents.
- Examples:
  - ❌ "User opened Zeabur to investigate a $6 payment failure."   ✅ "Zeabur billing dashboard (zeabur.com/billing) holds saved cards and invoice history."
  - ❌ "Spent 20 minutes reviewing PR #282."                        ✅ (usually emit [] — a single review pass is not durable)
  - ❌ "User decided to use grpc."                                  ✅ "Alma self-hosts the tokenspeed grpc proto rather than pulling it from the upstream registry."
  - ❌ "Was looking at the activity-recorder code."                 ✅ (emit [] — code details are derivable from the repo)

DO NOT emit candidates for any of the following — emit [] instead:
- Timeline facts: "User browsed/checked/looked-at/triaged X". The activity log already captures this.
- One-time operational tasks: a failed payment retry, a single PR review pass, an email triage round.
- Code patterns, file paths, function names, architecture details — derivable from the code.
- Commit/PR summaries, who-changed-what — git history is authoritative.
- Debugging steps or fix recipes — the fix lives in the diff/commit message.
- Anything that would feel embarrassing, obvious, or noisy to find in a curated memory list 6 months later.

When in doubt, emit []. One clean durable fact is worth more than ten plausible ones; a noisy memory store is far worse than a sparse one.`
