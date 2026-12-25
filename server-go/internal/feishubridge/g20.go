package feishubridge

import (
	"context"
	"errors"
	"os"
	"time"

	"github.com/yetone/alma/server-go/internal/chanops"
)

// G20: the calls a turn made into its bot in Node (FeishuBridge.goBridgeCall)
// that Go now answers itself (server-go/PLAN.md G20).
//
//	threads  workspace (getWorkspaceIdForChannel(platform)), create-thread,
//	         update-thread
//	log      chat-log (appendChatLog), inbound (its log line),
//	         tool-result-files when the tool results name no file to send
//
// Each group has a kill switch (Go's env), and each follows nodeChannel().
const (
	EnvNodeThreads = "ALMA_NODE_FS_THREADS"
	EnvNodeLog     = "ALMA_NODE_FS_LOG"
)

// nodeChannel is the channel-wide switch: the bot's turns (and so these
// calls) stay with Node.
func nodeChannel() bool {
	return os.Getenv("ALMA_NODE_CHANNEL_FEISHU") == "1" || os.Getenv("ALMA_NODE_GEN_OWNER") == "1" || os.Getenv("ALMA_NODE_GEN_REGISTRY") == "1"
}

func inGo(env string) bool { return !nodeChannel() && os.Getenv(env) != "1" }

func (b *Bot) opCtx() (context.Context, context.CancelFunc) {
	return context.WithTimeout(b.ctx, 30*time.Second)
}

// workspace is the 'workspace' call's workspaceId.
func (b *Bot) workspace(chatID string) (any, error) {
	if inGo(EnvNodeThreads) {
		if db, err := b.db(); err == nil {
			ctx, cancel := b.opCtx()
			id, err := chanops.Workspace(ctx, db, b.settings(), b.s.cfg.DataDir, b.platform, chatID)
			cancel()
			if err == nil {
				return id, nil
			}
		}
	}
	ws, err := b.call("workspace", obj("chatId", chatID))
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

// chatLog is the 'chat-log' call (the file is feishu_… for Lark too).
func (b *Bot) chatLog(chatID, from, text string, isBot bool) error {
	if inGo(EnvNodeLog) {
		chanops.ChatLog("feishu", chatID, from, text, isBot, "[Alma]", time.Now(), "")
		return nil
	}
	_, err := b.call("chat-log", obj("chatId", chatID, "from", from, "text", text, "isBot", isBot))
	return err
}

// inbound writes an inbound message's chat log line (the 'inbound' call).
func (b *Bot) inbound(m inboundMessage) error {
	if b.owned || inGo(EnvNodeLog) {
		from := m.username
		if from == "" {
			from = m.userID
		}
		chanops.ChatLog("feishu", m.chatID, from, m.text, false, "[Alma]", time.Now(), m.userMessageID)
		return nil
	}
	_, err := b.call("inbound", obj("chatId", m.chatID, "userId", m.userID, "text", m.text, "username", optStr(m.username), "userMessageId", optStr(m.userMessageID), "isGroup", m.isGroup))
	return err
}

// toolResultFiles is the 'tool-result-files' call, made only when the
// tool results name a file to send.
func (b *Bot) toolResultFiles(chatID, threadID, assistantMessageID string, sent []string, replyTo string) error {
	if b.owned && b.ownedToolResultFiles(chatID, threadID, assistantMessageID, sent, replyTo) {
		return nil
	}
	if inGo(EnvNodeLog) {
		if db, err := b.db(); err == nil {
			already := map[string]bool{}
			for _, s := range sent {
				already[s] = true
			}
			ctx, cancel := b.opCtx()
			files, err := chanops.ToolResultFilesFor(ctx, db, threadID, assistantMessageID, already)
			cancel()
			if err == nil && len(files) == 0 {
				return nil
			}
		}
	}
	list := make([]any, 0, len(sent))
	for _, s := range sent {
		list = append(list, s)
	}
	args := obj("chatId", chatID, "threadId", threadID, "alreadySent", list, "replyTo", optStr(replyTo))
	if assistantMessageID != "" {
		args.Set("assistantMessageId", assistantMessageID)
	}
	_, err := b.call("tool-result-files", args)
	return err
}
