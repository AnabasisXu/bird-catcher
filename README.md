# Bird Catcher

把 X/Twitter 的推文、评论与文章保存成干净的 Markdown。图片和视频可选下载，默认关闭。

> Bird Catcher 只处理浏览器已经拿到的内容。评论区优先读取 X 已返回的 TweetDetail 响应；没有可用响应时才回退到滚动抓取，不会伪造请求补齐未加载的回复。

脚本只在 `x.com` / `twitter.com`（含 `mobile.` 等子域）上运行，其他站点不注入。

## 功能

- X 推文详情：正文、投票、图片、视频、已渲染评论、附带文章
- X 文章页：标题、作者、正文图片
- 长推文：解析 `twitterArticleReadView` 的标题和正文
- 评论区：优先使用 GraphQL 响应，通常不需要滚动
- X 结构变化时回退到通用正文识别，可用 `__md.pick()` 手动指定容器
- 图片：统一取 `name=orig`
- 视频：从 X 的 GraphQL 响应里取 MP4，按短边 ≤720 选最高码率
- 输出：`Alt+W` 保存；`Alt+Shift+W` 复制当前页面，不滚动
- 媒体关闭时只保存 `.md`，图片/视频保留远程链接
- 媒体开启时保存 `.zip`，包含与压缩包同名的 Markdown 和 `media/` 本地媒体

## 安装

1. 安装 [Tampermonkey](https://www.tampermonkey.net/)。
2. 打开 [`bird-catcher.user.js`](https://raw.githubusercontent.com/AnabasisXu/bird-catcher/main/bird-catcher.user.js)，点“安装”。
3. 安装或更新后刷新一次 X 页面。脚本用 `document-start` 挂载 X 的响应捕获，不刷新拿不到当前页的视频 MP4。

Release 页也会附带 `.user.js` 文件。

## 使用

| 操作 | 结果 |
| --- | --- |
| `Alt+W` | 保存当前页面 |
| `Alt+Shift+W` | 复制当前页面；优先使用已缓存的 GraphQL 评论 |
| 浮窗「保存」 | 同 `Alt+W` |
| 浮窗「复制」 | 同 `Alt+Shift+W` |

X 页面右下角有一个浮窗：

- 标题栏可拖动，「–」收成 `MD` 圆点
- 「下载媒体」开关默认关闭，会记住上次选择
- 关闭：保存 `.md`，图片/视频保留远程链接
- 开启：保存 `.zip`；单条推文和文章页生效
- 抓取或下载时，状态行显示进度，并出现「取消」

如果浮窗没有出现，先刷新 X 页面；仍没有时，从 Tampermonkey 菜单点「显示浮窗」，或执行：

```js
__md.panel.show()
```

## ZIP 结构

```text
 2026-12-29 SpaceX Falcon 9 launches 24 Sta.zip
   2026-12-29 SpaceX Falcon 9 launches 24 Sta/
     2026-12-29 SpaceX Falcon 9 launches 24 Sta.md
     media/
       1946437480997335041.jpg
       1946437480997335041.mp4
       GwMioJ3WgAIX6hR.jpg
```

压缩包里的 `.md` 与压缩包同名，里面的链接写成 `media/...`，解压后可以直接用编辑器打开。

## 媒体与隐私

- 默认只访问 `pbs.twimg.com` 和 `video.twimg.com`。
- 视频地址来自 X 已经返回的 GraphQL 响应，不额外请求 X 接口。
- `api.fxtwitter.com` 兜底默认关闭；开启后才会把 status id 发给第三方。
- 默认限制：单图 20 MB、单视频 100 MB、总计 300 MB。
- 图片超过单图上限时会回退到 `name=large`。

## 限制

- 评论区优先使用 X 首屏返回的评论；首屏未返回的隐藏回复仍可能缺失，缺失时回退滚动抓取。
- 时间线/首页不批量下载媒体，只保存 `.md`。
- X Article 正文图片支持，内嵌视频暂不单独下载。
- 推广推文可能被当作评论抓取。
- X 的 DOM 或 GraphQL 结构变化可能导致媒体或评论抓取失效，文字提取不受影响。

## 开发

```bash
npm install
npm test
```

测试是 19 项 jsdom 回归，覆盖换行、X 新旧前端、视频变体选择、ZIP 打包、浮窗开关、长推文、GraphQL 评论、重试和大图回退。

## License

Source-available under [MIT + No Capture License (MITNC-1.1)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE).

SPDX: `LicenseRef-MITNC-1.1`

This is not an OSI open-source license. See [LICENSE](LICENSE) for the full text.
