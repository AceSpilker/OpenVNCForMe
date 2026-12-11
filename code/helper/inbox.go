package main

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"
)

// 收件目录：对方传来的文件先写到这里，再被放到剪贴板上。
//
// 结构：<state>/inbox/<年月日-时分秒>-<序号>/<文件名>。一次粘贴一个子目录，重名时加「 (2)」。
// 文件夹不是整体传的：按里面的文件一个一个传，名字里带着相对路径（照片/2024/ IMG_1.jpg），
// 到这里还原成收件目录下的子目录。
// 文件名一律先净化（SafeName）：对方发来的名字里可能夹着路径，绝不能让它写到收件目录外面去。
// 先写成 .part，校验通过后再改成正式名字：中途断掉的传输不会留下一个看起来完好的半截文件。

const maxNameRunes = 120

// SafeName 把对方给的文件名变成可以放心用在磁盘上的名字：只留最后一段，去掉控制字符和
// Windows 不允许的字符，避开 Windows 的保留设备名，限长。
func SafeName(name string) string {
	name = baseName(name)
	var sb strings.Builder
	for _, r := range name {
		if r < 0x20 || r == 0x7f || strings.ContainsRune(`<>:"/\\|?*`, r) {
			continue
		}
		sb.WriteRune(r)
	}
	name = strings.Trim(sb.String(), ". ")
	if name == "" {
		name = "file"
	}
	if utf8.RuneCountInString(name) > maxNameRunes {
		runes := []rune(name)
		ext := filepath.Ext(name)
		if utf8.RuneCountInString(ext) > 16 {
			ext = ""
		}
		name = string(runes[:maxNameRunes-utf8.RuneCountInString(ext)]) + ext
	}
	// Windows 把 CON、NUL、COM1 这些名字当成设备：前面加个下划线
	stem := strings.ToUpper(name)
	if dot := strings.IndexByte(stem, '.'); dot > 0 {
		stem = stem[:dot]
	}
	switch stem {
	case "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
		"LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9":
		name = "_" + name
	}
	return name
}

// SafePath 把对方给的「收件目录里的相对路径」变成可以放心拼到收件目录下面的路径：逐段净化，
// 去掉空段、「.」和「..」。对方给的名字里可能夹着路径，绝不能让它写到收件目录外面去。
func SafePath(name string) string {
	parts := strings.FieldsFunc(name, func(r rune) bool { return r == '/' || r == '\\' })
	segments := make([]string, 0, len(parts))
	for _, part := range parts {
		if part == "." || part == ".." {
			continue
		}
		if safe := SafeName(part); safe != "" {
			segments = append(segments, safe)
		}
	}
	if len(segments) == 0 {
		return "file"
	}
	return strings.Join(segments, "/")
}

// topLevel 取相对路径的第一段：clip.set 里就是用这个名字指代一个文件或一个文件夹
func topLevel(name string) string {
	if i := strings.IndexByte(name, '/'); i >= 0 {
		return name[:i]
	}
	return name
}

// Batch 是一次粘贴收到的文件：都放在收件目录的一个子目录里
type Batch struct {
	dir      string
	order    []string          // 收件目录里的文件名，按收到的先后
	received map[string]string // 收件目录里的文件名 → 磁盘上的绝对路径
}

func newBatch(inboxRoot string, now time.Time) (*Batch, error) {
	if err := os.MkdirAll(inboxRoot, 0o755); err != nil {
		return nil, err
	}
	// 目录已存在说明同一秒里已经有一批了：换下一个序号
	base := now.Format("20060102-150405")
	for n := 1; n <= 999; n++ {
		dir := filepath.Join(inboxRoot, fmt.Sprintf("%s-%d", base, n))
		err := os.Mkdir(dir, 0o755)
		if err == nil {
			return &Batch{dir: dir, received: map[string]string{}}, nil
		}
		if !errors.Is(err, os.ErrExist) {
			return nil, err
		}
	}
	return nil, errors.New("收件目录里同一秒的批次太多了")
}

// Begin 准备接收一个文件。size 是对方声明的字节数，写多了会被拒收
func (b *Batch) Begin(name string, size int64) (*inbound, error) {
	if size < 0 {
		return nil, errors.New("文件大小不对")
	}
	name = SafePath(name)
	dir := filepath.Join(b.dir, filepath.FromSlash(filepath.Dir(name)))
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	base := filepath.Base(name)
	final := filepath.Join(dir, base)
	for n := 2; ; n++ {
		if _, err := os.Lstat(final); errors.Is(err, os.ErrNotExist) {
			break
		} else if err != nil {
			return nil, err
		}
		ext := filepath.Ext(base)
		final = filepath.Join(dir, fmt.Sprintf("%s (%d)%s", strings.TrimSuffix(base, ext), n, ext))
		if n > 9999 {
			return nil, errors.New("同名文件太多")
		}
	}
	f, err := os.OpenFile(final+".part", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
	if err != nil {
		return nil, err
	}
	// 同一个文件夹里的不同文件可能同名（各在各的子目录里）：记录用的名字带上相对路径
	return &inbound{batch: b, name: name, final: final, f: f, hash: sha256.New(), expect: size}, nil
}

// Paths 按收到的先后列出这次粘贴的文件
func (b *Batch) Paths() []string {
	paths := make([]string, 0, len(b.order))
	for _, name := range b.order {
		paths = append(paths, b.received[name])
	}
	return paths
}

// Resolve 把 clip.set 里的名字换回磁盘路径。只认这个收件目录里确实收到的文件或文件夹：
// 对方不能靠编一个名字，让被控机把磁盘上的别的文件放到剪贴板上
func (b *Batch) Resolve(name string) (string, bool) {
	if p, ok := b.received[name]; ok {
		return p, true
	}
	// 文件夹：里面的文件都收到过，文件夹本身才存在
	safe := SafePath(name)
	if strings.Contains(safe, "/") {
		return "", false // 只认顶层：文件夹下面的文件跟着文件夹一起走
	}
	dir := filepath.Join(b.dir, safe)
	prefix := safe + "/"
	for received := range b.received {
		if strings.HasPrefix(received, prefix) {
			return dir, true
		}
	}
	return "", false
}

// TopLevels 列出这一批里顶层的文件和文件夹（按收到的先后），clip.set 时整个一批一起放到剪贴板上
func (b *Batch) TopLevels() []string {
	var names []string
	seen := map[string]bool{}
	for _, name := range b.order {
		top := topLevel(name)
		if !seen[top] {
			seen[top] = true
			names = append(names, top)
		}
	}
	return names
}

var errOverflow = errors.New("对方发来的数据比声明的文件大小还多")

// errHashMismatch：对方报来的摘要和我们边收边算的对不上（传输出了错，或者数据被动过）
var errHashMismatch = errors.New("文件校验不对")

// inbound 是正在接收的一个文件
type inbound struct {
	batch   *Batch
	name    string // 收件目录里的文件名（重名时带序号），clip.set 用它指代这个文件
	final   string
	f       *os.File
	hash    hash.Hash
	expect  int64
	got     int64
	aborted bool
}

func (in *inbound) Write(p []byte) (int, error) {
	if int64(len(p)) > in.expect-in.got {
		in.Abort()
		return 0, errOverflow
	}
	n, err := in.f.Write(p)
	in.hash.Write(p[:n])
	in.got += int64(n)
	return n, err
}

// Abort 丢掉没收完的文件
func (in *inbound) Abort() {
	if in.aborted {
		return
	}
	in.aborted = true
	in.f.Close()
	os.Remove(in.f.Name())
}

// Finish 在数据写完后校验大小和摘要，把文件改成正式名字。sha256Hex 为空表示对方没给摘要，只核对大小
func (in *inbound) Finish(sha256Hex string) error {
	defer in.f.Close()
	if in.aborted {
		return errors.New("这次传输已经中断")
	}
	if in.got != in.expect {
		in.Abort()
		return fmt.Errorf("文件没传完：声明 %d 字节，收到 %d 字节", in.expect, in.got)
	}
	sum := hex.EncodeToString(in.hash.Sum(nil))
	if sha256Hex != "" && !strings.EqualFold(sum, sha256Hex) {
		in.Abort()
		return fmt.Errorf("%w：这台电脑算的是 %s，对方报来的是 %s", errHashMismatch, sum, strings.ToLower(sha256Hex))
	}
	if err := os.Rename(in.f.Name(), in.final); err != nil {
		in.Abort()
		return err
	}
	in.batch.received[in.name] = in.final
	in.batch.order = append(in.batch.order, in.name)
	return nil
}

var _ io.Writer = (*inbound)(nil)
