//go:build linux

package daemon

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"syscall"
)

// VerifySocketDir ensures the parent directory of a session daemon Unix socket
// is a real directory owned by the effective user and not writable by group or
// other users. Missing directories return the wrapped ENOENT so callers can
// distinguish first-run autostart from an unsafe pre-existing path.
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

func verifyPeerCred(conn net.Conn, _ string) error {
	unixConn, ok := conn.(*net.UnixConn)
	if !ok {
		return errors.New("session daemon connection is not a Unix socket")
	}
	raw, err := unixConn.SyscallConn()
	if err != nil {
		return fmt.Errorf("inspect session daemon socket: %w", err)
	}
	var ucred *syscall.Ucred
	var sockErr error
	if err := raw.Control(func(fd uintptr) {
		ucred, sockErr = syscall.GetsockoptUcred(int(fd), syscall.SOL_SOCKET, syscall.SO_PEERCRED)
	}); err != nil {
		return fmt.Errorf("inspect session daemon peer credentials: %w", err)
	}
	if sockErr != nil {
		return fmt.Errorf("read session daemon peer credentials: %w", sockErr)
	}
	if ucred.Uid != uint32(os.Geteuid()) {
		return fmt.Errorf("session daemon peer uid %d does not match %d", ucred.Uid, os.Geteuid())
	}
	return nil
}
