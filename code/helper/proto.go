package main

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"sync"
)

// 本机和被控机之间的连接上跑的是「帧」：1 字节类型 + 4 字节长度（大端）+ 内容。
//
//	type 0：内容是一条 JSON 消息（Msg）
//	type 1：内容是文件数据，属于最近一次 xfer.begin / xfer.ready 说起的那次传输
//
// 文件数据不走 base64 塞进 JSON：原样发，不占 CPU，也省掉三分之一流量。

const (
	FrameJSON = 0
	FrameData = 1

	DataChunk    = 256 << 10 // 每个数据帧最多这么多字节
	maxJSONFrame = 1 << 20   // 控制消息不该超过 1 MB
	maxDataFrame = 2 << 20   // 对方发来超过两个块的数据帧，按出错处理
)

// Limits 是被控机允许的传输大小（字节），欢迎消息里告诉本机，本机据此提前拦截
type Limits struct {
	MaxFile  int64 `json:"maxFile"`
	MaxBatch int64 `json:"maxBatch"`
}

// Msg 是所有控制消息共用的外壳，不同 type 用到其中一部分字段。
//
// 本机 → 被控机：
//
//	pair {pin, name}            第一次配对。连接的证书指纹必须和用户输入的配对码对得上，本机才会发这条
//	hello {token}               已经配对过：凭令牌连接
//	clip.get {}                 要一份被控机剪贴板里现在的文件列表
//	clip.set {names}            把这次传过去的这些文件（按收件目录里的名字）放到被控机剪贴板上
//	xfer.pull {id, ref}         要被控机剪贴板里的一个文件或文件夹（按列表里的 ref 指定）
//	xfer.begin {id, name, size} 准备传一个文件过去（文件夹里的文件带着相对路径）
//	xfer.end {id, sha256}       文件数据发完了
//	ping {t}
//
// 被控机 → 本机：
//
//	paired {token} / welcome {name, limits, files} / clip {files} / clip.changed {files}
//	xfer.begin {id, name, size} + 数据帧 + xfer.end {id, sha256}   （对本机 xfer.pull 的答复）
//	xfer.done {id, message}     （这次拉取结束；有读不了的项时 message 里说明）
//	xfer.ready {id}                                                   （同意接收，之后跟着数据帧）
//	xfer.ok {id}                                                      （文件已收好、校验通过）
//	done {id}                                                         （clip.set 办完了）
//	error {id, code, message} / pong {t}
//
// 一次传输的文件数据可能被别的消息（比如 clip.changed）隔开，接收方按「当前这次传输」把数据帧串起来，
// 不要求数据帧必须连着。出错的消息带着对应请求的 id；没通过认证时的 error 没有 id。
type Msg struct {
	Type    string     `json:"type"`
	Code    string     `json:"code,omitempty"`
	Message string     `json:"message,omitempty"`
	Id      int64      `json:"id,omitempty"`
	Pin     string     `json:"pin,omitempty"`
	Name    string     `json:"name,omitempty"`
	Token   string     `json:"token,omitempty"`
	Files   []ClipFile `json:"files,omitempty"`
	Names   []string   `json:"names,omitempty"`
	Ref     string     `json:"ref,omitempty"`
	Size    int64      `json:"size,omitempty"`
	Sha256  string     `json:"sha256,omitempty"`
	Limits  *Limits    `json:"limits,omitempty"`
	T       int64      `json:"t,omitempty"`
}

// 错误码：本机按它决定怎么向用户解释
const (
	errBadRequest   = "bad_request"
	errBadPin       = "bad_pin"
	errBadCode      = "bad_code"
	errUnauthorized = "unauthorized"
	errTooLarge     = "too_large"
	errBadName      = "bad_name"
	errNotFound     = "not_found"
	errIO           = "io_error"
	errBadHash      = "bad_hash"
	errProtocol     = "protocol"
	errBusy         = "busy"
)

func readFrame(r io.Reader) (Frame, error) {
	var head [5]byte
	if _, err := io.ReadFull(r, head[:]); err != nil {
		return Frame{}, err
	}
	n := binary.BigEndian.Uint32(head[1:])
	switch head[0] {
	case FrameJSON:
		if n > maxJSONFrame {
			return Frame{}, fmt.Errorf("控制消息过长：%d 字节", n)
		}
	case FrameData:
		if n > maxDataFrame {
			return Frame{}, fmt.Errorf("数据帧过长：%d 字节", n)
		}
	default:
		return Frame{}, fmt.Errorf("不认识的帧类型 %d", head[0])
	}
	payload := make([]byte, n)
	if _, err := io.ReadFull(r, payload); err != nil {
		return Frame{}, err
	}
	return Frame{Type: head[0], Payload: payload}, nil
}

// Frame 是读出来的一帧
type Frame struct {
	Type    byte
	Payload []byte
}

// frameWriter 串行化写出：同一个连接上，答复和剪贴板变化通知可能来自不同的协程
type frameWriter struct {
	mu sync.Mutex
	w  *bufio.Writer
	// 每次写之前先做的事（比如刷新写超时：对方不读的话，写不能永远卡着）。返回错误就不写
	before func() error
}

func newFrameWriter(w *bufio.Writer) *frameWriter { return &frameWriter{w: w} }

func (f *frameWriter) write(typ byte, head [5]byte, body []byte) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.before != nil {
		if err := f.before(); err != nil {
			return err
		}
	}
	head[0] = typ
	binary.BigEndian.PutUint32(head[1:], uint32(len(body)))
	if _, err := f.w.Write(head[:]); err != nil {
		return err
	}
	if _, err := f.w.Write(body); err != nil {
		return err
	}
	return f.w.Flush()
}

func (f *frameWriter) writeJSON(v any) error {
	body, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return f.write(FrameJSON, [5]byte{}, body)
}

func (f *frameWriter) writeData(p []byte) error {
	return f.write(FrameData, [5]byte{}, p)
}

func decodeMsg(frame Frame) (Msg, error) {
	var msg Msg
	if frame.Type != FrameJSON {
		return msg, fmt.Errorf("这里应该是控制消息，却收到了数据帧")
	}
	if err := json.Unmarshal(frame.Payload, &msg); err != nil {
		return msg, fmt.Errorf("控制消息不是合法的 JSON：%w", err)
	}
	if msg.Type == "" {
		return msg, fmt.Errorf("控制消息没有 type")
	}
	return msg, nil
}
