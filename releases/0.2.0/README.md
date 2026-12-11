# OpenVNCForMe 0.2.0 的成果物

这个文件夹里放着同一个版本、所有平台的成果物。

| 位置 | 内容 |
| --- | --- |
| `macos/` | macOS 的成果物 |
| `windows/` | Windows 的成果物 |
| `helper/` | 远程助手 的成果物 |
| `manifest.json` | 每个文件的大小、SHA-256、适用平台和架构 |
| `SHA256SUMS.txt` | 校验值：`shasum -a 256 -c SHA256SUMS.txt` |
| `RELEASE_NOTES.md` | 这个版本的变化、已知问题、未验证的部分 |

## 哪些文件在 Git 里

只有下面这些进 Git：`README.md`、`RELEASE_NOTES.md`、`manifest.json`、`SHA256SUMS.txt`、`*/manifest.json`、`*/latest*.yml`、`helper/*.zip`。

安装包（dmg / exe / zip）都超过了 GitHub 单文件 100 MB 的上限，只留在打包机的这个文件夹里，发布时作为附件传到 GitHub Releases。
所以新克隆下来的仓库里没有安装包。要用的话从 GitHub Releases 下载，或者在对应的系统上重新打包（`npm run dist`）。

本文件由 `code/release.config.jsonc` 生成（`npm run version:sync`），不要手改。
