package main

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"sync"
)

// ClipFile 是剪贴板里的一个文件或文件夹。
//
// 发到对方机器时只带 Name / Ref / Size / Mtime / Dir：Ref 是这台机器上指代它的不透明标识，
// 对方要文件时报 Ref，由这台机器换回真实路径。Path（本机的绝对路径）不离开本机。
type ClipFile struct {
	Name  string `json:"name"`
	Ref   string `json:"ref,omitempty"`
	Path  string `json:"path,omitempty"`
	Size  int64  `json:"size"`
	Mtime int64  `json:"mtime,omitempty"`
	Dir   bool   `json:"dir,omitempty"`
}

// Ref 由绝对路径算出：剪贴板内容没变时保持稳定，对方可以用它判断「还是刚才那些文件」
func (f ClipFile) WithRef() ClipFile {
	sum := sha256.Sum256([]byte(f.Path))
	f.Ref = hex.EncodeToString(sum[:8])
	return f
}

// Clipboard 是读写系统剪贴板的最小接口。真实实现见 clipboard_*.go，测试里用内存实现。
type Clipboard interface {
	// Files 返回剪贴板里现在的文件；剪贴板里没有文件时返回 nil
	Files() ([]ClipFile, error)
	// SetFiles 把这些本机路径（必须已经存在）放到剪贴板上，用户就能在文件管理器里粘贴
	SetFiles(paths []string) error
	// Seq 是剪贴板的版本号，每变一次加一。系统给不出时 ok 为 false，这时靠比较内容发现变化
	Seq() (seq uint64, ok bool)
}

// statClipFile 补上大小、修改时间、是不是目录；已经不存在的文件（比如临时文件被清掉了）原样保留，由上层决定怎么办
func statClipFile(f ClipFile) ClipFile {
	info, err := os.Stat(f.Path)
	if err != nil {
		return f
	}
	f.Dir = info.IsDir()
	if !f.Dir {
		f.Size = info.Size()
	}
	f.Mtime = info.ModTime().Unix()
	return f
}

// fakeClipboard 是内存里的剪贴板：测试用，不碰真实的系统剪贴板
type fakeClipboard struct {
	mu    sync.Mutex
	files []ClipFile
	seq   uint64
	fail  error // 设置后 Files / SetFiles 直接报这个错
}

func newFakeClipboard(files ...ClipFile) *fakeClipboard {
	return &fakeClipboard{files: files, seq: 1}
}

func (c *fakeClipboard) Files() ([]ClipFile, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.fail != nil {
		return nil, c.fail
	}
	if c.files == nil {
		return nil, nil
	}
	return append([]ClipFile(nil), c.files...), nil
}

func (c *fakeClipboard) SetFiles(paths []string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.fail != nil {
		return c.fail
	}
	files := make([]ClipFile, 0, len(paths))
	for _, p := range paths {
		files = append(files, statClipFile(ClipFile{Name: baseName(p), Path: p}))
	}
	c.files = files
	c.seq++
	return nil
}

func (c *fakeClipboard) Seq() (uint64, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.seq, true
}

// Simulate 模拟用户在文件管理器里复制了这些文件（或传 nil 表示复制了别的东西、剪贴板里不再有文件）
func (c *fakeClipboard) Simulate(paths []string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if paths == nil {
		c.files = nil
	} else {
		files := make([]ClipFile, 0, len(paths))
		for _, p := range paths {
			files = append(files, statClipFile(ClipFile{Name: baseName(p), Path: p}))
		}
		c.files = files
	}
	c.seq++
}

// FakeFiles 返回内存剪贴板里现在的路径，测试里用来断言「已经放到剪贴板上了」
func (c *fakeClipboard) FakeFiles() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	var paths []string
	for _, f := range c.files {
		paths = append(paths, f.Path)
	}
	return paths
}

var errNoClipboard = errors.New("这个系统还不支持读写剪贴板里的文件")
