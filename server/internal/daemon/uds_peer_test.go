// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

package daemon

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"syscall"
	"testing"
)

func TestVerifySocketDirRejectsSymlinkAndWritableDir(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix socket directory checks only apply on Unix")
	}

	root := t.TempDir()

	// Valid 0700 directory owned by current user succeeds.
	validDir := filepath.Join(root, "valid")
	if err := os.Mkdir(validDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := VerifySocketDir(filepath.Join(validDir, "session.sock")); err != nil {
		t.Fatalf("valid 0700 dir rejected: %v", err)
	}

	// Symlink to a valid directory is rejected.
	linkDir := filepath.Join(root, "link")
	if err := os.Symlink(validDir, linkDir); err != nil {
		t.Fatal(err)
	}
	if err := VerifySocketDir(filepath.Join(linkDir, "session.sock")); err == nil {
		t.Fatal("symlink socket directory was accepted")
	}

	// Group-writable or world-writable directory is rejected.
	wideDir := filepath.Join(root, "wide")
	if err := os.Mkdir(wideDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(wideDir, 0o770); err != nil {
		t.Fatal(err)
	}
	if err := VerifySocketDir(filepath.Join(wideDir, "session.sock")); err == nil {
		t.Fatal("group-writable socket directory was accepted")
	}

	// Missing directory preserves ENOENT so frontend autostart still triggers.
	missingErr := VerifySocketDir(filepath.Join(root, "does-not-exist", "session.sock"))
	if !errors.Is(missingErr, syscall.ENOENT) {
		t.Fatalf("missing dir error = %v, want ENOENT", missingErr)
	}
}
