package main

import (
	"bufio"
	"bytes"
	"crypto/tls"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// testClient 扮演本机：一条到助手的 TLS 连接
type testClient struct {
	t    *testing.T
	conn net.Conn
	br   *bufio.Reader
	w    *frameWriter
}

func startServe(t *testing.T, clip *fakeClipboard, mutate func(*serveOptions)) (*serve, string, string) {
	t.Helper()
	opts := serveOptions{stateDir: t.TempDir(), quiet: true, pollEvery: 20 * time.Millisecond, name: "被控机", maxFile: 1 << 20, maxBatch: 2 << 20}
	if mutate != nil {
		mutate(&opts)
	}
	s, err := newServe(opts, clip)
	if err != nil {
		t.Fatal(err)
	}
	s.logf = t.Logf
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = s.serve(listener) }()
	t.Cleanup(func() { _ = listener.Close() })
	pin, _ := s.pins.Current()
	return s, listener.Addr().String(), FormatCode(s.state.Fingerprint(), pin)
}

func dialHelper(t *testing.T, addr string) *testClient {
	t.Helper()
	conn, err := tls.Dial("tcp", addr, &tls.Config{InsecureSkipVerify: true, MinVersion: tls.VersionTLS13})
	if err != nil {
		t.Fatalf("连不上助手：%v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
	return &testClient{t: t, conn: conn, br: bufio.NewReader(conn), w: newFrameWriter(bufio.NewWriter(conn))}
}

func (c *testClient) send(msg Msg) {
	c.t.Helper()
	if err := c.w.writeJSON(msg); err != nil {
		c.t.Fatal(err)
	}
}

// next 读下一条控制消息；中间的数据帧交给 onData
func (c *testClient) next(onData func([]byte)) Msg {
	c.t.Helper()
	for {
		frame, err := readFrame(c.br)
		if err != nil {
			c.t.Fatalf("读消息失败：%v", err)
		}
		if frame.Type == FrameData {
			if onData != nil {
				onData(frame.Payload)
			}
			continue
		}
		msg, err := decodeMsg(frame)
		if err != nil {
			c.t.Fatal(err)
		}
		return msg
	}
}

func (c *testClient) expect(types ...string) Msg {
	c.t.Helper()
	msg := c.next(nil)
	for _, typ := range types {
		if msg.Type == typ {
			return msg
		}
	}
	c.t.Fatalf("期望 %v，实际 %s（%s：%s）", types, msg.Type, msg.Code, msg.Message)
	return msg
}

// expectNothing 确认这段时间里对方什么都没发
func (c *testClient) expectNothing(d time.Duration) {
	c.t.Helper()
	_ = c.conn.SetReadDeadline(time.Now().Add(d))
	defer func() { _ = c.conn.SetReadDeadline(time.Now().Add(10 * time.Second)) }()
	_, err := readFrame(c.br)
	if err == nil {
		c.t.Fatalf("这 %v 里不该有消息", d)
	}
	var netErr net.Error
	if !errors.As(err, &netErr) || !netErr.Timeout() {
		c.t.Fatalf("读消息出错：%v", err)
	}
}

// expectClosed 确认对方把连接断了
func (c *testClient) expectClosed() {
	c.t.Helper()
	_ = c.conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	if _, err := c.br.ReadByte(); err == nil {
		c.t.Fatal("对方应该断开连接")
	}
}

func (c *testClient) pair(code string) string {
	c.t.Helper()
	_, pin, err := ParseCode(code)
	if err != nil {
		c.t.Fatal(err)
	}
	c.send(Msg{Type: "pair", Pin: pin, Name: "我的 Mac"})
	paired := c.expect("paired", "error")
	if paired.Type == "error" {
		c.t.Fatalf("配对被拒：%s", paired.Message)
	}
	c.expect("welcome")
	return paired.Token
}

func (c *testClient) hello(token string) Msg {
	c.t.Helper()
	c.send(Msg{Type: "hello", Token: token})
	return c.expect("welcome", "error")
}

// pull 要一个文件或文件夹，把传回来的内容按名字收好
func (c *testClient) pull(ref string) (map[string][]byte, map[string]string) {
	c.t.Helper()
	c.send(Msg{Type: "xfer.pull", Id: 1, Ref: ref})
	files, hashes, sizes := map[string][]byte{}, map[string]string{}, map[string]int64{}
	name := ""
	for {
		msg := c.next(func(data []byte) { files[name] = append(files[name], data...) })
		switch msg.Type {
		case "xfer.begin":
			name = msg.Name
			if _, exists := files[name]; exists {
				c.t.Fatalf("同一个文件传了两遍：%s", name)
			}
			files[name], sizes[name] = []byte{}, msg.Size
		case "xfer.end":
			hashes[name] = msg.Sha256
			if int64(len(files[name])) != sizes[name] {
				c.t.Fatalf("%s 声明 %d 字节，实际 %d 字节", name, sizes[name], len(files[name]))
			}
			if hashes[name] != sha256Hex(files[name]) {
				c.t.Fatalf("%s 的摘要和内容对不上", name)
			}
			name = ""
		case "xfer.done":
			return files, hashes
		default:
			c.t.Fatalf("拉取过程中收到意外的消息 %s（%s）", msg.Type, msg.Message)
		}
	}
}

// push 传一个文件过去（数据分成 chunks 块发），要求对方收好
func (c *testClient) push(id int64, name string, content []byte, chunks int) {
	c.t.Helper()
	c.send(Msg{Type: "xfer.begin", Id: id, Name: name, Size: int64(len(content))})
	if reply := c.expect("xfer.ready", "error"); reply.Type == "error" {
		c.t.Fatalf("对方不肯收「%s」：%s", name, reply.Message)
	}
	step := (len(content) + chunks - 1) / chunks
	if step < 1 {
		step = 1
	}
	for start := 0; start < len(content); {
		end := min(start+step, len(content))
		if err := c.w.writeData(content[start:end]); err != nil {
			c.t.Fatal(err)
		}
		start = end
	}
	c.send(Msg{Type: "xfer.end", Id: id, Sha256: sha256Hex(content)})
	if reply := c.expect("xfer.ok", "error"); reply.Type == "error" {
		c.t.Fatalf("对方没收好「%s」：%s", name, reply.Message)
	}
}

func TestServeRoundTrip(t *testing.T) {
	src := t.TempDir()
	doc := writeFile(t, src, "合同.pdf", "pdf 内容")
	photo := writeFile(t, src, "照片.jpg", "\xff\xd8\xff\xe0图片字节")
	clip := newFakeClipboard()
	clip.Simulate([]string{doc})
	s, addr, code := startServe(t, clip, nil)
	if _, _, err := ParseCode(code); err != nil {
		t.Fatalf("窗口里显示的配对码自己都解析不了：%v", err)
	}

	// 不加密的连接直接被断开
	plain, err := net.DialTimeout("tcp", addr, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	_ = plain.SetDeadline(time.Now().Add(3 * time.Second))
	if _, err := plain.Write([]byte("hello")); err != nil {
		t.Fatal(err)
	}
	if _, err := plain.Read(make([]byte, 16)); err == nil {
		t.Fatal("不加密的连接不该有回应")
	}
	_ = plain.Close()

	// 没配对过的令牌、不对的 PIN、别的电脑的配对码、没认证就发请求：一律拒绝
	if msg := dialHelper(t, addr).hello("编的令牌"); msg.Type != "error" || msg.Code != errUnauthorized {
		t.Errorf("不认识的令牌应该被拒绝：%+v", msg)
	}
	wrong := dialHelper(t, addr)
	wrong.send(Msg{Type: "pair", Pin: "000000"})
	if msg := wrong.expect("error"); msg.Code != errBadPin {
		t.Errorf("不对的 PIN 应该被拒绝：%+v", msg)
	}
	_, pin, _ := ParseCode(code)
	foreign := dialHelper(t, addr)
	foreign.send(Msg{Type: "pair", Pin: FormatCode("ABCDEFGHIJKLMNOP", pin), Name: "冒充者"})
	if msg := foreign.expect("error"); msg.Code != errBadCode || !strings.Contains(msg.Message, "不是这台电脑") {
		t.Errorf("指纹对不上的配对码应该被拒绝：%+v", msg)
	}
	if msg := dialHelper(t, addr).hello(""); msg.Type != "error" {
		t.Errorf("空令牌应该被拒绝：%+v", msg)
	}
	early := dialHelper(t, addr)
	early.send(Msg{Type: "clip.get"})
	if msg := early.expect("error"); msg.Code != errBadRequest {
		t.Errorf("没认证就发别的请求应该被拒绝：%+v", msg)
	}
	if s.state.DeviceCount() != 0 {
		t.Fatal("被拒绝的连接不该留下已配对设备")
	}

	// 配对成功
	c := dialHelper(t, addr)
	c.send(Msg{Type: "pair", Pin: pin, Name: "我的 Mac"})
	paired := c.expect("paired", "error")
	if paired.Type == "error" || paired.Token == "" {
		t.Fatalf("配对失败：%+v", paired)
	}
	welcome := c.expect("welcome", "error")
	if welcome.Type != "welcome" {
		t.Fatalf("没收到欢迎消息：%+v", welcome)
	}
	if welcome.Name != "被控机" || welcome.Limits == nil || welcome.Limits.MaxFile != 1<<20 || welcome.Limits.MaxBatch != 2<<20 {
		t.Errorf("欢迎消息不对：%+v", welcome)
	}
	if len(welcome.Files) != 1 || welcome.Files[0].Name != "合同.pdf" || welcome.Files[0].Ref == "" || welcome.Files[0].Path != "" || welcome.Files[0].Size != int64(len("pdf 内容")) {
		t.Errorf("欢迎消息应该带上剪贴板里的文件（不带本机路径）：%+v", welcome.Files)
	}
	if again, _ := s.pins.Current(); again == pin {
		t.Error("配对成功之后 PIN 应该立刻更换")
	}
	if s.state.DeviceCount() != 1 {
		t.Error("应该登记一台已配对的设备")
	}

	// 拉取被控机剪贴板里的文件
	content, hashes := c.pull(welcome.Files[0].Ref)
	if string(content["合同.pdf"]) != "pdf 内容" || hashes["合同.pdf"] != sha256Hex([]byte("pdf 内容")) {
		t.Errorf("拉回来的文件不对：%q", content["合同.pdf"])
	}
	// 要一个已经不在剪贴板里的：明确报错
	c.send(Msg{Type: "xfer.pull", Id: 2, Ref: "deadbeef"})
	if msg := c.expect("error", "xfer.done"); msg.Type != "error" || msg.Code != errNotFound || msg.Id != 2 {
		t.Errorf("拉一个不存在的文件应该报 not_found：%+v", msg)
	}
	c.send(Msg{Type: "ping", T: 7})
	if msg := c.expect("pong"); msg.T != 7 {
		t.Errorf("pong 不对：%+v", msg)
	}
	c.send(Msg{Type: "clip.get", Id: 3})
	if msg := c.expect("clip"); msg.Id != 3 || len(msg.Files) != 1 {
		t.Errorf("clip.get 不对：%+v", msg)
	}
	c.send(Msg{Type: "不认识的"})
	if msg := c.expect("error"); msg.Code != errBadRequest {
		t.Errorf("不认识的请求应该回 bad_request：%+v", msg)
	}

	// 被控机上复制了别的文件 → 自动通知
	clip.Simulate([]string{doc, photo})
	if msg := c.expect("clip.changed"); len(msg.Files) != 2 || msg.Files[1].Name != "照片.jpg" || msg.Files[0].Path != "" {
		t.Errorf("剪贴板变化通知不对：%+v", msg.Files)
	}
	// 复制了一段文字（剪贴板里不再有文件）也通知
	clip.Simulate(nil)
	if msg := c.expect("clip.changed"); len(msg.Files) != 0 {
		t.Errorf("剪贴板里没有文件了应该通知空列表：%+v", msg.Files)
	}
	// 内容没变就不重复通知
	c.expectNothing(300 * time.Millisecond)

	// 本机传三个文件过来（一个在文件夹里），然后放到剪贴板上
	text := []byte("说明文字")
	jpg := []byte("\xff\xd8\xff\xe0\x01\x02\x03图片字节，分成几块发")
	c.push(10, "资料/说明.txt", text, 1)
	c.push(11, "照片.jpg", jpg, 3)
	c.push(12, "空文件.txt", nil, 2)
	c.send(Msg{Type: "clip.set", Id: 20, Names: []string{"资料", "照片.jpg", "空文件.txt"}})
	if msg := c.expect("done", "error"); msg.Type != "done" || msg.Id != 20 {
		t.Fatalf("clip.set 没办成：%+v", msg)
	}
	paths := clip.FakeFiles()
	if len(paths) != 3 {
		t.Fatalf("剪贴板上应该是刚收到的 3 项：%v", paths)
	}
	inbox := filepath.Join(s.state.Dir, "inbox")
	for _, p := range paths {
		if !strings.HasPrefix(p, inbox+string(filepath.Separator)) {
			t.Errorf("放到剪贴板上的应该是收件目录里的文件：%s", p)
		}
	}
	if !strings.HasSuffix(paths[0], "资料") {
		t.Errorf("第一项应该是文件夹「资料」：%s", paths[0])
	}
	if got, err := os.ReadFile(filepath.Join(paths[0], "说明.txt")); err != nil || string(got) != string(text) {
		t.Errorf("文件夹里的文件内容不对：%q %v", got, err)
	}
	if got, _ := os.ReadFile(paths[1]); string(got) != string(jpg) {
		t.Errorf("分块传过来的文件内容不对：%q", got)
	}
	if info, err := os.Stat(paths[2]); err != nil || info.Size() != 0 {
		t.Errorf("空文件应该也收到：%v", err)
	}
	// 不留半截的 .part
	var leftovers []string
	_ = filepath.WalkDir(inbox, func(p string, _ os.DirEntry, err error) error {
		if err == nil && strings.HasSuffix(p, ".part") {
			leftovers = append(leftovers, p)
		}
		return nil
	})
	if len(leftovers) > 0 {
		t.Errorf("不应该留下 .part 文件：%v", leftovers)
	}

	// 自己刚放上去的，不会当成「被控机复制了文件」通知出去（否则两边来回传个没完）
	c.expectNothing(400 * time.Millisecond)

	// 被控机上之后又复制了别的 → 继续通知
	clip.Simulate([]string{photo})
	if msg := c.expect("clip.changed"); len(msg.Files) != 1 || msg.Files[0].Name != "照片.jpg" {
		t.Errorf("之后的变化应该照常通知：%+v", msg.Files)
	}

	// 文件被删了：列表里标出来（大小 -1），拉的时候明确报错
	os.Remove(photo)
	c.send(Msg{Type: "clip.get", Id: 30})
	list := c.expect("clip")
	if len(list.Files) != 1 || list.Files[0].Size != -1 {
		t.Fatalf("已经不在磁盘上的文件应该标出来：%+v", list.Files)
	}
	c.send(Msg{Type: "xfer.pull", Id: 31, Ref: list.Files[0].Ref})
	if reply := c.expect("error"); reply.Code != errNotFound || reply.Id != 31 {
		t.Errorf("拉一个已经不在的文件应该报 not_found：%+v", reply)
	}
}

func TestServeUnpair(t *testing.T) {
	clip := newFakeClipboard()
	s, addr, code := startServe(t, clip, nil)
	token := dialHelper(t, addr).pair(code)

	// 同一个令牌可以同时有两条连接（重连的时候旧的那条可能还没断）
	if msg := dialHelper(t, addr).hello(token); msg.Type != "welcome" {
		t.Fatalf("凭令牌应该能连上：%+v", msg)
	}

	// 忘记配对：回 done、断开连接，令牌从此作废
	c := dialHelper(t, addr)
	if msg := c.hello(token); msg.Type != "welcome" {
		t.Fatalf("凭令牌应该能连上：%+v", msg)
	}
	c.send(Msg{Type: "unpair", Id: 40})
	if msg := c.expect("done", "error"); msg.Type != "done" || msg.Id != 40 {
		t.Fatalf("忘记配对没办成：%+v", msg)
	}
	c.expectClosed()
	if s.state.DeviceCount() != 0 {
		t.Fatal("忘记配对之后不该还记着这台设备")
	}
	if msg := dialHelper(t, addr).hello(token); msg.Type != "error" || msg.Code != errUnauthorized {
		t.Errorf("作废的令牌不该再连上：%+v", msg)
	}
	again, err := openState(s.state.Dir)
	if err != nil {
		t.Fatal(err)
	}
	if again.DeviceCount() != 0 {
		t.Fatal("忘记配对之后重启，设备不应该还在")
	}
}

func TestServeUnpairRightAfterPairing(t *testing.T) {
	// 配对和忘记配对发生在同一条连接上（界面里刚配对完就点「忘记配对」就是这样）：作废的得是刚签发的那个令牌
	clip := newFakeClipboard()
	s, addr, code := startServe(t, clip, nil)
	c := dialHelper(t, addr)
	token := c.pair(code)
	c.send(Msg{Type: "unpair"})
	if msg := c.expect("done", "error"); msg.Type != "done" {
		t.Fatalf("忘记配对没办成：%+v", msg)
	}
	c.expectClosed()
	if _, ok := s.state.LookupDevice(token); ok {
		t.Fatal("刚签发的令牌应该被作废")
	}
	if msg := dialHelper(t, addr).hello(token); msg.Type != "error" || msg.Code != errUnauthorized {
		t.Errorf("作废的令牌不该再连上：%+v", msg)
	}
}

func TestServeLimitsAndBrokenTransfers(t *testing.T) {
	clip := newFakeClipboard()
	s, addr, code := startServe(t, clip, nil)
	c := dialHelper(t, addr)
	c.pair(code)

	// 单个文件超过上限
	c.send(Msg{Type: "xfer.begin", Id: 1, Name: "大文件.bin", Size: (1 << 20) + 1})
	if msg := c.expect("error"); msg.Code != errTooLarge || msg.Id != 1 {
		t.Errorf("超过单个文件上限应该报 too_large：%+v", msg)
	}
	// 这一批加起来超过上限：每份 768 KB、上限 2 MB——第三份就超了
	half := bytes.Repeat([]byte("a"), 768<<10)
	c.push(2, "一.bin", half, 3)
	c.push(3, "二.bin", half, 3)
	c.send(Msg{Type: "xfer.begin", Id: 4, Name: "三.bin", Size: 768 << 10})
	if msg := c.expect("error"); msg.Code != errTooLarge || msg.Id != 4 {
		t.Errorf("这一批总量超过上限应该报 too_large：%+v", msg)
	}
	// 小的还能放进去；结束这一批之后新的一批重新计数
	c.push(5, "小.txt", []byte("小"), 1)
	c.send(Msg{Type: "clip.set", Id: 6, Names: []string{"一.bin", "二.bin", "小.txt"}})
	if msg := c.expect("done", "error"); msg.Type != "done" {
		t.Fatalf("clip.set 没办成：%+v", msg)
	}
	if paths := clip.FakeFiles(); len(paths) != 3 {
		t.Errorf("剪贴板上应该是 3 项：%v", paths)
	}
	other := bytes.Repeat([]byte("b"), 768<<10)
	c.push(7, "新一批-a.bin", other, 3)
	c.push(8, "新一批-b.bin", other, 3)

	// clip.set 只认这一批里确实收到的
	c.send(Msg{Type: "clip.set", Id: 9, Names: []string{"新一批-a.bin", "新一批-b.bin", "../devices.json"}})
	if msg := c.expect("error"); msg.Code != errBadName {
		t.Errorf("拿收件目录外的名字来 clip.set 应该被拒：%+v", msg)
	}

	// 名字里夹着路径：只能落在收件目录里面
	c.push(10, "../../outside.txt", []byte("evil"), 1)
	if _, err := os.Stat(filepath.Join(s.state.Dir, "outside.txt")); err == nil {
		t.Error("带路径的名字写到了数据目录里")
	}
	if _, err := os.Stat(filepath.Join(s.state.Dir, "inbox", "outside.txt")); err == nil {
		t.Error("带路径的名字写到了收件目录的根上")
	}
	c.send(Msg{Type: "clip.set", Id: 11, Names: []string{"outside.txt"}})
	if msg := c.expect("done", "error"); msg.Type != "done" {
		t.Fatalf("去掉路径之后的名字应该能被认出：%+v", msg)
	}
	if paths := clip.FakeFiles(); len(paths) != 1 || !strings.HasPrefix(paths[0], filepath.Join(s.state.Dir, "inbox")) || filepath.Base(paths[0]) != "outside.txt" {
		t.Fatalf("放到剪贴板上的位置不对：%v", paths)
	}

	// 摘要对不上
	c.send(Msg{Type: "xfer.begin", Id: 20, Name: "坏.bin", Size: 3})
	c.expect("xfer.ready")
	_ = c.w.writeData([]byte("abc"))
	c.send(Msg{Type: "xfer.end", Id: 20, Sha256: strings.Repeat("0", 64)})
	if msg := c.expect("error"); msg.Code != errBadHash || msg.Id != 20 {
		t.Errorf("摘要不对应该报 bad_hash：%+v", msg)
	}
	// 没收够就结束
	c.send(Msg{Type: "xfer.begin", Id: 21, Name: "短.bin", Size: 10})
	c.expect("xfer.ready")
	_ = c.w.writeData([]byte("abc"))
	c.send(Msg{Type: "xfer.end", Id: 21})
	if msg := c.expect("error"); msg.Code != errIO {
		t.Errorf("没收够应该报 io_error：%+v", msg)
	}
	// 没有正在接收的文件却说传完了；没收好的文件不能放到剪贴板上
	c.send(Msg{Type: "xfer.end", Id: 22})
	if msg := c.expect("error"); msg.Code != errBadRequest {
		t.Errorf("没有正在接收的文件应该报 bad_request：%+v", msg)
	}
	c.send(Msg{Type: "clip.set", Id: 23, Names: []string{"坏.bin"}})
	if msg := c.expect("error"); msg.Code != errBadName {
		t.Errorf("没收好的文件不该能被放到剪贴板上：%+v", msg)
	}

	// 发得比声明的多：断开连接（对方不守协议）
	c.send(Msg{Type: "xfer.begin", Id: 24, Name: "多.bin", Size: 2})
	c.expect("xfer.ready")
	_ = c.w.writeData([]byte("abc"))
	if msg := c.expect("error"); msg.Code != errProtocol {
		t.Errorf("发得比声明的多应该报 protocol：%+v", msg)
	}
	c.expectClosed()
}

func TestServeTokenSurvivesRestart(t *testing.T) {
	clip := newFakeClipboard()
	opts := serveOptions{stateDir: t.TempDir(), quiet: true, pollEvery: 20 * time.Millisecond}
	first, err := newServe(opts, clip)
	if err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = first.serve(listener) }()
	pin, _ := first.pins.Current()
	code := FormatCode(first.state.Fingerprint(), pin)
	token := dialHelper(t, listener.Addr().String()).pair(code)
	_ = listener.Close()

	// 重启：证书不变（配对码的指纹部分不变），已配对的设备凭令牌照样能连
	second, err := newServe(opts, clip)
	if err != nil {
		t.Fatal(err)
	}
	listener, err = net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	go func() { _ = second.serve(listener) }()
	if second.state.Fingerprint() != first.state.Fingerprint() {
		t.Error("重启之后证书应该不变")
	}
	msg := dialHelper(t, listener.Addr().String()).hello(token)
	if msg.Type != "welcome" {
		t.Errorf("重启之后令牌应该还能用：%+v", msg)
	}
}

func TestServePullFolder(t *testing.T) {
	root := t.TempDir()
	writeFile(t, root, "相册/2024/IMG_1.jpg", "jpg1")
	writeFile(t, root, "相册/b.txt", "bbb")
	if err := os.Symlink(filepath.Join(root, "相册/2024/IMG_1.jpg"), filepath.Join(root, "相册/指向文件的链接")); err != nil {
		t.Skipf("这台机器建不了符号链接：%v", err)
	}
	album := filepath.Join(root, "相册")
	clip := newFakeClipboard()
	clip.Simulate([]string{album})
	_, addr, code := startServe(t, clip, nil)
	c := dialHelper(t, addr)
	c.pair(code)
	c.send(Msg{Type: "clip.get", Id: 1})
	list := c.expect("clip")
	// 大小是里面各文件之和（4 + 3 字节；符号链接本身不算）
	if len(list.Files) != 1 || !list.Files[0].Dir || list.Files[0].Size != 7 || list.Files[0].Ref == "" {
		t.Fatalf("剪贴板里的文件夹应该带着大小和 ref：%+v", list.Files)
	}
	files, hashes := c.pull(list.Files[0].Ref)
	for name, want := range map[string]string{"相册/2024/IMG_1.jpg": "jpg1", "相册/b.txt": "bbb", "相册/指向文件的链接": "jpg1"} {
		if string(files[name]) != want {
			t.Errorf("%s 内容不对：%q", name, files[name])
		}
	}
	if len(files) != 3 {
		t.Errorf("应该传回 3 个文件：%v", files)
	}
	if hashes["相册/b.txt"] != sha256Hex([]byte("bbb")) {
		t.Error("摘要不对")
	}
}
