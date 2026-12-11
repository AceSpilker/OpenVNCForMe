//go:build darwin

package main

import (
	"os"
	"path/filepath"
	"testing"
)

// 这项测试会动这台 Mac 真实的系统剪贴板，所以默认不跑，只在明确要求时跑：
//
//	OPENVNC_REAL_CLIPBOARD=1 go test -run TestRealClipboard -v
//
// 它验证的是 clipboard_darwin.m 这一层真的能把文件放上剪贴板、再读回来（测试里其余地方都用内存剪贴板）。
func TestRealClipboard(t *testing.T) {
	if os.Getenv("OPENVNC_REAL_CLIPBOARD") == "" {
		t.Skip("会改写这台机器真实的系统剪贴板，默认不跑")
	}
	clip := platformClipboard{}
	dir := t.TempDir()
	a := writeFile(t, dir, "OpenVNC 测试·a.txt", "aaa")
	b := writeFile(t, dir, "子目录/b.bin", "bytes")
	// 访达给出的是去掉符号链接之后的路径（/var → /private/var），比较前先对齐
	real := func(p string) string {
		resolved, err := filepath.EvalSymlinks(p)
		if err != nil {
			return p
		}
		return resolved
	}
	before, _ := clip.Seq()
	if err := clip.SetFiles([]string{a}); err != nil {
		t.Fatalf("放不上剪贴板：%v", err)
	}
	if after, _ := clip.Seq(); after == before {
		t.Errorf("放上文件之后版本号应该变（前后都是 %d）", before)
	}
	files, err := clip.Files()
	if err != nil || len(files) != 1 {
		t.Fatalf("读回剪贴板里的文件：%v %v", files, err)
	}
	if real(files[0].Path) != real(a) || files[0].Name != baseName(a) {
		t.Errorf("读回来的路径不对：%+v（放上去的是 %s）", files[0], a)
	}

	// 一次放两个（一个文件、一个文件夹），顺序不变
	if err := clip.SetFiles([]string{b, a}); err != nil {
		t.Fatalf("放不上剪贴板：%v", err)
	}
	files, err = clip.Files()
	if err != nil || len(files) != 2 || real(files[0].Path) != real(b) || real(files[1].Path) != real(a) {
		t.Errorf("两个文件的顺序或路径不对：%+v %v", files, err)
	}
	t.Logf("真实的系统剪贴板上现在是：%v", files)
}
