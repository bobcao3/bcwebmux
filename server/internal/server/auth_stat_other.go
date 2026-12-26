// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

//go:build !unix

package server

import "io/fs"

type fileID struct {
	dev   uint64
	ino   uint64
	valid bool
}

func fileIdentity(fs.FileInfo) fileID {
	return fileID{}
}
