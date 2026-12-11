//go:build windows

package main

import (
	"encoding/binary"
	"errors"
	"fmt"
	"syscall"
	"time"
	"unicode/utf16"
	"unsafe"
)

// Windows：剪贴板里的文件是 CF_HDROP——资源管理器里复制文件时放上去的就是它，粘贴时资源管理器也认它。
// 这里直接调系统的接口（不引第三方库），所以从别的系统上也能交叉编译出 Windows 版。
//
// CF_HDROP 的内容是一个 DROPFILES 头，后面跟着一串以零字符分隔、再以一个零字符结束的路径。

type platformClipboard struct{}

var (
	user32           = syscall.NewLazyDLL("user32.dll")
	shell32          = syscall.NewLazyDLL("shell32.dll")
	kernel32         = syscall.NewLazyDLL("kernel32.dll")
	openClipboard    = user32.NewProc("OpenClipboard")
	closeClipboard   = user32.NewProc("CloseClipboard")
	emptyClipboard   = user32.NewProc("EmptyClipboard")
	getClipboardData = user32.NewProc("GetClipboardData")
	setClipboardData = user32.NewProc("SetClipboardData")
	clipboardSeq     = user32.NewProc("GetClipboardSequenceNumber")
	dragQueryFile    = shell32.NewProc("DragQueryFileW")
	globalAlloc      = kernel32.NewProc("GlobalAlloc")
	globalFree       = kernel32.NewProc("GlobalFree")
	globalLock       = kernel32.NewProc("GlobalLock")
	globalUnlock     = kernel32.NewProc("GlobalUnlock")

	clipboardBusy = errors.New("剪贴板正被别的程序占用")
)

const (
	cfHDROP        = 15 // CF_HDROP
	gmemMoveable   = 0x0002
	dropHeaderSize = 20 // DROPFILES 是紧凑排列的：4 + 8 + 4 + 4
	maxPathUnits   = 32768
)

func init() {
	// 双击打开的那个窗口默认按 GBK 解释输出：让它按 UTF-8 来，窗口里的中文才不会乱码
	_, _, _ = kernel32.NewProc("SetConsoleOutputCP").Call(65001)
}

// GetClipboardSequenceNumber 是系统给的版本号：剪贴板每变一次加一
func (platformClipboard) Seq() (uint64, bool) {
	seq, _, _ := clipboardSeq.Call()
	return uint64(seq), true
}

// withClipboard 打开剪贴板做完事再关上。剪贴板同一时间只能被一个线程打开，别的程序正用着就稍等再试
func withClipboard(fn func() error) error {
	for attempt := 0; ; attempt++ {
		opened, _, err := openClipboard.Call(0)
		if opened != 0 {
			defer closeClipboard.Call()
			return fn()
		}
		if attempt >= 10 {
			return fmt.Errorf("%w：%v", clipboardBusy, err)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func (platformClipboard) Files() ([]ClipFile, error) {
	var files []ClipFile
	err := withClipboard(func() error {
		handle, _, _ := getClipboardData.Call(cfHDROP)
		if handle == 0 {
			return nil // 剪贴板里没有文件
		}
		count, _, _ := dragQueryFile.Call(handle, 0xFFFFFFFF, 0, 0)
		for i := uintptr(0); i < count; i++ {
			buf := make([]uint16, maxPathUnits)
			dragQueryFile.Call(handle, i, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
			path := syscall.UTF16ToString(buf)
			files = append(files, ClipFile{Name: baseName(path), Path: path})
		}
		return nil
	})
	return files, err
}

func (platformClipboard) SetFiles(paths []string) error {
	if len(paths) == 0 {
		return errors.New("没有要放到剪贴板上的文件")
	}
	// 路径列表：每个路径以零字符结尾，最后再加一个零字符
	var list []uint16
	for _, p := range paths {
		list = append(list, utf16.Encode([]rune(p))...)
		list = append(list, 0)
	}
	list = append(list, 0)

	size := dropHeaderSize + len(list)*2
	block, _, err := globalAlloc.Call(gmemMoveable, uintptr(size))
	if block == 0 {
		return fmt.Errorf("申请不到内存：%v", err)
	}
	locked, _, _ := globalLock.Call(block)
	if locked == 0 {
		globalFree.Call(block)
		return errors.New("锁不住刚申请的内存")
	}
	mem := unsafe.Slice((*byte)(unsafe.Pointer(locked)), size)
	binary.LittleEndian.PutUint32(mem[0:], dropHeaderSize) // pFiles：路径列表从头后面开始
	binary.LittleEndian.PutUint32(mem[16:], 1)             // fWide：路径是 UTF-16
	for i, unit := range list {
		binary.LittleEndian.PutUint16(mem[dropHeaderSize+2*i:], unit)
	}
	globalUnlock.Call(block)

	err = withClipboard(func() error {
		if ok, _, e := emptyClipboard.Call(); ok == 0 {
			return fmt.Errorf("清空剪贴板失败：%v", e)
		}
		if ok, _, e := setClipboardData.Call(cfHDROP, block); ok == 0 {
			return fmt.Errorf("写剪贴板失败：%v", e)
		}
		return nil // 放上去之后这块内存归系统管，我们不能再动它
	})
	if err != nil {
		globalFree.Call(block)
	}
	return err
}
