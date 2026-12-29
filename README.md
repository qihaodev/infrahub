<h1 align="center">InfraHub</h1>

<p align="center">
  用一份 YAML 管理多台服务器上的自托管服务。<br>
  在本地预览部署计划，通过 SSH 完成部署、备份和迁移。
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#支持的服务">服务示例</a> ·
  <a href="console/README.md">本地控制台</a> ·
  <a href="infra/README.md">配置与 CLI</a> ·
  <a href="LICENSE">MIT</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/console-dark.webp">
  <img src="assets/console-light.webp" alt="InfraHub 本地控制台：双机示例中的 2 台主机、9 个逻辑服务、10 个实例和 4 条依赖" width="100%">
</picture>

你可以在本地控制台里选择主机、配置服务，也可以直接编辑 `infra.yml`，用 CLI 执行同样的操作。
两种方式共用一份声明。服务由目标主机上的 Docker Compose 运行，部署完成后可以关掉运维电脑。

- **从空主机开始**：准备好 SSH 和网络后，`deploy` 会按需安装 Python、Docker 和 Compose，再按依赖顺序部署并验证服务。
- **先看范围，再执行**：控制台列出每一步涉及的主机和实例。保存配置不会触发部署，解除绑定也不会删除远端数据。
- **不用公开管理端口**：通过临时 SSH 隧道访问服务原生后台，使用应用自己的账号登录。
- **换机时保留数据和身份**：为实例创建快照，下载并校验后，可恢复到原主机，也可[迁移到新主机](infra/README.md#跨机或改名迁移)。

## 快速开始

运维电脑支持 macOS、Linux 和 Windows WSL2，需 Node.js ≥ 26、pnpm ≥ 12、OpenSSH 和
ansible-core ≥ 2.15。目标主机支持 Debian 和 Ubuntu，需有 root 或 sudo 权限。
详见[前置条件](infra/README.md#前置条件)。

在仓库根目录安装依赖并打开上图中的双机示例。首次安装会从 GitHub 下载并构建 [RepoTask](https://github.com/qihaodev/repotask)。

```sh
pnpm install --frozen-lockfile
pnpm console --config infra/.examples/infra.yml
```

在「执行操作」中选择「服务部署」和「全部主机」，点击「预览计划」，即可查看
[10 个实例的部署顺序](console/README.md#预览与执行)。**浏览和预览不需要真实服务器。**
示例不是沙盒，请勿在其中保存私有信息或确认执行。按 `Ctrl+C` 退出后，选择适合你的方式开始：

| 使用方式                               | 从这里开始                                                      |
| -------------------------------------- | --------------------------------------------------------------- |
| [本地控制台](console/README.md)        | 运行 `pnpm console`，在浏览器中创建工作区、添加主机和部署服务。 |
| [配置与 CLI](infra/README.md#首次部署) | 用一台主机部署 Caddy，验证 SSH、主机准备和服务访问。            |

## 支持的服务

| 服务                    | 用途                                     | 示例                                                   |
| ----------------------- | ---------------------------------------- | ------------------------------------------------------ |
| Caddy                   | 用原生 Caddyfile 配置站点和反向代理      | [单机站点](infra/.examples/caddy.yml)                  |
| Beszel Hub / Agent      | 集中监控多台主机及其容器                 | [一个 Hub、两个 Agent](infra/.examples/beszel.yml)     |
| frps / frpc             | 让网关通过回环端口访问另一台主机上的服务 | [跨机 TCP 转发](infra/.examples/frp.yml)               |
| PasarGuard Panel / Node | 通过一个面板管理多个 Xray 节点           | [面板与节点分开部署](infra/.examples/pasarguard.yml)   |
| 3x-ui                   | 在单台主机上独立管理 Xray                | [独立面板](infra/.examples/3x-ui.yml)                  |
| CLIProxyAPI             | 为客户端提供统一的模型 API 入口          | [本地管理与 API 访问](infra/.examples/cliproxyapi.yml) |

[双机综合示例](infra/.examples/infra.yml)把这 9 种服务组合在一起。使用前请配置两台主机的 SSH 别名，
替换 `owner_email`，并按注释放行主机间端口。DNS、防火墙和第三方账号授权需要自行配置。

> [!IMPORTANT]
> [配置历史](console/README.md#找回配置)只能找回本地文件。要恢复业务数据，需要另外[备份服务并下载快照](infra/README.md#备份与下载)。
> 配置历史和快照不额外加密。不要提交私有声明、SSH 配置、密钥或备份，分享导出文件和日志前请先脱敏。

## 开发与检查

CLI 和[本地控制台](console/README.md#开发)共用 Infra 的 [TypeScript API](infra/API.md)。
要接入新服务，请从[服务契约与扩展指南](infra/README.md#扩展服务)开始。

安装项目依赖后，使用 pip ≥ 25.1 准备测试环境：

```sh
python3 -m venv infra/.venv
infra/.venv/bin/python3 -m pip install --group infra/pyproject.toml:test
pnpm check
```

`pnpm check` 运行代码、格式、类型检查和测试，不需要真实主机或私有配置。
CI 还检查 Ansible Playbook 语法。注意区分：`pnpm infra check` 会连接目标主机。
