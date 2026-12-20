# 自建 SideStore anisette 服务器(macOS ADI 版)

## 为什么原来的 anisette-v3-server 不能用了

本仓库原来的代码(Dadoum/anisette-v3-server)加载的是 **Android 版 Apple Music 里的 ADI 库**,
但对外宣称自己是 Mac(`<MacBookPro13,2> <macOS;13.1;22C65> ...`)。

从 2026 年 10 月起,Apple 会核对 `X-Mme-Client-Info` 声明的平台和实际生成 anisette 数据的 ADI 库是否一致
(见上游 [issue #61](https://github.com/Dadoum/anisette-v3-server/issues/61)、[#62](https://github.com/Dadoum/anisette-v3-server/issues/62)):

| ADI 库 | 声明的身份 | 结果 |
| --- | --- | --- |
| Android | 任何 | 被拒(provision 时 `-29003`,登录时 `-80045`) |
| macOS | macOS(`Mac OS X;` 写法) | 通过 |
| macOS | `macOS;` 写法 | HTTP 503(2026-11-20 起) |

所以只改请求头已经没用,必须换成真正运行 **macOS CoreADI** 的服务器。

## 方案

改用 [fdkevin0/anisette-server-rs](https://github.com/fdkevin0/anisette-server-rs)(GPL-2.0),
它在 Unicorn 里运行 Apple 原版的 macOS `adid`,接口与原服务器相同(`/v3/client_info`、
`/v3/get_headers`、`/v3/provisioning_session`),SideStore 无需改动,`ss.vim.im` 地址也不变。

`docker-compose.yml` 固定了已经拉取检查过的镜像 digest,也可以改成从固定版本的源码自己构建(见文件内注释)。
镜像同时支持 `linux/amd64` 和 `linux/arm64`。

2026-12-20 已在本地验证(arm64,上述 digest,`ANISETTE_BACKEND=macos`,其余默认):
按 SideStore 的 v3 流程 provision → `get_headers` → 假账号 `GsService2 init`,Apple 返回 `-20970`,即接受。
作为对照,原来的 Android-ADI 服务器在 provision 阶段就返回 `-29003`。

## 部署

```bash
# 1. 停掉旧的 Android-ADI 容器(旧数据卷对新服务器无用,可保留以便回退)
docker stop anisette-v3 && docker rm anisette-v3

# 2. 启动新服务器
cd macos-adi
docker compose up -d

# 3. 检查:client_info 里应是 "Mac OS X;" 而不是 "macOS;"
curl -s http://127.0.0.1:6969/v3/client_info
```

已经部署过旧版本(只有 anisette 一个容器)的,更新后重新 `docker compose up -d` 即可,
compat 容器会接管 6969 端口。

### 为什么多一个 compat 容器

SideStore 0.7(SideSign)把 anisette identifier 发成 32 位十六进制字符串而不是 Base64。
原 Dadoum 服务器会把它当 Base64 解码后取前 16 字节,所以能用;anisette-server-rs 只接受
解码后正好 16 字节的 Base64,手机上就会报
`Unexpected remote provisioning step: InvalidIdentifier`。

`compat/server.mjs` 是一个零依赖的 Node 小代理,按 Dadoum 的规则转换
`/v3/provisioning_session` 和 `/v3/get_headers` 里的 identifier,其他请求原样转发。
用官方 `node:22-alpine` 镜像直接运行,不需要构建。

## 验证(不需要真实账号)

`anitest.mjs` 会完整模拟 SideStore 的流程:通过 WebSocket provision → `get_headers` →
用一个**不存在的**账号向 Apple 发一次 `GsService2 init`。需要 Node 22 及以上,无第三方依赖。

```bash
node anitest.mjs https://ss.vim.im            # 标准 Base64 identifier
HEXID=1 node anitest.mjs https://ss.vim.im    # 模拟 SideStore 0.7 的十六进制 identifier
```

- `ec = -20970`("Your account information was entered incorrectly"):Apple 接受了这份 anisette,服务器可用。
- `-29003` / `-80045` / `-22410` / HTTP 503:被拒。

不要短时间内反复跑,每次都会向 Apple 发请求。

## 手机端(换服务器后必须做)

旧的 adi.pb 是在别的服务器上 provision 的,换服务器后会报 `-45061 not provisioned for this server`。

1. SideStore → Settings → Anisette Servers → 选自己的服务器,关闭 **Enable Auto Rotation**。
2. Settings → User Customizations → Anisette Client Configuration → 底部 **Fetch** → **Save as Overrides**
   (新服务器返回的已经是 `Mac OS X;` 写法,不用再手改)。
3. User Customizations → **Reset adi.pb** → Reset & Sign Out,保持勾选 Keep header customizations。
4. 从后台划掉 SideStore 重新打开,连上 LocalDevVPN,再 Sign in with Apple ID。

## 备选:Windows 后端

如果 macOS 后端在你的环境里不通过,把 `ANISETTE_BACKEND` 改成 `windows`
(iTunes 身份,上游测试过 SRP 登录和受信任设备 2FA 可用,但**短信验证码 2FA 会 403**)。
换后端后同样要在手机上 Fetch 配置并 Reset adi.pb。
