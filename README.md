# 招序 HR 工作台 Windows 版

在 [最新版本](https://github.com/lxy-ai-code/zhaoxu-hr-workbench/releases/latest) 下载文件名以 `-Setup.exe` 结尾的安装包，双击安装。Windows x64 版已包含 Node.js 和 PDF、DOCX 文本解析器。安装完成后可从桌面或开始菜单打开 **Zhaoxu HR**。

首次使用时，招聘工作区为空。使用 BOSS 时，从开始菜单打开 **Zhaoxu HR BOSS Login** 并登录自己的账号，然后在工作台的系统配置里允许连接 BOSS。需要飞书功能时，在各自电脑安装飞书 CLI，完成授权后在工作台配置相应连接。独立机器人和模型凭据由经授权的人员在本机配置。

打开工作台会检查公开的 GitHub Release。有新版时，点击页面中的 **立即更新**，安装完成后页面会重新加载。开始菜单中的 **Zhaoxu HR Update** 也能安装新版。候选人资料、简历和配置保存在 `%LOCALAPPDATA%\ZhaoxuHR\data`，升级前会备份工作区 JSON。

已经安装 1.0.0 或 1.0.1 的用户需要从 Releases 下载 1.0.2 或以上的 Setup 覆盖升级一次。此后可以直接从页面更新，无需安装 GitHub CLI 或登录 GitHub。

此版本使用本机端口 `18788`。关闭浏览器页面后后台仍会运行。可以从开始菜单选择 **Zhaoxu HR Stop** 结束后台服务。Windows 重新登录后，从开始菜单打开工作台即可启动服务。

## 添加候选人

打开 **候选人池 → 新增候选人**。可以手动录入、上传简历，或从 BOSS 消息和搜索推荐中选入人选。岗位可稍后关联。同一人可以有多条来源和多个岗位流程。

- **人工上传** 支持批量导入 PDF、DOCX、TXT，每份不超过 10 MB。解析成功且没有冲突的人选直接进入「待筛选」。重复文件跳过解析，疑似同一人、资料冲突或未读到正文的文件可在「简历待处理」中核对。
- **BOSS 人选** 可以先用已有资料建档。档案中点击「解析补全」可处理已有附件，保留已填写或手动清空的字段。需要自动处理新下载的附件时，请前往「系统配置 → BOSS 附件自动补全」选择服务，默认仅保存附件。
- **简历提取** 支持已登录的 Codex CLI 或已配置的模型 API。两种方式都可能向所选服务发送简历正文，请确认有相应授权。也可以选择「仅上传，手动填写」。可在「提示词模板 → 简历解析与建档」调整业务规则。建档与岗位初筛分别进行。

## 构建与发布

在 Windows x64 上使用 Node.js 22 或更高版本。用 `node.exe --test` 运行仓库中的模拟数据测试。构建时把版本号和仓库名替换为实际发布目标。

```powershell
node.exe scripts/build-windows-release.mjs --version 1.0.3 --repository ORGANIZATION/REPOSITORY
```

发布同一版本的 Setup.exe、ZIP 和 ZIP 的 `.sha256` 文件。公开 Releases 提供更新。包内程序与本地数据相互独立，每个发布版本使用新的版本号。
