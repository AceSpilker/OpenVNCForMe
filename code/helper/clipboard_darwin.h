//go:build darwin

// macOS 上读写剪贴板里的文件（访达认的文件 URL）。实现在 clipboard_darwin.m，这里只放 C 能看的声明
#ifndef OPENVNC_CLIPBOARD_DARWIN_H
#define OPENVNC_CLIPBOARD_DARWIN_H

#include <stdint.h>

// 剪贴板每变一次加一
int64_t clip_change_count(void);

// 读出剪贴板里的文件路径。返回路径的个数；*paths_out 指向一个以空指针结尾的字符串数组，
// 用 clip_free_paths 释放。出错返回 -1
int clip_read_files(char ***paths_out);

char *clip_path_at(char **paths, int index);
void clip_free_paths(char **paths, int count);

// 把这些文件放到剪贴板上。成功返回 0；失败返回非 0，并在 error 里写明原因
int clip_write_files(const char **paths, int count, char *error, int error_size);

#endif
