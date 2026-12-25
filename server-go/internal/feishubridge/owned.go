package feishubridge

import (
	"bytes"
	"context"
	"errors"
	"mime/multipart"
	"net/textproto"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/yetone/alma/server-go/internal/chanops"
	"github.com/yetone/alma/server-go/internal/jsonx"
	"github.com/yetone/alma/server-go/internal/providers"
)

// G21a: the whole bot in Go. With Config.BotInGo, Node never makes a
// FeishuBridge (the child env ALMA_GO_FEISHU_BOT=1): the bridge's life —
// initializeFeishuBot at boot, restartFeishuBot on a settings change or a
// finished connect flow, stop on disconnect — is here, with the FeishuBot
// transport (transport.go), the photo and file sends and the tool
// results' files. Node is called only for what lives
// in its process: the local whisper model, and the rare thread write
// chanops leaves to it (ErrNode), through a headless FeishuBridge Node makes
// for the id "go-<brand>" (go-brain-wire setFallback).
//
// Every G20/G20b switch, ALMA_NODE_FS_EVENTS and nodeChannel() keep the
// bot in Node.
const EnvBot = "ALMA_GO_FEISHU_BOT"

// BotInGo is whether the bot can be Go's: the brain is (Enabled), and so
// are every one of its parts.
func BotInGo() bool {
	if !Enabled() {
		return false
	}
	for _, env := range []string{EnvNodeThreads, EnvNodeLog, EnvNodeLedger, EnvNodeSend, EnvNodeInput, EnvNodeEvents} {
		if !inGo(env) {
			return false
		}
	}
	return true
}

// ownedBridge is one brand's FeishuBridge when Go holds it.
type ownedBridge struct {
	brand string
	life  sync.Mutex // restartFeishuBot's chain: one lifecycle step at a time

	mu      sync.Mutex
	present bool // this.feishuBridge / this.larkBridge is set
	bot     *Bot // the bridge's bot (nil: lark-cli not connected)
	health  chan struct{}
}

func (s *Service) owner(brand string) *ownedBridge {
	if brand != "lark" {
		brand = "feishu"
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.owners == nil {
		s.owners = map[string]*ownedBridge{}
	}
	o := s.owners[brand]
	if o == nil {
		o = &ownedBridge{brand: brand}
		s.owners[brand] = o
	}
	return o
}

// BotInGo reports whether the bots are Go's (fixed at startup).
func (s *Service) BotInGo() bool { return s.cfg.BotInGo }

// Boot is the boot's initializeFeishuBot('feishu'), then 'lark'.
func (s *Service) Boot() {
	if !s.cfg.BotInGo {
		return
	}
	for _, brand := range []string{"feishu", "lark"} {
		o := s.owner(brand)
		go func() {
			o.life.Lock()
			defer o.life.Unlock()
			s.initialize(o)
		}()
	}
}

// SettingsWritten is restartSettingsDependents' Feishu and Lark lines: a
// brand whose section changed is restarted.
func (s *Service) SettingsWritten(previous, current *jsonx.Object) {
	if !s.cfg.BotInGo {
		return
	}
	for _, k := range []string{"feishu", "lark"} {
		var prev any
		if previous != nil {
			prev = previous.Val(k)
		}
		cur := current.Val(k)
		if jsonx.Truthy(cur) && jsonx.MarshalString(prev) != jsonx.MarshalString(cur) {
			s.Restart(k)
		}
	}
}

// Restart is restartFeishuBot: stop, then initialize, after any step
// already running (fire-and-forget, as Node's callers treat it).
func (s *Service) Restart(brand string) {
	if !s.cfg.BotInGo {
		return
	}
	o := s.owner(brand)
	go func() {
		o.life.Lock()
		defer o.life.Unlock()
		s.stopBridge(o)
		s.initialize(o)
	}()
}

// Stop is /api/feishu/disconnect's bridge.stop() and drop.
func (s *Service) Stop(brand string) {
	o := s.owner(brand)
	o.life.Lock()
	defer o.life.Unlock()
	s.stopBridge(o)
}

// initialize is initializeFeishuBot + FeishuBridge.start (o.life held).
func (s *Service) initialize(o *ownedBridge) {
	s.mu.Lock()
	closed := s.closed
	s.mu.Unlock()
	o.mu.Lock()
	present := o.present
	o.mu.Unlock()
	if closed || present || s.cfg.Settings == nil {
		return // never a second bridge for a brand
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	st, err := s.cfg.Settings(ctx)
	cancel()
	if err != nil || st == nil || !jsonx.Truthy(get(st, o.brand, "enabled")) {
		return
	}
	o.mu.Lock()
	o.present = true
	o.mu.Unlock()

	configured, profile := false, []string{}
	if s.cfg.Profile != nil {
		configured, profile = s.cfg.Profile(o.brand)
	}
	if !configured {
		s.cfg.Logf("[FeishuBridge] lark-cli not connected yet (scan the QR code in Settings to connect)")
		return
	}
	b := newBot(s, "go-"+o.brand, o.brand)
	b.owned = true
	b.profile, b.profileKnown = profile, true
	b.ledger = s.ledgerFor(b.platform)
	b.tr = newTransport(b)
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
	o.bot = b
	o.mu.Unlock()
	// bridge.start() is not awaited: a stop (disconnect, the next restart)
	// may land while the bot is still starting, as in Node.
	go func() {
		b.start()
		b.tr.start()
		if s.startBridgeHealth(o, b) {
			s.cfg.Logf("[FeishuBridge] Started (brain in Go)")
		}
	}()
}

// stopBridge is FeishuBridge.stop and the field cleared (o.life held).
func (s *Service) stopBridge(o *ownedBridge) {
	o.mu.Lock()
	present, b := o.present, o.bot
	o.present, o.bot = false, nil
	if o.health != nil {
		close(o.health)
		o.health = nil
	}
	o.mu.Unlock()
	if !present {
		return
	}
	if b != nil {
		s.mu.Lock()
		if s.bots[b.id] == b {
			delete(s.bots, b.id)
		}
		s.mu.Unlock()
		b.stop()
		b.tr.stop()
	}
	s.cfg.Logf("[FeishuBridge] Stopped")
}

// startBridgeHealth is FeishuBridge.startHealthCheck: every 30 s, a bot
// that died is started again.
func (s *Service) startBridgeHealth(o *ownedBridge, b *Bot) bool {
	stop := make(chan struct{})
	o.mu.Lock()
	if o.bot != b {
		o.mu.Unlock()
		return false // stopped while it started
	}
	o.health = stop
	o.mu.Unlock()
	logName := "feishu-bridge"
	if b.platform == "lark" {
		logName = "lark-bridge"
	}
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
				if !b.tr.isRunning() {
					s.fileLog(logName, "[FeishuBridge] Bot died unexpectedly, restarting...")
					b.tr.start()
					s.fileLog(logName, "[FeishuBridge] Bot restarted successfully")
				}
			}
		}
	}()
	return true
}

var bridgeHealthEvery = 30 * time.Second

// ownedBot is the brand's bridge's bot (nil: none).
func (s *Service) ownedBot(brand string) (present bool, b *Bot) {
	o := s.owner(brand)
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.present, o.bot
}

// Bridge is feishu.Local's bridge lookup.
func (s *Service) Bridge(brand string) (present, hasBot bool, profile []string) {
	present, b := s.ownedBot(brand)
	if b == nil {
		return present, false, nil
	}
	return present, true, append([]string{}, b.profile...)
}

// Record is go-b95-bridge done(): the /api/feishu sends' bookkeeping.
func (s *Service) Record(brand string, records []any) {
	_, b := s.ownedBot(brand)
	if b == nil {
		return
	}
	for _, r := range records {
		o, _ := jsonx.AsObject(r)
		if o == nil {
			continue
		}
		chat := str(o.Val("chatId"))
		switch o.Val("kind") {
		case "reply":
			b.ledger.reply(chat, chanops.Cut16Lossy(str(o.Val("text")), 200), o.Val("messageId"))
		case "history":
			b.ledger.add(chat, obj("from", "Alma", "text", chanops.Cut16Lossy(str(o.Val("text")), 500), "isBot", true))
		}
	}
}

// Status is FeishuBridge.getStatus() (nil: no bridge).
func (s *Service) Status(brand string) *jsonx.Object {
	present, b := s.ownedBot(brand)
	if !present {
		return nil
	}
	var st *jsonx.Object
	logName := "feishu-bridge"
	if brand == "lark" {
		logName = "lark-bridge"
	}
	if b != nil {
		st = b.tr.status()
	} else {
		st = obj("running", false, "startedAt", nil, "lastEventTime", nil, "wsConnected", false, "consecutiveHealthFailures", 0, "logFile", "")
	}
	st.Set("bridgeLogFile", filepath.Join(logDir(), logName+"-"+time.Now().UTC().Format("2006-01-02")+".log"))
	return st
}

// GroupStatus is the heartbeat's getGroupChatStatus() for the brand
// (empty without a bot).
func (s *Service) GroupStatus(brand string) []any {
	_, b := s.ownedBot(brand)
	if b == nil {
		return []any{}
	}
	return b.tr.groupStatus()
}

// ClearSkipped is clearGroupSkipped(chatId).
func (s *Service) ClearSkipped(brand, chatID string) {
	if _, b := s.ownedBot(brand); b != nil {
		b.tr.clearSkipped(chatID)
	}
}

// ChatSend is go-chat-send-bridge's Feishu/Lark branch with the bot here
// (chatsend.Service.Feishu): ok=false leaves the send to Node.
func (s *Service) ChatSend(_ context.Context, platform string, req *jsonx.Object) (*jsonx.Object, bool) {
	if !s.cfg.BotInGo {
		return nil, false
	}
	if text, ok := req.Val("text").(string); ok && req.Val("kind") == "text" {
		present, b := s.ownedBot(platform)
		if !present || b == nil {
			return obj("inactive", true), true
		}
		delivery, err := b.sendMessageWithOutcome(jsonx.ToString(req.Val("chatId")), text, "", false)
		if err != nil {
			return obj("failed", true, "message", err.Error()), true
		}
		if delivery == "failed" {
			return obj("failed", true, "message", "Feishu did not take the message (check the chat id and the bot's access)"), true
		}
		return obj("sent", true), true
	}
	path, ok := req.Val("filePath").(string)
	if !ok {
		return nil, false
	}
	present, b := s.ownedBot(platform)
	if !present {
		return obj("inactive", true), true
	}
	if b == nil { // the bridge's sendPhoto/sendFile: this.bot?.… ?? null
		return obj("sent", true, "messageId", nil), true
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
		id = b.sendPhoto(chat, path, caption, "", false)
	case "voice":
		id = b.sendFile(chat, path, "", "", false)
	default:
		id = b.sendFile(chat, path, caption, "", false)
	}
	return obj("sent", true, "messageId", optStr(id)), true
}

// ── the bot's media sends (feishu-bot.ts sendMedia / sendPhoto / sendFile) ──

func (b *Bot) sendMedia(chatID, filePath, flag, replyTo string, inTopic bool) (any, error) {
	target := []string{"+messages-send", "--chat-id", chatID}
	if replyTo != "" {
		target = []string{"+messages-reply", "--message-id", replyTo}
		if inTopic {
			target = append(target, "--reply-in-thread")
		}
	}
	args := append(append([]string{"im"}, target...), flag, filepath.Base(filePath), "--as", "bot")
	return b.tr.shortcut(args, filepath.Dir(filePath))
}

// sendPhoto is FeishuBot.sendPhoto: the message id ("" for none).
func (b *Bot) sendPhoto(chatID, filePath, caption, replyTo string, inTopic bool) string {
	data, err := b.sendMedia(chatID, filePath, "--image", replyTo, inTopic)
	if err != nil {
		b.tr.log(b.tr.logTag+" sendPhoto error:", errMsg(err))
		return ""
	}
	if caption != "" {
		b.sendMessage(chatID, caption, replyTo, inTopic)
	}
	line := caption
	if line == "" {
		line = "[photo]"
	}
	b.ledger.add(chatID, obj("from", "Alma", "text", chanops.Cut16Lossy(line, 500), "isBot", true))
	return orStr(get(data, "message_id"), "")
}

// sendFile is FeishuBot.sendFile: on a failed upload, the name as text.
func (b *Bot) sendFile(chatID, filePath, caption, replyTo string, inTopic bool) string {
	name := filepath.Base(filePath)
	data, err := b.sendMedia(chatID, filePath, "--file", replyTo, inTopic)
	if err != nil {
		b.tr.log(b.tr.logTag+" sendFile error:", errMsg(err))
		text := "📎 " + name
		if caption != "" {
			text = caption + "\n📎 " + name
		}
		return b.sendMessage(chatID, text, replyTo, inTopic)
	}
	if caption != "" {
		b.sendMessage(chatID, caption, replyTo, inTopic)
	}
	line := caption
	if line == "" {
		line = "[file: " + name + "]"
	}
	b.ledger.add(chatID, obj("from", "Alma", "text", chanops.Cut16Lossy(line, 500), "isBot", true))
	b.tr.log(b.tr.logTag + " File sent: " + name)
	return orStr(get(data, "message_id"), "")
}

// bridgeLog is FeishuBridge's this.log (feishu-bridge / lark-bridge file).
func (b *Bot) bridgeLog(msg string, args ...string) {
	name := "feishu-bridge"
	if b.platform == "lark" {
		name = "lark-bridge"
	}
	b.s.fileLog(name, msg, args...)
}

// ownedToolResultFiles is sendFilesFromToolResults with the bot here.
func (b *Bot) ownedToolResultFiles(chatID, threadID, assistantMessageID string, sent []string, replyTo string) (handled bool) {
	db, err := b.db()
	if err != nil {
		return false
	}
	already := map[string]bool{}
	for _, s := range sent {
		already[s] = true
	}
	ctx, cancel := b.opCtx()
	files, err := chanops.ToolResultFilesFor(ctx, db, threadID, assistantMessageID, already)
	cancel()
	if err != nil {
		return false
	}
	for _, fp := range files {
		if already[fp] {
			continue // a path named twice is sent once (alreadySent.add)
		}
		already[fp] = true
		ext := strings.ToLower(strings.TrimPrefix(filepath.Ext(fp), "."))
		if toolImageExts[ext] {
			b.sendPhoto(chatID, fp, "", replyTo, replyTo != "")
		} else {
			b.sendFile(chatID, fp, "", replyTo, replyTo != "")
		}
	}
	return true
}

var toolImageExts = map[string]bool{"jpg": true, "jpeg": true, "png": true, "gif": true, "webp": true, "bmp": true, "svg": true, "tiff": true, "heic": true, "heif": true, "avif": true}

// whisperKey is transcribeAudio's remote key: the first OpenAI provider
// with a real key and no base URL.
func (b *Bot) whisperKey() string {
	db, err := b.db()
	if err != nil {
		return ""
	}
	ctx, cancel := b.opCtx()
	defer cancel()
	rows, err := providers.AllRows(ctx, db)
	if err != nil {
		return ""
	}
	for _, p := range rows {
		key, _ := p.Val("apiKey").(string)
		key = providers.PrimaryAPIKey(key)
		if p.Val("type") == "openai" && key != "" && key != "dummy" && !jsonx.Truthy(p.Val("baseURL")) {
			return key
		}
	}
	return ""
}

// multipartWhisper is the FormData: file voice.opus (audio/ogg), model
// whisper-1.
func multipartWhisper(audio []byte) ([]byte, string) {
	var buf bytes.Buffer
	w := multipart.NewWriter(&buf)
	h := textproto.MIMEHeader{}
	h.Set("Content-Disposition", `form-data; name="file"; filename="voice.opus"`)
	h.Set("Content-Type", "audio/ogg")
	part, _ := w.CreatePart(h)
	_, _ = part.Write(audio)
	_ = w.WriteField("model", "whisper-1")
	_ = w.Close()
	return buf.Bytes(), w.FormDataContentType()
}

// terminate is proc.kill('SIGTERM').
func terminate(p *os.Process) {
	if p == nil {
		return
	}
	if runtime.GOOS == "windows" {
		_ = p.Kill()
		return
	}
	if err := p.Signal(syscall.SIGTERM); err != nil && !errors.Is(err, os.ErrProcessDone) {
		_ = p.Kill()
	}
}
