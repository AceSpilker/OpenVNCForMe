package main

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode"
)

// 配对码：OpenVNCForMe 里输入一次，两台机器以后凭令牌互认。
//
// 两台机器谁也没见过谁，第一次连接没法判断对面是不是冒充的，只能靠人：用户看着被控机窗口上的配对码，
// 在本机输入。所以配对码要同时做到两件事：
//
//  1. 本机能确认「连上的就是那台机器」——码的前半段是助手证书指纹的前 10 个字节（16 个 base32 字符）。
//     中间人拿不出指纹相同的证书，本机在发任何东西之前就会发现对不上、直接断开。
//  2. 被控机能确认「来配对的是用户本人」——证书是公开的，光有指纹谁都算得出来，所以后半段是一个
//     只显示在被控机窗口上的 6 位 PIN，每 10 分钟换一次，配对成功也立刻换。能直接连上端口的人猜不出它。
//
// 形如 7Q3K-9D2M-4X6B-8T1P-482913：16 个 base32 字符分 4 组，加 6 位数字。输入时大小写、空格、横线都不敏感。

const (
	pinLifetime   = 10 * time.Minute
	pinMaxRetries = 5 // 连续输错这么多次就换新的 PIN：想靠试出来的话，试到一半目标就变了
	codeBytes     = 10
	pinDigits     = 6
)

var alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"

// fingerprintPart 是证书 DER 的 SHA-256 的前 10 字节，编成 16 个 base32 字符（不带横线）
func fingerprintPart(certDER []byte) string {
	sum := sha256.Sum256(certDER)
	return encodeBase32(sum[:codeBytes])
}

func encodeBase32(b []byte) string {
	var sb strings.Builder
	buffer, bits := 0, 0
	for _, x := range b {
		buffer = buffer<<8 | int(x)
		bits += 8
		for bits >= 5 {
			bits -= 5
			sb.WriteByte(alphabet[(buffer>>bits)&31])
		}
	}
	if bits > 0 {
		sb.WriteByte(alphabet[(buffer<<(5-bits))&31])
	}
	return sb.String()
}

// ParseCode 把用户输入的配对码整理成「指纹部分」和「PIN」。
//
// 去掉空格、横线这些分隔符之后应该正好 22 个字符：前 16 个是指纹（base32，字母表里本来就有数字 2–7），
// 后 6 个是 PIN。所以按位置分，不能按「字母还是数字」分。隔着远程桌面看错 0/O、1/I 很常见，按所在位置自动纠正。
func ParseCode(input string) (part, pin string, err error) {
	var clean strings.Builder
	for _, r := range strings.ToUpper(strings.TrimSpace(input)) {
		if unicode.IsSpace(r) || strings.ContainsRune("-_:：·", r) {
			continue
		}
		clean.WriteRune(r)
	}
	text := clean.String()
	const want = codeBytes*8/5 + pinDigits
	if len(text) != want {
		return "", "", fmt.Errorf("配对码应该是 %d 个字符（16 个加 6 位数字，不算横线），现在数下来是 %d 个", want, len(text))
	}
	part, pin = text[:codeBytes*8/5], text[codeBytes*8/5:]
	part = strings.NewReplacer("0", "O", "1", "I").Replace(part)
	pin = strings.NewReplacer("O", "0", "I", "1").Replace(pin)
	for _, r := range part {
		if !strings.ContainsRune(alphabet, r) {
			return "", "", fmt.Errorf("配对码里有认不出的字符「%c」", r)
		}
	}
	for _, r := range pin {
		if r < '0' || r > '9' {
			return "", "", fmt.Errorf("配对码末尾应该是 %d 位数字", pinDigits)
		}
	}
	return part, pin, nil
}

// FormatCode 输出给人看的配对码
func FormatCode(part, pin string) string {
	groups := make([]string, 0, 4)
	for i := 0; i < len(part); i += 4 {
		groups = append(groups, part[i:min(i+4, len(part))])
	}
	return strings.Join(groups, "-") + "-" + pin
}

// pinWindow 管理那个只在被控机上显示的 PIN：定时更换，输错太多次也换
type pinWindow struct {
	mu       sync.Mutex
	pin      string
	expires  time.Time
	mistakes int
	now      func() time.Time
}

func newPinWindow() *pinWindow {
	w := &pinWindow{now: time.Now}
	w.rotate()
	return w
}

func (w *pinWindow) rotate() {
	w.pin = randomPIN()
	w.expires = w.now().Add(pinLifetime)
	w.mistakes = 0
}

// Current 返回现在的 PIN；过期了先换新的
func (w *pinWindow) Current() (string, time.Time) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if !w.now().Before(w.expires) {
		w.rotate()
	}
	return w.pin, w.expires
}

// Check 核对用户输入的 PIN。答对之后立刻换新的：这个码已经用过了
func (w *pinWindow) Check(pin string) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	if !w.now().Before(w.expires) {
		w.rotate()
	}
	if subtle.ConstantTimeCompare([]byte(pin), []byte(w.pin)) != 1 {
		w.mistakes++
		if w.mistakes >= pinMaxRetries {
			w.rotate()
		}
		return false
	}
	w.rotate()
	return true
}

func randomPIN() string {
	raw := make([]byte, 8)
	if _, err := rand.Read(raw); err != nil {
		panic(err) // 系统随机数都拿不到，没法安全地生成 PIN
	}
	n := uint64(raw[0])<<56 | uint64(raw[1])<<48 | uint64(raw[2])<<40 | uint64(raw[3])<<32 |
		uint64(raw[4])<<24 | uint64(raw[5])<<16 | uint64(raw[6])<<8 | uint64(raw[7])
	return fmt.Sprintf("%0*d", pinDigits, n%1_000_000)
}
