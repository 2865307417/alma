# Postmortem: 开源后的安全复查，补上六处漏洞

## 事故概述

| 属性 | 值 |
|------|-----|
| **事故 ID** | PM-501 |
| **严重级别** | P1 - 高（本机文件和登录凭据可能外泄；没有发现被利用的迹象） |
| **影响范围** | Android 的 HTML 预览、`alma` 命令行、桌面端和服务端的登录凭据文件、记忆数据库、插件权限、机器人群聊 |
| **发现方式** | 仓库公开后的代码复查，不是用户报告 |
| **修复版本** | 0.4.3046 / Android 10.15 |

## 根因与修复

### 1. Android 的 HTML 预览能读电脑上的任何文件

**文件**：`android-native/.../artifacts/HtmlPreview.kt`

打开工作区以外的网页文件时，页面里的脚本可以按绝对路径请求电脑上的任何文件，响应还带着 `Access-Control-Allow-Origin: *`。一个下载来的网页就能读走 `~/.ssh` 里的私钥再发出去。桌面端早有"只能读网页所在文件夹"的规则（`absPageURL`），Android 移植时漏掉了。

**修复**：新增 `besidePage`，网页只能读自己和所在文件夹以内的文件，隐藏文件和文件夹一律拒绝；去掉了 `Access-Control-Allow-Origin`。

### 2. `alma` 命令行把用户输入拼进 shell

**文件**：`bin/alma`

`skill search`、`skill install`、`selfie take` 等命令把参数拼成字符串交给 `execSync`。`JSON.stringify` 不是 shell 转义：双引号里的 `$(…)` 照样会执行。技能名常常来自网页或模型输出，不能当成可信内容。

**修复**：改用 `execFileSync` 传参数数组。Windows 上的 `npx` 是 `.cmd`，只能经过 cmd.exe，所以逐个加引号，并拒绝引号管不住的字符。

### 3. 登录凭据文件对本机所有用户可读

**文件**：`claude-subscription-service.ts`、`copilot-service.ts`、`herdr/live-activity.ts`，以及 Go 侧的 `claudesub.go`、`copilot.go`、`liveactivity.go`

写文件时没有指定权限，默认是 0644。

**修复**：统一走 `writeSecretFile` / `authbase.WriteSecret`，权限 0600。`mode` 只对新建的文件生效，所以旧文件会先收紧权限再写。

### 4. 记忆数据库用字符串拼 SQL

**文件**：`electron/memory-service.ts`

全部改成预编译语句加参数。

### 5. 用户拒绝过的插件权限会被自动授予

**文件**：`electron/plugins/pluginManager.ts`

`requestPermission` 只看 manifest 里有没有写，不看用户是否已经拒绝。设计文档还写着插件在隔离环境里运行，实际上没有任何隔离。

**修复**：拒绝过的权限保持拒绝。文档改为如实说明：插件没有沙箱，权限在安装时授予，不是安全边界。

### 6. 机器人群聊的数据库错误被丢掉

**文件**：`server-go/internal/bots/orchestrator.go`、`room_lanes.go`、`server/bots.go`

建群、加成员、删群时忽略了数据库错误，失败了界面也显示成功，还可能留下没有群的空聊天，或者有两个组长的群。

**修复**：建群和加成员各用一个事务，错误一路返回到界面；删群时先删聊天，失败了群还在，可以再删一次。

## 经验教训

1. **移植功能时，安全规则也要一起移植。** 桌面端的限制写在一个函数里，Android 只抄了功能。移植时先搜原实现里的拒绝分支，再补上对应的测试。
2. **`JSON.stringify` 不是 shell 转义。** 要运行外部命令，就传参数数组。
3. **凭据文件只能用统一的函数写。** 新增凭据文件时用 `writeSecretFile` 或 `authbase.WriteSecret`，不要直接调用 `writeFile`。
4. **文档不能承诺没做的隔离。** 没做的安全功能要写明没做。
5. **`_, _ = db.Exec(…)` 之后不能报告成功。**

## 预防措施

- `HtmlPreviewTest.kt`：上级目录、隐藏文件、盘符根目录、Windows 路径、带 `//` 和 `/./` 的链接。
- `HtmlPageFolderTest.kt`（设备测试）：真的 WebView 里，网页自己的样式、脚本和 `fetch` 正常，读 `.ssh`、上级目录和 `.env` 得到 403，请求不会发到电脑。
- `secretfile_test.go`、`secret-file.test.ts`：新文件是 0600，旧的 0644 文件会被收紧。
- `pluginManager.permissions.test.ts`：拒绝过的权限不会被重新授予。
- `room_errors_test.go`：数据库出错时返回错误，不留半成品。
