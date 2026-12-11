package main

import (
	"bufio"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// serve：运行在被控机上的那一半。
//
// 监听一个 TLS 端口，等本机（OpenVNCForMe）来连。连接先认证——第一次靠配对码，之后凭令牌——
// 然后做两件事：
//
//	被控机的剪贴板里出现了文件 → 通知每一台连着的本机（clip.changed），本机要哪个就传哪个
//	本机传来的文件 → 写进收件目录，再把它们放到被控机的剪贴板上（用户直接粘贴）
//
// 自己刚放到剪贴板上的文件（clip.set）不再通知出去，否则两边会来回传个没完。

const (
	handshakeTimeout = 15 * time.Second
	idleTimeout      = 3 * time.Minute // 本机每隔一会儿 ping 一次，这么久没有任何消息就是掉线了
	writeTimeout     = time.Minute     // 对方不读的话，写不能永远卡着
	maxClients       = 8
	inboxMaxAge      = 30 * 24 * time.Hour
	duEntryLimit     = 20000 // 算文件夹大小时最多数这么多项，再多的只算一部分
	clipPollInterval = 500 * time.Millisecond

	defaultMaxFile  = 512 << 20  // 单个文件 512 MB
	defaultMaxBatch = 2048 << 20 // 一次粘贴 2 GB
)

type serveOptions struct {
	host      string // 监听地址，空表示所有网卡
	port      int
	name      string // 在 OpenVNCForMe 里显示的这台电脑的名字
	stateDir  string
	maxFile   int64
	maxBatch  int64
	pollEvery time.Duration
	quiet     bool // 不往标准输出打印（测试用）
}

func parseServeFlags(args []string) (serveOptions, error) {
	opts := serveOptions{port: defaultPort, maxFile: defaultMaxFile, maxBatch: defaultMaxBatch, pollEvery: clipPollInterval}
	var fileMB, batchMB int
	set := flag.NewFlagSet("serve", flag.ContinueOnError)
	set.SetOutput(io.Discard) // 报错由调用方统一打印
	set.IntVar(&opts.port, "port", defaultPort, "监听端口")
	set.StringVar(&opts.name, "name", "", "这台电脑的名字")
	set.StringVar(&opts.stateDir, "state", "", "数据目录")
	set.IntVar(&fileMB, "max-file-mb", defaultMaxFile>>20, "单个文件上限（MB）")
	set.IntVar(&batchMB, "max-batch-mb", defaultMaxBatch>>20, "一次粘贴的总上限（MB）")
	if err := set.Parse(args); err != nil {
		return opts, errors.New("参数不对：serve --port 端口 --name 名字 --state 目录 --max-file-mb 大小 --max-batch-mb 大小")
	}
	if set.NArg() > 0 {
		return opts, fmt.Errorf("serve 不认识的参数：%s", set.Arg(0))
	}
	if opts.port < 1 || opts.port > 65535 {
		return opts, fmt.Errorf("端口要在 1–65535 之间，现在是 %d", opts.port)
	}
	if fileMB < 1 || batchMB < 1 {
		return opts, errors.New("文件大小上限至少是 1 MB")
	}
	opts.maxFile, opts.maxBatch = int64(fileMB)<<20, int64(batchMB)<<20
	return opts, nil
}

type serve struct {
	opts  serveOptions
	state *State
	clip  Clipboard
	name  string
	pins  *pinWindow
	logf  func(format string, args ...any)

	clipMu  sync.Mutex // 剪贴板的读和写排队：Windows 上剪贴板同一时间只能被一个线程打开
	mu      sync.Mutex
	clients map[*serveConn]struct{}
	selfSet map[string]bool // 最近一次由 clip.set 放上剪贴板的路径
}

func newServe(opts serveOptions, clip Clipboard) (*serve, error) {
	state, err := openState(opts.stateDir)
	if err != nil {
		return nil, fmt.Errorf("打不开数据目录：%w", err)
	}
	if clip == nil {
		clip = platformClipboard{}
	}
	if opts.pollEvery <= 0 {
		opts.pollEvery = clipPollInterval
	}
	name := opts.name
	if name == "" {
		name, _ = os.Hostname()
	}
	s := &serve{
		opts:    opts,
		state:   state,
		clip:    clip,
		name:    name,
		pins:    newPinWindow(),
		logf:    log.New(os.Stderr, "", log.LstdFlags).Printf,
		clients: map[*serveConn]struct{}{},
		selfSet: map[string]bool{},
	}
	if err := cleanInbox(filepath.Join(state.Dir, "inbox"), time.Now(), s.clipboardBatchDirs()); err != nil {
		s.logf("清理旧收件文件时出错：%v", err)
	}
	return s, nil
}

// clipboardBatchDirs 是剪贴板里现在的文件所在的收件批次目录：这些还可能要被粘贴，不能清
func (s *serve) clipboardBatchDirs() map[string]bool {
	keep := map[string]bool{}
	root := filepath.Join(s.state.Dir, "inbox")
	files, err := s.clip.Files()
	if err != nil {
		return keep
	}
	for _, f := range files {
		rel, err := filepath.Rel(root, f.Path)
		if err != nil || rel == "." || strings.HasPrefix(rel, "..") {
			continue
		}
		if top, _, _ := strings.Cut(rel, string(filepath.Separator)); top != "" {
			keep[filepath.Join(root, top)] = true
		}
	}
	return keep
}

// cleanInbox 删除超过 inboxMaxAge 的收件批次；keep 里的（剪贴板上还放着的）不动
func cleanInbox(root string, now time.Time, keep map[string]bool) error {
	entries, err := os.ReadDir(root)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		info, err := entry.Info()
		if err != nil || now.Sub(info.ModTime()) < inboxMaxAge {
			continue
		}
		dir := filepath.Join(root, entry.Name())
		if keep[dir] {
			continue
		}
		if err := os.RemoveAll(dir); err != nil {
			return err
		}
	}
	return nil
}

func runServe(opts serveOptions, clip Clipboard) error {
	s, err := newServe(opts, clip)
	if err != nil {
		return err
	}
	listener, err := net.Listen("tcp", net.JoinHostPort(opts.host, strconv.Itoa(opts.port)))
	if err != nil {
		return fmt.Errorf("监听 %d 端口失败：%w（端口被别的程序占了？或者被安全软件拦住了？）", opts.port, err)
	}
	if !opts.quiet {
		s.printBanner()
		go s.printPairingCode()
	}
	return s.serve(listener)
}

// printBanner 把启动信息打到标准输出。双击运行时那就是一个一直开着的窗口
func (s *serve) printBanner() {
	ips := localIPs()
	if len(ips) == 0 {
		ips = []string{"（还没连上网）"}
	}
	fmt.Printf("OpenVNCForMe 助手 %s  ·  这台电脑：%s\n", version, s.name)
	fmt.Printf("监听端口 %d（所有网卡）· 局域网地址：%s\n", s.opts.port, strings.Join(ips, "、"))
	fmt.Printf("已配对的设备 %d 台 · 数据目录：%s\n\n", s.state.DeviceCount(), s.state.Dir)
	fmt.Println("在 OpenVNCForMe 里连上这台电脑，点会话工具条上的「文件剪贴板」，输入下面的配对码。")
	fmt.Println("配对只需一次：之后在这台电脑上复制文件，那边直接粘贴；那边复制了，这边直接粘贴。")
	fmt.Println("保持这个窗口开着——关掉窗口，文件剪贴板就停了。")
}

// printPairingCode 显示当前的配对码；后 6 位的 PIN 会定时更换，换了就重新显示
func (s *serve) printPairingCode() {
	shown := ""
	for {
		pin, expires := s.pins.Current()
		if pin != shown {
			shown = pin
			code := FormatCode(s.state.Fingerprint(), pin)
			fmt.Printf("\n  配对码   %s\n", code)
			fmt.Printf("  后 6 位每 10 分钟换一次（下一次约 %s 换）；配对成功后也会立刻换\n", expires.Local().Format("15:04"))
			// 也写进文件：窗口滚走了、或者隔着远程桌面看不清的时候，可以从文件里读
			_ = os.WriteFile(filepath.Join(s.state.Dir, "pairing-code.txt"), []byte(code+"\n"), 0o600)
		}
		time.Sleep(2 * time.Second)
	}
}

func (s *serve) serve(listener net.Listener) error {
	tlsConfig := s.state.TLSConfig()
	go s.watchClipboard()
	for {
		raw, err := listener.Accept()
		if err != nil {
			return err
		}
		if s.clientCount() >= maxClients {
			s.logf("连着的设备太多，拒绝了一处新连接（来自 %s）", raw.RemoteAddr())
			_ = raw.Close()
			continue
		}
		go s.handle(raw, tlsConfig)
	}
}

func (s *serve) clientCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.clients)
}

func (s *serve) broadcast(msg Msg) {
	s.mu.Lock()
	clients := make([]*serveConn, 0, len(s.clients))
	for c := range s.clients {
		clients = append(clients, c)
	}
	s.mu.Unlock()
	for _, c := range clients {
		_ = c.w.writeJSON(msg)
	}
}

// clipboardFiles 是剪贴板里现在有的文件，带好大小、修改时间和 ref
func (s *serve) clipboardFiles() ([]ClipFile, error) {
	s.clipMu.Lock()
	defer s.clipMu.Unlock()
	files, err := s.clip.Files()
	if err != nil {
		return nil, err
	}
	for i := range files {
		files[i] = describeClipFile(files[i])
	}
	return files, nil
}

// describeClipFile 补上给人看的信息。文件已经不在了（临时文件被清掉了之类）时 Size 记成 -1
func describeClipFile(f ClipFile) ClipFile {
	f.Name = baseName(f.Path)
	info, err := os.Stat(f.Path)
	if err != nil {
		f.Dir, f.Size = false, -1
		return f.WithRef()
	}
	f.Dir = info.IsDir()
	f.Mtime = info.ModTime().Unix()
	f.Size = 0
	if f.Dir {
		f.Size = dirSize(f.Path, duEntryLimit)
	} else {
		f.Size = info.Size()
	}
	return f.WithRef()
}

// dirSize 算文件夹里所有文件加起来有多大，最多数 limit 项
func dirSize(root string, limit int) int64 {
	var total int64
	count := 0
	_ = filepath.WalkDir(root, func(_ string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil // 读不了的项跳过
		}
		count++
		if count > limit {
			return fs.SkipAll
		}
		if info, err := d.Info(); err == nil && info.Mode().IsRegular() {
			total += info.Size()
		}
		return nil
	})
	return total
}

// publicFiles 是发给对方的文件列表：不带本机路径
func publicFiles(files []ClipFile) []ClipFile {
	out := make([]ClipFile, 0, len(files))
	for _, f := range files {
		f.Path = ""
		out = append(out, f)
	}
	return out
}

func sameFiles(a, b []ClipFile) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i].Ref != b[i].Ref {
			return false
		}
	}
	return true
}

// watchClipboard 盯着被控机的剪贴板：里面的文件变了就通知连着的设备
func (s *serve) watchClipboard() {
	var last []ClipFile
	var lastSeq uint64
	seen := false
	for {
		time.Sleep(s.opts.pollEvery)
		s.clipMu.Lock()
		seq, hasSeq := s.clip.Seq()
		if hasSeq && seen && seq == lastSeq {
			s.clipMu.Unlock()
			continue // 没变过：不用去读文件列表
		}
		files, err := s.clip.Files()
		s.clipMu.Unlock()
		if err != nil {
			continue // 被别的程序占着，下一轮再看
		}
		for i := range files {
			files[i] = describeClipFile(files[i])
		}
		seen, lastSeq = true, seq
		if sameFiles(files, last) {
			continue
		}
		last = files
		if s.isSelfSet(files) {
			continue // 是我们自己刚放上去的
		}
		s.forgetSelfSet()
		s.broadcast(Msg{Type: "clip.changed", Files: publicFiles(files)})
	}
}

// noteSelfSet 记下这些路径是自己刚放上剪贴板的：这次变化不通知出去
func (s *serve) noteSelfSet(paths []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.selfSet = make(map[string]bool, len(paths))
	for _, p := range paths {
		s.selfSet[p] = true
	}
}

func (s *serve) forgetSelfSet() {
	s.mu.Lock()
	s.selfSet = map[string]bool{}
	s.mu.Unlock()
}

func (s *serve) isSelfSet(files []ClipFile) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.selfSet) == 0 || len(s.selfSet) != len(files) {
		return false
	}
	for _, f := range files {
		if !s.selfSet[f.Path] {
			return false
		}
	}
	return true
}

// serveConn 是一台连着的本机。下面的字段只由读消息的那个协程改
type serveConn struct {
	srv        *serve
	conn       net.Conn
	w          *frameWriter
	device     string   // 对方的名字（配对时登记的）
	token      string   // 对方连上来时用的令牌（忘记配对时要作废它）
	batch      *Batch   // 这一批收到的文件；clip.set 之后才开始下一批
	batchBytes int64    // 这一批加起来多大
	current    *inbound // 正在接收的文件
	currentId  int64
}

func (s *serve) handle(raw net.Conn, tlsConfig *tls.Config) {
	conn := tls.Server(raw, tlsConfig)
	_ = conn.SetDeadline(time.Now().Add(handshakeTimeout))
	if err := conn.Handshake(); err != nil {
		s.logf("和 %s 的加密握手没成：%v", raw.RemoteAddr(), err)
		_ = conn.Close()
		return
	}
	br := bufio.NewReaderSize(conn, 64<<10)
	c := &serveConn{srv: s, conn: conn}
	c.w = newFrameWriter(bufio.NewWriterSize(conn, 256<<10))
	c.w.before = func() error { return conn.SetWriteDeadline(time.Now().Add(writeTimeout)) }

	frame, err := readFrame(br)
	if err == nil {
		err = c.authenticate(frame)
	}
	if err != nil {
		_ = conn.Close()
		s.logf("拒绝了 %s 的连接：%v", raw.RemoteAddr(), err)
		return
	}
	_ = conn.SetDeadline(time.Time{})

	s.mu.Lock()
	s.clients[c] = struct{}{}
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.clients, c)
		s.mu.Unlock()
		c.abortCurrent()
		_ = conn.Close()
		s.logf("设备「%s」断开了", c.device)
	}()
	s.logf("设备「%s」连上了（%s）", c.device, raw.RemoteAddr())

	for {
		_ = conn.SetReadDeadline(time.Now().Add(idleTimeout))
		frame, err := readFrame(br)
		if err != nil {
			return
		}
		if frame.Type == FrameData {
			if err := c.feed(frame.Payload); err != nil {
				c.replyError(0, errProtocol, err)
				return
			}
			continue
		}
		msg, err := decodeMsg(frame)
		if err != nil {
			c.replyError(0, errProtocol, err)
			return
		}
		if c.dispatch(msg) {
			return
		}
	}
}

func (c *serveConn) replyError(id int64, code string, err error) {
	_ = c.w.writeJSON(Msg{Type: "error", Id: id, Code: code, Message: err.Error()})
}

// authenticate 处理第一条消息：pair（第一次配对）或 hello（已经配对过），然后发出欢迎消息
func (c *serveConn) authenticate(frame Frame) error {
	msg, err := decodeMsg(frame)
	if err != nil {
		return err
	}
	switch msg.Type {
	case "pair":
		pin := strings.TrimSpace(msg.Pin)
		// 用户可能把整个配对码都敲进来了：前面那 16 位必须和这台电脑的指纹对得上
		if len([]rune(pin)) != pinDigits {
			part, only, err := ParseCode(pin)
			if err != nil {
				return err
			}
			if part != c.srv.state.Fingerprint() {
				c.replyError(0, errBadCode, errors.New("这个配对码不是这台电脑的：请核对窗口里显示的配对码"))
				return errors.New("配对码的指纹不是这台电脑的")
			}
			pin = only
		}
		if !c.srv.pins.Check(pin) {
			c.replyError(0, errBadPin, errors.New("配对码不对（注意后 6 位每 10 分钟会换）"))
			return errors.New("配对码不对")
		}
		device := strings.TrimSpace(msg.Name)
		if device == "" {
			device = "未命名设备"
		}
		token, err := c.srv.state.NewToken(device)
		if err != nil {
			return err
		}
		c.device = device
		c.token = token // 刚配对就要求忘记配对的话，作废的是它
		c.srv.logf("和新设备「%s」配对成功", device)
		_ = c.w.writeJSON(Msg{Type: "paired", Token: token})
	case "hello":
		device, ok := c.srv.state.LookupDevice(msg.Token)
		if !ok {
			c.replyError(0, errUnauthorized, errors.New("这台设备没有配对过（或者配对已经被忘记），请重新配对"))
			return errors.New("令牌不认识")
		}
		c.device = device.Name
		c.token = msg.Token
	default:
		c.replyError(0, errBadRequest, errors.New("第一条消息必须是 pair 或 hello"))
		return fmt.Errorf("第一条消息是「%s」", msg.Type)
	}
	files, err := c.srv.clipboardFiles()
	if err != nil {
		return err
	}
	return c.w.writeJSON(Msg{
		Type:   "welcome",
		Name:   c.srv.name,
		Limits: &Limits{MaxFile: c.srv.opts.maxFile, MaxBatch: c.srv.opts.maxBatch},
		Files:  publicFiles(files),
	})
}

// dispatch 处理一条请求；返回 true 表示说完这句就断开（对面已经不想被这台设备记着了）
func (c *serveConn) dispatch(msg Msg) bool {
	switch msg.Type {
	case "ping":
		_ = c.w.writeJSON(Msg{Type: "pong", T: msg.T})
	case "clip.get":
		files, err := c.srv.clipboardFiles()
		if err != nil {
			c.replyError(msg.Id, errIO, err)
			return false
		}
		_ = c.w.writeJSON(Msg{Type: "clip", Id: msg.Id, Files: publicFiles(files)})
	case "clip.set":
		c.setClipboard(msg)
	case "xfer.pull":
		c.pull(msg)
	case "xfer.begin":
		c.begin(msg)
	case "xfer.end":
		c.end(msg)
	case "unpair":
		return c.unpair(msg)
	default:
		c.replyError(msg.Id, errBadRequest, fmt.Errorf("不认识的请求「%s」", msg.Type))
	}
	return false
}

// unpair 对面说「忘记配对」：这台设备之后凭这个令牌连不上了，回完就断开。
// 它之后还想连，得有人在这台电脑的窗口前看着配对码重新配对
func (c *serveConn) unpair(msg Msg) bool {
	known, err := c.srv.state.RevokeToken(c.token)
	if err != nil {
		c.replyError(msg.Id, errIO, errors.New("没能记下「忘记配对」：请在这台电脑上删除数据目录里的 devices.json"))
		return false
	}
	if known {
		c.srv.logf("设备「%s」忘记了配对", c.device)
	} else {
		c.srv.logf("设备「%s」要求忘记配对（本来就没有登记）", c.device)
	}
	_ = c.w.writeJSON(Msg{Type: "done", Id: msg.Id})
	return true
}

// setClipboard 把这一批收到的文件放到被控机的剪贴板上
func (c *serveConn) setClipboard(msg Msg) {
	if c.batch == nil {
		c.replyError(msg.Id, errNotFound, errors.New("还没有收到文件"))
		return
	}
	paths := make([]string, 0, len(msg.Names))
	for _, name := range msg.Names {
		path, ok := c.batch.Resolve(name)
		if !ok {
			c.replyError(msg.Id, errBadName, fmt.Errorf("这一批收到的文件里没有「%s」", name))
			return
		}
		paths = append(paths, path)
	}
	c.srv.clipMu.Lock()
	err := c.srv.clip.SetFiles(paths)
	c.srv.clipMu.Unlock()
	if err != nil {
		c.replyError(msg.Id, errIO, err)
		return
	}
	c.srv.noteSelfSet(paths)
	c.srv.logf("把 %d 个收到的文件放到了剪贴板上（来自「%s」）", len(paths), c.device)
	c.batch = nil // 这一批结束了；再传来的文件算下一批
	_ = c.w.writeJSON(Msg{Type: "done", Id: msg.Id})
}

// pull 把被控机剪贴板里的一个文件（或文件夹里的所有文件）传给本机
func (c *serveConn) pull(msg Msg) {
	files, err := c.srv.clipboardFiles()
	if err != nil {
		c.replyError(msg.Id, errIO, err)
		return
	}
	var found *ClipFile
	if msg.Ref != "" {
		for i := range files {
			if files[i].Ref == msg.Ref {
				found = &files[i]
				break
			}
		}
	}
	if found == nil {
		c.replyError(msg.Id, errNotFound, errors.New("被控机剪贴板里已经没有这个文件了"))
		return
	}
	if found.Size < 0 {
		c.replyError(msg.Id, errNotFound, errors.New("这个文件已经不在磁盘上了（可能是临时文件被清掉了）"))
		return
	}
	var problem error
	if found.Dir {
		problem = c.pullDir(msg.Id, found.Name, found.Path)
	} else {
		problem = c.sendFile(msg.Id, found.Name, found.Path)
	}
	done := Msg{Type: "xfer.done", Id: msg.Id}
	if problem != nil {
		done.Message = problem.Error() // 传不过去的项不妨碍其余的：在结束消息里说明
	}
	_ = c.w.writeJSON(done)
}

// sendFile 传一个文件：先说名字和大小，再是数据帧，最后报摘要
func (c *serveConn) sendFile(id int64, name, path string) error {
	f, err := os.Open(path)
	if err != nil {
		return fmt.Errorf("打不开「%s」：%w", name, err)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return err
	}
	if err := c.w.writeJSON(Msg{Type: "xfer.begin", Id: id, Name: name, Size: info.Size()}); err != nil {
		return err
	}
	hash := sha256.New()
	buf := make([]byte, DataChunk)
	for {
		n, readErr := f.Read(buf)
		if n > 0 {
			hash.Write(buf[:n])
			if err := c.w.writeData(buf[:n]); err != nil {
				return err
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				break
			}
			return readErr
		}
	}
	return c.w.writeJSON(Msg{Type: "xfer.end", Id: id, Sha256: hex.EncodeToString(hash.Sum(nil))})
}

// pullDir 把文件夹里的文件逐个传过去。名字是「文件夹名/文件夹里的相对路径」：
// 到了本机按这个名字还原出一个同名文件夹
func (c *serveConn) pullDir(id int64, top, root string) error {
	skipped := 0
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			skipped++ // 单独一项读不了（没有权限）不拖累整个文件夹，最后告诉对方
			return nil
		}
		if d.IsDir() {
			return nil
		}
		info, err := d.Info()
		if err != nil || !info.Mode().IsRegular() {
			// 指向文件的符号链接：按它指向的那个文件传；别的特殊文件不传
			if info, err = os.Stat(path); err != nil || !info.Mode().IsRegular() {
				skipped++
				return nil
			}
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			skipped++
			return nil
		}
		return c.sendFile(id, top+"/"+filepath.ToSlash(rel), path)
	})
	if err != nil {
		return err
	}
	if skipped > 0 {
		return fmt.Errorf("有 %d 项没能读取（没有权限，或者是特殊文件）", skipped)
	}
	return nil
}

// begin：本机要传一个文件过来
func (c *serveConn) begin(msg Msg) {
	if msg.Size < 0 {
		c.replyError(msg.Id, errBadRequest, errors.New("文件大小不对"))
		return
	}
	if msg.Size > c.srv.opts.maxFile {
		c.replyError(msg.Id, errTooLarge, fmt.Errorf("文件超过单个文件的上限（%d MB）", c.srv.opts.maxFile>>20))
		return
	}
	c.abortCurrent() // 上一个没收完就开始了新的：丢掉上一个
	if c.batch == nil {
		batch, err := newBatch(filepath.Join(c.srv.state.Dir, "inbox"), time.Now())
		if err != nil {
			c.replyError(msg.Id, errIO, err)
			return
		}
		c.batch, c.batchBytes = batch, 0
	}
	if c.batchBytes+msg.Size > c.srv.opts.maxBatch {
		c.replyError(msg.Id, errTooLarge, fmt.Errorf("这一次粘贴的文件总大小超过上限（%d MB）", c.srv.opts.maxBatch>>20))
		return
	}
	in, err := c.batch.Begin(msg.Name, msg.Size)
	if err != nil {
		c.replyError(msg.Id, errIO, err)
		return
	}
	c.current, c.currentId = in, msg.Id
	c.batchBytes += msg.Size
	_ = c.w.writeJSON(Msg{Type: "xfer.ready", Id: msg.Id})
}

// feed 收文件数据
func (c *serveConn) feed(data []byte) error {
	if c.current == nil {
		return errors.New("没有正在接收的文件，却收到了文件数据")
	}
	_, err := c.current.Write(data) // 发得比声明的多：inbound 自己丢掉这个文件，这里回错误并断开
	return err
}

// end：本机说一个文件发完了
func (c *serveConn) end(msg Msg) {
	if c.current == nil || msg.Id != c.currentId {
		c.replyError(msg.Id, errBadRequest, errors.New("没有正在接收的文件"))
		return
	}
	in := c.current
	c.current = nil
	if err := in.Finish(msg.Sha256); err != nil {
		c.batchBytes -= in.expect
		code := errIO
		if errors.Is(err, errHashMismatch) {
			code = errBadHash
		}
		c.replyError(msg.Id, code, err)
		return
	}
	c.srv.logf("收到「%s」传来的 %s（%d 字节）", c.device, in.name, in.expect)
	_ = c.w.writeJSON(Msg{Type: "xfer.ok", Id: msg.Id})
}

func (c *serveConn) abortCurrent() {
	if c.current != nil {
		c.current.Abort()
		c.batchBytes -= c.current.expect
		c.current = nil
	}
}
