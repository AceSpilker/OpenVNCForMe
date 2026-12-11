//go:build darwin

package main

/*
#cgo CFLAGS: -fobjc-arc
#cgo LDFLAGS: -framework Foundation -framework AppKit
#include <stdlib.h>
#include "clipboard_darwin.h"
*/
import "C"

import (
	"errors"
	"unsafe"
)

// macOS：剪贴板里的文件是文件 URL，访达复制 / 粘贴文件用的就是它
type platformClipboard struct{}

// changeCount 是系统给的版本号：剪贴板每变一次加一，所以这里能直接用系统的
func (platformClipboard) Seq() (uint64, bool) {
	return uint64(C.clip_change_count()), true
}

func (platformClipboard) Files() ([]ClipFile, error) {
	var list **C.char
	n := int(C.clip_read_files(&list))
	if n < 0 {
		return nil, errors.New("读不到剪贴板里的文件")
	}
	defer C.clip_free_paths(list, C.int(n))
	files := make([]ClipFile, 0, n)
	for i := 0; i < n; i++ {
		path := C.GoString(C.clip_path_at(list, C.int(i)))
		files = append(files, ClipFile{Name: baseName(path), Path: path})
	}
	return files, nil
}

func (platformClipboard) SetFiles(paths []string) error {
	cpaths := make([]*C.char, len(paths))
	for i, p := range paths {
		cpaths[i] = C.CString(p)
	}
	defer func() {
		for _, c := range cpaths {
			C.free(unsafe.Pointer(c))
		}
	}()
	var reason [512]C.char
	if C.clip_write_files(&cpaths[0], C.int(len(cpaths)), &reason[0], C.int(len(reason))) != 0 {
		return errors.New(C.GoString(&reason[0]))
	}
	return nil
}
