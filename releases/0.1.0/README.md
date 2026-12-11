# OpenVNCForMe 0.1.0 的成果物

这个文件夹是补建的：0.1.0 打包的时候还没有 `releases/` 这套规则，Windows 安装包当时放在仓库根目录的 `dist/ci/vm-build/`。
2026-12-11 按新规则挪到这里，挪动前后逐个核对过 SHA-256，和虚拟机里打包时记录的一致。

| 位置 | 内容 |
| --- | --- |
| `windows/` | 在一台 Windows 11（ARM64）虚拟机里构建的全部 Windows 包 |
| `manifest.json` | 每个文件的大小、SHA-256、适用架构 |
| `SHA256SUMS.txt` | 校验值：`shasum -a 256 -c SHA256SUMS.txt` |

## Windows 包怎么选

| 文件 | 用在哪 |
| --- | --- |
| `OpenVNCForMe-Setup-0.1.0-x64.exe` | 普通 Intel / AMD 电脑的安装包 |
| `OpenVNCForMe-Setup-0.1.0-arm64.exe` | Windows on ARM 设备（Surface Pro X、骁龙笔记本）的安装包 |
| `OpenVNCForMe-Setup-0.1.0.exe` | 二合一：不确定对方是哪种 CPU 时发这一个，安装时自动选 |
| `OpenVNCForMe-0.1.0-x64.exe`、`-arm64.exe`、`-0.1.0.exe` | 对应的便携版：单个 exe，双击即用，不安装 |
| `latest.yml`、`*.blockmap` | 自动更新用的元数据 |

## 这个版本没有的

- **macOS 包没有保留。** 当时在本机打过一个 Apple Silicon 版，但它是在「修复握手失败后连接不关」「枚举本机地址不再按主机名解析」这些问题之前打的，已经被 0.2.0 取代。
- **没有签名。** Windows 上首次运行会出现 SmartScreen 的「Windows 已保护你的电脑」，要点「更多信息 → 仍要运行」。
- **安装包没有在 Windows 的桌面会话里实际安装、运行过。** 当时的打包环境只能跑无桌面的系统会话，冒烟测试在那个环境下起不来。

安装包不进 Git（超过 GitHub 单文件上限），只在这台打包机的硬盘上。
