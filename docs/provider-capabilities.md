# Provider 能力（真机核实，2026-11-26）

wfa 默认设置：需要修改的代码，必须以代码包（git bundle 或带 `.git` 的 zip）传给 provider，并指定 provider 跑 `git apply --check` 和完整 `npm test`。

## ChatGPT

- 能用 GitHub API 读指定 commit 的文件与目录树，但**不能 clone**（执行容器解析不了 github.com，强制指定 IP 也失败）。
- 给 git bundle 或带 `.git` 的 zip 后能自建 clone、跑 `git apply --check` / `--stat` 和完整 `npm test`。
- 已核实环境：Git 2.47.3、Node 22.16.0、npm 10.9.2（满足本仓库 `package.json` 的 Node ≥22.15.0）。

## Gemini Chat 模式

- 不能读 GitHub；沙箱只有 Python 3.10，没有 node/npm/git/patch。
- 能解压源码 zip、改代码、用 `diff -u` 出补丁，但**跑不了 `npm test`**。

## Gemini Task 模式

- Pro 可以 clone 仓库，免费版账户不可以。
- 有 Node 18.20.4 + npm 9.2.0，不能联网装依赖。
- 注意：本仓库要求 Node ≥22.15.0，Task 模式的 Node 18.20.4 不满足，完整 `npm test` 在此环境下跑不起来；需要以 ChatGPT 的环境为准，或先升级 Task 环境的 Node。

## Gemini 网页端解压

- Gemini 网页端**能解压 `.zip`**（用户 2026-11-26 纠正；早前 "T2 只看到文件名列表" 的说法是错的）。D3 的 zip 测试设计（传 zip、让 Gemini 读里面仓库）成立；`REPO_UNREADABLE` 说明上传本身失败，不是 Gemini 解不开 zip。
