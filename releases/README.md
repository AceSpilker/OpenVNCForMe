# releases/

每个版本一个文件夹，文件夹名就是版本号；同一个版本所有平台的成果物都放在这一个文件夹里。

```
releases/
├── README.md            ← 本文件
└── <版本>/
    ├── README.md
    ├── RELEASE_NOTES.md
    ├── manifest.json
    ├── SHA256SUMS.txt
    └── macos/
    └── windows/
    └── helper/
```

## 规则

1. 版本号只在 `code/release.config.jsonc` 里改，其余位置由 `npm run version:sync` 同步。
2. `npm run dist` 在哪种系统上跑，成果物就收进那个平台的文件夹；打包完自动重新生成 `manifest.json` 和 `SHA256SUMS.txt`。
3. 安装包不进 Git（GitHub 单文件上限 100 MB），只提交清单类文件；单个文件超过 20 MB 的也不会被提交。
4. 发布：`npm run release:publish -- --version <版本>` 把整个版本文件夹作为附件传到 GitHub Release。

本文件由 `code/release.config.jsonc` 生成（`npm run version:sync`），不要手改。
