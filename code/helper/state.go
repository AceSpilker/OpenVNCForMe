package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// State 是助手在被控机上的持久数据，默认放在可执行文件旁边的 openvnc-helper.state：
//
//	cert.pem / key.pem   自签证书。第一次运行时生成，之后一直用这一对：配对码的指纹部分由它算出来
//	devices.json         已配对的设备（只存令牌的摘要，不存令牌本身）
//	inbox/               收件目录
//
// 证书或 devices.json 被删掉，等于「忘记所有已配对的设备」，需要重新配对。

const certYears = 10

// Device 是一台配对过的本机（运行 OpenVNCForMe 的电脑）
type Device struct {
	Name      string    `json:"name"`
	TokenHash string    `json:"tokenHash"` // 令牌的 SHA-256，十六进制
	PairedAt  time.Time `json:"pairedAt"`
}

type State struct {
	Dir         string
	cert        tls.Certificate
	fingerprint string // 配对码里的指纹部分（16 个 base32 字符）

	mu      sync.Mutex
	devices map[string]Device
}

// defaultStateDir 是可执行文件旁边的 openvnc-helper.state；取不到可执行文件位置时退到当前目录
func defaultStateDir() string {
	exe, err := os.Executable()
	if err != nil {
		exe, _ = os.Getwd()
	}
	return filepath.Join(filepath.Dir(exe), "openvnc-helper.state")
}

func openState(dir string) (*State, error) {
	if dir == "" {
		dir = defaultStateDir()
	}
	if err := os.MkdirAll(filepath.Join(dir, "inbox"), 0o755); err != nil {
		return nil, err
	}
	cert, err := loadOrCreateCert(dir)
	if err != nil {
		return nil, err
	}
	leaf, err := x509.ParseCertificate(cert.Certificate[0])
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256(leaf.Raw)
	return &State{
		Dir:         dir,
		cert:        cert,
		fingerprint: encodeBase32(sum[:codeBytes]),
		devices:     loadDevices(dir),
	}, nil
}

// Fingerprint 是配对码里的指纹部分
func (s *State) Fingerprint() string { return s.fingerprint }

// TLSConfig 只允许 TLS 1.3。证书是自签的，对端不按证书链验证，而是核对指纹（见 pairing.go）
func (s *State) TLSConfig() *tls.Config {
	return &tls.Config{
		Certificates: []tls.Certificate{s.cert},
		MinVersion:   tls.VersionTLS13,
	}
}

func loadOrCreateCert(dir string) (tls.Certificate, error) {
	certPath, keyPath := filepath.Join(dir, "cert.pem"), filepath.Join(dir, "key.pem")
	if cert, err := tls.LoadX509KeyPair(certPath, keyPath); err == nil {
		return cert, nil
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 120))
	if err != nil {
		return tls.Certificate{}, err
	}
	tmpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: "OpenVNCForMe Helper"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().AddDate(certYears, 0, 0),
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		DNSNames:              []string{"openvnc-helper"},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return tls.Certificate{}, err
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		return tls.Certificate{}, err
	}
	certPEM := pemBlock("CERTIFICATE", der)
	keyPEM := pemBlock("EC PRIVATE KEY", keyDER)
	if err := writeFileAtomic(keyPath, keyPEM, 0o600); err != nil {
		return tls.Certificate{}, err
	}
	if err := writeFileAtomic(certPath, certPEM, 0o644); err != nil {
		return tls.Certificate{}, err
	}
	return tls.X509KeyPair(certPEM, keyPEM)
}

// NewToken 生成一台新设备的令牌并登记。只登记摘要：devices.json 被人抄走也冒充不了
func (s *State) NewToken(name string) (token string, err error) {
	raw := make([]byte, 32)
	if _, err = rand.Read(raw); err != nil {
		return "", err
	}
	token = base64.RawURLEncoding.EncodeToString(raw)
	sum := sha256.Sum256([]byte(token))
	s.mu.Lock()
	defer s.mu.Unlock()
	s.devices[hex.EncodeToString(sum[:])] = Device{Name: name, TokenHash: hex.EncodeToString(sum[:]), PairedAt: time.Now().UTC()}
	if err = saveDevices(s.Dir, s.devices); err != nil {
		delete(s.devices, hex.EncodeToString(sum[:]))
		return "", err
	}
	return token, nil
}

// LookupDevice 用令牌找出已配对的设备
func (s *State) LookupDevice(token string) (Device, bool) {
	sum := sha256.Sum256([]byte(token))
	s.mu.Lock()
	defer s.mu.Unlock()
	dev, ok := s.devices[hex.EncodeToString(sum[:])]
	return dev, ok
}

// RevokeToken 「忘记配对」：这台设备之后凭这个令牌连不上了。令牌本来就不认识时返回 false
func (s *State) RevokeToken(token string) (bool, error) {
	sum := sha256.Sum256([]byte(token))
	key := hex.EncodeToString(sum[:])
	s.mu.Lock()
	defer s.mu.Unlock()
	device, known := s.devices[key]
	if !known {
		return false, nil
	}
	delete(s.devices, key)
	if err := saveDevices(s.Dir, s.devices); err != nil {
		s.devices[key] = device
		return false, err
	}
	return true, nil
}

func (s *State) DeviceCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.devices)
}

// localIPs 列出这台机器的局域网地址，启动时打印出来方便用户在 OpenVNCForMe 里填
func localIPs() []string {
	var ips []string
	if addrs, err := net.InterfaceAddrs(); err == nil {
		for _, addr := range addrs {
			if ipNet, ok := addr.(*net.IPNet); ok && !ipNet.IP.IsLoopback() {
				if ip4 := ipNet.IP.To4(); ip4 != nil {
					ips = append(ips, ip4.String())
				}
			}
		}
	}
	return ips
}

func loadDevices(dir string) map[string]Device {
	devices := map[string]Device{}
	raw, err := os.ReadFile(filepath.Join(dir, "devices.json"))
	if err != nil {
		return devices
	}
	var stored struct {
		Devices []Device `json:"devices"`
	}
	if json.Unmarshal(raw, &stored) != nil {
		return devices
	}
	for _, dev := range stored.Devices {
		devices[dev.TokenHash] = dev
	}
	return devices
}

func saveDevices(dir string, devices map[string]Device) error {
	stored := struct {
		Devices []Device `json:"devices"`
	}{}
	for _, dev := range devices {
		stored.Devices = append(stored.Devices, dev)
	}
	raw, err := json.MarshalIndent(stored, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(filepath.Join(dir, "devices.json"), append(raw, '\n'), 0o600)
}

func writeFileAtomic(path string, data []byte, mode os.FileMode) error {
	if err := os.WriteFile(path+".tmp", data, mode); err != nil {
		return err
	}
	if err := os.Chmod(path+".tmp", mode); err != nil {
		return err
	}
	return os.Rename(path+".tmp", path)
}

// pemBlock 把 DER 编码的证书 / 私钥包成 PEM
func pemBlock(typ string, der []byte) []byte {
	return pem.EncodeToMemory(&pem.Block{Type: typ, Bytes: der})
}
