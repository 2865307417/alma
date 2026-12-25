package discordbridge

import (
	"context"
	"encoding/base64"
	"errors"
	"math"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/yetone/alma/server-go/internal/chanops"
	"github.com/yetone/alma/server-go/internal/discord"
	"github.com/yetone/alma/server-go/internal/jsonx"
	"github.com/yetone/alma/server-go/internal/msgindex"
	"github.com/yetone/alma/server-go/internal/msgtree"
)

// G21b: the whole Discord bot runs in Go. server.ts makes no
// DiscordBridge (initializeDiscordBot returns at once); this package
// holds the bridge's lifecycle (initializeDiscordBot, restartDiscordBot,
// the health check), and its DiscordBot is discord.Owned — the gateway
// client, its caches and the sends — with DiscordBot's message intake,
// edits, interactions and group patrol state here (ownedmsg.go).
//
// What still needs Node's process (G21c: the model menu's components, the
// voice/media replies, the fallback image) the brain
// asks of a headless DiscordBridge Node makes for the id "go-discord"
// (discord-wire setGoDiscordFallback); its bot is a proxy whose calls come
// back here as op 'bot'.
//
// Every G20/G20c switch, ALMA_NODE_DC_GATEWAY and nodeChannel() keep the
// bot in Node.
const (
	EnvBot         = "ALMA_GO_DISCORD_BOT"
	EnvNodeGateway = "ALMA_NODE_DC_GATEWAY"
)

// BotInGo is whether the bot can be Go's: the brain is (Enabled), and so
// is every one of its parts.
func BotInGo() bool {
	if !Enabled() {
		return false
	}
	for _, env := range []string{EnvNodeThreads, EnvNodeLog, EnvNodeSignals, EnvNodeMedia, EnvNodeLedger, EnvNodeSend, EnvNodeInput, EnvNodeGateway} {
		if !inGo(env) {
			return false
		}
	}
	return true
}

// ownedBridge is this.discordBridge when Go holds it.
type ownedBridge struct {
	life sync.Mutex // restartDiscordBot's chain: one lifecycle step at a time

	mu      sync.Mutex
	present bool // this.discordBridge is set
	bot     *Bot
	health  chan struct{}
}

// ownConf is DiscordBot's filters (the bridge's settings).
type ownConf struct {
	guilds, channels  map[string]bool
	replyToMentions   bool
	ignoreNonMentions bool
}

// BotInGo reports whether the bot is Go's (fixed at startup).
func (s *Service) BotInGo() bool { return s.cfg.BotInGo && s.cfg.Discord != nil }

// Boot is the boot's initializeDiscordBot.
func (s *Service) Boot() {
	if !s.BotInGo() {
		return
	}
	go func() {
		s.own.life.Lock()
		defer s.own.life.Unlock()
		s.initialize()
	}()
}

// SettingsWritten is restartSettingsDependents' Discord line: a changed
// discord section restarts the bot.
func (s *Service) SettingsWritten(previous, current *jsonx.Object) {
	if !s.BotInGo() || current == nil {
		return
	}
	var prev any
	if previous != nil {
		prev = previous.Val("discord")
	}
	cur := current.Val("discord")
	if jsonx.Truthy(cur) && jsonx.MarshalString(prev) != jsonx.MarshalString(cur) {
		s.Restart()
	}
}

// Restart is restartDiscordBot: stop, then initialize, after any step
// already running (fire-and-forget, as Node's callers treat it).
func (s *Service) Restart() {
	if !s.BotInGo() {
		return
	}
	go func() {
		s.own.life.Lock()
		defer s.own.life.Unlock()
		s.stopBridge()
		s.initialize()
	}()
}

// idList is the settings' allowedGuildIds / allowedChannelIds: an array,
// or a JSON array in a string; the ids a Set.has(string) can match.
func idList(v any) map[string]bool {
	out := map[string]bool{}
	if s, ok := v.(string); ok {
		p, err := jsonx.Parse([]byte(s))
		if err != nil {
			return out
		}
		v = p
	}
	a, _ := v.([]any)
	for _, x := range a {
		if s, ok := x.(string); ok {
			out[s] = true
		}
	}
	return out
}

// initialize is initializeDiscordBot + DiscordBridge.start (life held).
func (s *Service) initialize() {
	o := &s.own
	s.mu.Lock()
	closed := s.closed
	s.mu.Unlock()
	o.mu.Lock()
	present := o.present
	o.mu.Unlock()
	if closed || present || s.cfg.Settings == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	st, err := s.cfg.Settings(ctx)
	cancel()
	if err != nil || st == nil {
		return
	}
	d := get(st, "discord")
	token, _ := get(d, "botToken").(string)
	if !jsonx.Truthy(get(d, "enabled")) || token == "" {
		return
	}
	b := s.prepare(newBot(s, discord.OwnedID))
	b.oc = ownConf{
		guilds:            idList(get(d, "allowedGuildIds")),
		channels:          idList(get(d, "allowedChannelIds")),
		replyToMentions:   jsonx.Truthy(get(d, "replyToMentions")),
		ignoreNonMentions: jsonx.Truthy(get(d, "ignoreNonMentionMessages")),
	}
	b.in = newIntake()
	b.own = s.cfg.Discord.NewOwned(token, discord.OwnHooks{
		Message:     b.onMessage,
		Edit:        b.onEdit,
		Interaction: b.onInteraction,
		Record:      b.record,
	})
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	old := s.bots[b.id]
	s.bots[b.id] = b
	s.mu.Unlock()
	if old != nil {
		old.stop()
	}
	o.mu.Lock()
	o.present, o.bot = true, b
	o.mu.Unlock()
	// connectWebSocket, then bot.start() — not awaited by its callers: a
	// stop may land while the bot is still logging in, as in Node.
	b.start()
	go func() {
		s.cfg.Logf("[DiscordBot] Starting...")
		if err := b.own.Start(b.ctx); err != nil {
			s.cfg.Logf("[DiscordBot] Failed to start: %s", err.Error())
			return
		}
		if s.startBridgeHealth(b) {
			s.cfg.Logf("[DiscordBridge] Started")
		}
	}()
}

// stopBridge is DiscordBridge.stop and the field cleared (life held).
func (s *Service) stopBridge() {
	o := &s.own
	o.mu.Lock()
	present, b := o.present, o.bot
	o.present, o.bot = false, nil
	if o.health != nil {
		close(o.health)
		o.health = nil
	}
	o.mu.Unlock()
	if !present || b == nil {
		return
	}
	s.mu.Lock()
	if s.bots[b.id] == b {
		delete(s.bots, b.id)
	}
	s.mu.Unlock()
	b.own.Stop()
	b.in.stopTimers()
	s.cfg.Logf("[DiscordBot] Stopped")
	b.stop()
	s.cfg.Logf("[DiscordBridge] Stopped")
}

// startBridgeHealth is DiscordBridge.startHealthCheck. Its restart is
// bot.start(), which returns at once while the bot is running (running
// stays set after a login): the check only logs.
func (s *Service) startBridgeHealth(b *Bot) bool {
	o := &s.own
	stop := make(chan struct{})
	o.mu.Lock()
	if o.bot != b {
		o.mu.Unlock()
		return false // stopped while it started
	}
	o.health = stop
	o.mu.Unlock()
	go func() {
		tick := time.NewTicker(bridgeHealthEvery)
		defer tick.Stop()
		for {
			select {
			case <-stop:
				return
			case <-b.ctx.Done():
				return
			case <-tick.C:
				if !b.own.IsReady() {
					s.cfg.Logf("[DiscordBridge] Bot died unexpectedly, restarting...")
					s.cfg.Logf("[DiscordBridge] Bot restarted successfully")
				}
			}
		}
	}()
	return true
}

var bridgeHealthEvery = 30 * time.Second

// ownedBot is the bridge's bot (nil: none).
func (s *Service) ownedBot() *Bot {
	s.own.mu.Lock()
	defer s.own.mu.Unlock()
	return s.own.bot
}

// GroupStatus is discordBridge.getGroupChatStatus() ([] without a bridge).
func (s *Service) GroupStatus() []any {
	b := s.ownedBot()
	if b == nil {
		return []any{}
	}
	return b.groupStatus()
}

// ClearSkipped is discordBridge.clearGroupSkipped(chatId).
func (s *Service) ClearSkipped(chatID string) {
	if b := s.ownedBot(); b != nil {
		b.in.clearSkipped(chatID)
	}
}

// ChatSend is go-chat-send-bridge's Discord branch with the bot here
// (chatsend.Service.Discord): ok=false leaves the send to Node.
func (s *Service) ChatSend(_ context.Context, req *jsonx.Object) (*jsonx.Object, bool) {
	if !s.BotInGo() {
		return nil, false
	}
	if text, ok := req.Val("text").(string); ok && req.Val("kind") == "text" {
		b := s.ownedBot()
		if b == nil {
			return obj("inactive", true), true
		}
		ids := b.ownSendParts(jsonx.ToString(req.Val("chatId")), text, "")
		if ids == nil {
			return obj("failed", true, "message", "Discord did not take the message (check the channel id and the bot's access)"), true
		}
		return obj("sent", true, "messageId", firstID(ids)), true
	}
	path, ok := req.Val("filePath").(string)
	if !ok {
		return nil, false
	}
	b := s.ownedBot()
	if b == nil {
		return obj("inactive", true), true
	}
	chat := jsonx.ToString(req.Val("chatId"))
	caption := ""
	if c, ok := req.Val("caption").(string); ok {
		caption = c
	} else if jsonx.Truthy(req.Val("caption")) {
		return nil, false
	}
	var id string
	switch req.Val("kind") {
	case "photo":
		id = b.sendPathFile(chat, path, caption, "sendPhoto", "[photo]")
	case "voice":
		id = b.sendPathFile(chat, path, "", "sendFile", "[file]")
	default:
		id = b.sendPathFile(chat, path, caption, "sendFile", "[file]")
	}
	return obj("sent", true, "messageId", optStr(id)), true
}

// --- the bot's sends (DiscordBot's, on discord.Owned) ---

// ownSendParts is DiscordBot.sendMessageParts: the parts' ids (nil when
// any failed) and its history line.
func (b *Bot) ownSendParts(channelID, text, replyTo string) []any {
	ids := b.own.SendParts(b.ctx, channelID, text, replyTo)
	if ids == nil {
		return nil
	}
	b.record("send", channelID, text, firstID(ids), "")
	return ids
}

func firstID(ids []any) string {
	if len(ids) == 0 {
		return ""
	}
	s, _ := ids[0].(string)
	return s
}

// sendPathFile is DiscordBot.sendPhoto / sendFile(channelId, filePath,
// caption): AttachmentBuilder(filePath), named by its base name.
func (b *Bot) sendPathFile(channelID, path, caption, what, placeholder string) string {
	data, err := os.ReadFile(path)
	if err != nil {
		msg := err.Error()
		if errors.Is(err, os.ErrNotExist) {
			msg = "Error: ENOENT: no such file or directory, stat '" + path + "'"
		}
		b.s.cfg.Logf("[DiscordBot] %s error: %s", what, msg)
		return ""
	}
	return b.sendData(channelID, filepath.Base(path), data, caption, what, placeholder)
}

func (b *Bot) sendData(channelID, name string, data []byte, caption, what, placeholder string) string {
	id := b.own.SendFile(b.ctx, channelID, name, data, caption, what)
	if id == "" {
		return ""
	}
	line := caption
	if line == "" {
		line = placeholder
	}
	b.ledger.add(channelID, obj("from", "Alma", "text", chanops.Cut16Lossy(line, 500), "isBot", true))
	return id
}

// record is go-b91-bridge done()'s recordGoSend (+ recordDmInThread) for
// the /api/discord sends, and the bot's own sends' history.
func (b *Bot) record(kind, channelID, text, first, userID string) {
	if b.ledger == nil {
		return
	}
	switch kind {
	case "send":
		b.ledger.reply(channelID, cut16(text, 200), optStr(first), optStr(b.own.BotID()))
	case "dm":
		b.ledger.add(channelID, obj("from", "Alma", "text", chanops.Cut16Lossy(text, 500), "isBot", true))
		if first != "" {
			b.recordDmInThread(channelID, userID, text)
		}
	default:
		b.ledger.add(channelID, obj("from", "Alma", "text", chanops.Cut16Lossy(text, 500), "isBot", true))
	}
}

// recordDmInThread is DiscordBridge.recordDmInThread: the sent DM joins
// the DM's mapped thread as an assistant message (addMessage with
// appendToActivePath; best effort).
func (b *Bot) recordDmInThread(dmChannelID, userID, text string) {
	threadID, ok, err := b.activeMapping(dmChannelID, userID)
	if err != nil || !ok || threadID == "" {
		return
	}
	db, err := b.db()
	if err != nil {
		return
	}
	uiID := randomUUID()
	id := threadID + "--" + uiID
	msg := obj("id", uiID, "role", "assistant", "parts", []any{obj("type", "text", "text", text)})
	ctx, cancel := b.opCtx()
	defer cancel()
	if err := msgtree.Insert(ctx, db, msgtree.Request{
		ThreadID:           threadID,
		Row:                msgtree.Row{ID: id, Message: jsonx.MarshalString(msg), Metadata: "{}", SlotID: id},
		AppendToActivePath: true,
		Role:               "assistant",
	}); err != nil {
		b.logf("recordDmInThread %s: %v", threadID, err)
		return
	}
	if err := msgindex.Reindex(ctx, db, id, time.Now()); err != nil {
		b.logf("recordDmInThread index %s: %v", id, err)
	}
}

// --- op 'bot': the headless bridge's this.bot ---

// botOp is a call of the headless DiscordBridge's bot (its proxy):
// DiscordBot.<method>(...args).
func (b *Bot) botOp(method string, args []any) any {
	arg := func(i int) any {
		if i < len(args) {
			return args[i]
		}
		return nil
	}
	s := func(i int) string { return str(arg(i)) }
	switch method {
	case "sendMessageParts":
		if ids := b.ownSendParts(s(0), jsonx.ToString(arg(1)), s(2)); ids != nil {
			return ids
		}
		return nil
	case "sendMessage":
		if ids := b.ownSendParts(s(0), jsonx.ToString(arg(1)), s(2)); len(ids) > 0 {
			return ids[0]
		}
		return nil
	case "sendMessageWithComponents":
		return optStr(b.own.SendComponents(b.ctx, s(0), jsonx.ToString(arg(1)), arg(2)))
	case "sendPhoto":
		return optStr(b.sendPathFile(s(0), s(1), s(2), "sendPhoto", "[photo]"))
	case "sendFile":
		return optStr(b.sendPathFile(s(0), s(1), s(2), "sendFile", "[file]"))
	case "sendVoice":
		data, err := base64.StdEncoding.DecodeString(s(1))
		if err != nil {
			return nil
		}
		return optStr(b.sendData(s(0), "alma-voice.ogg", data, s(2), "sendVoice", "[voice]"))
	case "sendTyping":
		b.own.Typing(b.ctx, s(0))
		return nil
	case "setReaction":
		return b.own.React(b.ctx, s(0), s(1), s(2))
	case "getRecentGroupMessages":
		n := 20
		if f := jsNum(arg(1), arg(1) != nil); !math.IsNaN(f) {
			n = int(f)
		}
		out := []any{}
		for _, m := range b.ledger.recent(s(0), n) {
			out = append(out, m)
		}
		return out
	case "getGroupChatStatus":
		return b.groupStatus()
	case "clearSkippedMessages":
		b.in.clearSkipped(s(0))
		return nil
	case "getBotId":
		return optStr(b.own.BotID())
	case "getBotUsername":
		return optStr(b.own.BotUsername())
	}
	return nil
}
