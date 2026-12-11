//go:build !windows && !darwin

package main

// 还没有实现读写剪贴板里的文件的系统（Linux 的各个桌面环境各有一套）：接口都在，调用时报「不支持」
type platformClipboard struct{}

func (platformClipboard) Files() ([]ClipFile, error) { return nil, errNoClipboard }

func (platformClipboard) SetFiles([]string) error { return errNoClipboard }

func (platformClipboard) Seq() (uint64, bool) { return 0, false }
