// OpenVNCForMe 助手：让「在这台电脑上复制文件、到那台电脑上粘贴」跨系统生效。
//
// 一个程序，两个角色（共用同一份读写剪贴板的代码）：
//
//	serve   运行在被控机上，监听一个 TLS 端口。OpenVNCForMe 配对一次之后，两边剪贴板里的文件
//	        自动互相传送：这边复制了文件，那边直接粘贴；那边复制了，这边直接粘贴。
//	        不带参数直接双击就是这个角色，窗口里会显示配对码。
//	bridge  运行在本机，由 OpenVNCForMe 的后端启动，只通过标准输入输出传 JSON，负责读写本机的剪贴板。
//
// 剪贴板里放的是「文件」而不是内容：Windows 上是资源管理器认的 CF_HDROP，macOS 上是访达认的文件 URL。
// 所以收到的文件先写进助手自己的收件目录，再把收件目录里的这些文件放到剪贴板上，用户直接粘贴即可。
//
// 安全：TLS 1.3 + 自签证书。配对码由证书指纹和一位临时 PIN 组成……见 pairing.go。
package main

import (
	"fmt"
	"os"
	"runtime"
)

// 构建时注入（scripts/build-helper.mjs 用 -ldflags -X）
var version = "dev"

const defaultPort = 15900

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintf(os.Stderr, "openvnc-helper：%v\n", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	// 双击打开（没有参数）：默认就是在被控机上提供服务
	if len(args) == 0 {
		opts, err := parseServeFlags(nil)
		if err != nil {
			return err
		}
		return runServe(opts, nil)
	}
	switch args[0] {
	case "serve":
		opts, err := parseServeFlags(args[1:])
		if err != nil {
			return err
		}
		return runServe(opts, nil)
	case "bridge":
		opts, err := parseBridgeFlags(args[1:])
		if err != nil {
			return err
		}
		return runBridge(opts, nil)
	case "version", "--version", "-v":
		fmt.Printf("openvnc-helper %s %s/%s\n", version, runtime.GOOS, runtime.GOARCH)
		return nil
	case "help", "--help", "-h":
		usage(os.Stdout)
		return nil
	}
	usage(os.Stderr)
	return fmt.Errorf("不认识的命令：%s", args[0])
}

func usage(w *os.File) {
	fmt.Fprint(w, `OpenVNCForMe 助手 `)
	fmt.Fprint(w, version)
	fmt.Fprint(w, `

用法：
  openvnc-helper                     在这台电脑上提供服务（等同 serve），窗口里显示配对码
  openvnc-helper serve [选项]         同上
      --port 端口                    监听端口，默认 15900
      --name 名字                    在 OpenVNCForMe 里显示的这台电脑的名字，默认用主机名
      --state 目录                   证书、已配对设备、收件文件放在哪里，默认在程序旁边的 openvnc-helper.state
      --max-file-mb 大小             单个文件上限，默认 512
      --max-batch-mb 大小            一次粘贴的文件总大小上限，默认 2048
  openvnc-helper bridge              由 OpenVNCForMe 的后端启动，读写本机剪贴板（不用手动运行）
  openvnc-helper version             显示版本

被控机上保持 serve 的窗口开着；配对在 OpenVNCForMe 的会话工具条「文件剪贴板」里完成，只需一次。
`)
}
