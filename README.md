# sync-config-transfer-ui 截图托管分支（fork-only）

本分支只存在于 `Sunsy30/BiliMusic-Desktop` fork，是一个孤立根提交（不基于 `main`），用于给上游 PR #518（feat/sync-config-transfer-ui）的预览截图评论提供外链图片。它不是功能分支，**不要向上游提交 PR 或合入 `main`**；截图仅用于布局预览，不作为样式验收证据，也不进入上游 PR diff。

## 为什么不用 `gh --attach`

2027-01-01 尝试用本机 `gh 2.106.1` 的 `gh pr comment 518 --attach ...` 重新上传截图时，GitHub 返回：

```
attaching files requires write access to the repository
```

`Sunsy30` 对上游 `licpp/BiliMusic-Desktop` 只有只读（可评论）权限，而 `--attach` 要求目标仓库的 Write 权限，因此无法把 5 张截图上传为 PR 评论的 GitHub 托管附件。于是改为在本 fork 分支提交 PNG，并在 PR 评论中引用 `raw.githubusercontent.com/.../174fc2d2.../screenshots/sync-config-transfer-ui/*.png`。

## 文件

- `screenshots/sync-config-transfer-ui/export-dark-desktop.png`：深色桌面：导出摘要 + 二维码（1280 视口）
- `screenshots/sync-config-transfer-ui/export-light-desktop.png`：浅色桌面：导出摘要 + 二维码
- `screenshots/sync-config-transfer-ui/export-dark-narrow-390.png`：390px 窄屏（深色）
- `screenshots/sync-config-transfer-ui/export-long-payload-hint-dark-desktop.png`：长配置（>1600 字节）提示
- `screenshots/sync-config-transfer-ui/import-overwrite-light-desktop.png`：浅色桌面：导入预览 + 覆盖确认

## 维护

- 删除或重写本分支会让 #518 评论中的截图链接失效；替换为 GitHub 托管附件或截图不再需要后再删除。
- 如果之后改为网页端上传附件（若权限允许），请同步更新 #518 评论和描述中的说明。
