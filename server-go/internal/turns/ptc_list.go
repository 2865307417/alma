package turns

// PM-502: a script's listTools() in Go. listPtcTools for a session is every
// tool the thread may call now, less the ones a script never gets, with the
// turn's own tools over them (a tool may be registered after the turn
// started, or be the turn's own variant).

import (
	"context"

	"github.com/yetone/alma/server-go/internal/jsonx"
)

// ptcDenylist is PTC_TOOL_DENYLIST (ptcExecutorTool.ts).
var ptcDenylist = map[string]bool{"run_script": true, "ToolSearch": true, "widgetReadme": true, "widgetRenderer": true,
	"pieChart": true, "barChart": true, "Task": true, "AttemptCompletion": true}

// ptcList is the session's {tools: [{name, description, inputSchema}]};
// ok false asks Node.
func (t *turn) ptcList(ctx context.Context, threadID string) (body []byte, ok bool) {
	if t.r.ToolsList == nil || t.bashCtx != nil {
		return nil, false
	}
	live, ok := t.r.ToolsList(ctx, threadID)
	if !ok {
		return nil, false
	}
	v, err := jsonx.Parse(live)
	if err != nil {
		return nil, false
	}
	o, _ := v.(*jsonx.Object)
	if o == nil {
		return nil, false
	}
	all, _ := o.Val("tools").([]any)
	list := make([]any, 0, len(all))
	at := map[string]int{}
	for _, e := range all {
		tool, _ := e.(*jsonx.Object)
		if tool == nil {
			return nil, false
		}
		name, _ := tool.Val("name").(string)
		if ptcDenylist[name] {
			continue
		}
		at[name] = len(list)
		list = append(list, tool)
	}
	for _, d := range t.p.Tools {
		if ptcDenylist[d.Name] || d.Type == "provider" { // a provider's tool has no execute
			continue
		}
		i, known := at[d.Name]
		if known && list[i].(*jsonx.Object).Val("description") == d.Description {
			continue
		}
		schema, err := jsonx.Parse(d.InputSchema)
		if err != nil {
			return nil, false
		}
		tool := jsonx.NewRecord(3)
		tool.Set("name", d.Name)
		tool.Set("description", d.Description)
		tool.Set("inputSchema", schema)
		if known {
			list[i] = tool
			continue
		}
		at[d.Name] = len(list)
		list = append(list, tool)
	}
	out := jsonx.NewRecord(1)
	out.Set("tools", list)
	return jsonx.Marshal(out), true
}
