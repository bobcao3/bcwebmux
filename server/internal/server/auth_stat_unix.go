// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

//go:build unix

package server

import (
	"io/fs"
	"syscall"
)

type fileID struct {
	dev   uint64
	ino   uint64
	valid bool
}

func fileIdentity(info fs.FileInfo) fileID {
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || st == nil {
		return fileID{}
	}
	return fileID{dev: uint64(st.Dev), ino: uint64(st.Ino), valid: true}
}
