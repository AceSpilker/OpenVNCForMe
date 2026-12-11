package main

import (
	"path"
	"strings"
)

// baseName 取路径的最后一段，Windows 的反斜杠也认
func baseName(p string) string {
	p = strings.ReplaceAll(p, "\\", "/")
	return path.Base(p)
}
