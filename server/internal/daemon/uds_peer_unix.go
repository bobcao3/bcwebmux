//go:build unix && !linux

package daemon

import (
	"fmt"
	"net"
	"os"
	"path/filepath"
	"syscall"
)

// VerifySocketDir ensures the parent directory of a session daemon Unix socket
// is a real directory owned by the effective user and not writable by group or
// other users.
func VerifySocketDir(socketPath string) error {
	dir := filepath.Dir(socketPath)
	info, err := os.Lstat(dir)
	if err != nil {
		return fmt.Errorf("stat session socket directory %s: %w", dir, err)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return fmt.Errorf("session socket directory %s is not a real directory", dir)
	}
	if info.Mode().Perm()&0o022 != 0 {
		return fmt.Errorf("session socket directory %s has insecure permissions %04o", dir, info.Mode().Perm())
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || int(stat.Uid) != os.Geteuid() {
		return fmt.Errorf("session socket directory %s is not owned by uid %d", dir, os.Geteuid())
	}
	return nil
}

func verifyPeerCred(_ net.Conn, socketPath string) error {
	info, err := os.Lstat(socketPath)
	if err != nil {
		return fmt.Errorf("stat session socket %s: %w", socketPath, err)
	}
	if info.Mode()&os.ModeSocket == 0 {
		return fmt.Errorf("session socket %s is not a socket", socketPath)
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || int(stat.Uid) != os.Geteuid() {
		return fmt.Errorf("session socket %s is not owned by uid %d", socketPath, os.Geteuid())
	}
	return nil
}
