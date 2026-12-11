package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"io"
	"testing"
	"time"
)

// bridgeHarness 在一对管道上跑 bridge，像后端那样跟它说话
type bridgeHarness struct {
	t     *testing.T
	in    *io.PipeWriter
	lines chan string
}

func startBridge(t *testing.T, clip Clipboard) *bridgeHarness {
	t.Helper()
	inReader, inWriter := io.Pipe()
	outReader, outWriter := io.Pipe()
	// 有一个协程专门把助手的输出按行拆开：等「不该有输出」的时候不会有人卡在半行上
	lines := make(chan string, 64)
	go func() {
		scanner := bufio.NewScanner(outReader)
		scanner.Buffer(make([]byte, 64<<10), 16<<20)
		for scanner.Scan() {
			lines <- scanner.Text()
		}
		close(lines)
	}()
	done := make(chan error, 1)
	go func() {
		done <- runBridgeOn(bridgeOptions{pollEvery: 20 * time.Millisecond}, clip, inReader, outWriter)
	}()
	t.Cleanup(func() {
		_ = inWriter.Close()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Error("后端关掉管道之后 bridge 没有退出")
		}
		_ = outWriter.Close()
		_ = outReader.Close()
	})
	return &bridgeHarness{t: t, in: inWriter, lines: lines}
}

// read 等下一条输出并解析成 JSON
func (h *bridgeHarness) read() map[string]any {
	h.t.Helper()
	select {
	case line, ok := <-h.lines:
		if !ok {
			h.t.Fatal("助手已经不再输出（退出或管道断了）")
		}
		var msg map[string]any
		if err := json.Unmarshal([]byte(line), &msg); err != nil {
			h.t.Fatalf("助手输出的不是一条合法的 JSON：%q", line)
		}
		return msg
	case <-time.After(5 * time.Second):
		h.t.Fatal("等不到助手的输出")
		return nil
	}
}

func (h *bridgeHarness) write(line string) {
	h.t.Helper()
	if _, err := io.WriteString(h.in, line+"\n"); err != nil {
		h.t.Fatal(err)
	}
}

func (h *bridgeHarness) request(line string) map[string]any {
	h.t.Helper()
	h.write(line)
	return h.read()
}

// expectNothing 确认这段时间里助手没有输出
func (h *bridgeHarness) expectNothing(d time.Duration) {
	h.t.Helper()
	select {
	case line := <-h.lines:
		h.t.Fatalf("这 %v 里助手不该有输出，却收到 %s", d, line)
	case <-time.After(d):
	}
}

func TestBridge(t *testing.T) {
	dir := t.TempDir()
	a := writeFile(t, dir, "a.txt", "aaa")
	b := writeFile(t, dir, "b.bin", "bytes")
	clip := newFakeClipboard()
	h := startBridge(t, clip)

	ready := h.read()
	if ready["event"] != "ready" || ready["version"] == "" || ready["platform"] == "" || ready["supported"] != true {
		t.Fatalf("启动时应该先报 ready：%v", ready)
	}
	if files, _ := ready["files"].([]any); len(files) != 0 {
		t.Errorf("剪贴板是空的，ready 里不该带文件：%v", ready["files"])
	}

	// 用户在访达 / 资源管理器里复制了文件
	clip.Simulate([]string{a})
	changed := h.read()
	if changed["event"] != "clip.changed" || changed["self"] != false {
		t.Fatalf("应该报一次剪贴板变化：%v", changed)
	}
	files, _ := changed["files"].([]any)
	if len(files) != 1 {
		t.Fatalf("变化里应该带上文件：%v", changed)
	}
	first, _ := files[0].(map[string]any)
	if first["name"] != "a.txt" || first["size"] != float64(3) || first["path"] != nil || first["ref"] == "" {
		t.Errorf("文件信息不对（不该带本机路径）：%v", first)
	}
	seq, _ := changed["seq"].(float64)
	h.expectNothing(150 * time.Millisecond) // 内容没变就不再报

	// 后端主动来问
	got := h.request(`{"id":1,"op":"clip.get"}`)
	if got["id"] != float64(1) || got["ok"] != true || len(got["files"].([]any)) != 1 {
		t.Errorf("clip.get 不对：%v", got)
	}
	// 把收到的文件放到本机剪贴板上：之后那次变化标着 self
	set := h.request(`{"id":"s-2","op":"clip.set","paths":[` + jsonString(b) + `]}`)
	if set["id"] != "s-2" || set["ok"] != true {
		t.Fatalf("clip.set 不对：%v", set)
	}
	if paths := clip.FakeFiles(); len(paths) != 1 || paths[0] != b {
		t.Errorf("文件应该已经被放到剪贴板上：%v", paths)
	}
	own := h.read()
	if own["event"] != "clip.changed" || own["self"] != true {
		t.Fatalf("自己放上去的应该报成 self：%v", own)
	}
	if next, _ := own["seq"].(float64); next == seq {
		t.Errorf("版本号应该往前走：%v → %v", seq, next)
	}
	h.expectNothing(150 * time.Millisecond)

	// 用户之后又复制了别的
	clip.Simulate([]string{b, a})
	again := h.read()
	if again["self"] != false || len(again["files"].([]any)) != 2 {
		t.Errorf("之后的变化不该再标 self：%v", again)
	}
	// 复制了一段文字：剪贴板里没有文件了
	clip.Simulate(nil)
	gone := h.read()
	if gone["self"] != false {
		t.Errorf("清空也该报：%v", gone)
	}
	if empty, _ := gone["files"].([]any); len(empty) != 0 {
		t.Errorf("没有文件应该是空列表而不是 null：%v", gone["files"])
	}

	if ping := h.request(`{"id":3,"op":"ping"}`); ping["ok"] != true || ping["version"] == "" {
		t.Errorf("ping 不对：%v", ping)
	}
	if bad := h.request(`{"id":4,"op":"nope"}`); bad["ok"] != false || bad["error"] == "" {
		t.Errorf("不认识的请求应该报错：%v", bad)
	}
	if none := h.request(`{"id":5,"op":"clip.set","paths":[]}`); none["ok"] != false {
		t.Errorf("空的路径列表应该报错：%v", none)
	}
	// 看不懂的行、没有 id 的行、空行：不答复，也不耽误后面的请求
	h.write("这不是 JSON")
	h.write(`{"op":"ping"}`)
	h.write("")
	if still := h.request(`{"id":6,"op":"ping"}`); still["ok"] != true || still["id"] != float64(6) {
		t.Errorf("跳过看不懂的行之后应该照常工作：%v", still)
	}

	// 剪贴板被别的程序占着：请求明确报错，下一次恢复
	clip.mu.Lock()
	clip.fail = errors.New("剪贴板被占用")
	clip.mu.Unlock()
	if busy := h.request(`{"id":7,"op":"clip.get"}`); busy["ok"] != false || busy["error"] != "剪贴板被占用" {
		t.Errorf("读不到剪贴板应该报错：%v", busy)
	}
	clip.mu.Lock()
	clip.fail = nil
	clip.mu.Unlock()
	if back := h.request(`{"id":8,"op":"clip.get"}`); back["ok"] != true {
		t.Errorf("恢复之后应该能读：%v", back)
	}
}

func jsonString(s string) string {
	raw, _ := json.Marshal(s)
	return string(raw)
}

// 没有系统版本号的剪贴板：内容没变就不能报变化，变了才换号
type noSeqClipboard struct{ *fakeClipboard }

func (c *noSeqClipboard) Seq() (uint64, bool) { return 0, false }

func TestBridgeWithoutNativeSeq(t *testing.T) {
	dir := t.TempDir()
	a := writeFile(t, dir, "a.txt", "aaa")
	clip := &noSeqClipboard{newFakeClipboard()}
	h := startBridge(t, clip)
	ready := h.read()
	if ready["event"] != "ready" || ready["seq"] != float64(0) {
		t.Fatalf("ready 不对：%v", ready)
	}
	clip.Simulate([]string{a})
	changed := h.read()
	if changed["event"] != "clip.changed" || changed["seq"] != float64(1) {
		t.Errorf("内容变了应该换号：%v", changed)
	}
	h.expectNothing(300 * time.Millisecond) // 不能每一轮都当成变化
	clip.seq++                              // 系统那边的号动了，但内容没变：也不算变化
	h.expectNothing(200 * time.Millisecond)
	clip.Simulate([]string{a, writeFile(t, dir, "c.txt", "c")})
	if next := h.read(); next["seq"] != float64(2) {
		t.Errorf("再变一次再换号：%v", next)
	}
}
