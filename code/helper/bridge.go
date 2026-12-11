package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"runtime"
	"sync"
	"time"
)

// bridge：运行在本机的那一半，由 OpenVNCForMe 的后端启动。
//
// 不走网络，只在标准输入输出上收发行协议的 JSON：
//
//	后端 → 助手   {"id": 1, "op": "clip.get"}
//	             {"id": 2, "op": "clip.set", "paths": ["…", "…"]}
//	             {"id": 3, "op": "ping"}
//	助手 → 后端   {"event": "ready", "version": "…", "platform": "…", "seq": 12, "files": […], "supported": true}
//	             {"event": "clip.changed", "seq": 13, "self": false, "files": […]}
//	             {"id": 1, "ok": true, "files": […]}   /   {"id": 2, "ok": false, "error": "…"}
//
// seq 是剪贴板的版本号，每变一次换一个（系统给得出就是系统的，给不出就由助手自己数）。
// self 为 true 是助手自己刚放上去的（clip.set）引起的变化：后端据此不来回传。
// 每行一条 JSON，请求里的 id 原样带回去。

type bridgeOptions struct {
	pollEvery time.Duration
}

func parseBridgeFlags(args []string) (bridgeOptions, error) {
	opts := bridgeOptions{pollEvery: 300 * time.Millisecond}
	set := flag.NewFlagSet("bridge", flag.ContinueOnError)
	set.SetOutput(io.Discard)
	set.DurationVar(&opts.pollEvery, "interval", opts.pollEvery, "多久看一次剪贴板")
	if err := set.Parse(args); err != nil {
		return opts, errors.New("参数不对：bridge [--interval 300ms]")
	}
	if set.NArg() > 0 {
		return opts, fmt.Errorf("bridge 不认识的参数：%s", set.Arg(0))
	}
	if opts.pollEvery <= 0 {
		return opts, errors.New("interval 要大于 0")
	}
	return opts, nil
}

type bridgeRequest struct {
	Id    json.RawMessage `json:"id"`
	Op    string          `json:"op"`
	Paths []string        `json:"paths"`
}

// lineWriter 串行化写出：答复来自读标准输入的协程，变化通知来自盯剪贴板的协程
type lineWriter struct {
	mu sync.Mutex
	w  *bufio.Writer
}

func (l *lineWriter) send(v any) error {
	body, err := json.Marshal(v)
	if err != nil {
		return err
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if _, err := l.w.Write(body); err != nil {
		return err
	}
	if err := l.w.WriteByte('\n'); err != nil {
		return err
	}
	return l.w.Flush()
}

// bridgeWatcher 盯着本机的剪贴板，也负责响应后端对剪贴板的读写
type bridgeWatcher struct {
	clip     Clipboard
	out      *lineWriter
	interval time.Duration

	ioMu sync.Mutex // 剪贴板的读和写排队：Windows 上剪贴板同一时间只能被一个线程打开
	mu   sync.Mutex
	own  int64 // 系统给不出版本号时，由助手自己数的版本号
	seen []ClipFile
	self map[string]bool // 最近一次由 clip.set 放上剪贴板的路径
}

func runBridge(opts bridgeOptions, clip Clipboard) error {
	return runBridgeOn(opts, clip, os.Stdin, os.Stdout)
}

// runBridgeOn 在给定的输入输出上跑（测试里换成管道，不占真正的标准输入输出）
func runBridgeOn(opts bridgeOptions, clip Clipboard, input io.Reader, output io.Writer) error {
	if clip == nil {
		clip = platformClipboard{}
	}
	out := &lineWriter{w: bufio.NewWriter(output)}
	w := &bridgeWatcher{clip: clip, out: out, interval: opts.pollEvery, self: map[string]bool{}}

	files, seq, err := w.read()
	if err != nil {
		files, seq = nil, 0
	}
	if err := out.send(map[string]any{
		"event":    "ready",
		"version":  version,
		"platform": runtime.GOOS + "/" + runtime.GOARCH,
		"seq":      seq,
		"files":    publicFiles(files),
		// 这个系统读得到剪贴板里的文件吗（读不到时后端把文件剪贴板显示成「这台电脑不支持」）
		"supported": err == nil || !errors.Is(err, errNoClipboard),
	}); err != nil {
		return err
	}
	go w.watch(files, seq)

	in := bufio.NewScanner(input)
	in.Buffer(make([]byte, 64<<10), 16<<20) // 一次粘贴可能有很多文件，一行得放得下
	for in.Scan() {
		line := bytes.TrimSpace(in.Bytes())
		if len(line) == 0 {
			continue
		}
		var req bridgeRequest
		if err := json.Unmarshal(line, &req); err != nil || len(req.Id) == 0 {
			continue // 看不懂、又没有 id 的请求没法答复，跳过
		}
		resp := map[string]any{"id": req.Id}
		var files []ClipFile
		var problem error
		switch req.Op {
		case "clip.get":
			files, problem = w.get()
		case "clip.set":
			files, problem = w.set(req.Paths)
			if problem == nil {
				w.noteSelf(req.Paths)
			}
		case "ping":
			resp["version"] = version
		default:
			problem = fmt.Errorf("不认识的请求「%s」", req.Op)
		}
		if problem != nil {
			resp["ok"], resp["error"] = false, problem.Error()
		} else {
			resp["ok"] = true
		}
		if req.Op == "clip.get" || req.Op == "clip.set" {
			resp["files"] = publicFiles(files)
		}
		if err := out.send(resp); err != nil {
			return err
		}
	}
	return in.Err()
}

// read 读剪贴板：文件列表和版本号。系统给不出版本号时，内容变了才换号
func (w *bridgeWatcher) read() ([]ClipFile, int64, error) {
	w.ioMu.Lock()
	defer w.ioMu.Unlock()
	raw, err := w.clip.Files()
	if err != nil {
		return nil, 0, err
	}
	files := make([]ClipFile, 0, len(raw))
	for _, f := range raw {
		files = append(files, describeClipFile(f))
	}
	if native, ok := w.clip.Seq(); ok {
		return files, int64(native), nil
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if !sameFiles(files, w.seen) {
		w.own++
		w.seen = files
	}
	return files, w.own, nil
}

func (w *bridgeWatcher) get() ([]ClipFile, error) {
	files, _, err := w.read()
	return files, err
}

func (w *bridgeWatcher) set(paths []string) ([]ClipFile, error) {
	if len(paths) == 0 {
		return nil, errors.New("没有要放到剪贴板上的文件")
	}
	w.ioMu.Lock()
	defer w.ioMu.Unlock()
	if err := w.clip.SetFiles(paths); err != nil {
		return nil, err
	}
	files := make([]ClipFile, 0, len(paths))
	for _, p := range paths {
		files = append(files, describeClipFile(ClipFile{Name: baseName(p), Path: p}))
	}
	return files, nil
}

func (w *bridgeWatcher) noteSelf(paths []string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.self = map[string]bool{}
	for _, p := range paths {
		w.self[p] = true
	}
}

func (w *bridgeWatcher) isSelf(files []ClipFile) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(w.self) == 0 || len(w.self) != len(files) {
		return false
	}
	for _, f := range files {
		if !w.self[f.Path] {
			return false
		}
	}
	return true
}

// watch 盯着剪贴板；last / lastSeq 是启动时读到的，免得刚启动就把现有的内容当「变化」报出去
func (w *bridgeWatcher) watch(last []ClipFile, lastSeq int64) {
	for {
		time.Sleep(w.interval)
		files, seq, err := w.read()
		if err != nil {
			continue // 被别的程序占着，下一轮再看
		}
		if seq == lastSeq && sameFiles(files, last) {
			continue
		}
		last, lastSeq = files, seq
		self := w.isSelf(files)
		if !self {
			w.mu.Lock()
			w.self = map[string]bool{}
			w.mu.Unlock()
		}
		if err := w.out.send(map[string]any{"event": "clip.changed", "seq": seq, "self": self, "files": publicFiles(files)}); err != nil {
			return // 后端走了：标准输出已经没人读
		}
	}
}
