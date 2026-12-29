# InfraHub TypeScript API

[项目首页](../README.md) · [配置与 CLI](README.md) · [本地控制台](../console/README.md) · [公开导出](src/index.ts)

`@infrahub/infra` 是仓库内的私有 workspace 包，供 CLI、Console 和自动化脚本使用。
请从包名导入函数和类型，不要直接依赖 `src/` 下的内部模块。

## 预览部署计划

安装依赖后，在 `infra/` 目录运行以下示例。它读取[双机声明](.examples/infra.yml)，不连接主机，也不写入配置。

```ts
import { preview, type Command } from '@infrahub/infra';

const command: Command = { kind: 'deploy', filters: {} };
const plan = await preview(command, '.examples/infra.yml');

for (const { operation, service, targets } of plan.phases) {
  console.log(operation, service ?? '—', targets.join(', '));
}
```

`preview(command, config?)` 返回目标主机 `targets` 和有序阶段 `phases`，不判断远端是否就绪。
省略 `config` 时使用仓库的 `infra/infra.yml`。显式路径相对于进程工作目录解析，SSH 配置取自声明旁的 `ssh_config`。

## 读取与校验声明

```ts
import { listInstances, loadConfig, validateConfig } from '@infrahub/infra';

const declaration = await loadConfig('.examples/infra.yml');
const result = validateConfig(declaration);
if (result.valid) {
  console.log(listInstances(result.value).map(({ name, target }) => `${name}@${target}`));
} else {
  console.error(result.issues.map(({ path }) => path.join('.')));
}
```

- `loadConfig(config?)` 从文件读取并解析声明；已有 YAML 文本时用 `parseConfig(text, source?)`。读取、语法或结构错误会抛出 `ConfigError`。
- `validateConfig(input)` 进一步校验依赖、端口和服务约束。成功时 `value` 包含默认值，失败时 `issues` 给出字段路径和原因。
- `getServices()` 返回服务契约副本。`listInstances(declaration)` 按声明顺序展开实例及其显式依赖。
- `serializeConfig(declaration)` 将声明序列化为 YAML，不保留注释。需要导出有效声明原文时用 `exportDeclaration(config?)`，不含 SSH 文件。

## 编辑工作区

用 `canInitializeWorkspace(config?)` 判断能否初始化。用户确认后，调用 `initializeWorkspace(config?)` 创建空声明。它不会覆盖已有文件，也不修改 SSH 配置。

编辑已有工作区时，先读取 `revision`，再预览变更。确认后将**相同的变更、版本和路径**交给保存函数。
下面只预览添加主机，不保存：

```ts
import { listHosts, previewHostChange, type HostChange } from '@infrahub/infra';

const config = '.examples/infra.yml';
const { revision } = listHosts(config);
const change: HostChange = { kind: 'add', alias: 'vps-3' };
console.log(previewHostChange(change, revision, config));
```

| 对象       | 读取版本与编辑数据                  | 预览                      | 确认后保存           |
| ---------- | ----------------------------------- | ------------------------- | -------------------- |
| 主机       | `listHosts(config?)`                | `previewHostChange`       | `saveHostChange`     |
| 逻辑服务   | `openServiceEditor(name?, config?)` | `previewServiceChange`    | `saveServiceChange`  |
| 实例与依赖 | `openInstanceEditor(config?)`       | `previewInstanceChange`   | `saveInstanceChange` |
| 配置历史   | `listWorkspaceHistory(config?)`     | `previewWorkspaceRestore` | `restoreWorkspace`   |

预览和保存函数都接收 `(change, revision, config?)`。历史恢复的 `change` 为 `{ id }`，取自历史摘要。
服务编辑器只按需返回指定服务的原始配置；编辑时提交完整 `config`，不要把校验补齐的默认值写回。
实例编辑器返回各依赖角色的候选实例。解绑前需先处理引用该实例的其他绑定。

保存只修改本地文件，不触发部署。返回 `warning` 表示已保存但历史清理失败，不要重复保存。
`WorkspaceEditError.kind` 为 `conflict` 时先核对工作区，再重新读取并预览；为 `invalid` 时修正输入或操作。
文件中断和历史恢复的处理方式见[配置历史](README.md#配置历史)。

## 执行任务

`await run(command, options)` 会重新生成计划并执行，**不是执行上次预览的快照**。执行前核对配置和范围，
将声明路径传给 `options.config`。`validateCommand(command)` 可单独校验命令结构，不检查目标主机。

| `command.kind`    | 其他字段                                                       |
| ----------------- | -------------------------------------------------------------- |
| `check`、`deploy` | `filters: { service?, target? }`，空对象表示不筛选             |
| `bootstrap`       | `target?`，指定时可准备尚未写入声明的主机                      |
| `backup`          | `instance: { service, target }`                                |
| `backup-pull`     | `instance`、`snapshot?`、`output?`，指定输出文件时必须指定快照 |
| `restore`         | 目标 `instance`、来源 `source`、是否停机替换 `replace`         |

### 事件与结果

通过 `options.onEvent` 接收 `RunEvent`。`planned` 包含本次计划；`started` 和 `finished` 标记阶段边界。
下载时会报告 `catalog`、`download` 和 `verified`。若执行异常中断且已有逐机结果，抛错前会通过 `interrupted` 返回这些结果。

`run()` 返回的 `RunResult.status` 为 `ok`、`failed` 或 `cancelled`。**Promise 正常返回不代表执行成功**。
检查 `rows` 中的逐机结果和未执行原因，`archives` 列出新下载并验证的文件。远端备份信息见 `row.result?.backup`，
覆盖恢复留下的旧目录见 `row.retainedPath`。命令和配置错误会抛出 `ConfigError`，字段问题见 `error.issues`。

### 密码与输出

- 默认 `stdio: 'ignore'`。非交互执行可传 `sshPassword: { hosts, password }`，只向指定主机提供本次 SSH 登录密码，不用于 sudo。密码通过标准输入传递，不写入文件、命令行或环境变量。
- `onOutput(chunk, source)` 接收 Ansible 原始输出，来源为 `stdout` 或 `stderr`。片段不保证按行切分，可能含敏感信息，不进入事件或结果。
- 需要终端交互时设 `stdio: 'inherit'`，需要 sudo 密码提示时再加 `askBecomePass: true`。交互模式不能同时使用 `sshPassword` 或 `onOutput`。

## 备份与恢复

`await listBackups({ service, target })` 列出归档和摘要都存在的本地快照，不校验内容。
`await verifyArchive(path)` 读取相邻的 `.sha256` 文件，校验成功后返回摘要，不匹配时抛错。

恢复时 `instance` 指向目标，`source` 可选：

- `{ kind: 'file', path }`：控制端上的归档，可用于[跨机或改名迁移](README.md#跨机或改名迁移)。
- `{ kind: 'snapshot', id }`：目标主机上的快照，不是本地快照 ID。
- `{ kind: 'select' }`：由 `options.selectFile(instance, replace)` 异步选择本地路径，返回 `undefined` 即取消。

## 管理隧道

`await openManagementTunnel({ service, target }, config?, signal?)` 通过 SSH 打开已绑定实例的管理入口。
使用返回的 `url` 访问应用，结束时调用 `close()`，再等待 `closed` 完成清理。调用方负责隧道生命周期。
