package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestParseCode(t *testing.T) {
	// 字母表里没有 0 和 1，所以 O / I 算合法输入（按位置纠正）
	part, pin, err := ParseCode("7q3k-9d2m-4x6b-8t1p 482913")
	if err == nil {
		t.Fatal("字母表里没有 9，这个码应该解析失败")
	}
	// 用户把 O 打成 0、I 打成 1：指纹部分按位置纠正成字母表里的字母
	part, pin, err = ParseCode("7Q3K-012M-4X6B-7T3P 482913")
	if err != nil {
		t.Fatalf("合法的配对码解析失败：%v", err)
	}
	if part != "7Q3KOI2M4X6B7T3P" || pin != "482913" {
		t.Fatalf("解析结果不对：%q %q", part, pin)
	}
	// 隔着远程桌面容易把 0 看成 O、1 看成 I：指纹部分和 PIN 部分分别按位置纠正
	part, pin, _ = ParseCode("7Q3K-OI2M-4X6B-7T3P-O829I3")
	if part != "7Q3KOI2M4X6B7T3P" || pin != "082913" {
		t.Fatalf("PIN 里的 O、I 应该当成 0、1：%q %q", part, pin)
	}
	if FormatCode("ABCDEFGHIJKLMNOP", "123456") != "ABCD-EFGH-IJKL-MNOP-123456" {
		t.Fatalf("FormatCode 输出不对")
	}
	for _, bad := range []string{"", "482913", "7Q3KOI2M4X6B7T3P48291", "7Q3KOI2M4X6B7T3P4829133", "7Q3KOI2M4X6B7T3PABCDEF", "7Q#KOI2M4X6B7T3P482913", "7Q3K9D2M4X6B7T3P482913"} {
		if _, _, err := ParseCode(bad); err == nil {
			t.Errorf("%q 应该解析失败", bad)
		}
	}
}

func TestPinWindow(t *testing.T) {
	w := newPinWindow()
	now := time.Unix(1_700_000_000, 0)
	w.now = func() time.Time { return now }
	first, expires := w.Current()
	if len(first) != pinDigits || !expires.After(now) {
		t.Fatalf("PIN 应该是 %d 位数字", pinDigits)
	}
	// 输错 5 次之后换新的：想靠试出来的话，试到一半目标就变了
	for i := 0; i < pinMaxRetries; i++ {
		if passed := w.Check("000000"); passed != (first == "000000") {
			t.Fatalf("错误的 PIN 不该通过")
		}
	}
	if again, _ := w.Current(); again == first {
		t.Fatal("输错太多次之后 PIN 应该更换")
	}
	// 答对之后立刻换
	current, _ := w.Current()
	if !w.Check(current) {
		t.Fatal("正确的 PIN 应该通过")
	}
	if after, _ := w.Current(); after == current {
		t.Fatal("用过一次的 PIN 应该作废")
	}
	// 到期也换
	current, _ = w.Current()
	now = now.Add(pinLifetime + time.Second)
	if expired, _ := w.Current(); expired == current {
		t.Fatal("过期的 PIN 应该更换")
	}
}

func TestFingerprintPart(t *testing.T) {
	// 指纹部分只用到 base32 字母表里的字符，16 个字符正好装下 10 个字节
	if part := fingerprintPart([]byte("certificate")); len(part) != codeBytes*8/5 {
		t.Fatalf("指纹部分长度不对：%d", len(part))
	}
	for _, r := range fingerprintPart([]byte("another certificate")) {
		if !strings.ContainsRune(alphabet, r) {
			t.Fatalf("指纹里出现了字母表以外的字符 %c", r)
		}
	}
	if fingerprintPart([]byte("a")) == fingerprintPart([]byte("b")) {
		t.Fatal("不同的证书应该有不同的指纹")
	}
}

func TestSafeName(t *testing.T) {
	cases := map[string]string{
		"../../etc/passwd":            "passwd",
		`C:\Windows\system32\cmd.exe`: "cmd.exe",
		"a/b/../../c.txt":             "c.txt",
		"CON":                         "_CON",
		"nul.txt":                     "_nul.txt",
		"com1":                        "_com1",
		"  report.pdf  ":              "report.pdf",
		"a<b>c:d?e*f":                 "abcdef",
		"\x01\x02name":                "name",
		"...":                         "file",
		"":                            "file",
		"/":                           "file",
	}
	for input, want := range cases {
		if got := SafeName(input); got != want {
			t.Errorf("SafeName(%q) = %q，应该是 %q", input, got, want)
		}
	}
	long := strings.Repeat("长", 500) + ".txt"
	if got := SafeName(long); !strings.HasSuffix(got, ".txt") || len([]rune(got)) != maxNameRunes {
		t.Errorf("过长的名字应该截到 %d 个字符并保留扩展名：%q", maxNameRunes, got)
	}
	paths := map[string]string{
		"照片/2024/IMG_1.jpg":       "照片/2024/IMG_1.jpg",
		"../../outside.txt":       "outside.txt",
		"a/../../b.txt":           "a/b.txt",
		`..\..\win\..\\x`:         "win/x",
		"././.":                   "file",
		"/etc/passwd":             "etc/passwd",
		"photos\\vacation\\a.jpg": "photos/vacation/a.jpg",
	}
	for input, want := range paths {
		if got := SafePath(input); got != want {
			t.Errorf("SafePath(%q) = %q，应该是 %q", input, got, want)
		}
	}
}

func TestBatch(t *testing.T) {
	batch, err := newBatch(t.TempDir(), time.Unix(1_700_000_000, 0))
	if err != nil {
		t.Fatal(err)
	}
	write := func(name string, content []byte, declared int64, sum string) error {
		in, err := batch.Begin(name, declared)
		if err != nil {
			return err
		}
		if _, err := in.Write(content); err != nil {
			return err
		}
		return in.Finish(sum)
	}
	content := []byte("hello file")
	sum := sha256.Sum256(content)
	if err := write("资料/说明.txt", content, int64(len(content)), hex.EncodeToString(sum[:])); err != nil {
		t.Fatalf("接收一个文件失败：%v", err)
	}
	// 同名文件加序号，不会盖掉先收到的
	if err := write("资料/说明.txt", content, int64(len(content)), ""); err != nil {
		t.Fatal(err)
	}
	if err := write("照片.jpg", []byte{0xff, 0xd8, 0xff}, 3, ""); err != nil {
		t.Fatal(err)
	}
	paths := batch.Paths()
	if len(paths) != 3 || !strings.HasPrefix(paths[0], batch.dir) {
		t.Fatalf("应该收到 3 个文件：%v", paths)
	}
	if filepath.Base(paths[1]) != "说明 (2).txt" {
		t.Errorf("重名文件应该叫「说明 (2).txt」：%s", filepath.Base(paths[1]))
	}
	for _, p := range paths {
		if !strings.HasPrefix(p, batch.dir+string(filepath.Separator)) {
			t.Errorf("文件写到了收件目录外面：%s", p)
		}
	}
	// clip.set 只认这一批里收到的
	if _, ok := batch.Resolve("资料"); !ok {
		t.Error("文件夹「资料」应该能指代")
	}
	if _, ok := batch.Resolve("资料/说明.txt"); !ok {
		t.Error("文件「资料/说明.txt」应该能指代")
	}
	for _, name := range []string{"../devices.json", "没收到.txt", "资料/说明 (2).txt/", "etc"} {
		if _, ok := batch.Resolve(name); ok {
			t.Errorf("%q 不该被认成收到的文件", name)
		}
	}
	if got := strings.Join(batch.TopLevels(), ","); got != "资料,照片.jpg" {
		t.Errorf("顶层的文件和文件夹不对：%s", got)
	}

	// 发得比声明的多：拒收，不留半截文件
	batch2, _ := newBatch(filepath.Dir(batch.dir), time.Unix(1_700_000_001, 0))
	in, _ := batch2.Begin("big.bin", 4)
	if _, err := in.Write([]byte("12345")); err == nil {
		t.Error("超过声明大小的数据应该报错")
	}
	if _, err := os.Stat(in.final); !os.IsNotExist(err) {
		t.Error("被拒收的文件不应该留下")
	}
	if in, _ = batch2.Begin("short.bin", 10); in.Finish("") == nil {
		t.Error("没收够声明的大小不应该通过")
	}
	in, _ = batch2.Begin("hash.bin", 5)
	in.Write([]byte("abcde"))
	if err := in.Finish(strings.Repeat("0", 64)); err == nil {
		t.Error("摘要对不上不应该通过")
	}
	if _, err := batch2.Begin("neg.bin", -1); err == nil {
		t.Error("负数大小应该被拒绝")
	}
}

func TestFrames(t *testing.T) {
	var buf bytes.Buffer
	w := newFrameWriter(bufio.NewWriter(&buf))
	if err := w.writeJSON(Msg{Type: "ping", T: 42}); err != nil {
		t.Fatal(err)
	}
	if err := w.writeData([]byte{1, 2, 3}); err != nil {
		t.Fatal(err)
	}
	frame, err := readFrame(&buf)
	if err != nil || frame.Type != FrameJSON {
		t.Fatalf("读控制消息：%v %v", frame, err)
	}
	msg, err := decodeMsg(frame)
	if err != nil || msg.Type != "ping" || msg.T != 42 {
		t.Fatalf("解析控制消息：%v %v", msg, err)
	}
	frame, err = readFrame(&buf)
	if err != nil || frame.Type != FrameData || !bytes.Equal(frame.Payload, []byte{1, 2, 3}) {
		t.Fatalf("读数据帧：%v %v", frame, err)
	}
	// 截断的数据、不认识的类型、过长的声明
	if _, err := readFrame(bytes.NewReader([]byte{0, 0})); err == nil {
		t.Error("截断的帧应该报错")
	}
	if _, err := readFrame(bytes.NewReader([]byte{9, 0, 0, 0, 0})); err == nil {
		t.Error("不认识的帧类型应该报错")
	}
	if _, err := readFrame(bytes.NewReader([]byte{0, 0x7f, 0xff, 0xff, 0xff})); err == nil {
		t.Error("过长的控制消息应该报错")
	}
	if _, err := decodeMsg(Frame{Type: FrameData}); err == nil {
		t.Error("数据帧不该被当成控制消息")
	}
	if _, err := decodeMsg(Frame{Type: FrameJSON, Payload: []byte(`{"id":1}`)}); err == nil {
		t.Error("没有 type 的消息应该报错")
	}
	var raw map[string]any
	_ = json.Unmarshal([]byte(`{"files": []}`), &raw)
}

func TestState(t *testing.T) {
	dir := t.TempDir()
	s, err := openState(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(s.Fingerprint()) != codeBytes*8/5 {
		t.Fatalf("指纹长度不对：%q", s.Fingerprint())
	}
	if s.TLSConfig().MinVersion != 0x0304 {
		t.Errorf("只应该允许 TLS 1.3：%x", s.TLSConfig().MinVersion)
	}
	token, err := s.NewToken("我的 Mac")
	if err != nil || token == "" {
		t.Fatalf("签发令牌失败：%v", err)
	}
	dev, ok := s.LookupDevice(token)
	if !ok || dev.Name != "我的 Mac" {
		t.Fatal("刚签发的令牌应该认得")
	}
	if _, ok := s.LookupDevice("伪造的令牌"); ok {
		t.Fatal("伪造的令牌不该被认")
	}
	// devices.json 里只有摘要
	raw, _ := os.ReadFile(filepath.Join(dir, "devices.json"))
	if bytes.Contains(raw, []byte(token)) {
		t.Fatal("devices.json 里不应该出现令牌本身")
	}
	// 重启之后：证书不变（指纹不变）、设备还在
	again, err := openState(dir)
	if err != nil {
		t.Fatal(err)
	}
	if again.Fingerprint() != s.Fingerprint() {
		t.Fatal("重启之后证书应该不变")
	}
	if again.DeviceCount() != 1 {
		t.Fatal("重启之后已配对的设备应该还在")
	}
	if s.DeviceCount() != 1 {
		t.Fatal("设备数不对")
	}
	// 忘记配对：令牌作废，重启之后也还是作废
	known, err := s.RevokeToken(token)
	if err != nil || !known {
		t.Fatalf("忘记配对失败：%v（known=%v）", err, known)
	}
	if _, ok := s.LookupDevice(token); ok {
		t.Fatal("忘记配对之后令牌不该再被认")
	}
	if known, err := s.RevokeToken("没登记过的令牌"); err != nil || known {
		t.Fatalf("作废一个不认识的令牌应该安静地返回 false：%v（known=%v）", err, known)
	}
	third, err := openState(dir)
	if err != nil {
		t.Fatal(err)
	}
	if third.DeviceCount() != 0 {
		t.Fatal("忘记配对之后重启，设备不应该还在")
	}
}

func TestCleanInbox(t *testing.T) {
	root := t.TempDir()
	old := filepath.Join(root, "20250101-000000-1")
	fresh := filepath.Join(root, "20260101-000000-1")
	kept := filepath.Join(root, "20250102-000000-1")
	for _, dir := range []string{old, fresh, kept} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		os.WriteFile(filepath.Join(dir, "a.txt"), []byte("x"), 0o644)
	}
	stamp := time.Now().Add(-40 * 24 * 24 * time.Hour)
	for _, dir := range []string{old, kept} {
		if err := os.Chtimes(dir, stamp, stamp); err != nil {
			t.Fatal(err)
		}
	}
	now := time.Now()
	if err := cleanInbox(root, now, map[string]bool{kept: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(old); !os.IsNotExist(err) {
		t.Error("放得太久、又不在剪贴板上的批次应该被清掉")
	}
	for _, dir := range []string{fresh, kept} {
		if _, err := os.Stat(dir); err != nil {
			t.Errorf("%s 不该被清掉：%v", dir, err)
		}
	}
	if err := cleanInbox(filepath.Join(root, "不存在"), now, nil); err != nil {
		t.Errorf("目录不存在不算错：%v", err)
	}
}

// writeFile 建一个文件并写入内容，返回路径
func writeFile(t *testing.T, dir, name, content string) string {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

func sha256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

var _ io.Reader = (*bytes.Reader)(nil)
