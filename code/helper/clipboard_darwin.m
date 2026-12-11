//go:build darwin

#import <Foundation/Foundation.h>
#import <AppKit/NSPasteboard.h>
#import <AppKit/NSPasteboardItem.h>

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "clipboard_darwin.h"

int64_t clip_change_count(void) {
	return (int64_t)[NSPasteboard generalPasteboard].changeCount;
}

int clip_read_files(char ***out) {
	@autoreleasepool {
		// 只要文件 URL：剪贴板里复制的是一段文字或一张图时，这里得到空列表
		NSArray *objects = [[NSPasteboard generalPasteboard] readObjectsForClasses:@[ [NSURL class] ]
																		   options:@{ NSPasteboardURLReadingFileURLsOnlyKey: @YES }];
		NSMutableArray *paths = [NSMutableArray array];
		for (id object in objects) {
			if ([object isKindOfClass:[NSURL class]] && [(NSURL *)object isFileURL]) {
				[paths addObject:[(NSURL *)object path]];
			}
		}
		int n = (int)paths.count;
		char **list = calloc((size_t)n + 1, sizeof(char *));
		if (!list) {
			return -1;
		}
		for (int i = 0; i < n; i++) {
			list[i] = strdup([[paths objectAtIndex:(NSUInteger)i] fileSystemRepresentation]);
			if (!list[i]) {
				clip_free_paths(list, i);
				return -1;
			}
		}
		*out = list;
		return n;
	}
}

char *clip_path_at(char **paths, int index) {
	return paths[index];
}

void clip_free_paths(char **paths, int count) {
	for (int i = 0; i < count; i++) {
		free(paths[i]);
	}
	free(paths);
}

int clip_write_files(const char **paths, int count, char *error, int error_size) {
	@autoreleasepool {
		NSMutableArray *items = [[NSMutableArray alloc] init];
		for (int i = 0; i < count; i++) {
			NSString *path = [NSString stringWithUTF8String:paths[i]];
			if (!path) {
				snprintf(error, (size_t)error_size, "路径不是合法的 UTF-8");
				return 1;
			}
			NSURL *url = [NSURL fileURLWithPath:path];
			NSPasteboardItem *item = [[NSPasteboardItem alloc] init];
			// 访达粘贴文件认的是 public.file-url（内容是文件 URL 的字符串形式）；
			// 再带上一份纯路径，只认文字的程序也能读
			if (![item setString:[url absoluteString] forType:NSPasteboardTypeFileURL] ||
				![item setString:path forType:NSPasteboardTypeString]) {
				snprintf(error, (size_t)error_size, "放不上剪贴板：%s", paths[i]);
				return 1;
			}
			[items addObject:item];
		}
		NSPasteboard *pb = [NSPasteboard generalPasteboard];
		[pb clearContents];
		if (![pb writeObjects:items]) {
			snprintf(error, (size_t)error_size, "写入剪贴板失败");
			return 1;
		}
	}
	return 0;
}
