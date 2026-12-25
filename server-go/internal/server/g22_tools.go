package server

// G22: GET /api/tools/list without a PTC session (listPtcTools over
// resolveAllAvailableTools()) in Go. The list is the built-in catalog
// (turntools, recorded from Node), the MCP tools of the connections Go owns
// (getMCPToolSet's zod round trip of each inputSchema, below) and the
// resource tools, then the sub-agents switch; run_script is never listed.
// Go answers only when no enabled plugin may register a tool (the plugin
// set) and Go owns the MCP connections; otherwise, or for a schema this port
// does not cover, Node answers. ALMA_CT_SHADOW_READS=1 (contract only)
// also asks a running Node and logs "[GoToolsList] shadow identical" or
// "differs". Kill switch ALMA_NODE_GEN_TOOLS_LIST=1.

import (
	"bytes"
	"context"
	"log"
	"net/http"
	"os"
	"sync"

	"github.com/yetone/alma/server-go/internal/jsonx"
	"github.com/yetone/alma/server-go/internal/mcpclient"
	"github.com/yetone/alma/server-go/internal/plugins"
	"github.com/yetone/alma/server-go/internal/pluginspath"
	"github.com/yetone/alma/server-go/internal/turnkeys"
	"github.com/yetone/alma/server-go/internal/turntools"
)

// toolsListAll is ptchost's All: the body Node would send, ok=false for
// Node's.
func (s *Server) toolsListAll(ctx context.Context) ([]byte, bool) {
	b, ok := s.toolsListGo(ctx)
	if os.Getenv("ALMA_CT_SHADOW_READS") == "1" {
		if !ok {
			log.Printf("[GoToolsList] Node's answer")
		} else if !s.nodeIdle() {
			go s.toolsListShadow(b)
		}
	}
	return b, ok
}

// toolsListFor is a script's listTools() (Runner.ToolsList): the same list
// for a thread, Node's when the thread's project allows only some tools.
func (s *Server) toolsListFor(ctx context.Context, threadID string) ([]byte, bool) {
	if threadID != "" {
		if s.turnTools == nil || s.turnTools.Boundary == nil {
			return nil, false
		}
		if restricted, _, _, _, err := s.turnTools.Boundary(ctx, threadID); err != nil || restricted {
			return nil, false
		}
	}
	return s.toolsListGo(ctx)
}

func (s *Server) toolsListShadow(mine []byte) {
	status, theirs, err := s.Bridge.Get(context.Background(), "/api/tools/list")
	if err != nil || status != http.StatusOK {
		log.Printf("[GoToolsList] shadow inconclusive: %d %v", status, err)
		return
	}
	if bytes.Equal(mine, theirs) {
		log.Printf("[GoToolsList] shadow identical (%d bytes)", len(mine))
		return
	}
	i := 0
	for i < len(mine) && i < len(theirs) && mine[i] == theirs[i] {
		i++
	}
	from := max(0, i-120)
	log.Printf("[GoToolsList] shadow differs at %d: Go %q, Node %q", i, mine[from:min(len(mine), i+400)], theirs[from:min(len(theirs), i+1500)])
}

func (s *Server) toolsListGo(ctx context.Context) ([]byte, bool) {
	if os.Getenv("ALMA_NODE_GEN_TOOLS_LIST") == "1" || s.turnTools == nil || s.MCP == nil || plugins.SetKill() {
		return nil, false
	}
	dir, ok := pluginspath.Dir()
	if !ok {
		return nil, false
	}
	if set := plugins.ReadSet(ctx, s.DB(), dir); !set.Known || set.Tools {
		return nil, false
	}
	snap := s.MCP.View()
	cat, err := s.turnTools.Catalog(ctx, turnkeys.CatalogRequest{MCPSeq: snap.Seq})
	if err != nil {
		return nil, false
	}
	mcpTools := map[string]*jsonx.Object{}
	mcpServer := map[string]string{}
	for _, sv := range snap.Servers {
		if !sv.Initialized {
			continue
		}
		for _, t := range sv.Tools {
			name, _ := t.Val("name").(string)
			id := mcpclient.ToolID(sv.Name, name)
			// {...a, ...b}: a later server's tool of the same id wins.
			mcpTools[id], mcpServer[id] = t, sv.Name
		}
	}
	from := map[string]turnkeys.CatalogEntry{}
	for _, e := range cat.All {
		from[e.Name] = e
	}
	list := make([]any, 0, len(cat.Tools))
	for _, name := range cat.Tools {
		if name == "run_script" {
			continue
		}
		e := from[name]
		var desc string
		var schema any
		switch {
		case e.From == "builtin":
			def, ok := turntools.Builtin(e.Builtin)
			if !ok {
				return nil, false
			}
			if def.Description != nil {
				desc = *def.Description
			}
			if schema, ok = builtinSchema(e.Builtin, def); !ok {
				return nil, false
			}
		case e.From == "mcp" && name == "mcp_list_resources":
			desc, schema = mcpListResourcesDesc, mcpListResourcesSchema()
		case e.From == "mcp" && name == "mcp_read_resource":
			desc, schema = mcpReadResourceDesc, mcpReadResourceSchema()
		case e.From == "mcp":
			t := mcpTools[name]
			if t == nil {
				return nil, false
			}
			if d, has := t.Get("description"); has && d != nil {
				if _, ok := d.(string); !ok {
					return nil, false // extractToolResultSafetyDirective on a non-string
				}
			}
			desc = mcpclient.ToolDescription(t, mcpServer[name])
			if schema, ok = mcpToolSchema(t); !ok {
				return nil, false
			}
		default:
			return nil, false // a plugin tool
		}
		o := jsonx.NewRecord(3)
		o.Set("name", name)
		o.Set("description", desc)
		o.Set("inputSchema", schema)
		list = append(list, o)
	}
	out := jsonx.NewRecord(1)
	out.Set("tools", list)
	return jsonx.Marshal(out), true
}

// builtinSchemas caches each built-in's parsed inputSchema (read-only).
var builtinSchemas sync.Map

func builtinSchema(key string, def *turntools.Def) (any, bool) {
	if v, ok := builtinSchemas.Load(key); ok {
		return v, true
	}
	if len(def.InputSchema) == 0 {
		return nil, false
	}
	v, err := jsonx.Parse(def.InputSchema)
	if err != nil {
		return nil, false
	}
	builtinSchemas.Store(key, v)
	return v, true
}

const (
	mcpListResourcesDesc = "List available resources from MCP servers. Use this to discover what resources (files, documents, data) are available for reading."
	mcpReadResourceDesc  = "Read content from an MCP resource. Use this to access the actual content of files, documents, or data exposed by MCP servers."
	draft07              = "http://json-schema.org/draft-07/schema#"
)

// zodDescribed is z.string().describe(desc); optional, z.string().optional()
// .describe(desc), whose description is the optional's: it comes first.
func zodDescribed(desc, typ string, optional bool) *jsonx.Object {
	o := jsonx.NewRecord(2)
	if optional {
		o.Set("description", desc)
	}
	o.Set("type", typ)
	if !optional {
		o.Set("description", desc)
	}
	return o
}

func mcpListResourcesSchema() *jsonx.Object {
	props := jsonx.NewRecord(1)
	props.Set("server_name", zodDescribed("Filter by specific MCP server name. Omit to list resources from all servers.", "string", true))
	return zodTop(zodObject(props, nil))
}

func mcpReadResourceSchema() *jsonx.Object {
	props := jsonx.NewRecord(2)
	props.Set("server_name", zodDescribed("Name of the MCP server providing the resource", "string", false))
	props.Set("uri", zodDescribed("URI of the resource to read (from mcp_list_resources)", "string", false))
	return zodTop(zodObject(props, []any{"server_name", "uri"}))
}

// zodTop is zodSchema(...).jsonSchema's top level: $schema first.
func zodTop(o *jsonx.Object) *jsonx.Object {
	out := jsonx.NewRecord(o.Len() + 1)
	out.Set("$schema", draft07)
	for _, k := range o.Keys() {
		out.Set(k, o.Val(k))
	}
	return out
}

// zodObject is z.toJSONSchema of z.object(props) after ensureSchemaRequired:
// "required" only for a key that is not optional, and [] at the end when
// none is.
func zodObject(props *jsonx.Object, required []any) *jsonx.Object {
	o := jsonx.NewRecord(4)
	o.Set("type", "object")
	o.Set("properties", props)
	if len(required) > 0 {
		o.Set("required", required)
		o.Set("additionalProperties", false)
	} else {
		o.Set("additionalProperties", false)
		o.Set("required", []any{})
	}
	return o
}

// mcpToolSchema is getMCPToolSet's inputSchema: the MCP inputSchema's
// properties through jsonSchemaToZod, z.object, zodSchema and
// normalizeToolSchemas.
func mcpToolSchema(t *jsonx.Object) (*jsonx.Object, bool) {
	in, ok := jsonx.AsObject(t.Val("inputSchema"))
	if !ok {
		return nil, false // Node reads .required of it
	}
	props, ok := zodProps(in.Val("properties"), in.Val("required"))
	if !ok {
		return nil, false
	}
	return zodTop(props), true
}

// zodProps is the object branch: required = new Set(required || []).
func zodProps(properties, required any) (*jsonx.Object, bool) {
	req := map[string]bool{}
	if jsonx.Truthy(required) {
		list, ok := required.([]any)
		if !ok {
			return nil, false // new Set over a string or an object
		}
		for _, r := range list {
			s, ok := r.(string)
			if !ok {
				return nil, false
			}
			req[s] = true
		}
	}
	props := jsonx.NewObject()
	var reqOut []any
	if jsonx.Truthy(properties) {
		po, ok := jsonx.AsObject(properties)
		if !ok {
			return nil, false
		}
		for _, k := range po.Keys() {
			if k == "__proto__" {
				return nil, false
			}
			child, ok := zodOf(po.Val(k))
			if !ok {
				return nil, false
			}
			props.Set(k, child)
		}
		for _, k := range props.Keys() {
			if req[k] {
				reqOut = append(reqOut, k)
			}
		}
	}
	return zodObject(props, reqOut), true
}

// maxSafe is Number.MAX_SAFE_INTEGER, z.number().int()'s bounds.
const maxSafe = 9007199254740991.0

// zodOf is jsonSchemaToZod then z.toJSONSchema (and ensureSchemaRequired).
func zodOf(v any) (*jsonx.Object, bool) {
	s, ok := jsonx.AsObject(v)
	if !ok {
		return jsonx.NewObject(), true // !schema || !schema.type: z.any()
	}
	typ := s.Val("type")
	if !jsonx.Truthy(typ) {
		return jsonx.NewObject(), true
	}
	ts, _ := typ.(string)
	desc := s.Val("description")
	described := func(o *jsonx.Object) (*jsonx.Object, bool) {
		if !jsonx.Truthy(desc) {
			return o, true
		}
		d, ok := desc.(string)
		if !ok {
			return nil, false
		}
		o.Set("description", d) // zod v4: the metadata after the type's keys
		return o, true
	}
	switch ts {
	case "string":
		if e := s.Val("enum"); jsonx.Truthy(e) {
			list, ok := e.([]any)
			if !ok || len(list) == 0 {
				return nil, false
			}
			seen := map[string]bool{}
			for _, x := range list {
				xs, ok := x.(string)
				if !ok || seen[xs] {
					return nil, false
				}
				seen[xs] = true
			}
			o := jsonx.NewRecord(2)
			o.Set("type", "string")
			o.Set("enum", list)
			return o, true
		}
		o := jsonx.NewRecord(1)
		o.Set("type", "string")
		return described(o)
	case "number", "integer":
		o := jsonx.NewRecord(3)
		o.Set("type", ts)
		if ts == "integer" {
			o.Set("minimum", -maxSafe)
			o.Set("maximum", maxSafe)
		}
		return described(o)
	case "boolean", "null":
		o := jsonx.NewRecord(1)
		o.Set("type", ts)
		return o, true
	case "array":
		items := s.Val("items")
		if !jsonx.Truthy(items) {
			items = nil
		}
		child, ok := zodOf(items)
		if !ok {
			return nil, false
		}
		o := jsonx.NewRecord(2)
		o.Set("type", "array")
		o.Set("items", child)
		return o, true
	case "object":
		if p := s.Val("properties"); jsonx.Truthy(p) {
			return zodProps(p, s.Val("required"))
		}
		names := jsonx.NewRecord(1)
		names.Set("type", "string")
		o := jsonx.NewRecord(4)
		o.Set("type", "object")
		o.Set("propertyNames", names)
		// z.record's {} is normalizeToolSchemas' false, as on every object.
		o.Set("additionalProperties", false)
		o.Set("required", []any{})
		return o, true
	}
	return jsonx.NewObject(), true
}
