# Postmortem: 照片方向修正

## 事故概述

| 属性 | 值 |
|------|-----|
| **事故 ID** | PM-498 |
| **严重级别** | P2 - 中等 (影响用户体验，无数据丢失或安全风险) |
| **影响范围** | 桌面端、Android 端及服务端所有涉及图片上传、展示、标注、缩略图生成的用户 |
| **发生时间** | 2026-12-25 ~ 2026-12-25 |
| **持续时间** | 约 2 分钟（连续修复窗口） |
| **修复 Commits** | 2 个 |

## 事故描述

当用户在桌面端或 Android 端上传用手机竖着拍摄的照片时，模型收到的图片是横躺的，但用户本人在界面中看到的却是正的，因此很难察觉。在桌面端，图片进入输入框、应用截图、团队图片、图库缩略图、图片查看器复制、壁纸以及任务板缩略图时，都因解码 JPEG 时忽略了 EXIF 方向信息，重新编码后方向信息永久丢失。标注功能更严重：画布尺寸来自已转正的显示图，但贴入的像素却是未转正的原始数据，导致标记落在错误位置且图片被拉伸变形。

Android 端还存在独立的内存问题：从 agent 文件或工作区打开大图时，应用会全量解码整张图片并一直保留。超过 2600 万像素的图片会因 canvas 拒绝处理而直接闪退；1200 万像素的照片占用内存高达 48 MB，连续打开多张时峰值可达 109 MB，最终降到 26 MB。此外，Android 端聊天、文件预览和图片查看器同样未按 EXIF 方向转正 JPEG 照片。

服务端任务板缩略图生成同样忽略了 EXIF 方向，导致卡片上的缩略图躺倒。

本次修复同时解决了桌面端、服务端和 Android 端的图片方向问题，以及 Android 端的大图内存崩溃问题。

## 时间线

| 时间 | 事件 | Commit |
|------|------|--------|
| 2026-12-25 10:17:00 | fix(android): 大图不再导致应用崩溃，照片按 EXIF 转正 | `59607b0f1` |
| 2026-12-25 10:19:21 | fix(desktop): 竖拍照片到达模型时保持竖立，且服务端缩略图同步修复 | `a8811ff6e` |

## 根因分析

### 问题 1: 桌面端多处图片处理忽略 EXIF 方向

**文件**: `desktop-native/internal/app/composer_attach.go`, `chatview_team_images.go`, `d1_image_slices.go`, `gw_annotate.go`, `gw_lightbox.go`, `gw_state.go`, `gwcap.go`

**问题**：相机按传感器方向写入像素，旋转角度存放在 EXIF 元数据中。Go 的 `image/jpeg` 解码器不会读取该信息。界面展示使用的 `ui.DecodeBitmap` 早已处理方向，但上述几个代码路径自行调用 `image.Decode` 解码后重新编码为新 JPEG，新 JPEG 不携带 EXIF，方向信息永久丢失。标注路径中画布尺寸来自已转正的显示图（高宽正确），但贴入的像素是未转正的原始数据，两者长宽颠倒，导致标注错位和图片拉伸。

```go
// 问题代码 - composer_attach.go cmpCompress
src, _, err := image.Decode(bytes.NewReader(data))
if err != nil {
    return nil, nil, err
}
// 后续重新编码 JPEG 时 EXIF 已丢失
```

**修复**：新增 `ui.DecodeUpright` 函数，其行为与 `image.Decode` 类似，但对 JPEG 图片会先读取 EXIF 方向并调用 `orient` 转正像素，返回一个方向正确的 `image.RGBA`。所有桌面端图片处理入口统一改用该函数。

```go
// 修复代码 - ui/bitmap.go 新增 DecodeUpright
// DecodeUpright is image.Decode for a picture that is edited or sent on: a
// JPEG photo comes back the way it is to show, as its EXIF orientation says,
// for an encoder writes the pixels and leaves the orientation behind.
func DecodeUpright(data []byte) (image.Image, string, error) {
	img, format, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, "", err
	}
	if o := exifOrientation(data); o > 1 {
		s := orient(scene.NewImage(img), o)
		return &image.RGBA{Pix: s.Pix, Stride: 4 * s.W, Rect: image.Rect(0, 0, s.W, s.H)}, format, nil
	}
	return img, format, nil
}
```

```go
// 修复后 - composer_attach.go cmpCompress
src, _, err := ui.DecodeUpright(data)
if err != nil {
    return nil, nil, err
}
```

### 问题 2: 服务端任务板缩略图与图片读入同样忽略 EXIF

**文件**: `server-go/internal/board/attach.go`, `server-go/internal/turns/native_readimage.go`

**问题**：服务端生成任务板卡片缩略图时使用 `image.Decode` 直接解码 JPEG，不读取 EXIF 方向，导致缩略图躺倒。同时 `native_readimage.go` 中之前手工编写的 EXIF 方向检测逻辑（`imageTurnedByExif`）与其他代码存在重复，且未覆盖所有场景。

```go
// 问题代码 - board/attach.go Thumbnail
img, _, err := image.Decode(bytes.NewReader(raw))
if err != nil {
    return ""
}
```

**修复**：新建服务端内部包 `internal/upright`，提供 `upright.Decode` 函数，行为与 `ui.DecodeUpright` 一致。任务板缩略图改用该函数。同时 `native_readimage.go` 中原有的手工 EXIF 解析逻辑被移除，统一复用 `internal/upright`，agent 读图路径现在共用同一段 EXIF 解析代码。

```go
// 修复代码 - board/attach.go Thumbnail
img, _, err := upright.Decode(raw)
if err != nil {
    return ""
}
```

### 问题 3: Android 端全量解码大图导致内存耗尽与应用崩溃

**文件**: `android-native/app/src/main/java/me/yetone/alma/agents/AgentFilesSheet.kt`, `FilePreviewView.kt`, `ImageViewer.kt`

**问题**：在 agent 文件预览和工作区文件预览中，图片被 `BitmapFactory.decodeByteArray` 一次性全量解码为 `Bitmap` 并长时间持有。超过约 2600 万像素时，底层 canvas 拒绝处理，应用直接闪退；1200 万像素的照片解码后占用 48 MB 内存，连续打开多张照片时内存峰值达到 109 MB，极易触发 OOM。

```kotlin
// 问题代码 - AgentFilesSheet.kt
val data = model.fileBytes(path)
image = withContext(Dispatchers.Default) { BitmapFactory.decodeByteArray(data, 0, data.size) }
    ?: throw AgentError("Not a readable image.")
```

**修复**：引入 `PictureFile` 类，按当前页面显示尺寸仅解码需要的像素；全屏查看器缩放到 2 倍以上时，从保存在手机本地的副本中按需解码，避免在内存中保留全尺寸 Bitmap。图片副本通过 `pictureCopy` 函数写入文件缓存，并设置一天后自动清理。

```kotlin
// 修复代码 - AgentFilesSheet.kt
val data = model.fileBytes(path)
if (!picture.open(data)) throw AgentError("Not a readable image.")
// What the full-screen viewer zooms in to.
imageFile = withContext(Dispatchers.IO) { runCatching { pictureCopy(context, path, data) }.getOrNull() }
```

内存占用从 12MP 照片的 48 MB 降至 10.5 MB，连续打开多张照片时的峰值从 109 MB 降至 26 MB。

### 问题 4: Android 端图片展示与聊天图片未按 EXIF 方向转正

**文件**: `android-native/app/src/main/java/me/yetone/alma/support/RemoteImage.kt`, `chat/ImageViewer.kt`, `artifacts/FilePreviewView.kt`

**问题**：Android 端所有图片解码路径（聊天图片、文件预览、查看器）均直接使用 `BitmapFactory` 解码，未读取 EXIF 方向信息，导致竖拍照片在聊天中、文件列表和查看器中横躺显示。

**修复**：在 `ImageCache.decode`（聊天图片）、`ImageCache.decodePage`（文件页面展示）、查看器缩放路径中统一加入 EXIF 方向处理，解码后使用 `Matrix` 或 `Turn` 枚举按 EXIF 方向转正像素。测试覆盖了八种 EXIF 方向，验证聊天、页面、全页面、缩放、全尺寸等五种解码路径均输出正确方向。

## 修复事故的 Commits

| Commit | 描述 |
|--------|------|
| `59607b0f1` | fix(android): 大图不再导致应用崩溃，照片按 EXIF 转正；引入 PictureFile 按需解码，查看器从本地副本缩放 |
| `a8811ff6e` | fix(desktop): 竖拍照片到达模型时保持竖立；桌面端所有图片处理改用 DecodeUpright，服务端新增 internal/upright 包并用于缩略图 |

## 用户影响

| 影响类型 | 严重程度 | 描述 |
|---------|---------|------|
| **模型输入方向错误** | 高 | 用户上传竖拍照片后，模型收到横躺图片，可能影响识别结果 |
| **Android 大图崩溃** | 严重 | 打开超过 2600 万像素图片应用直接闪退 |
| **标注错位与变形** | 高 | 在未转正像素上叠加已转正坐标，标记落在错误位置且图片拉伸 |
| **内存压力** | 中 | 12MP 照片占用 48 MB，连续打开可导致内存不足 |
| **用户体验混乱** | 中 | 用户看到图片是正的，但发给模型或共享出去后方向错误 |

## 经验教训

### 1. 解码-再编码会永久丢失 EXIF 方向

Go 的 `image/jpeg` 和 Android 的裸 `BitmapFactory` 都不会读取 EXIF 方向。任何“解码后重新编码”的路径都会丢弃方向信息。必须使用能够解析并应用 EXIF 方向的解码函数，或手动读取并转正。

**行动项**: 在代码审查中标记所有 `image.Decode` 和 `BitmapFactory.decode*` 的使用点，要求改为方向安全的解码辅助函数。

### 2. 大图必须按显示尺寸解码，全量加载是移动端大忌

手机相机照片动辄数十 MB，全量解码不仅内存占用高，还可能触发底层 canvas 硬限制导致崩溃。应严格遵循“需要多少解多少”的原则，并为查看器提供本地文件副本以支持缩放。

**行动项**: 建立 Android 图片加载规范，强制使用按需解码组件，禁止直接 `decodeByteArray` 加载用户图片。

### 3. 一个平台发现的问题值得立即横向排查其他平台

本次桌面端的 EXIF 问题是在处理 Android 大图问题时顺手发现的。如果只修复 Android，桌面端和服务端仍会继续产生错误图片。跨平台共享同类逻辑（如 EXIF 解析）的命名和实现应统一。

**行动项**: 建立跨平台图片处理库，至少统一 EXIF 方向解析逻辑，避免各平台各写一套。

### 4. 测试必须覆盖 EXIF 八种方向

仅测试“方向 1”（无旋转）无法发现此类问题。本次修复补上了桌面端和服务端的八方向测试，以及 Android 的八方向测试，确保所有解码路径都验证了尺寸和四角颜色。

**行动项**: 将 EXIF 八方向测试加入 CI 的图片处理回归测试集。

## 预防措施

### 短期
- [ ] 审查桌面端、服务端、Android 端所有 `image.Decode` / `BitmapFactory.decode*` 调用点，替换为 `DecodeUpright` / `upright.Decode` / 方向安全解码器
- [ ] 增加 Android 大图压力测试（>26MP）到 CI，验证不再闪退
- [ ] 为 Android 内存峰值设置监控告警，防止全量解码回归
- [ ] 更新团队代码规范，明确禁止直接解码用户提供的图片而不处理 EXIF

### 长期
- [ ] 建立跨平台统一图片处理库，桌面端 `ui.DecodeUpright`、服务端 `internal/upright`、Android 的 EXIF 处理逻辑合并为共享组件
- [ ] 实现图片方向信息的端到端一致性测试，覆盖上传、展示、标注、缩略图全链路
- [ ] 将 Android 大图处理抽象为独立组件，所有图片入口统一接入
- [ ] 定期扫描 codebase 中缺失 EXIF 处理的解码调用

## 相关文档

- `desktop-native/third_party/mygo/ui/bitmap.go` - 新增 `DecodeUpright` 函数，统一 EXIF 方向处理
- `desktop-native/internal/app/composer_attach.go` - 输入框截图压缩改为方向安全解码
- `desktop-native/internal/app/chatview_team_images.go` - 团队图片上传与复制改为方向安全解码
- `desktop-native/internal/app/d1_image_slices.go` - 长图切片压缩改为方向安全解码
- `desktop-native/internal/app/gw_annotate.go` - 标注底图展平改为方向安全解码
- `desktop-native/internal/app/gw_lightbox.go` - 图片查看器复制改为方向安全解码
- `desktop-native/internal/app/gw_state.go` - 图库缩略图改为方向安全解码
- `desktop-native/internal/app/gwcap.go` - 壁纸加载与保存改为方向安全解码
- `desktop-native/internal/app/photo_upright_test.go` - 桌面端八方向测试及辅助函数
- `server-go/internal/upright/upright.go` - 服务端 EXIF 方向安全解码包
- `server-go/internal/board/attach.go` - 任务板缩略图改用 `upright.Decode`
- `server-go/internal/board/thumb_upright_test.go` - 服务端缩略图方向测试
- `server-go/internal/turns/native_readimage.go` - Agent 读图路径统一复用 `internal/upright`
- `android-native/app/src/main/java/me/yetone/alma/agents/AgentFilesSheet.kt` - 文件预览改用 `PictureFile` 按需解码
- `android-native/app/src/main/java/me/yetone/alma/artifacts/FilePreviewView.kt` - 工作区文件预览同理修复
- `android-native/app/src/main/java/me/yetone/alma/chat/ImageViewer.kt` - 查看器从本地副本缩放
- `android-native/app/src/main/java/me/yetone/alma/support/RemoteImage.kt` - 聊天图片 EXIF 方向处理
- `android-native/app/src/androidTest/java/me/yetone/alma/artifacts/PictureFileTest.kt` - Android 端大图崩溃与方向测试
- `postmortem/496-a-big-photo-from-files-ended-the-app.md` - Android 大图事故报告
- `postmortem/497-an-upright-photo-reached-the-model-on-its-side.md` - 桌面/服务端照片方向事故报告