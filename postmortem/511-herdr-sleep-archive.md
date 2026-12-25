# Postmortem: Herdr 休眠与归档生命周期修复

## 事故概述

| 属性 | 值 |
|------|-----|
| **事故 ID** | PM-511 |
| **严重级别** | P1 - 高（休眠功能大面积失效、内存持续占用、Windows 下聊天丢失/反复复活） |
| **影响范围** | 所有启用了“闲置聊天自动休眠”的 Herdr 用户；Windows 下拥有大量休眠聊天并触发“为释放终端而归档”的用户；使用 agy 或 Claude Code 的聊天 |
| **发生时间** | 2026-12-25 14:19:11 ~ 14:59:51 (+0800) |
| **持续时间** | 修复间隔约 41 分钟；线上实际影响自 2026-12-21 起约 4 天 |
| **修复 Commits** | 2 个 |

## 事故描述

本次事故由两个相互关联的休眠/归档生命周期缺陷组成。

第一个缺陷是归档聊天被每分钟复活并最终丢失。Windows 机器上存在大量休眠聊天时，Alma 会归档最旧的休眠聊天以释放终端。但该归档复用了旧 idle sweep 的 `"auto"` 原因。旧逻辑会每分钟自动重新打开 `"auto"` 归档的聊天，因此新的归档聊天被反复复活、再次归档，形成固定循环。与此同时，归档操作没有将聊天从 sleeping 列表移除，重新打开时系统误判该聊天仍开着，导致它从 Archive 移除但又不生成标签页，最终从两个列表中消失。日志显示 `archived 32 sleeping chats` 与 `reopened 32 auto-archived chats` 每轮交替出现，标签页数量从 232 持续下降到 141、123、117，Archive 始终为空，最后仅剩 2 个工作区与 5 个标签页。

第二个缺陷是闲置聊天无法入睡，内存与 CPU 持续攀升。休眠扫描每轮最多处理 4 个最久未活跃的聊天。Go 移植版未接通 `SessionOf` 回调，导致每个 agy 聊天固定因“没有会话”而失败；而失败后退避只对 `busy` 错误生效，其他失败下一分钟又排回队首。于是四个无法休眠的聊天占满了每分钟几乎全部名额，后面的聊天永远轮不到。此外，Claude Code 自带的 `git fsmonitor--daemon run` 被误判为后台工作，导致聊天永远无法休眠；每次检查还通过 `ps -axo` 和 `lsof` 扫描整台 Mac，造成每分钟 450~500ms 的 CPU 尖峰。

## 时间线

| 时间 | 事件 | Commit |
|------|------|--------|
| 2026-12-21 | Alma 开始为释放 Windows 终端而归档休眠聊天，但复用了旧 idle sweep 的 `"auto"` 原因，埋下复活循环 | — |
| 2026-12-25 14:19:11 | 修复归档原因与生命周期：新增 `"room"` 原因，归档时移出 sleeping 列表，清理已无标签页的休眠聊天 | `0c1acf739` |
| 2026-12-25 14:59:51 | 修复闲置聊天无法休眠：任何失败都退避，接通 agy 会话，排除 git watcher，改用内核/锁文件轻量检查 | `969f26936` |

## 根因分析

### 问题 1: 归档原因字段被复用，`"auto"` 同时承载两种互斥语义

**文件**: `electron/herdr/archive.ts`, `server-go/internal/herdr/archive.go`

**问题**：`"auto"` 原本表示旧 idle sweep 归档的聊天，`RestoreAutoArchived` 会每分钟将它们自动恢复为休眠状态。2026-12-21 引入的“为房间/终端释放而归档”本应使用新的原因，但仍写入了 `"auto"`。恢复器无法区分这两类归档，导致新归档的聊天每分钟被打开，打开后又被另外一条规则归档，形成循环。

```typescript
// electron/herdr/archive.ts

// 问题代码
export interface ArchivedChat {
    // ...
    /**
     * 'manual': the user archived it; 'auto': the old idle sweep did, waiting
     * to be opened again asleep; 'past': a session on disk for the
     * workspace's folder that no tab holds (past-sessions.ts), never stored.
     */
    reason: 'auto' | 'manual' | 'past';
}

// ...
// 问题代码
reason: o.reason === 'manual' ? 'manual' : 'auto',
```

```typescript
// 修复代码
export interface ArchivedChat {
    // ...
    /**
     * 'manual': the user archived it; 'room': alma-server did, to free a
     * sleeping chat's terminal (ptyroom.go), and it stays archived; 'auto':
     * the old idle sweep did, waiting to be opened again asleep; 'past': a session on disk for the
     * workspace's folder that no tab holds (past-sessions.ts), never stored.
     */
    reason: 'auto' | 'manual' | 'room' | 'past';
}

// ...
reason: o.reason === 'manual' || o.reason === 'room' ? o.reason : 'auto',
```

Go 端同步增加跨版本迁移。2026-12-21 之后写出的 `"auto"` 都被重新解释为 `"room"`，而旧 idle sweep 到 11-29 已移除，因此不会误伤旧数据：

```go
// server-go/internal/herdr/archive.go

// 新增常量与时间线
const ArchivedForRoom = "room"
const roomSince = 1_797_811_200_000 // 2026-12-21

// 问题代码
reason := "auto"
if o.Val("reason") == "manual" {
    reason = "manual"
}

// 修复代码
at, _ := o.Val("archived_at").(float64)
reason := "auto"
switch v := o.Val("reason"); {
case v == "manual", v == ArchivedForRoom:
    reason = v.(string)
case v == "auto" && at >= roomSince:
    reason = ArchivedForRoom
}
```

### 问题 2: 归档操作未将聊天从 sleeping 列表移除，导致聊天从两个列表同时消失

**文件**: `server-go/internal/herdr/runtime_archive.go`, `electron/herdr/archive.ts`

**问题**：结束标签页时，聊天会从 sleeping 列表移除；但归档路径没有同步清理。重新打开一个已归档聊天时，系统先问“它是否已经开着”，残留在 sleeping 列表中的条目带有会话，被判定为“已打开”。于是聊天从 Archive 列表中移除，但又没有可用的标签页，结果既不处于 Archive，也不处于 sleeping，从用户可见的两个列表中消失。

修复后，归档操作会同时把聊天从 sleeping 列表删除。新增测试明确验证了这一不变量：

```go
// server-go/internal/herdr/archive_loop_test.go

if e := r.Sleep.Get("w1:p1"); e != nil {
    t.Fatalf("an archived chat is still asleep in a tab: %s", jsonx.MarshalString(e))
}
for i := 0; i < 3; i++ {
    if n := r.RestoreAutoArchived(); n != 0 {
        t.Fatalf("opened %d again", n)
    }
}
l := r.Archive.List()
if len(l) != 1 || l[0].Val("session") != loopSession || l[0].Val("reason") != "room" {
    t.Fatalf("archived: %s", jsonx.MarshalString(l))
}
```

### 问题 3: sleeping 列表清理钩子在 Go 运行时常驻路径中未接线

**文件**: `server-go/internal/herdr/runtime.go`, `server-go/internal/herdr/runtime_restore.go`, `server-go/internal/herdr/runtime_sleep.go`

**问题**：Node 端会在标签页关闭五分钟后把对应休眠聊天从 sleeping 列表丢弃。Go 端虽然保留了这段代码和测试，但未在生产运行时组装时设置触发它的钩子。结果这些已经没有标签页的聊天仍被计入终端占用，使 sweep 继续尝试归档更多聊天，并最终触发 PM-507 的循环与丢失。

修复后：

- 对“标签页已消失五分钟”的休眠聊天，从 sleeping 列表删除；
- 但只有对该 herdr 仍能应答的聊天才丢弃；herdr 离线时，其标签页不应从快照中消失；
- 在 Windows 路径中，如果在 Alma 启动时标签页已经消失，则该聊天转入 Archive，而不是被直接遗忘，从而找回此次事故中丢失的聊天。

新增测试覆盖了关闭标签页后的清理，以及“已丢失聊天应回到 Archive 而不是被遗忘”：

```go
// server-go/internal/herdr/archive_loop_test.go

func TestSleepingListDropsClosedTabs(t *testing.T) { ... }
func TestLostSleepingChatsComeBackArchived(t *testing.T) { ... }
```

### 问题 4: 大量终端同时恢复存在 5 分钟硬限制，229 个聊天无法全部恢复

**文件**: `server-go/internal/herdr/runtime_restore.go`

**问题**：合并结束的终端以每 5 秒 4 个的速度重新打开，超过 5 分钟就放弃。229 个