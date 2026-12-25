package discordbridge

import (
	"context"
	"errors"
	"os"
	"strings"
	"time"

	"github.com/yetone/alma/server-go/internal/chanops"
	"github.com/yetone/alma/server-go/internal/jsonx"
)

// G20: the calls a turn made into its bot in Node (DiscordBridge.goBridgeCall)
// that Go now answers itself (server-go/PLAN.md G20).
//
//	threads  workspace (getWorkspaceIdForChannel), create-thread, update-thread
//	log      chat-log (appendChatLog), inbound (its log line)
//	signals  commitment (detectCommitment)
//	media    media, when sendReplyMedia would send nothing (no voice, no
//	         file path, no image part, no tool-result file)
//
// Each group has a kill switch (Go's env), and each follows nodeChannel().
const (
	EnvNodeThreads = "ALMA_NODE_DC_THREADS"
	EnvNodeLog     = "ALMA_NODE_DC_LOG"
	EnvNodeSignals = "ALMA_NODE_DC_SIGNALS"
	EnvNodeMedia   = "ALMA_NODE_DC_MEDIA"
)

// nodeChannel is the channel-wide switch: the bot's turns (and so these
// calls) stay with Node.
func nodeChannel() bool {
	return os.Getenv("ALMA_NODE_CHANNEL_DISCORD") == "1" || os.Getenv("ALMA_NODE_GEN_OWNER") == "1" || os.Getenv("ALMA_NODE_GEN_REGISTRY") == "1"
}

func inGo(env string) bool { return !nodeChannel() && os.Getenv(env) != "1" }

func (b *Bot) opCtx() (context.Context, context.CancelFunc) {
	return context.WithTimeout(b.ctx, 30*time.Second)
}

// workspace is the 'workspace' call's workspaceId.
func (b *Bot) workspace(channelID string) (any, error) {
	if inGo(EnvNodeThreads) {
		if db, err := b.db(); err == nil {
			ctx, cancel := b.opCtx()
			id, err := chanops.Workspace(ctx, db, b.settings(), b.s.cfg.DataDir, "discord", channelID)
			cancel()
			if err == nil {
				return id, nil
			}
		}
	}
	ws, err := b.call("workspace", obj("channelId", channelID))
	if err != nil {
		return nil, err
	}
	return get(ws, "workspaceId"), nil
}

// updateThread is the 'update-thread' call (title or workspaceId).
func (b *Bot) updateThread(threadID, key, value string) error {
	if inGo(EnvNodeThreads) {
		if db, err := b.db(); err == nil {
			ctx, cancel := b.opCtx()
			err := chanops.UpdateThread(ctx, db, threadID, key, value)
			cancel()
			if !errors.Is(err, chanops.ErrNode) {
				return err
			}
		}
	}
	_, err := b.call("update-thread", obj("threadId", threadID, key, value))
	return err
}

// chatLog is the 'chat-log' call.
func (b *Bot) chatLog(channelID, from, text string, isBot bool) error {
	if inGo(EnvNodeLog) {
		chanops.ChatLog("discord", channelID, from, text, isBot, "["+from+" (BOT)]", time.Now(), "")
		return nil
	}
	_, err := b.call("chat-log", obj("channelId", channelID, "from", from, "text", text, "isBot", isBot))
	return err
}

// inbound writes an inbound message's chat log line (the 'inbound' call).
func (b *Bot) inbound(m inboundMessage) error {
	if inGo(EnvNodeLog) {
		from := m.username
		if from == "" {
			from = m.userID
		}
		chanops.ChatLog("discord", m.channelID, from, m.text, false, "", time.Now(), m.userMessageID)
		return nil
	}
	_, err := b.call("inbound", obj("channelId", m.channelID, "userId", m.userID, "text", m.text, "username", optStr(m.username), "userMessageId", optStr(m.userMessageID), "isGuild", m.isGuild))
	return err
}

// commitmentPrompt is discord-bridge.ts detectCommitment's, verbatim.
const commitmentPrompt = `Analyze this chat message and determine if it contains a COMMITMENT or PROMISE to perform an action that requires using tools/commands (like writing files, running commands, searching, fetching data, etc.).

A commitment means the speaker said they WILL DO something concrete (not just chatting/discussing). Examples:
- "我现在就去写" → YES (promised to write something)
- "I'll look that up for you" → YES (promised to search)
- "Let me handle that" → YES (promised to do something)
- "好的我知道了" → NO (just acknowledging)
- "That's interesting" → NO (just chatting)

Message to analyze:
"%s"

Reply with ONLY "YES" or "NO". Nothing else.`

// commitment is detectCommitment(responseText).
func (b *Bot) commitment(responseText string) bool {
	if inGo(EnvNodeSignals) {
		if excerpt, ok := chanops.Cut16(responseText, 300); ok {
			if db, err := b.db(); err == nil {
				yes, err := chanops.YesNo(b.ctx, db, b.s.cfg.Gen, strings.Replace(commitmentPrompt, "%s", excerpt, 1))
				if !errors.Is(err, chanops.ErrNode) {
					return yes
				}
			}
		}
	}
	v, err := b.call("commitment", obj("text", responseText))
	return err == nil && v == true
}

// mediaNone is whether sendReplyMedia sends nothing for this reply: no
// voice (tts.auto off, or a text reply to a text message), no file path,
// no image part in the assistant message, no tool-result file.
func (b *Bot) mediaNone(g *gen, threadID, assistantMessageID, cleanedText string, filePaths []any) bool {
	if !inGo(EnvNodeMedia) || len(filePaths) > 0 {
		return false
	}
	if cleanedText != "" && voiceDecision(b.settings(), g.isVoiceMessage) != false {
		return false
	}
	db, err := b.db()
	if err != nil {
		return false
	}
	ctx, cancel := b.opCtx()
	defer cancel()
	msg, err := chanops.AssistantMessage(ctx, db, threadID, assistantMessageID)
	if err != nil {
		return false
	}
	if msg != nil {
		ps, _ := msg.Val("parts").([]any)
		for _, p := range ps {
			if !jsonx.Truthy(get(p, "parentToolCallId")) && get(p, "type") == "file" {
				return false
			}
		}
	}
	files, err := chanops.ToolResultFilesFor(ctx, db, threadID, assistantMessageID, nil)
	return err == nil && len(files) == 0
}

// voiceDecision is tts-utils.ts shouldSendVoiceReply(isVoiceInput):
// true, false or "smart".
func voiceDecision(settings *jsonx.Object, isVoiceInput bool) any {
	switch get(settings, "tts", "auto") {
	case "always":
		return true
	case "off":
		return false
	case "inbound":
		return isVoiceInput
	case "smart":
		return "smart"
	}
	return isVoiceInput
}
