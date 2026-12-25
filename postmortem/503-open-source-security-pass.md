# Postmortem: 开源安全加固：修复多个漏洞

## 事故概述

| 属性 | 值 |
|------|-----|
| **事故 ID** | PM-503 |
| **严重级别** | P0 - 严重（安全漏洞：本机文件和登录凭据可能外泄，存在命令注入、SQL 注入与权限绕过风险） |
| **影响范围** | Android 的 HTML 预览、`alma` 命令行、桌面端和服务端的登录凭据文件、记忆数据库、插件权限、机器人群聊 |
| **发生时间** | 2026-12-25 |
| **持续时间** | 约 15 分钟（修复提交窗口：13:06 - 13:20） |
| **修复 Commits** | 4 个 |

## 事故描述

仓库开源后的安全复查发现并修复了六处安全漏洞。这些问题不是由用户报告，而是在代码复查中主动发现。漏洞覆盖多个平台和模块：Android 版 HTML 预览缺少对工作区外文件的访问限制，网页内脚本可以读取电脑上的任意文件并外发；`alma` 命令行将用户输入拼入 shell，存在命令注入；桌面端和服务端的登录凭据文件使用默认 0644 权限，本机其他用户可读；记忆数据库使用字符串拼接 SQL，存在 SQL 注入风险；插件权限系统会忽略用户已拒绝的权限；机器人群聊的数据库错误被丢弃，导致操作结果不一致。

虽然未发现被利用的迹象，但这些问题可能导致私钥、OAuth token 等敏感信息泄露，或在错误的安全假设下授权。修复版本为 `0.4.3046` / Android `10.15`。

## 时间线

| 时间 | 事件 | Commit |
|------|------|--------|
| 2026-12-25 13:06:04 | 修复 Android HTML 预览任意文件读取漏洞 | `e845c48e9` |
| 2026-12-25 13:06:05 | 修复秘密文件写入权限与记忆数据库 SQL 注入 | `7481353ee` |
| 2026-12-25 13:06:05 | 修复插件权限拒绝状态被绕过，并更新文档说明插件无沙箱 | `b9eb032c7` |
| 2026-12-25 13:14:28 / 13:20:52 | 补充安全复查 postmortem 文档，记录六处漏洞及修复 | `3ac621257` |

## 根因分析

### 问题 1: Android HTML 预览未限制工作区外页面读取任意文件

**文件**: `android-native/app/src/main/java/me/yetone/alma/artifacts/HtmlPreview.kt`

**问题**：Android 版 HTML 预览在打开工作区外的网页时，仅用一个布尔值 `absolute` 标识路径类型，没有限制网页请求的文件范围。页面中的脚本可以通过绝对路径请求电脑上的任意文件，且响应头带有 `Access-Control-Allow-Origin: *`，使恶意网页能够读取 `~/.ssh` 私钥等敏感文件并外发。桌面端早有“只能读取网页所在文件夹”的 `absPageURL` 规则，Android 移植时遗漏了这一安全约束。

```kotlin
// 问题代码
private class WorkspaceTarget(
    @Volatile var api: AlmaApi?,
    @Volatile var workspaceId: String?,
    @Volatile var absolute: Boolean = false
)
...
val absolute = target.absolute
val path = (if (absolute) HtmlPreview.absolutePath(url) else HtmlPreview.workspacePath(url)) ?: return status(403, "Forbidden")
...
mapOf("Cache-Control" to "no-store", "Access-Control-Allow-Origin" to "*"),
```

**修复**：新增 `besidePage(path, page)` 函数，只允许加载页面自身及其所在文件夹以内的非隐藏文件；移除 `Access-Control-Allow-Origin` 响应头；将 `WorkspaceTarget` 的 `absolute` 布尔替换为 `page` 路径。这样工作区外的页面只能访问其同级及子文件夹内容，隐藏文件和父目录被拒绝。

```kotlin
// 修复代码
fun besidePage(path: String, page: String): Boolean {
    val file = path.replace('\\', '/')
    val self = page.replace('\\', '/').split('/').filterIndexed { i, part -> i == 0 || (part.isNotEmpty() && part != ".") }.joinToString("/")
    if (file == self) return true
    val folder = self.substringBeforeLast('/', "")
    if (!file.startsWith("$folder/", ignoreCase = winDriveSlashRe.containsMatchIn(self))) return false
    val below = file.substring(folder.length + 1).split('/')
    if (below.any { it.isEmpty() || it.startsWith('.') }) return false
    return below.size == 1 || (folder.isNotEmpty() && !folder.endsWith(':'))
}

private class WorkspaceTarget(@Volatile var api: AlmaApi?, @Volatile var workspaceId: String?, @Volatile var page: String? = null)
...
val page = target.page
val absolute = page != null
val path = (if (absolute) HtmlPreview.absolutePath(url) else HtmlPreview.workspacePath(url)) ?: return status(403, "Forbidden")
if (page != null && !HtmlPreview.besidePage(path, page)) {
    if (request.isForMainFrame) view.post { onPageFailed("This file is outside the page's folder.") }
    return status(403, "Forbidden")
}
...
mapOf("Cache-Control" to "no-store"),
```

### 问题 2: 用户拒绝过的插件权限会被自动授予

**文件**: `electron/plugins/pluginManager.ts`

**问题**：`requestPermission` 只检查插件的 manifest 中是否声明了该权限，只要声明就自动授予，完全忽略用户之前通过 `PUT /api/plugins/:id/permissions` 接口设置的“拒绝”状态。与此同时，设计文档还宣称插件在隔离环境中运行，实际上没有任何沙箱。用户拒绝某个权限后，插件仍然可以使用该权限，形成安全假象。

```typescript
// 问题代码
// TODO: Show permission request dialog to user
// For now, auto-grant if in manifest
const manifestPermissions = plugin.manifest.permissions || [];
if (manifestPermissions.includes(permission)) {
    // 自动授予，即使 existing.status === 'denied'
}
```

**修复**：在自动授予前先检查权限是否已被拒绝，被拒绝的权限保持拒绝。同时更正文档：插件没有沙箱，运行在 Alma 的服务器进程中，权限在安装时授予，不是安全边界。

```typescript
// 修复代码
if (existing?.status === 'denied') return false;

const manifestPermissions = plugin.manifest.permissions || [];
if (manifestPermissions.includes(permission)) {
    // 仅当未被拒绝时授予
}
```

### 问题 3: 登录凭据文件对本机所有用户可读

**文件**: `electron/claude-subscription-service.ts`、`electron/copilot-service.ts`、`electron/herdr/live-activity.ts`、`server-go/internal/claudesub/claudesub.go`、`server-go/internal/copilot/copilot.go`、`server-go/internal/herdr/liveactivity.go`

**问题**：写入登录 token 和推送 token 的代码直接使用 `writeFile` / `os.WriteFile` 且未指定文件模式，默认权限为 0644，导致本机其他用户可以读取这些敏感文件。这些文件包含 OAuth token、Copilot token 和推送 token，一旦被读取，可能造成账户被接管。

```typescript
// 问题代码（TypeScript 侧）
await fs.promises.writeFile(this.tokenFilePath, data, 'utf8');
...
await fs.promises.writeFile(this.tokenFilePath, encrypted);
```

```go
// 问题代码（Go 侧）
if err := os.WriteFile(s.tokenPath(), jsonx.Marshal(tokens), 0o644); err != nil {
```

**修复**：新增统一的 `writeSecretFile`（TypeScript）和 `authbase.WriteSecret`（Go），确保新文件权限为 0600。由于 `mode` 只对新建文件生效，旧文件在读取或写入前先通过 `closeSecretFile` / `CloseSecret` 收紧权限。

```typescript
// 修复代码（TypeScript 侧：electron/secret-file.ts）
export async function writeSecretFile(file: string, data: string | Buffer): Promise<void> {
    await closeSecretFile(file);
    await fs.promises.writeFile(file, data, { mode: 0o600 });
}

export async function closeSecretFile(file: string): Promise<void> {
    try {
        const { mode } = await fs.promises.stat(file);
        if (mode & 0o077) await fs.promises.chmod(file, 0o600);
    } catch {
        // Not there yet.
    }
}
```

```go
// 修复代码（Go 侧：server-go/internal/authbase/secretfile.go）
func WriteSecret(path string, data []byte) error {
	CloseSecret(path)
	return os.WriteFile(path, data, 0o600)
}

func CloseSecret(path string) {
	if st, err := os.Stat(path); err == nil && st.Mode().Perm()&0o077 != 0 {
		_ = os.Chmod(path, 0o600)
	}
}
```

### 问题 4: 记忆数据库使用字符串拼接 SQL

**文件**: `electron/memory-service.ts`

**问题**：`MemoryService` 对 `memory_embeddings` 表的所有插入、更新、删除操作均使用模板字符串把 ID 和 embedding JSON 直接拼入 SQL 语句。嵌入向量和记忆 ID 来自外部输入，存在 SQL 注入风险。

```typescript
// 问题代码
const firstEmbeddingJson = JSON.stringify(firstEmbedding);
this.sqlite.exec(`
    INSERT INTO memory_embeddings (memory_id, embedding)
    VALUES ('${allMemories[0].id}', '${firstEmbeddingJson}')
`);
...
const embeddingJson = JSON.stringify(embedding);
this.sqlite.exec(`
    INSERT INTO memory_embeddings (memory_id, embedding)
    VALUES ('${id}', '${embeddingJson}')
`);
...
this.sqlite.exec(`
    UPDATE memory_embeddings
    SET embedding = '${embeddingJson}'
    WHERE memory_id = '${id}'
`);
...
this.sqlite.exec(`DELETE FROM memory_embeddings WHERE memory_id = '${id}'`);
...
const ids = threadMemories.map(m => `'${m.id}'`).join(',');
this.sqlite.exec(`DELETE FROM memory_embeddings WHERE memory_id IN (${ids})`);
```

**修复**：全部改为预编译语句加绑定参数，彻底消除 SQL 注入面。

```typescript
// 修复代码
const insertEmbedding = this.sqlite.prepare('INSERT INTO memory_embeddings (memory_id, embedding) VALUES (?, ?)');
insertEmbedding.run(allMemories[0].id, JSON.stringify(firstEmbedding));
...
insertEmbedding.run(result.id, JSON.stringify(result.embedding));
...
this.sqlite.prepare('INSERT INTO memory_embeddings (memory_id, embedding) VALUES (?, ?)').run(id, JSON.stringify(embedding));
...
this.sqlite.prepare('UPDATE memory_embeddings SET embedding = ? WHERE memory_id = ?').run(JSON.stringify(embedding), id);
...
this.sqlite.prepare('DELETE FROM memory_embeddings WHERE memory_id = ?').run(id);
...
const deleteEmbedding = this.sqlite.prepare('DELETE FROM memory_embeddings WHERE memory_id = ?');
for (const m of threadMemories) deleteEmbedding.run(m.id);
```

### 问题 5: `alma` 命令行将用户输入拼入 shell

**文件**: `bin/alma`

**问题**：`skill search`、`skill install`、`selfie take` 等命令把参数拼成字符串后交给 `execSync`。`JSON.stringify` 不是 shell 转义，双引号中的 `$(...)` 依然会被 shell 执行。技能名常常来自网页或模型输出，不能作为可信内容处理。攻击者构造特殊技能名即可执行任意命令。

**修复**：改用 `execFileSync` 传参数数组。Windows 上的 `npx` 是 `.cmd`，必须经过 cmd.exe，因此逐个加引号，并拒绝引号无法安全处理的字符。

> 注：本问题的具体代码变更不在本次提供的四个提交中，根因描述来自 `3ac621257` 中的安全复查 postmortem 文档。

### 问题 6: 机器人群聊的数据库错误被丢弃

**文件**: `server-go/internal/bots/orchestrator.go`、`room_lanes.go`、`server/bots.go`

**问题**：建群、加成员、删群时忽略数据库错误（模式为 `_, _ = db.Exec(...)`），导致操作失败后界面仍显示成功。可能留下没有群的空聊天，或者出现两个组长的群，破坏数据一致性。

**修复**：建群和加成员各使用一个事务，错误一路返回到界面；删群时先删除聊天，失败了群仍然保留，用户可以再次尝试。

> 注：本问题的具体代码变更不在本次提供的四个提交中，根因描述来自 `3ac621257` 中的安全复查 postmortem 文档。

## 修复事故的 Commits

| Commit | 描述 |
|--------|------|
| `3ac621257` | docs(postmortem): 501 — 开源后安全复查，记录六处漏洞及其修复 |
| `b9eb032c7` | fix(plugins): 拒绝过的插件权限保持拒绝；文档如实说明插件无沙箱 |
| `7481353ee` | fix(security): 登录与推送 token 文件权限改为 0600，记忆数据库写入使用绑定参数 |
| `e845c48e9` | fix(android): 从电脑打开的页面只能读取所在文件夹，防止脚本读取任意文件外发 |

## 用户影响

| 影响类型 | 严重程度 | 描述 |
|---------|---------|------|
| **任意文件读取** | 严重 | Android HTML 预览中的恶意网页可读取电脑上任意文件（含 SSH 私钥）并外发 |
| **凭据泄露** | 严重 | 桌面端和服务端 token 文件权限 0644，本机其他用户可读 |
| **命令注入** | 严重 | `alma` 命令行将不可信参数拼入 shell，可执行任意命令 |
| **SQL 注入** | 高 | 记忆数据库字符串拼接 SQL，可被注入恶意语句 |
| **权限绕过** | 高 | 用户已拒绝的插件权限被自动重新授予，破坏用户授权决策 |
| **数据不一致** | 中 | 机器人群聊数据库错误被忽略，可能导致空聊天或双组长群 |
| **安全假设错误** | 中 | 插件文档宣称存在沙箱和隔离，实际没有；用户可能基于错误信息安装高风险插件 |

注：以上均未发现被实际利用的迹象。

## 经验教训

### 1. 移植功能时，安全规则必须一起移植

Android HTML 预览只复制了桌面端的功能，却遗漏了桌面端已有的“只能读网页所在文件夹”的 `absPageURL` 限制。功能移植不能只抄 happy path，必须识别并同步原实现中的所有拒绝分支和安全边界。

**行动项**：在移植功能前，先检索原实现中的安全校验、权限检查、错误处理逻辑，并在新平台补齐对应测试。

### 2. 安全敏感操作必须使用统一工具，而不是随处调用底层 API

凭据文件原本分散在多个服务中直接调用 `writeFile` / `os.WriteFile`，导致权限默认 0644。统一到 `writeSecretFile` / `authbase.WriteSecret` 后，权限策略只需在一处维护。

**行动项**：新增任何需要写入敏感数据的代码时，必须使用统一的凭据写入函数，禁止直接调用 `writeFile`。

### 3. 文档不能承诺未实现的安全能力

插件设计文档声称插件在隔离环境和权限控制下运行，但实际没有任何沙箱。错误的文档会让用户对安全风险产生误判。安全能力要么真实实现，要么明确写明“没有”。

**行动项**：对文档中所有安全相关描述进行审计，确保与现实行为一致；未实现的隔离或沙箱必须明确标注“不支持”。

### 4. 外部输入不能拼入 shell 或 SQL

`JSON.stringify` 不是 shell 转义，字符串拼接 SQL 始终是注入源。必须使用参数数组（`execFileSync`）和预编译语句。

**行动项**：将“外部命令用参数数组、数据库用绑定参数”纳入代码规范，并在 CI 中增加静态检查。

### 5. 数据库错误不能吞掉

`_, _ = db.Exec(...)` 之后不能报告成功。忽略数据库错误会导致半成品状态和虚假成功，用户无法感知失败也无法重试。

**行动项**：引入 lint 规则或 code review 检查，禁止忽略数据库执行错误；所有写操作必须返回错误并向上传递。

## 预防措施

### 短期

- [ ] 运行新增测试：`HtmlPreviewTest.kt`、`secretfile_test.go`、`secret-file.test.ts`、`pluginManager.permissions.test.ts`、`room_errors_test.go`，确保安全边界生效
- [ ] 全面审计所有 `writeFile` / `os.WriteFile` 调用，识别并迁移敏感数据写入
- [ ] 全面审计所有 SQL 字符串拼接，改为预编译语句
- [ ] 检查所有 `_, _ = db.Exec(...)` 错误忽略点并修复
- [ ] 更新插件相关文档，去除虚假的沙箱/隔离承诺

### 长期

- [ ] 建立跨平台统一的文件访问抽象层，强制路径边界检查
- [ ] 引入 CI 安全扫描：检测 shell 注入、SQL 注入、危险文件权限
- [ ] 推动插件沙箱架构调研，或明确声明“插件无沙箱”为长期状态
- [ ] 将安全复查作为开源发布流程的固定步骤，定期在代码变更中进行安全审计

## 相关文档

- `postmortem/501-open-source-security-pass.md` - 安全复查 postmortem 文档，记录六处漏洞
- `postmortem/README.md` - 报告总数更新
- `electron/plugins/pluginManager.ts` - 插件权限管理逻辑
- `electron/plugins/pluginManager.permissions.test.ts` - 插件权限回归测试
- `docs/plugin-system-design.md` - 插件系统设计文档（修正安全描述）
- `website/docs-src/plugins/getting-started.md` - 插件快速入门文档（修正权限说明）
- `electron/secret-file.ts` / `electron/secret-file.test.ts` - TypeScript 敏感文件写入工具及测试
- `server-go/internal/authbase/secretfile.go` / `secretfile_test.go` - Go 敏感文件写入工具及测试
- `electron/claude-subscription-service.ts` - Claude 订阅 token 写入调用点
- `electron/copilot-service.ts` - Copilot token 写入调用点
- `electron/herdr/live-activity.ts` - 推送 token 写入调用点
- `electron/memory-service.ts` - 记忆数据库参数化改造
- `server-go/internal/claudesub/claudesub.go` - Claude 订阅 token Go 侧写入调用点
- `server-go/internal/copilot/copilot.go` - Copilot token Go 侧写入调用点
- `server-go/internal/herdr/liveactivity.go` - 推送 token Go 侧写入调用点
- `android-native/app/src/main/java/me/yetone/alma/artifacts/HtmlPreview.kt` - Android HTML 预览路径限制
- `android-native/app/src/test/java/me/yetone/alma/artifacts/HtmlPreviewTest.kt` - Android HTML 预览路径测试