# InfraHub 配置与 CLI

[项目首页](../README.md) · [本地控制台](../console/README.md) · [首次部署](#首次部署) · [配置](#配置) · [部署](#部署) · [备份](#备份与下载) · [恢复与迁移](#恢复与迁移) · [开发](#开发)

`@infrahub/infra` 提供 CLI 和 TypeScript API，负责解析部署声明、校验依赖和编排 Ansible 任务。
本指南中的命令均在仓库根目录运行。想通过浏览器操作，请看[控制台指南](../console/README.md)。

**控制端无状态。** 换电脑后，准备好运行环境、私有声明和 SSH 权限即可继续管理。
服务数据和身份保存在目标主机上。主机数据丢失时，仅凭声明无法恢复原身份。

## 前置条件

- **控制端**：macOS 或 Linux，需 Node.js ≥ 26、pnpm ≥ 12、OpenSSH 客户端和
  [ansible-core](https://docs.ansible.com/ansible/latest/installation_guide/intro_installation.html)
  ≥ 2.15。确保 `ansible-playbook` 在 `PATH` 中。Windows 用户请在 WSL2 中运行，
  工作区建议放在 Linux 主目录下。未启用权限元数据的 `/mnt/c` 等挂载点可能无法设置
  `0700` 权限，此时控制台会拒绝保存，以免暴露配置历史。
- **受控端**：目前支持 Debian 和 Ubuntu，需 `apt-get` 和运行中的 systemd。
  通过 SSH 以 root 或具备 sudo 权限的账号登录，无需预装 Python 或 Docker。
  Arch Linux 暂不支持作为受控端。

## 首次部署

按[快速开始](../README.md#快速开始)安装依赖。下面用一台主机部署 [Caddy](.examples/caddy.yml)，
只监听目标主机的 `127.0.0.1:8080`，不需要域名或开放公网端口。

复制示例时调整编辑器 Schema 路径，不覆盖已有配置。使用默认 SSH 配置时跳过最后一行：

```sh
example=infra/.examples/caddy.yml
(set -C; sed '1s|\.\./||' "$example" > infra/infra.yml)
cp -n infra/.examples/ssh_config infra/
```

编辑 `infra/ssh_config`，填写 `vps-1` 的地址、用户和密钥路径。先核对主机指纹，确认能登录：

```sh
ssh -F infra/ssh_config vps-1  # 使用默认 SSH 配置时改为 ssh vps-1
```

退出 SSH，在运维电脑上执行只读检查：

```sh
pnpm infra check -s caddy -t vps-1
```

确认目标正确后再部署。`deploy` 包含主机准备，无需提前安装 Docker：

```sh
pnpm infra deploy -s caddy -t vps-1
```

在目标主机上运行 `curl -fsS http://127.0.0.1:8080/`，应返回 `OK`。
不加筛选条件的 `pnpm infra deploy` 会部署**所有已绑定实例**，详见[部署范围](#部署)。

## 配置

`infra/infra.yml` 声明要运行的服务和主机，`infra/ssh_config` 决定如何连接这些主机。
从示例开始时，将下面任一份声明复制为 `infra/infra.yml`，再按注释修改参数：

- [双机综合](.examples/infra.yml)：`vps-1` 运行 Panel、Hub、frps 和 Caddy，`vps-2` 运行 Node、3x-ui、CLIProxyAPI 和 frpc。两台主机都运行 Beszel Agent。
- 独立示例：[3x-ui](.examples/3x-ui.yml)、[Caddy](.examples/caddy.yml)、[CLIProxyAPI](.examples/cliproxyapi.yml)。
- 配对示例：[PasarGuard Panel + Node](.examples/pasarguard.yml)、[Beszel Hub + Agent](.examples/beszel.yml)、[frps + frpc](.examples/frp.yml)。

使用[示例 SSH 配置](.examples/ssh_config)时，替换 `vps-1` 的地址、用户名和密钥路径。使用双机示例时，
还需取消 `vps-2` 配置块的注释并填写连接信息。如果使用默认 SSH 配置，请不要创建相邻的 `ssh_config`。

也可以[在控制台创建工作区](../console/README.md#创建工作区)，或手动创建空声明：

```yaml
services: {}
targets: {}
```

在 `targets` 下写 `vps-1: []` 可声明一台暂不绑定服务的主机。
以下命令和片段沿用[双机综合示例](.examples/infra.yml)中的服务名和别名。以 PasarGuard 为例：

```yaml
services:
  pasarguard-panel:
    use: pasarguard-panel
  pasarguard-node:
    use: pasarguard-node

targets:
  vps-1: [pasarguard-panel]
  vps-2:
    - pasarguard-node:
        panel: pasarguard-panel@vps-1
```

- `services` 定义逻辑服务。名称可用小写字母、数字、`-` 和 `_`，以字母或数字开头。
  `use` 指定实现，示例中逻辑名与其相同。`config` 只填写实现支持的参数，没有必填参数时可省略，不写凭据。
- `targets` 把服务绑定到 SSH 别名。每个 `服务名@别名` 都是独立实例。
  同一服务的实例共享配置，但可分别绑定依赖，不共享数据或身份。配置不同时请另起服务名。
- 无依赖时直接写服务名。有依赖时在服务名下按角色填写 `服务名@别名`，即使同机也要写完整引用。
  每项只声明一个服务，同一主机不能重复声明同名服务。
  未绑定的服务不会部署。改名或删除绑定不会停止、迁移或删除旧实例。
  更换依赖不会自动迁移已有数据、身份或信任关系。

### 编辑器提示

首次 `pnpm install` 会从服务契约生成 `.cache/schemas/infra.schema.json`（位于仓库根目录）。
Neovim 的 `yamlls` 和 VS Code 的 [YAML 扩展](https://marketplace.visualstudio.com/items?itemName=redhat.vscode-yaml)
都能识别声明首行的注释。路径相对于当前 YAML 文件，`infra/infra.yml` 使用：

```yaml
# yaml-language-server: $schema=../.cache/schemas/infra.schema.json
```

`.examples/` 下的示例多一层 `../`，按[首次部署](#首次部署)复制时会自动调整。
先选择 `use`，再在 `config` 下触发补全。悬停在字段上可查看中文说明、必填状态和默认行为。

编辑器检查字段、类型和取值范围，也会提示可用的依赖角色。
逻辑服务与角色是否匹配、实例引用、循环依赖、端口冲突和服务业务规则由 InfraHub 在连接前校验。
可用的 `use` 见[服务注册表](src/services/registry.ts)，参数语义和默认值见各实现的 `contract.ts`。
应用本身的配置和使用请查阅上游文档。

### SSH 与提权

用 `--config` 选择其他环境，例如 `pnpm infra check --config ~/private/infra.yml`。
所有命令都在所选文件旁查找 `ssh_config`，即使该命令不读取部署声明。

- 目标和依赖主机均通过 SSH 连接。请避开 Ansible 控制端和主机组保留名：
  `localhost`、`127.0.0.1`、`all`、`ungrouped`、`targets`、`providers`。
- 有该文件时，连接和传输都使用 OpenSSH `-F`，不自动合并默认配置。
  只有文件不存在时才使用默认配置。首次连接或指纹变化时请人工核对。
- 需要 sudo 密码时加 `-K`。**这不是 SSH 密码。** SSH 密码登录可设置
  `ANSIBLE_ASK_PASS=true`；密码不同的主机请分开用 `-t` 执行。
  使用 SSH 密码时建议使用 ansible-core ≥ 2.19，旧版通常需在控制端安装 `sshpass`。
  使用跳板机时请为跳板机配置密钥认证，避免它的密码提示取到目标主机的密码。
- 执行期间不要修改 SSH 配置。每次启动 Playbook 前都会复核相邻的 `ssh_config`，
  但无法阻止运行中的进程读取变化后的文件，也不监测 `Include` 引入的文件。
- 在 SSH 配置中为对应主机设置 `User root` 即可直接登录，无需安装 sudo。
  同一次操作可混用 root 和普通账号。显式指定的 Ansible 登录用户仍优先。

私钥请放在仓库外或使用 SSH Agent。其他私有环境也请放在仓库外。
如需通过表单管理独立的 `Host` 块，请看[添加主机](../console/README.md#添加主机)。

### 配置历史

通过[工作区编辑 API](API.md#编辑工作区) 或控制台保存变更时，InfraHub 会在声明旁的 `.infrahub-history/`
记录变更前后的声明和相邻 SSH 配置原文。每份声明保留最近 10 个不同版本，内容相同时只保留最新记录。
历史目录权限为 `0700`，文件权限为 `0600`。历史不加密，不复制引用的私钥，不包含服务数据。

- **找回文件**：按[控制台恢复步骤](../console/README.md#找回配置)选择版本。声明缺失或校验不通过时，
  恢复前仍会保留可能被替换或移除的 SSH 配置。历史文件本身校验失败时不能恢复。
- **文件损坏**：若当前文件不是 UTF-8 文本或含 NUL，请先将损坏文件移到安全位置，再打开配置历史。
- **保存中断**：声明和 SSH 配置分别替换，并非一次原子写入。请勿并行编辑。
  若中断后留下 `.infrahub-edit/`，新的写入和主机操作将被阻止。确认没有操作进行后，
  核对声明、`ssh_config` 和暂存目录的 `.old`、`.new` 文件，恢复一致后再移走暂存目录。
  暂存目录可能包含私有配置，不要分享或提交。

### 双机示例的访问方式

部署后可以[通过控制台打开管理后台](../console/README.md#打开管理后台)。如需同时访问客户端 API，
可在本地两个终端分别保持 SSH 隧道（使用默认 SSH 配置时去掉 `-F infra/ssh_config`）：

```sh
# vps-1：PasarGuard Panel、Beszel Hub、Caddy 客户端入口
ssh -F infra/ssh_config -N -L 8000:127.0.0.1:8000 \
  -L 8090:127.0.0.1:8090 -L 8080:127.0.0.1:8080 vps-1
# vps-2：3x-ui、CLIProxyAPI 管理页
ssh -F infra/ssh_config -N -L 2053:127.0.0.1:2053 -L 8317:127.0.0.1:8317 vps-2
```

通过 `http://127.0.0.1:8317/management.html` 配置上游和客户端密钥。
客户端使用 `http://127.0.0.1:8080/v1`。Caddy 只将 `/v1/*` 经 frp 转发到 `vps-2:8317` 的回环地址，
不转发管理端点。不要对外开放 frps 的映射端口 `18080`，它可直达整个 CLIProxyAPI 服务。

## 部署

| 命令                   | 作用                                   |
| ---------------------- | -------------------------------------- |
| `pnpm infra check`     | 只读预检，列出待准备项                 |
| `pnpm infra bootstrap` | 预检并准备 Python 3、Docker 和 Compose |
| `pnpm infra deploy`    | 预检、按需准备主机、部署并验证服务     |

**筛选决定范围，依赖决定顺序。** `check` 和 `bootstrap` 默认选择全部声明的主机，包括空主机。
`deploy` 只部署已绑定的实例，跳过空主机。`-t` 选主机，`check` 和 `deploy` 还可用 `-s` 选逻辑服务，
只匹配绑定了该服务的主机。两者同时指定取交集。空结果会报错。

```sh
pnpm infra check -s pasarguard-node -t vps-2
pnpm infra deploy -s pasarguard-node -t vps-2
```

上例只部署 `pasarguard-node@vps-2`，要求 `pasarguard-panel@vps-1` 已就绪。InfraHub 不会部署或升级
未选中的依赖。`check` 只读；`deploy` 可以在依赖方创建或更新本次关联所需的记录。
跨机部署前，请确认服务间的连接方向、端口和访问限制。SSH 可达不代表服务间可达。

CLI 的 `deploy` 会直接执行。需要先查看完整计划时，使用[控制台预览](../console/README.md#预览与执行)或 [TypeScript API](API.md#预览部署计划)。

使用 frp 时，两端证书有效期为 365 天。请在各自到期前的最后 30 天内重新部署，
先部署 frps，再部署关联的 frpc。备份时会提醒证书临期或过期，没有后台续签任务。

### 主机准备

`deploy` 已包含主机准备，无需提前运行 `bootstrap`。如需分阶段操作，
`pnpm infra bootstrap -t vps-3` 可单独准备一台尚未写入声明的主机。

- `bootstrap` 和 `deploy` 在全部目标通过主机预检后才开始写入。
  缺少可自动安装的软件不算预检失败。执行中途失败不会跨主机回滚。
- Docker CLI 或 Compose 任一不可用时，会尝试从 Docker 官方 apt 仓库安装整套 Docker CE。
  若主机已有发行版的 `docker.io`，请先检查 Compose，避免包冲突。
- 准备阶段会启动 Docker、启用开机自启并验证 daemon。不会全量升级系统、
  更改 SSH 认证、授予免密 sudo 或配置防火墙。拉取镜像需要 Docker 能访问镜像仓库。

### 查看执行结果

CLI 实时显示 Ansible 日志，结束后按主机汇总。失败时先看 `FAILED` 阶段，
`NOT RUN` 表示该阶段未执行。退出码：`0` 成功或取消，`1` 执行失败，`2` 用法或配置错误。

## 备份与下载

备份和下载都需手动执行，每次指定一个实例。先在源机创建快照，再下载到控制端：

```sh
pnpm infra backup -s pasarguard-panel -t vps-1
pnpm infra backup-pull -s pasarguard-panel -t vps-1
```

**备份不会沿依赖关系自动扩展。** 完整灾备需逐个备份并下载所有有状态实例的快照。
例如上面的命令只备份 `pasarguard-panel@vps-1`，还需单独备份 `pasarguard-node@vps-2`。

- 远端目录：`/var/backups/infrahub/<服务>/<ID>/`。仅在源机备份无法防范整机丢失。
- 本地目录：`infra/.backups/<服务>/<SSH别名>/<ID>/`，不随 `--config` 改变。
  每份快照都包含 `backup.tar.gz` 和 `backup.tar.gz.sha256`。
- `backup-pull` 不读取部署声明，旧 SSH 别名仍可用时也能拉取退役实例的备份。
  增量指跳过已验证的完整副本，不生成差分链。没有快照、已发布快照残缺或文件冲突时会报错。
- 下载使用 SFTP。非 root 登录时，源机 `/var/tmp` 需能容纳一份最大快照。
  私有临时副本逐份清理；若连接中断，请检查是否残留 `.infrahub-pull-*` 目录。

只下载一份时，用 `--snapshot` 选择源机上的 ID，可配合 `--output` 指定本地文件名：

```sh
snapshot='替换为 backup 输出的 ID'
pnpm infra backup-pull -s pasarguard-panel -t vps-1 \
  --snapshot "$snapshot" --output ~/panel.tar.gz
```

**归档可能含凭据和私钥，不额外加密。** SSH 只保护传输。请限制访问权限，异地保存归档及其摘要。
摘要能发现文件损坏，不能证明来源可信。验证下载前不要重装源机。

## 恢复与迁移

**先确认目标。** `restore` 的 `-s` 和 `-t` 指向已声明的目标实例。
新主机先运行 `bootstrap`，不要先 `deploy` 创建空实例。先恢复被依赖的实例，再恢复使用它的实例。

**试恢复时也要隔离依赖。** 即使目标是测试主机，若声明仍指向生产实例，
恢复也可能更新生产环境中的关联记录。

### 原地恢复

重装主机并核对 SSH 指纹后，按原服务名和别名选择控制端上的备份：

```sh
pnpm infra bootstrap -t vps-1
pnpm infra restore -s pasarguard-panel -t vps-1
```

交互模式先检查目标，再按时间倒序列出归档和摘要均存在的本地快照。回车选最新，输入序号选其他版本，
`q` 取消。校验失败不会回退。非交互模式必须指定以下来源之一：

- `--file <路径>`：控制端上的归档，旁边必须有同路径追加 `.sha256` 的摘要文件。
- `--snapshot <ID>`：**目标主机**上的快照，不是控制端或其他主机上的 ID。

### 跨机或改名迁移

迁移前先暂停业务写入，创建并下载最终快照。快照之后的写入不会同步。
[控制台迁移](../console/README.md#备份与迁移)要求来源和目标都已绑定。如果来源已解绑，使用 CLI 的 `--file` 指定归档。

例如将上面下载的归档恢复到已声明的 `new-panel@vps-3`：

```sh
pnpm infra bootstrap -t vps-3
pnpm infra restore -s new-panel -t vps-3 --file ~/panel.tar.gz
```

**迁移不是扩容。** `restore` 可能复用原身份并切换关联，且不会自动停止源实例。
如有依赖引用变化，请同步更新声明。核对业务数据和连接后再切换入口，
及时停用旧实例并移除旧绑定。扩容请对新目标使用 `deploy`。

### 覆盖已有实例

默认拒绝覆盖。确需替换时加 `--replace`，**这会停机**，但不会跳过兼容性和身份检查。
准备好归档和镜像后，InfraHub 才停止旧实例，原子交换新旧项目目录。
这要求项目文件系统支持 Linux `renameat2` 的目录交换。不要并发部署或恢复。

失败不会自动回滚。若切换时中断，正式目录可能仍是旧项目，也可能已是新项目。
请核对正式目录和日志中的保留路径，再决定是否重试。业务验收前勿删除任一副本。

## 开发

在脚本或其他工作区包中复用配置校验、编辑、计划预览和任务执行，请参考 [TypeScript API](API.md)。

### 扩展服务

TypeScript 库负责校验和编排，CLI 处理终端交互。Ansible 执行远端操作，
通过临时结果文件回传状态，不解析终端输出。Compose 定义容器、端口和挂载。

1. 在 `ansible/services/<实现名>/contract.ts` 定义参数、默认值和依赖角色，
   用 `title` 提供表单字段的中文名称，`description` 说明服务职责、字段语义和自动化行为，
   包括嵌套字段。多行文本字段可标记 `contentMediaType: 'text/plain'`。
   在[注册表](src/services/registry.ts)注册。`__` 开头的目录只放共享代码。
2. 提供部署、备份和恢复 playbook。关联由提供方通过原生接口完成。
   重试前核对已有记录，敏感任务使用 `no_log: true` 和 `diff: false`。
3. 服务实现负责一致性导出、恢复兼容性和业务验证，公共流程负责下载和摘要校验。

修改契约或清理缓存后，运行 `pnpm --filter @infrahub/infra schema` 更新编辑器提示。
生成文件不提交。`pnpm check` 直接用当前契约生成的 Schema 校验示例。

### 检查与验证

按[开发与检查](../README.md#开发与检查)准备测试环境。服务专属测试放在
`infra/tests/services/<实现名>/`，pytest 自动发现 `test_*.py`。

```sh
pnpm --filter @infrahub/infra test
pnpm --filter @infrahub/infra typecheck
ansible-playbook -i targets, --syntax-check infra/ansible/host/*.yml
```

CLI 集成测试使用替身进程验证 Ansible 调用，不连接 VPS。语法检查和本地测试不能替代真实部署验收。
