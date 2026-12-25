# Postmortem: Windows 计算机文件夹列表缺少 WSL 发行版及选择路径问题

## 事故概述

| 属性 | 值 |
|------|-----|
| **事故 ID** | PM-513 |
| **严重级别** | P1 - 高（关键功能缺失，影响用户选择 WSL 文件夹） |
| **影响范围** | 所有需要在 Windows 计算机上通过 Alma 选择 WSL 文件夹的用户，包括：远程设备（手机/其他电脑）浏览 “This PC”、桌面端新建项目或工作区的文件夹浏览、Windows 本机新工作区的 “Choose…” 原生文件夹选择器 |
| **发生时间** | 2026-12-25（用户报告日期，修复提交同日） |
| **持续时间** | 约 16 分钟（两个修复提交间隔；实际用户可见影响时间可能更长） |
| **修复 Commits** | 2 个 |

## 事故描述

用户报告：在一台 Windows 计算机上，通过另一台电脑或手机选择文件夹时，Alma 自己绘制的文件夹列表 “This PC” 只列出了 `C:`、`D:` 等盘符，完全没有列出 WSL 发行版。用户若想选择 WSL 内部的文件夹，只能手动输入 `\\wsl.localhost\<发行版>\…` 完整 UNC 路径。

在桌面端，选择到 WSL 路径后，路径栏显示的是无效的层级步骤，例如 `\`、`\wsl.localhost`，让用户无法理解当前所在的目录层级，也无法通过路径栏向上导航。

同一问题的下半部分发生在本机：在新工作区对话框中点击 “Choose…” 打开 Windows 原生文件夹选择器时，Alma 从未告诉系统应该从哪里开始浏览。即使用户已经在字段里输入了 `\\wsl.localhost\…`，对话框仍然打开到 Windows 上次使用的位置，而不是用户输入的位置。任何其他文件对话框都可能移动这个“上次位置”，因此该行为可能时好时坏。

根因是 Alma 在自绘文件夹列表时，只枚举了 Windows 盘符 `A:\` 到 `Z:\`，而 WSL 发行版通过 UNC 路径 `\\wsl.localhost\<distro>\` 暴露，并不是盘符；同时，路径栏和父目录解析逻辑把 Windows 路径顶层一律当作单个盘符处理，没有考虑 UNC 路径的前两个组件（主机名和共享名）。另外，本机原生选择器也没有接收到用户已输入的路径作为起始位置。

## 时间线

| 时间 | 事件 | Commit |
|------|------|--------|
| 2026-12-25 15:09 | 修复远程文件夹列表和桌面路径栏：在 “This PC” 中列出 WSL 发行版，并正确解析 UNC 顶层路径 | `eb950834c` |
| 2026-12-25 15:25 | 修复本机新工作区 “Choose…” 从用户输入的路径打开，并处理 `\\wsl.localhost` 这类无 stat 的 shell 命名空间路径 | `5e0582cf1` |

## 根因分析

### 问题 1: 文件夹枚举只扫描盘符 A-Z，WSL 发行版不在其中

**文件**: `server-go/internal/herdr/dirs.go`、`server-go/internal/fsbrowse/fsbrowse.go`

**问题**：Alma 在远程设备上自绘文件夹列表时，两个后端接口都只探测 Windows 盘符：

- `GET /api/herdr/dirs` 中的 `windowsDrives()`
- `GET /api/fs/browse?path=This PC` 中的 `browseDrives()`

WSL 发行版不是盘符，因此永远不会出现在列表中。虽然后续打开路径的逻辑已经支持 `\\wsl.localhost\<distro>\…`，但选择侧的列表没有它。

**修复**：引入 `workspaces.WslRoots`，从已缓存的 `wsl.exe -l -v` 结果中获取每个发行版的顶层路径，默认发行版排在前面，每秒缓存一次，列表最多等待 2 秒，并排除 Docker Desktop 自己的发行版。只读取列表，不触碰发行版本身，因此不会因为查看 “This PC” 而启动已停止的发行版。`browseDrives` 现在会在盘符后追加 WSL 目录项。

```go
// 问题代码（browseDrives 仅列出盘符）
// browseDrives is the This PC listing: the drive roots, never a folder to
// pick.
func browseDrives(w http.ResponseWriter, r *http.Request, home string) error {
	entries := []any{}
	for _, root := range listDrives() {
		...
	}
	...
}
```

```go
// 修复代码
// WslRoots is the tops of the WSL distros This PC lists after the drives
// (workspaces.WslRoots, which imports this package).
var WslRoots func() []string

// browseDrives is the This PC listing: the drive roots and the WSL distros,
// never a folder to pick.
func browseDrives(w http.ResponseWriter, r *http.Request, home string) error {
	entries := []any{}
	for _, root := range listDrives() {
		...
	}
	if WslRoots != nil {
		for _, root := range WslRoots() {
			e := jsonx.NewObject()
			e.Set("name", wslName(root))
			e.Set("path", root)
			entries = append(entries, e)
		}
	}
	...
}
```

### 问题 2: `parentOf` 未将 WSL 根目录识别为可返回 “This PC” 的顶层

**文件**: `server-go/internal/fsbrowse/paths.go`

**问题**：浏览接口的父目录计算逻辑只把盘符根（如 `C:\`）视为可以返回 “This PC” 的顶层。对于 `\\wsl.localhost\Ubuntu\` 这样的 WSL 根，`parentOf` 返回 `nil`，破坏了向上导航。

**修复**：新增 `wslRoot` 正则表达式和 `wslName` 辅助函数，使 WSL 根目录与盘符根一样，父目录返回 `thisPC`，同时在列表中显示为 `Ubuntu (WSL)`。

```go
// 问题代码
if driveRoot.MatchString(dir) {
	return thisPC
}
return nil
```

```go
// 修复代码
var wslRoot = regexp.MustCompile(`(?i)^\\\\wsl(?:\.localhost|\$)\\([^\\]+)\\?$`)

func wslName(root string) string {
	if m := wslRoot.FindStringSubmatch(root); m != nil {
		return m[1] + " (WSL)"
	}
	return root
}

if driveRoot.MatchString(dir) || wslRoot.MatchString(dir) {
	return thisPC
}
```

### 问题 3: 桌面端路径栏假设 Windows 顶层永远是单个盘符，UNC 路径被错误拆分

**文件**: `desktop-native/internal/app/hds_folder_browse.go`

**问题**：桌面端路径栏 `hdsCrumbs` 对 Windows 路径的顶层处理是取第一个 `\` 之前的部分作为盘符顶层。对于 `\\wsl.localhost\Ubuntu\home\me`，第一个 `\` 位于索引 0，因此顶层被截断为 `\`，后续步骤变成 `\wsl.localhost` 等无效层级。

同时，文件夹列表在 `b.atDrives` 状态下直接显示原始名称 `\\wsl.localhost\Ubuntu\`，而不是用户友好的 `Ubuntu (WSL)`。

**修复**：新增 `hdsWinTop` 正确计算 Windows 盘符或共享的顶层；新增 `hdsDriveLabel` 将 WSL 发行版路径显示为 `Ubuntu (WSL)`。列表渲染时使用 `label` 代替原始 `name`。

```go
// 问题代码
top := sep
if sep == `\` {
	if i := strings.Index(p, `\`); i >= 0 {
		top = p[:i+1]
	}
}
out = append(out, hdsCrumb{strings.TrimSuffix(top, `\`), top})
```

```go
// 修复代码
top := sep
if sep == `\` {
	top = hdsWinTop(p)
}
out = append(out, hdsCrumb{hdsDriveLabel(strings.TrimSuffix(top, `\`)), top})
```

```go
// hdsWinTop is the top of the Windows disk or share p is on.
func hdsWinTop(p string) string {
	from, names := 0, 1
	if strings.HasPrefix(p, `\\`) {
		from, names = 2, 2
	}
	for i := from; i < len(p); i++ {
		if p[i] == '\\' {
			if names--; names == 0 {
				return p[:i+1]
			}
		}
	}
	return p
}
```

```go
// hdsDriveLabel is how a drive's name reads in the list and the path bar: a
// WSL distro's top, \\wsl.localhost\Ubuntu, is Ubuntu (WSL); the rest as is.
func hdsDriveLabel(name string) string {
	low := strings.ToLower(name)
	for _, host := range []string{`\\wsl.localhost\`, `\\wsl$\`} {
		if strings.HasPrefix(low, host) {
			if distro := strings.Trim(name[len(host):], `\`); distro != "" && !strings.Contains(distro, `\`) {
				return distro + " (WSL)"
			}
		}
	}
	return name
}
```

### 问题 4: 本机 “Choose…” 未向系统文件对话框传递起始路径

**文件**: `desktop-native/internal/app/d1_hds_browse.go`、`desktop-native/internal/app/hds_folders.go`

**问题**：本机新工作区的 “Choose…” 调用 `pickFolder`，但 `pickFolder` 运行 OS 文件对话框时没有传入任何 `DefaultPath`。即使用户已经输入了 `\\wsl.localhost\Ubuntu\home\ray`，对话框也会打开到系统上次使用的位置。系统记住的“上次位置”可能被任意其他文件对话框改变，导致用户时好时坏。

**修复**：新增 `pickFolderFrom`，它通过 `pickStart` 计算应该从哪里打开，并传入 `openFolderPicker`。`pickStart` 会依次尝试用户输入的路径本身，然后逐级向上查找最近存在的父目录。支持 `~`、正斜杠、盘符路径和 UNC 路径。对于没有 stat 的裸 `\\wsl.localhost`，原样返回，因为它只能由 Windows shell 打开（用于列出发行版）。`hdsPickFrom` 在 Windows 上且用户未输入路径时，从最近使用的工作区目录中选取一个合理的起点，避免对话框被任意上次位置带偏。

```go
// 问题代码
func (a *App) d1HdsPickFolder() {
	a.pickFolder(func(path string) { a.hds.newWsFolder = path })
}
...
paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{Directory: true, CreateDirectories: true})
```

```go
// 修复代码
func (a *App) d1HdsPickFolder(st *herdr.Store) {
	var recent []string
	if st != nil {
		recent = hdsRecentFolders(st.State().Snapshot)
	}
	a.pickFolderFrom(hdsPickFrom(a.hds.newWsFolder, recent, runtime.GOOS == "windows"), func(path string) { a.hds.newWsFolder = path })
}
...
paths, err := openFolderPicker(pickStart(from, folderThere))
```

### 问题 5: Windows 原生文件对话框错误拆分无 stat 的伪路径

**文件**: `desktop-native/third_party/mygo/internal/windows/dialog.go`

**问题**：Windows 文件对话框在设置 `DefaultPath` 时，只要 `os.Stat` 失败或路径不是目录，就把它拆成“父目录 + 文件名”。对于文件夹选择器来说，`\\wsl.localhost` 这类路径没有 stat，但它是 shell 命名空间中的有效顶层，应当作为文件夹原样传递，而不是被拆开。

**修复**：仅当不是文件夹选择器（`fosPickFolders` 未设置）时，才进行目录/文件名拆分。文件夹选择器现在会把无 stat 的路径作为目录直接传给系统对话框。

```go
// 问题代码
if defaultPath != "" {
	dir, name := defaultPath, ""
	if st, err := os.Stat(defaultPath); err != nil || !st.IsDir() {
		dir, name = filepath.Dir(defaultPath), filepath.Base(defaultPath)
	}
	...
}
```

```go
// 修复代码
if defaultPath != "" {
	dir, name := defaultPath, ""
	// A picker of folders gets a folder. It may be one only the shell
	// knows: `\\wsl.localhost`, which has no stat, lists the distros.
	if st, err := os.Stat(defaultPath); opts&fosPickFolders == 0 && (err != nil || !st.IsDir()) {
		dir, name = filepath.Dir(defaultPath), filepath.Base(defaultPath)
	}
	...
}
```

## 引起事故的 Commits

| 问题 | 根因 |
|------|------|
| 初始实现只枚举 `A:\` 到 `Z:\` 盘符 | 将 Windows 可访问位置等同于驱动器盘符 |
| `parentOf` 与路径栏顶层解析只处理单字符盘符 | 对 UNC 路径 `\\host\share\…` 的顶层切分不正确 |
| 原生文件夹选择器未传 `DefaultPath` | 忽略用户当前输入，完全依赖系统记忆位置 |
| Windows 对话框在 stat 失败时一律拆分路径 | 未考虑 WSL/shell 命名空间等伪路径 |

## 修复事故的 Commits

| Commit | 描述 |
|--------|------|
| `eb950834c` | fix(folders): a Windows computer's folder list names its WSL distros — 在远程文件夹列表和桌面端路径栏中支持并正确显示 WSL 发行版；修正 UNC 顶层路径解析 |
| `5e0582cf1` | fix(folders): New workspace's Choose… opens at the folder typed — 本机新工作区 “Choose…” 从用户输入路径打开；处理 `\\wsl.localhost` 等无 stat 路径；Windows 下无输入时使用最近工作区路径作为起点 |

## 用户影响

| 影响类型 | 严重程度 | 描述 |
|---------|---------|------|
| **功能缺失** | 高 | “This PC” 中缺少 WSL 发行版，用户无法通过 UI 选择 WSL 文件夹 |
| **操作困难** | 中 | 用户必须手动输入完整 UNC 路径 `\\wsl.localhost\Ubuntu\…` |
| **导航失效** | 中 | 桌面路径栏显示 `\`、`\wsl.localhost` 等无效层级，无法正确向上导航 |
| **本机对话框行为异常** | 高 | “Choose…” 忽略用户输入，打开到系统上次位置，可能远离目标 WSL 路径 |
| **用户困惑与信任下降** | 中 | 同一操作可能时好时坏，用户难以理解为何无法选择 WSL 文件夹 |

## 经验教训

### 1. Windows 的“所有可访问位置”不等于盘符

Windows 上的文件夹不仅存在于 `C:\`、`D:\` 等盘符，还包括 WSL 发行版（`\\wsl.localhost\<distro>\`）以及其他 shell 命名空间。文件夹选择功能必须把这些位置视为一等公民，而不是只枚举盘符。

**行动项**: 在 Windows 文件浏览功能中显式定义并测试所有支持的路径命名空间：驱动器、WSL 发行版、网络共享。

### 2. UNC 路径的顶层解析必须基于路径类型

单个盘符路径的顶层是 `C:\`，但 UNC 路径的顶层是 `\\host\share\`。路径栏、父目录计算和向上导航必须根据路径类型选择解析策略，不能假设第一个 `\` 或第一个路径段就是顶层。

**行动项**: 为 Windows 路径解析建立统一工具函数，并补充盘符、UNC、WSL 路径的单元测试，避免多处实现不一致。

### 3. 原生系统对话框也需要显式的起始路径

系统文件对话框不会自动理解应用上下文中用户输入的目标路径。应用必须显式传入 `DefaultPath` 或等效起始位置。对于无法 `stat` 但实际有效的 shell 命名空间路径（如 `\\wsl.localhost`），不能因为 `stat` 失败就拆成“目录 + 文件名”。

**行动项**: 审查所有打开 OS 文件/文件夹选择器的调用点，确保传入合适的初始路径，并覆盖 UNC/WSL 伪路径测试。

### 4. 选择端需要与打开端同步支持新路径类型

WSL 路径在“打开”端已经受支持，但“选择”端并没有相应地列出这些路径。当一种路径类型被教会给系统的一部分时，所有相关的选择、导航和展示界面都需要同步支持。

**行动项**: 对新的路径类型进行端到端影响评估，不只是针对最终消费方，还要覆盖所有选择器和导航入口。

## 预防措施

### 短期

- [ ] 在真实 Windows + WSL 环境手动验证：远程 “This PC” 列表、桌面端路径栏、本机 “Choose…” 对话框。
- [ ] 审查所有调用 `mygo.Dialog.Open` 的位置，确保文件夹选择器传入了合理的 `DefaultPath`。
- [ ] 继续补充 `hdsWinTop`、`wslName`、`pickStart` 等路径处理函数的单元测试。

### 长期

- [ ] 将 Windows 可访问位置枚举抽象为统一接口，同时涵盖盘符、WSL 发行版和网络共享。
- [ ] 建立跨设备文件夹选择的端到端测试，覆盖桌面、手机和远程计算机场景。
- [ ] 提供统一的 Windows 路径解析库，避免多个模块各自实现盘符/UNC/WSL 顶层判断。
- [ ] 为 “最近使用工作区作为起始路径” 策略补充文档与测试，使原生选择器的起点行为可预测。

## 相关文档

- `server-go/internal/herdr/dirs.go` - `/api/herdr/dirs` 后端文件夹列表，Windows 盘符与 WSL 根目录
- `server-go/internal/fsbrowse/fsbrowse.go` - `/api/fs/browse` 的 “This PC” 列表整合 WSL 发行版
- `server-go/internal/fsbrowse/paths.go` - 父目录/顶层判断与 WSL 名称显示
- `server-go/internal/workspaces/wsl_path.go` - `WslRoots` 获取 WSL 发行版根路径
- `desktop-native/internal/app/hds_folder_browse.go` - 桌面端文件夹浏览列表与路径栏
- `desktop-native/internal/app/hds_folders.go` - 文件夹选择器起始路径计算
- `desktop-native/internal/app/d1_hds_browse.go` - 新工作区 “Choose…” 入口
- `desktop-native/third_party/mygo/internal/windows/dialog.go` - Windows 原生文件对话框路径处理
- `postmortem/511-a-windows-computers-folder-list-had-no-wsl.md` - 原始事故记录
- `desktop-native/internal/app/hds_folder_browse_test.go`、`hds_pick_from_test.go`、`server-go/internal/fsbrowse/g306_test.go` - 相关测试覆盖